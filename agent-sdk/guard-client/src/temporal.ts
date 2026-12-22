/**
 * Official thin Temporal adapter for `@geometer/guard-client`.
 *
 * Zero external dependencies — drops cleanly into `@temporalio/workflow` and
 * `@temporalio/worker` interceptors or activity wrappers without adding any
 * Temporal SDK lock-in to `@geometer/guard-client`.
 *
 * Fail-closed honesty invariants (mirroring `go/geotemporal`):
 *   - HTTP 200 Allowed executes the wrapped activity and returns its receipt.
 *   - HTTP 202 Held throws a non-retryable {@link GuardHeldError} carrying
 *     `signalName = "geometer.approval." + approvalId` and the action-bound
 *     SHA-256 `payloadHash`, OR awaits an action-bound signal on a
 *     {@link TemporalSignalChannel} via {@link awaitApprovalSignal}, rejecting
 *     tampered hashes, denials, expiry, and aborts.
 *   - HTTP 403 Blocked throws a non-retryable {@link GuardBlockedError}.
 *   - HTTP 5xx, HTTP 504, `guard-outcome: unknown`, `202` with `approval: null`,
 *     network errors/timeouts, and malformed responses throw a non-retryable
 *     {@link GuardUnknownError}. Blind retries are NEVER performed.
 *
 * Licensed under Apache-2.0.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { GuardClient, GuardDecisionBody, GuardService } from "../index.ts";

/** Temporal signal name prefix for action-bound Geometer human approvals. */
export const APPROVAL_SIGNAL_PREFIX = "geometer.approval." as const;

/** Default geo-guard check endpoint used when `request.path` is omitted. */
export const DEFAULT_TEMPORAL_CHECK_PATH = "/v1/guard/check" as const;

const utf8Encoder = new TextEncoder();

/**
 * Returns the canonical Temporal signal name for a held approval ID
 * (`"geometer.approval." + approvalId`).
 */
export function approvalSignalName(approvalId: string): string {
  return `${APPROVAL_SIGNAL_PREFIX}${approvalId.trim()}`;
}

/** Allowed terminal verdicts on an incoming {@link TemporalApprovalSignal}. */
export type TemporalApprovalStatus = "approved" | "denied" | "expired";

/** Signal delivered to a Temporal workflow when a human reviewer decides on a held action. */
export interface TemporalApprovalSignal {
  /** Approval ID issued by `geo-guard`; must match the held decision. */
  approvalId: string;
  /** Terminal human verdict (`"approved"`, `"denied"`, or `"expired"`). */
  decision: TemporalApprovalStatus | (string & {});
  /** Action-bound SHA-256 digest (`sha256:<hex>`) verified in constant time. */
  payloadHash: string;
  /** Optional identifier of the human reviewer who signed off. */
  approver?: string;
  /** Optional human reason or denial note. */
  reason?: string;
  /** Optional epoch millisecond timestamp when the decision was recorded. */
  decidedAtMs?: number;
}

/**
 * Minimal signal channel interface compatible with Temporal TypeScript
 * workflow `defineSignal` / `setHandler` + `condition` bridges.
 */
export interface TemporalSignalChannel {
  /**
   * Resolves with the next {@link TemporalApprovalSignal}, or `null` when
   * `timeoutMs` elapses or the channel closes without delivering a signal.
   */
  receive(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<TemporalApprovalSignal | null>;
}

/** In-memory {@link TemporalSignalChannel} with a `send()` producer helper for tests and local bridges. */
export interface MemorySignalChannel extends TemporalSignalChannel {
  /** Enqueues or immediately delivers a signal to a waiting receiver. */
  send(signal: TemporalApprovalSignal): void;
  /** Closes the channel, waking any waiting receiver with `null`. */
  close(): void;
}

/**
 * Creates a lightweight in-memory {@link TemporalSignalChannel} useful for
 * unit tests and simple Temporal `setHandler` -> queue bridges.
 */
export function createMemorySignalChannel(): MemorySignalChannel {
  const queue: TemporalApprovalSignal[] = [];
  const waiters: Array<(value: TemporalApprovalSignal | null) => void> = [];
  let closed = false;

  return {
    send(sig: TemporalApprovalSignal): void {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter(sig);
      else queue.push(sig);
    },
    close(): void {
      closed = true;
      while (waiters.length > 0) {
        const waiter = waiters.shift();
        waiter?.(null);
      }
    },
    receive(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<TemporalApprovalSignal | null> {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      if (closed) return Promise.resolve(null);
      if (options?.signal?.aborted) {
        return Promise.reject(options.signal.reason ?? new Error("Aborted"));
      }

      return new Promise<TemporalApprovalSignal | null>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer);
          options?.signal?.removeEventListener("abort", onAbort);
          const idx = waiters.indexOf(onSignal);
          if (idx >= 0) waiters.splice(idx, 1);
        };
        const onSignal = (value: TemporalApprovalSignal | null) => {
          cleanup();
          resolve(value);
        };
        const onAbort = () => {
          cleanup();
          reject(options?.signal?.reason ?? new Error("Aborted"));
        };

        waiters.push(onSignal);
        options?.signal?.addEventListener("abort", onAbort, { once: true });
        if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
          timer = setTimeout(() => {
            cleanup();
            resolve(null);
          }, options.timeoutMs);
        }
      });
    },
  };
}

/** Guard decision classification returned by {@link TemporalGuardInterceptor.check}. */
export type TemporalDecisionKind = "allow" | "hold" | "block" | "unknown";

/** Action proposal sent through `geo-guard` before executing a Temporal activity. */
export interface TemporalCheckRequest {
  /** Logical operation name (e.g. `"payments.refund"`). */
  action: string;
  /** Optional Guard service name when resolving URLs/tokens via {@link GuardClient}. */
  service?: GuardService;
  /** Guard HTTP path (defaults to {@link DEFAULT_TEMPORAL_CHECK_PATH}). */
  path?: string;
  /** HTTP method for the Guard check (defaults to `"POST"`). */
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Idempotency key uniquely identifying this logical intent across retries. */
  idempotencyKey: string;
  /** Action arguments bound into the deterministic SHA-256 `payloadHash`. */
  payload?: Record<string, unknown>;
  /** Optional human requester ID(s) sent via `Geo-Requested-By`. */
  requestedBy?: string | readonly string[];
  /** Optional Temporal workflow ID for correlation headers. */
  workflowId?: string;
  /** Optional Temporal run ID for correlation headers. */
  runId?: string;
  /** Optional additional HTTP headers forwarded to Guard. */
  headers?: Record<string, string>;
  /** Optional AbortSignal canceling the check or approval wait. */
  signal?: AbortSignal;
}

/** Classified `geo-guard` decision and action-bound digest. */
export interface TemporalGuardDecision {
  kind: TemporalDecisionKind;
  status: number;
  payloadHash: string;
  decisionId?: string;
  approvalId?: string;
  signalName?: string;
  rule?: string;
  reason?: string;
  reasonCode?: string;
  expiresAtMs?: number;
  receipt?: string;
  rawBody?: unknown;
}

/** Result returned when a guarded Temporal activity executes after authorization. */
export interface TemporalGuardActivityResult<T> {
  output: T;
  decision: TemporalGuardDecision;
  approval?: TemporalApprovalSignal;
  receipt?: string;
}

/**
 * Non-retryable error thrown on HTTP `403 Blocked`, human approval denial,
 * approval expiry, or action-bound payload-hash tampering.
 *
 * Exposes `nonRetryable = true` (Temporal TypeScript SDK convention) and
 * `retryable = false` so Temporal retry policies never retry blocked actions.
 */
export class GuardBlockedError extends Error {
  readonly nonRetryable = true;
  readonly retryable = false;
  readonly status: number;
  readonly rule?: string;
  readonly reason: string;
  readonly reasonCode?: string;
  readonly approvalId?: string;
  readonly decisionId?: string;
  readonly payloadHash: string;
  readonly deniedByApprover: boolean;
  readonly tampered: boolean;
  readonly expired: boolean;

  constructor(
    message: string,
    info: {
      status: number;
      reason: string;
      payloadHash: string;
      rule?: string;
      reasonCode?: string;
      approvalId?: string;
      decisionId?: string;
      deniedByApprover?: boolean;
      tampered?: boolean;
      expired?: boolean;
    },
  ) {
    super(message);
    this.name = "GuardBlockedError";
    this.status = info.status;
    this.rule = info.rule;
    this.reason = info.reason;
    this.reasonCode = info.reasonCode;
    this.approvalId = info.approvalId;
    this.decisionId = info.decisionId;
    this.payloadHash = info.payloadHash;
    this.deniedByApprover = info.deniedByApprover ?? false;
    this.tampered = info.tampered ?? false;
    this.expired = info.expired ?? false;
  }
}

/**
 * Non-retryable error thrown on HTTP `202 Held` when no {@link TemporalSignalChannel}
 * is supplied to await the approval inline. Workflows should catch this error,
 * subscribe to `err.signalName`, and call {@link awaitApprovalSignal}.
 */
export class GuardHeldError extends Error {
  readonly nonRetryable = true;
  readonly retryable = false;
  readonly status = 202;
  readonly approvalId: string;
  readonly signalName: string;
  readonly payloadHash: string;
  readonly expiresAtMs?: number;
  readonly rule?: string;
  readonly reason: string;
  readonly decision: TemporalGuardDecision;

  constructor(
    message: string,
    info: {
      approvalId: string;
      signalName: string;
      payloadHash: string;
      expiresAtMs?: number;
      rule?: string;
      reason: string;
      decision: TemporalGuardDecision;
    },
  ) {
    super(message);
    this.name = "GuardHeldError";
    this.approvalId = info.approvalId;
    this.signalName = info.signalName;
    this.payloadHash = info.payloadHash;
    this.expiresAtMs = info.expiresAtMs;
    this.rule = info.rule;
    this.reason = info.reason;
    this.decision = info.decision;
  }
}

/**
 * Fail-closed non-retryable error thrown on HTTP `5xx`, HTTP `504`,
 * `guard-outcome: unknown`, `202` with `approval: null`, network/timeout errors,
 * or malformed Guard responses.
 *
 * FAIL-CLOSED INVARIANT: `nonRetryable = true` and `retryable = false`.
 * Callers MUST NOT blindly retry because an upstream side effect may already
 * have occurred.
 */
export class GuardUnknownError extends Error {
  readonly nonRetryable = true;
  readonly retryable = false;
  readonly status: number;
  readonly code: string;
  readonly reason: string;
  readonly payloadHash: string;

  constructor(
    message: string,
    info: {
      status: number;
      code: string;
      reason: string;
      payloadHash: string;
      cause?: unknown;
    },
  ) {
    super(message, info.cause !== undefined ? { cause: info.cause } : undefined);
    this.name = "GuardUnknownError";
    this.status = info.status;
    this.code = info.code;
    this.reason = info.reason;
    this.payloadHash = info.payloadHash;
  }
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Non-finite numbers cannot be hashed into an action payload digest.");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item === undefined ? null : item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(",")}}`;
  }
  throw new TypeError(`Unsupported value type "${typeof value}" in action payload.`);
}

/**
 * Computes the deterministic action-bound SHA-256 digest (`sha256:<64-hex>`)
 * over the canonical sorted-key JSON representation of `{action, idempotency_key, payload}`.
 *
 * Binding approvals to this digest guarantees that an approval granted for one
 * payload can never authorize a tampered payload, regardless of JS object key order.
 */
export function computeActionPayloadHash(input: {
  action: string;
  idempotencyKey: string;
  payload?: Record<string, unknown>;
}): string {
  if (typeof input.action !== "string" || input.action.trim() === "") {
    throw new TypeError("TemporalCheckRequest.action must be a non-empty string.");
  }
  const canonical = canonicalStringify({
    action: input.action,
    idempotency_key: input.idempotencyKey,
    payload: input.payload ?? null,
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

function constantTimeHashEqual(a: string, b: string): boolean {
  const bufA = utf8Encoder.encode(a);
  const bufB = utf8Encoder.encode(b);
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Options for {@link awaitApprovalSignal}. */
export interface AwaitApprovalSignalOptions {
  /** Maximum milliseconds to wait before failing closed with an expiry error. */
  timeoutMs?: number;
  /** Optional AbortSignal to cancel waiting cleanly (fails closed). */
  signal?: AbortSignal;
  /** Optional clock override returning epoch milliseconds (for deterministic tests). */
  now?: () => number;
}

/**
 * Awaits a human approval signal on `channel` for a held {@link TemporalGuardDecision}
 * and verifies that both `approvalId` and the action-bound SHA-256 `payloadHash`
 * match before returning.
 *
 * Rejects tampered hashes (`GuardBlockedError` with `tampered: true`),
 * explicit denials (`deniedByApprover: true`), expiry/timeouts (`expired: true`),
 * aborts, and unknown verdicts (`GuardUnknownError`) without ever silently approving.
 */
export async function awaitApprovalSignal(
  channel: TemporalSignalChannel,
  decision: TemporalGuardDecision,
  options: AwaitApprovalSignalOptions = {},
): Promise<TemporalApprovalSignal> {
  const nowFn = options.now ?? Date.now;
  if (decision.kind !== "hold" || !decision.approvalId || !decision.payloadHash) {
    throw new GuardUnknownError(
      "Cannot await approval without a held decision carrying approvalId and payloadHash.",
      {
        status: decision.status,
        code: "invalid_held_decision",
        reason: "invalid held decision",
        payloadHash: decision.payloadHash,
      },
    );
  }

  let effectiveTimeoutMs = options.timeoutMs;
  if (decision.expiresAtMs !== undefined && decision.expiresAtMs > 0) {
    const remaining = decision.expiresAtMs - nowFn();
    if (remaining <= 0) {
      throw new GuardBlockedError(
        `Approval ${decision.approvalId} expired before waiting began.`,
        {
          status: 202,
          reason: "approval window expired",
          reasonCode: "approval_expired",
          approvalId: decision.approvalId,
          payloadHash: decision.payloadHash,
          expired: true,
        },
      );
    }
    effectiveTimeoutMs =
      effectiveTimeoutMs !== undefined && effectiveTimeoutMs > 0
        ? Math.min(effectiveTimeoutMs, remaining)
        : remaining;
  }

  let sig: TemporalApprovalSignal | null;
  try {
    sig = await channel.receive({
      ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    throw new GuardUnknownError(
      `Approval wait for ${decision.approvalId} was aborted or interrupted; failing closed.`,
      {
        status: 202,
        code: "approval_wait_interrupted",
        reason: err instanceof Error ? err.message : "approval wait interrupted",
        payloadHash: decision.payloadHash,
        cause: err,
      },
    );
  }

  if (sig === null) {
    throw new GuardBlockedError(
      `Timed out or channel closed while waiting for approval ${decision.approvalId}.`,
      {
        status: 202,
        reason: "timed out waiting for human approval",
        reasonCode: "approval_expired",
        approvalId: decision.approvalId,
        payloadHash: decision.payloadHash,
        expired: true,
      },
    );
  }

  // Constant-time action-bound verification BEFORE honoring any approval verdict.
  if (sig.approvalId !== decision.approvalId) {
    throw new GuardBlockedError(
      `Approval signal id "${sig.approvalId}" does not match held approval "${decision.approvalId}".`,
      {
        status: 403,
        reason: "approval id mismatch",
        reasonCode: "approval_id_mismatch",
        approvalId: decision.approvalId,
        payloadHash: decision.payloadHash,
        tampered: true,
      },
    );
  }
  if (!sig.payloadHash || !constantTimeHashEqual(sig.payloadHash, decision.payloadHash)) {
    throw new GuardBlockedError(
      `Approval signal payloadHash "${sig.payloadHash ?? ""}" does not match action digest "${decision.payloadHash}".`,
      {
        status: 403,
        reason: "payload hash mismatch (tampered or mismatched approval)",
        reasonCode: "payload_hash_mismatch",
        approvalId: decision.approvalId,
        payloadHash: decision.payloadHash,
        tampered: true,
      },
    );
  }

  if (sig.decision === "approved") {
    if (decision.expiresAtMs !== undefined && decision.expiresAtMs > 0 && nowFn() >= decision.expiresAtMs) {
      throw new GuardBlockedError(
        `Approval ${decision.approvalId} arrived after its expiresAtMs deadline.`,
        {
          status: 202,
          reason: "approval arrived after deadline",
          reasonCode: "approval_expired",
          approvalId: decision.approvalId,
          payloadHash: decision.payloadHash,
          expired: true,
        },
      );
    }
    return sig;
  }

  if (sig.decision === "denied") {
    throw new GuardBlockedError(
      sig.reason ?? `Human approver denied approval ${decision.approvalId}.`,
      {
        status: 403,
        reason: sig.reason ?? "denied by approver",
        reasonCode: "denied_by_approver",
        approvalId: decision.approvalId,
        payloadHash: decision.payloadHash,
        deniedByApprover: true,
      },
    );
  }

  if (sig.decision === "expired") {
    throw new GuardBlockedError(
      sig.reason ?? `Approval ${decision.approvalId} expired without sign-off.`,
      {
        status: 202,
        reason: sig.reason ?? "approval expired",
        reasonCode: "approval_expired",
        approvalId: decision.approvalId,
        payloadHash: decision.payloadHash,
        expired: true,
      },
    );
  }

  throw new GuardUnknownError(
    `Unrecognized approval verdict "${String(sig.decision)}" for ${decision.approvalId}; failing closed.`,
    {
      status: 202,
      code: "unknown_approval_decision",
      reason: "unrecognized approval signal decision",
      payloadHash: decision.payloadHash,
    },
  );
}

/** Configuration for {@link createTemporalGuardInterceptor}. */
export interface TemporalGuardInterceptorOptions {
  /** Optional existing {@link GuardClient} used to resolve service URLs & tokens. */
  client?: GuardClient;
  /** Explicit Guard base URL (alternative to `client`). */
  guardBaseUrl?: string;
  /** Explicit Guard bearer token (alternative to `client`). */
  token?: string;
  /** Default service name when resolving URL/token via `client` (default: `"own-api"`). */
  defaultService?: GuardService;
  /** Default Guard HTTP path when `req.path` is omitted (default: `"/v1/guard/check"`). */
  defaultPath?: string;
  /** Custom `fetch` implementation for testing or custom transports. */
  fetchImpl?: typeof fetch;
  /** Single-attempt HTTP timeout in milliseconds (default: 20_000). */
  timeoutMs?: number;
  /** Default timeout while awaiting a human approval signal. */
  approvalTimeoutMs?: number;
  /** Optional resolver returning a {@link TemporalSignalChannel} when Guard holds an action. */
  resolveSignalChannel?: (decision: TemporalGuardDecision) => TemporalSignalChannel | undefined;
  /** Optional clock override returning epoch milliseconds. */
  now?: () => number;
}

/** Guard interceptor interface for Temporal activities and workflows. */
export interface TemporalGuardInterceptor {
  /** Evaluates a proposed action against `geo-guard` without executing side effects. */
  check(req: TemporalCheckRequest): Promise<TemporalGuardDecision>;
  /**
   * Guards `executeFn` with `geo-guard`, awaiting an action-bound approval
   * signal if held and a signal channel is provided, or failing closed otherwise.
   */
  guardActivity<T>(
    req: TemporalCheckRequest,
    executeFn: () => Promise<T> | T,
    options?: { signalChannel?: TemporalSignalChannel; approvalTimeoutMs?: number },
  ): Promise<TemporalGuardActivityResult<T>>;
  /** Bound convenience reference to {@link awaitApprovalSignal}. */
  awaitApprovalSignal(
    channel: TemporalSignalChannel,
    decision: TemporalGuardDecision,
    options?: AwaitApprovalSignalOptions,
  ): Promise<TemporalApprovalSignal>;
}

const toExpiryMs = (val: unknown): number | undefined => {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^\d{1,16}$/u.test(trimmed)) return Number(trimmed);
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return undefined;
};

const firstNonEmpty = (...vals: unknown[]): string | undefined => {
  for (const v of vals) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return undefined;
};

/**
 * Creates an official thin Temporal Guard interceptor backed by `geo-guard`.
 *
 * Supports either an existing {@link GuardClient} (with automatic `credentials.env`
 * resolution) or explicit `guardBaseUrl` + `token`.
 */
export function createTemporalGuardInterceptor(
  options: TemporalGuardInterceptorOptions,
): TemporalGuardInterceptor {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const defaultService = options.defaultService ?? "own-api";
  const defaultPath = options.defaultPath ?? DEFAULT_TEMPORAL_CHECK_PATH;
  const nowFn = options.now ?? Date.now;

  const resolveEndpoint = (req: TemporalCheckRequest): { url: string; token?: string } => {
    const rawPath = (req.path ?? defaultPath).trim();
    const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    const service = req.service ?? defaultService;

    if (options.guardBaseUrl) {
      return {
        url: `${options.guardBaseUrl.replace(/\/+$/u, "")}${path}`,
        ...(options.token ? { token: options.token } : {}),
      };
    }
    if (options.client) {
      return {
        url: `${options.client.resolveBaseUrl(service)}${path}`,
        token: options.token ?? options.client.resolveToken(service),
      };
    }
    throw new GuardUnknownError(
      "TemporalGuardInterceptor requires either guardBaseUrl or client.",
      {
        status: 0,
        code: "missing_configuration",
        reason: "missing Guard endpoint configuration",
        payloadHash: "",
      },
    );
  };

  const check = async (req: TemporalCheckRequest): Promise<TemporalGuardDecision> => {
    let payloadHash: string;
    try {
      payloadHash = computeActionPayloadHash({
        action: req.action,
        idempotencyKey: req.idempotencyKey,
        ...(req.payload !== undefined ? { payload: req.payload } : {}),
      });
    } catch (err) {
      throw new GuardUnknownError(
        err instanceof Error ? err.message : "Failed to hash Guard action payload.",
        {
          status: 0,
          code: "invalid_request",
          reason: err instanceof Error ? err.message : "invalid request",
          payloadHash: "",
          cause: err,
        },
      );
    }

    const { url, token } = resolveEndpoint(req);
    const headers = new Headers(req.headers);
    headers.set("content-type", "application/json");
    headers.set("x-geometer-action", req.action);
    headers.set("x-geometer-payload-sha256", payloadHash);
    if (req.idempotencyKey) headers.set("idempotency-key", req.idempotencyKey);
    if (token) headers.set("authorization", `Bearer ${token}`);
    if (req.workflowId) headers.set("x-temporal-workflow-id", req.workflowId);
    if (req.runId) headers.set("x-temporal-run-id", req.runId);
    if (req.requestedBy !== undefined) {
      const formatted = Array.isArray(req.requestedBy)
        ? req.requestedBy.map((s) => s.trim()).filter(Boolean).join(", ")
        : String(req.requestedBy).trim();
      if (formatted) headers.set("geo-requested-by", formatted);
    }

    const bodyJson = canonicalStringify({
      action: req.action,
      idempotency_key: req.idempotencyKey,
      payload_hash: payloadHash,
      payload: req.payload ?? null,
      ...(req.workflowId ? { workflow_id: req.workflowId } : {}),
      ...(req.runId ? { run_id: req.runId } : {}),
    });

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;

    // Single attempt only — NEVER blind-retry transport failures or timeouts.
    let res: Response;
    let rawText: string;
    try {
      res = await fetchImpl(url, {
        method: req.method ?? "POST",
        headers,
        body: bodyJson,
        signal,
      });
      rawText = await res.text();
    } catch (err) {
      throw new GuardUnknownError(
        `Guard check for "${req.action}" failed or timed out; do not blind-retry.`,
        {
          status: 0,
          code: "transport_error",
          reason: err instanceof Error ? err.message : "transport error",
          payloadHash,
          cause: err,
        },
      );
    }

    let parsed: Record<string, unknown> = {};
    if (rawText.trim() !== "") {
      try {
        const val = JSON.parse(rawText) as unknown;
        if (typeof val !== "object" || val === null || Array.isArray(val)) {
          throw new Error("Guard response JSON must be an object");
        }
        parsed = val as Record<string, unknown>;
      } catch (err) {
        throw new GuardUnknownError(
          `Guard returned malformed JSON (HTTP ${res.status}); failing closed.`,
          {
            status: res.status,
            code: "malformed_response",
            reason: err instanceof Error ? err.message : "malformed JSON",
            payloadHash,
            cause: err,
          },
        );
      }
    }

    const guard =
      typeof parsed.guard === "object" && parsed.guard !== null && !Array.isArray(parsed.guard)
        ? (parsed.guard as GuardDecisionBody)
        : undefined;
    const detail = guard?.detail;
    const outcomeHeader = res.headers.get("guard-outcome")?.trim().toLowerCase();
    const code = firstNonEmpty(guard?.code, parsed.code);
    const reasonCode = firstNonEmpty(guard?.reason_code, parsed.reason_code);
    const reason = firstNonEmpty(guard?.reason, parsed.reason, parsed.error);
    const rule = firstNonEmpty(guard?.rule, detail?.rule, parsed.rule);
    const decisionId = firstNonEmpty(
      guard?.decision_id,
      guard?.id,
      detail?.decision_id,
      parsed.decision_id,
      res.headers.get("guard-decision"),
      res.headers.get("x-geo-decision"),
    );
    const receipt = firstNonEmpty(parsed.receipt, guard?.receipt, res.headers.get("x-geometer-receipt"));

    // 5xx / 504 / guard-outcome: unknown -> fail closed, never retry
    if (res.status >= 500 || outcomeHeader === "unknown" || code === "outcome_unknown") {
      throw new GuardUnknownError(
        reason ?? `Guard returned HTTP ${res.status} / unknown outcome; do not blind-retry.`,
        {
          status: res.status,
          code: code ?? "outcome_unknown",
          reason: reason ?? "outcome unknown",
          payloadHash,
        },
      );
    }

    // 403 Blocked -> fail closed, non-retryable
    if (res.status === 403) {
      const approvalId = firstNonEmpty(detail?.approval, parsed.approval_id);
      const deniedByApprover = reasonCode === "denied_by_approver";
      throw new GuardBlockedError(
        reason ?? `Guard blocked "${req.action}" (HTTP 403).`,
        {
          status: 403,
          reason: reason ?? "refused by policy",
          payloadHash,
          ...(rule ? { rule } : {}),
          ...(reasonCode ? { reasonCode } : {}),
          ...(approvalId ? { approvalId } : {}),
          ...(decisionId ? { decisionId } : {}),
          deniedByApprover,
        },
      );
    }

    // 202 Held -> distinguish approvable hold vs unknown-outcome hold (approval == null)
    if (res.status === 202) {
      const rawApproval =
        detail && "approval" in detail
          ? detail.approval
          : firstNonEmpty(parsed.approval_id, res.headers.get("guard-held"));
      if (rawApproval === null || rawApproval === undefined || String(rawApproval).trim() === "") {
        throw new GuardUnknownError(
          reason ?? `Action "${req.action}" is held due to a prior unknown outcome; human reconciliation required.`,
          {
            status: 202,
            code: code ?? "outcome_unknown",
            reason: reason ?? "prior unknown outcome",
            payloadHash,
          },
        );
      }

      const approvalId = String(rawApproval).trim();
      const expiresAtMs =
        toExpiryMs(detail?.expires_at_ms) ??
        toExpiryMs(parsed.expires_at_ms) ??
        toExpiryMs(detail?.expires_at) ??
        toExpiryMs(parsed.expires_at);

      return {
        kind: "hold",
        status: 202,
        payloadHash,
        approvalId,
        signalName: approvalSignalName(approvalId),
        ...(decisionId ? { decisionId } : {}),
        ...(rule ? { rule } : {}),
        reason: reason ?? "held for human approval",
        ...(reasonCode ? { reasonCode } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        ...(receipt ? { receipt } : {}),
        rawBody: parsed,
      };
    }

    // 2xx (excluding 202) -> Allowed unless the Guard envelope contradicts it
    if (res.status >= 200 && res.status < 300) {
      const guardDecision = guard?.decision?.trim().toLowerCase();
      if (guardDecision === "hold" || guardDecision === "deny" || guardDecision === "unknown") {
        throw new GuardUnknownError(
          `HTTP ${res.status} contained non-allow Guard decision "${guardDecision}"; failing closed.`,
          {
            status: res.status,
            code: "inconsistent_decision",
            reason: "inconsistent Guard decision",
            payloadHash,
          },
        );
      }
      return {
        kind: "allow",
        status: res.status,
        payloadHash,
        ...(decisionId ? { decisionId } : {}),
        ...(rule ? { rule } : {}),
        ...(reason ? { reason } : {}),
        ...(receipt ? { receipt } : {}),
        rawBody: parsed,
      };
    }

    // Any other non-2xx status fails closed without retrying.
    throw new GuardUnknownError(
      reason ?? `Unexpected HTTP ${res.status} from Guard for "${req.action}"; failing closed.`,
      {
        status: res.status,
        code: code ?? `http_${res.status}`,
        reason: reason ?? `unexpected HTTP ${res.status}`,
        payloadHash,
      },
    );
  };

  const guardActivity = async <T>(
    req: TemporalCheckRequest,
    executeFn: () => Promise<T> | T,
    callOpts?: { signalChannel?: TemporalSignalChannel; approvalTimeoutMs?: number },
  ): Promise<TemporalGuardActivityResult<T>> => {
    const decision = await check(req);

    if (decision.kind === "allow") {
      const output = await executeFn();
      return {
        output,
        decision,
        ...(decision.receipt ? { receipt: decision.receipt } : {}),
      };
    }

    if (decision.kind === "hold") {
      const channel = callOpts?.signalChannel ?? options.resolveSignalChannel?.(decision);
      if (!channel) {
        throw new GuardHeldError(
          `Action "${req.action}" held pending approval ${decision.approvalId} on signal ${decision.signalName}.`,
          {
            approvalId: decision.approvalId!,
            signalName: decision.signalName!,
            payloadHash: decision.payloadHash,
            ...(decision.expiresAtMs !== undefined ? { expiresAtMs: decision.expiresAtMs } : {}),
            ...(decision.rule ? { rule: decision.rule } : {}),
            reason: decision.reason ?? "held for human approval",
            decision,
          },
        );
      }

      const approvalTimeoutMs = callOpts?.approvalTimeoutMs ?? options.approvalTimeoutMs;
      const approval = await awaitApprovalSignal(channel, decision, {
        ...(approvalTimeoutMs !== undefined ? { timeoutMs: approvalTimeoutMs } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        now: nowFn,
      });
      const output = await executeFn();
      return {
        output,
        decision,
        approval,
        ...(decision.receipt ? { receipt: decision.receipt } : {}),
      };
    }

    throw new GuardUnknownError(
      `Refusing to execute "${req.action}" for decision kind "${decision.kind}".`,
      {
        status: decision.status,
        code: "unhandled_decision",
        reason: "unhandled decision kind",
        payloadHash: decision.payloadHash,
      },
    );
  };

  return {
    check,
    guardActivity,
    awaitApprovalSignal: (channel, decision, opts) =>
      awaitApprovalSignal(channel, decision, { now: nowFn, ...opts }),
  };
}
