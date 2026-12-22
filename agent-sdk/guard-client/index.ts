// Zero-dependency TypeScript/ESM Guard client for BYO agents talking to geo-guard.
//
// Features:
//   - Loads and auto-reloads `credentials.env` (supporting per-Guard credentials, legacy GEOMETER_CREDENTIAL,
//     and rotation overlap by refreshing on mtime change or on 401).
//   - Routes calls to `/g/<agent>/{razorpay,whatsapp,calendar,...}` or custom Guard base URLs.
//   - Automatically handles HTTP 202 approval polling until `expires_at_ms` (never sending after expiry)
//     and tracks `receipt` + `approval` id.
//   - Fails closed with typed errors on 403 `denied_by_approver` and 504 `guard-outcome: unknown`
//     (never blindly retrying 504 or unknown-outcome holds).
import { readFileSync, statSync } from "node:fs";

export type GuardService = "razorpay" | "whatsapp" | "calendar" | "upi" | "own-api" | (string & {});

export interface GuardDecisionBody {
  decision?: string;
  code?: string;
  reason_code?: string;
  sent?: string;
  retry?: string;
  reason?: string;
  detail?: {
    approval?: string | null;
    status?: string;
    expires_at_ms?: number | string | null;
    until_ms?: number | string | null;
    resets_at_ms?: number | string | null;
    limit?: string;
    window_seconds?: number;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

export interface GuardErrorInfo {
  status: number;
  service: string;
  path: string;
  code: string;
  reasonCode?: string;
  reason: string;
  guard?: GuardDecisionBody;
  approval?: string;
  receipt?: string;
  untilMs?: number;
  resetsAtMs?: number;
}

export class GuardError extends Error {
  readonly status: number;
  readonly service: string;
  readonly path: string;
  readonly code: string;
  readonly reasonCode?: string;
  readonly guard?: GuardDecisionBody;
  readonly approval?: string;
  readonly receipt?: string;

  constructor(message: string, info: GuardErrorInfo) {
    super(message);
    this.name = "GuardError";
    this.status = info.status;
    this.service = info.service;
    this.path = info.path;
    this.code = info.code;
    this.reasonCode = info.reasonCode;
    this.guard = info.guard;
    this.approval = info.approval;
    this.receipt = info.receipt;
  }
}

/** Thrown on HTTP 403 when a policy rule or named approver denies a call. Check `deniedByApprover` to distinguish human denial. */
export class GuardDeniedError extends GuardError {
  readonly deniedByApprover: boolean;
  readonly untilMs?: number;
  readonly resetsAtMs?: number;

  constructor(message: string, info: GuardErrorInfo & { deniedByApprover: boolean }) {
    super(message, info);
    this.name = "GuardDeniedError";
    this.deniedByApprover = info.deniedByApprover;
    this.untilMs = info.untilMs;
    this.resetsAtMs = info.resetsAtMs;
  }
}

/**
 * Thrown on HTTP 504 (`guard-outcome: unknown` / `code: outcome_unknown`) or an unknown-outcome 202 hold (`approval: null`).
 * Callers MUST NOT blindly retry: the upstream side effect may have already happened.
 */
export class GuardOutcomeUnknownError extends GuardError {
  readonly retryable = false;

  constructor(message: string, info: GuardErrorInfo) {
    super(message, info);
    this.name = "GuardOutcomeUnknownError";
  }
}

/** Thrown when a held approval reaches `expires_at_ms` without a decision. No request is ever sent after `expires_at_ms`. */
export class GuardApprovalExpiredError extends GuardError {
  readonly expiresAtMs: number;

  constructor(message: string, info: GuardErrorInfo & { expiresAtMs: number }) {
    super(message, info);
    this.name = "GuardApprovalExpiredError";
    this.expiresAtMs = info.expiresAtMs;
  }
}

/** Thrown when Guard returns 401 Unauthorized even after reloading `credentials.env`. */
export class GuardAuthError extends GuardError {
  constructor(message: string, info: GuardErrorInfo) {
    super(message, info);
    this.name = "GuardAuthError";
  }
}

/** Thrown on HTTP 409 conflict (e.g. duplicate intent with different parameters or already_done). */
export class GuardConflictError extends GuardError {
  constructor(message: string, info: GuardErrorInfo) {
    super(message, info);
    this.name = "GuardConflictError";
  }
}

export interface ParsedCredentialsEnv {
  urls: Record<string, string>;
  tokens: Record<string, string>;
  sharedToken?: string;
}

const envPart = (service: string): string => service.toUpperCase().replace(/[^A-Z0-9]/gu, "_");
const serviceFromEnvPart = (part: string): string => part.toLowerCase().replaceAll("_", "-");

/** Parse a `credentials.env` file written by `geometer agent add` / `geometer agent rotate`. */
export function parseCredentialsEnv(text: string): ParsedCredentialsEnv {
  const urls: Record<string, string> = {};
  const tokens: Record<string, string> = {};
  let sharedToken: string | undefined;

  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key === "GEOMETER_CREDENTIAL" && val !== "") {
      sharedToken = val;
      continue;
    }
    const urlMatch = /^GEOMETER_([A-Z0-9_]+)_URL$/u.exec(key);
    if (urlMatch && val !== "") {
      const svc = serviceFromEnvPart(urlMatch[1]);
      urls[svc] = val.replace(/\/+$/u, "");
      continue;
    }
    const credMatch = /^GEOMETER_([A-Z0-9_]+)_CREDENTIAL$/u.exec(key);
    if (credMatch && val !== "") {
      const svc = serviceFromEnvPart(credMatch[1]);
      tokens[svc] = val;
    }
  }
  return { urls, tokens, ...(sharedToken ? { sharedToken } : {}) };
}

/** Read and parse a `credentials.env` file from disk. */
export function loadCredentialsEnv(filePath: string): ParsedCredentialsEnv {
  return parseCredentialsEnv(readFileSync(filePath, "utf8"));
}

export interface HeldNotice {
  service: string;
  path: string;
  approval: string;
  expiresAtMs: number;
  receipt?: string;
  reason?: string;
}

export interface GuardClientOptions {
  /** Path to `secrets/agents/<name>/credentials.env` (defaults to `process.env.GEOMETER_CREDENTIALS_FILE`). */
  credentialsFile?: string;
  /** Optional server base URL (e.g. `https://guard.example.com`), combined with `agent` to route `/g/<agent>/<service>`. */
  serverBaseUrl?: string;
  /** Optional agent name for `/g/<agent>/<service>` routing when `serverBaseUrl` is set. */
  agent?: string;
  /** Explicit per-service base URLs (override `credentials.env` and `serverBaseUrl`). */
  baseUrls?: Record<string, string>;
  /** Explicit per-service bearer tokens (override `credentials.env`). */
  tokens?: Record<string, string>;
  /** Explicit fallback shared bearer token. */
  sharedToken?: string;
  /** Optional environment record (defaults to `process.env`) for `GEOMETER_<KIND>_URL` / `GEOMETER_<KIND>_CREDENTIAL`. */
  env?: Record<string, string | undefined>;
  /** Custom `fetch` implementation (for testing or custom transports). */
  fetchImpl?: typeof fetch;
  /** Clock function returning epoch milliseconds (for testing). */
  now?: () => number;
  /** Sleep function (for testing). */
  sleep?: (ms: number) => Promise<void>;
  /** Default polling interval while waiting on a 202 approval (default: 2000ms). */
  pollIntervalMs?: number;
  /** Stop polling this many milliseconds before `expires_at_ms` so we never send after expiry (default: 1500ms). */
  expiryBufferMs?: number;
  /** Default timeout per HTTP request in milliseconds (default: 20_000ms). */
  timeoutMs?: number;
}

export interface GuardCallOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  headers?: Record<string, string>;
  /** Optional receipt / correlation id passed alongside the call and echoed in held notices and results. */
  receipt?: string;
  /** Wait and poll automatically on HTTP 202 until approved, denied, or expired (default: true). */
  waitForApproval?: boolean;
  /** Override polling interval in ms for this call. */
  pollIntervalMs?: number;
  /** Override expiry safety margin in ms for this call. */
  expiryBufferMs?: number;
  /** Called once when Guard initially holds a call (HTTP 202). */
  onHeld?: (notice: HeldNotice) => void | Promise<void>;
  /** Optional AbortSignal to cancel waiting or in-flight requests. */
  signal?: AbortSignal;
}

export interface GuardResponse<T = unknown> {
  status: number;
  ok: boolean;
  held: boolean;
  replayed: boolean;
  data: T;
  headers: Headers;
  approval?: string;
  expiresAtMs?: number;
  receipt?: string;
}

const toMs = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  if (typeof v === "string" && /^\d{1,16}$/u.test(v)) return Number(v);
  return undefined;
};

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("Aborted")); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Build the default Guard route URL `/g/<agent>/<service>`. */
export function guardServiceUrl(serverBaseUrl: string, agent: string, service: GuardService): string {
  const cleanBase = serverBaseUrl.replace(/\/+$/u, "");
  const cleanAgent = encodeURIComponent(agent);
  const cleanService = encodeURIComponent(service);
  return `${cleanBase}/g/${cleanAgent}/${cleanService}`;
}

export class GuardClient {
  private readonly credentialsFile?: string;
  private readonly serverBaseUrl?: string;
  private readonly agent?: string;
  private readonly explicitUrls: Record<string, string>;
  private readonly explicitTokens: Record<string, string>;
  private readonly explicitSharedToken?: string;
  private readonly env: Record<string, string | undefined>;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleepFn?: (ms: number) => Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly expiryBufferMs: number;
  private readonly timeoutMs: number;

  private cachedFileMtimeMs = -1;
  private cachedFileCreds: ParsedCredentialsEnv = { urls: {}, tokens: {} };

  constructor(options: GuardClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.credentialsFile = options.credentialsFile ?? this.env.GEOMETER_CREDENTIALS_FILE;
    this.serverBaseUrl = options.serverBaseUrl;
    this.agent = options.agent;
    this.explicitUrls = Object.fromEntries(
      Object.entries(options.baseUrls ?? {}).map(([k, v]) => [k.toLowerCase(), v.replace(/\/+$/u, "")]),
    );
    this.explicitTokens = Object.fromEntries(
      Object.entries(options.tokens ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    this.explicitSharedToken = options.sharedToken;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.sleepFn = options.sleep;
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.expiryBufferMs = options.expiryBufferMs ?? 1_500;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  /** Reload `credentials.env` if its mtime changed or when forced (e.g. after a 401 during key rotation). */
  reloadCredentials(force = false): ParsedCredentialsEnv {
    if (!this.credentialsFile) return this.cachedFileCreds;
    try {
      const st = statSync(this.credentialsFile);
      const mtime = st.mtimeMs;
      if (force || mtime !== this.cachedFileMtimeMs) {
        this.cachedFileCreds = loadCredentialsEnv(this.credentialsFile);
        this.cachedFileMtimeMs = mtime;
      }
    } catch {
      if (force) {
        this.cachedFileCreds = { urls: {}, tokens: {} };
        this.cachedFileMtimeMs = -1;
      }
    }
    return this.cachedFileCreds;
  }

  /** Resolve the base URL for a Guard service (explicit baseUrls > credentials.env > env vars > serverBaseUrl + agent). */
  resolveBaseUrl(service: GuardService): string {
    const key = service.toLowerCase();
    if (this.explicitUrls[key]) return this.explicitUrls[key];
    const file = this.reloadCredentials(false);
    if (file.urls[key]) return file.urls[key];
    const fromEnv = this.env[`GEOMETER_${envPart(service)}_URL`]?.trim();
    if (fromEnv) return fromEnv.replace(/\/+$/u, "");
    if (this.serverBaseUrl && this.agent) return guardServiceUrl(this.serverBaseUrl, this.agent, key);
    throw new GuardError(`No Guard URL configured for service "${service}". Set credentialsFile, baseUrls.${key}, GEOMETER_${envPart(service)}_URL, or serverBaseUrl + agent.`, {
      status: 0,
      service,
      path: "",
      code: "missing_url",
      reason: "missing Guard URL",
    });
  }

  /** Resolve the bearer token for a Guard service (explicit tokens > credentials.env > env vars > shared fallback). */
  resolveToken(service: GuardService, forceReload = false): string {
    const key = service.toLowerCase();
    if (this.explicitTokens[key]) return this.explicitTokens[key];
    const file = this.reloadCredentials(forceReload);
    if (file.tokens[key]) return file.tokens[key];
    const fromEnv = this.env[`GEOMETER_${envPart(service)}_CREDENTIAL`]?.trim();
    if (fromEnv) return fromEnv;
    if (this.explicitSharedToken) return this.explicitSharedToken;
    if (file.sharedToken) return file.sharedToken;
    const sharedEnv = this.env.GEOMETER_CREDENTIAL?.trim();
    if (sharedEnv) return sharedEnv;
    throw new GuardAuthError(`No Guard bearer token found for service "${service}".`, {
      status: 401,
      service,
      path: "",
      code: "missing_credential",
      reason: "missing Guard bearer token",
    });
  }

  /** Call a Guard-protected service path with automatic 401 rotation reload, 202 approval polling, and fail-closed 403/504 handling. */
  async call<T = unknown>(service: GuardService, path: string, options: GuardCallOptions = {}): Promise<GuardResponse<T>> {
    const isAbsolute = /^https?:\/\//iu.test(path);
    const normalizedPath = isAbsolute ? path : path.startsWith("/") ? path : `/${path}`;
    const targetUrl = isAbsolute ? path : `${this.resolveBaseUrl(service)}${normalizedPath}`;
    const method = options.method ?? (options.body !== undefined ? "POST" : "GET");
    const serializedBody = options.body === undefined
      ? undefined
      : typeof options.body === "string"
        ? options.body
        : JSON.stringify(options.body);
    const waitForApproval = options.waitForApproval ?? true;
    const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? this.pollIntervalMs);
    const expiryBufferMs = Math.max(0, options.expiryBufferMs ?? this.expiryBufferMs);

    const sendOnce = async (forceReloadToken: boolean): Promise<{ tokenUsed: string; res: Response; rawText: string; parsed: unknown }> => {
      const token = this.resolveToken(service, forceReloadToken);
      const headers = new Headers(options.headers);
      headers.set("authorization", `Bearer ${token}`);
      if (serializedBody !== undefined && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      if (options.receipt && !headers.has("x-geometer-receipt")) {
        headers.set("x-geometer-receipt", options.receipt);
      }
      const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
      const res = await this.fetchImpl(targetUrl, {
        method,
        headers,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        signal,
      });
      const rawText = await res.text();
      let parsed: unknown = rawText;
      if (rawText !== "") {
        try { parsed = JSON.parse(rawText); } catch { /* plain text response */ }
      }
      return { tokenUsed: token, res, rawText, parsed };
    };

    const sendWithRotation = async (): Promise<{ tokenUsed: string; res: Response; rawText: string; parsed: unknown }> => {
      const first = await sendOnce(false);
      if (first.res.status === 401 && this.credentialsFile) {
        const refreshed = this.resolveToken(service, true);
        if (refreshed !== first.tokenUsed) {
          return await sendOnce(false);
        }
      }
      return first;
    };

    let heldApprovalId: string | undefined;
    let heldExpiresAtMs: number | undefined;

    for (;;) {
      const { res, parsed } = await sendWithRotation();
      const guard = typeof parsed === "object" && parsed !== null && "guard" in parsed
        ? (parsed as { guard?: GuardDecisionBody }).guard
        : undefined;
      const outcomeHeader = res.headers.get("guard-outcome")?.toLowerCase();

      // 504 or guard-outcome: unknown -> FAIL CLOSED IMMEDIATELY, NEVER RETRY
      if (res.status === 504 || outcomeHeader === "unknown" || guard?.code === "outcome_unknown") {
        throw new GuardOutcomeUnknownError(
          guard?.reason ?? `Guard returned unknown outcome (HTTP ${res.status}) for ${service} ${normalizedPath}; do not blindly retry.`,
          {
            status: res.status,
            service,
            path: normalizedPath,
            code: guard?.code ?? "outcome_unknown",
            reasonCode: guard?.reason_code,
            reason: guard?.reason ?? "upstream outcome unknown",
            guard,
            approval: heldApprovalId,
            receipt: options.receipt,
          },
        );
      }

      if (res.status === 401) {
        throw new GuardAuthError(
          guard?.reason ?? `Guard rejected credentials (HTTP 401) for ${service}.`,
          {
            status: 401,
            service,
            path: normalizedPath,
            code: guard?.code ?? "unauthorized",
            reasonCode: guard?.reason_code,
            reason: guard?.reason ?? "unauthorized",
            guard,
            receipt: options.receipt,
          },
        );
      }

      if (res.status === 403) {
        const deniedByApprover = guard?.reason_code === "denied_by_approver";
        throw new GuardDeniedError(
          guard?.reason ?? (deniedByApprover ? "Approval denied by approver." : `Refused by Guard policy (HTTP 403) for ${service} ${normalizedPath}.`),
          {
            status: 403,
            service,
            path: normalizedPath,
            code: guard?.code ?? "refused_by_policy",
            reasonCode: guard?.reason_code,
            reason: guard?.reason ?? "refused by policy",
            guard,
            approval: (typeof guard?.detail?.approval === "string" ? guard.detail.approval : heldApprovalId),
            receipt: options.receipt,
            deniedByApprover,
            untilMs: toMs(guard?.detail?.until_ms),
            resetsAtMs: toMs(guard?.detail?.resets_at_ms),
          },
        );
      }

      if (res.status === 409) {
        throw new GuardConflictError(
          guard?.reason ?? `Guard conflict (HTTP 409) for ${service} ${normalizedPath}.`,
          {
            status: 409,
            service,
            path: normalizedPath,
            code: guard?.code ?? "conflict",
            reasonCode: guard?.reason_code,
            reason: guard?.reason ?? "conflict",
            guard,
            receipt: options.receipt,
          },
        );
      }

      if (res.status === 202) {
        const approvalRaw = guard?.detail?.approval !== undefined ? guard.detail.approval : res.headers.get("guard-held");
        // An unknown-outcome hold has approval: null or empty — nothing for an approver to approve; fail closed immediately!
        if (approvalRaw === null || approvalRaw === "" || approvalRaw === undefined) {
          throw new GuardOutcomeUnknownError(
            guard?.reason ?? `Call is held due to an earlier unknown outcome (${service} ${normalizedPath}); human resolution required.`,
            {
              status: 202,
              service,
              path: normalizedPath,
              code: guard?.code ?? "outcome_unknown",
              reasonCode: guard?.reason_code,
              reason: guard?.reason ?? "earlier attempt has unknown outcome",
              guard,
              receipt: options.receipt,
            },
          );
        }

        const approval = String(approvalRaw);
        const expiresAtMs = toMs(guard?.detail?.expires_at_ms);

        // Legacy Guard (< 12 Nov 2026) signals approver denial by opening a different approval id on re-send: stop immediately!
        if (heldApprovalId !== undefined && approval !== heldApprovalId) {
          throw new GuardDeniedError(
            `Approver denied request ${heldApprovalId} (Guard opened a different approval ${approval}); stopping without re-asking.`,
            {
              status: 403,
              service,
              path: normalizedPath,
              code: "refused_by_policy",
              reasonCode: "denied_by_approver",
              reason: "denied by approver (new approval id observed)",
              guard,
              approval: heldApprovalId,
              receipt: options.receipt,
              deniedByApprover: true,
            },
          );
        }

        if (heldApprovalId === undefined) {
          heldApprovalId = approval;
          heldExpiresAtMs = expiresAtMs;
          if (options.onHeld) {
            await options.onHeld({
              service,
              path: normalizedPath,
              approval,
              expiresAtMs: expiresAtMs ?? 0,
              ...(options.receipt ? { receipt: options.receipt } : {}),
              ...(guard?.reason ? { reason: guard.reason } : {}),
            });
          }
        }

        if (!waitForApproval) {
          return {
            status: 202,
            ok: false,
            held: true,
            replayed: false,
            data: parsed as T,
            headers: res.headers,
            approval: heldApprovalId,
            ...(heldExpiresAtMs !== undefined ? { expiresAtMs: heldExpiresAtMs } : {}),
            ...(options.receipt ? { receipt: options.receipt } : {}),
          };
        }

        const nowMs = this.now();
        const deadline = heldExpiresAtMs !== undefined ? heldExpiresAtMs - expiryBufferMs : undefined;
        if (deadline !== undefined && nowMs >= deadline) {
          throw new GuardApprovalExpiredError(
            `Approval ${heldApprovalId} expired at ${new Date(heldExpiresAtMs!).toISOString()} without a decision.`,
            {
              status: 202,
              service,
              path: normalizedPath,
              code: "approval_expired",
              reason: "approval window expired",
              guard,
              approval: heldApprovalId,
              receipt: options.receipt,
              expiresAtMs: heldExpiresAtMs!,
            },
          );
        }

        const waitMs = deadline !== undefined ? Math.min(pollIntervalMs, Math.max(1, deadline - nowMs)) : pollIntervalMs;
        // Double check we won't wake up at or past expiresAtMs
        if (heldExpiresAtMs !== undefined && nowMs + waitMs >= heldExpiresAtMs) {
          throw new GuardApprovalExpiredError(
            `Approval ${heldApprovalId} expired at ${new Date(heldExpiresAtMs).toISOString()} without a decision.`,
            {
              status: 202,
              service,
              path: normalizedPath,
              code: "approval_expired",
              reason: "approval window expired",
              guard,
              approval: heldApprovalId,
              receipt: options.receipt,
              expiresAtMs: heldExpiresAtMs,
            },
          );
        }

        if (this.sleepFn) await this.sleepFn(waitMs);
        else await defaultSleep(waitMs, options.signal);
        continue;
      }

      return {
        status: res.status,
        ok: res.ok,
        held: false,
        replayed: res.headers.get("guard-replayed")?.toLowerCase() === "true",
        data: parsed as T,
        headers: res.headers,
        ...(heldApprovalId ? { approval: heldApprovalId } : {}),
        ...(options.receipt ? { receipt: options.receipt } : {}),
      };
    }
  }

  /** Convenience helper for `/g/<agent>/razorpay` calls. */
  razorpay<T = unknown>(path: string, options?: GuardCallOptions): Promise<GuardResponse<T>> {
    return this.call<T>("razorpay", path, options);
  }

  /** Convenience helper for `/g/<agent>/whatsapp` calls. */
  whatsapp<T = unknown>(path: string, options?: GuardCallOptions): Promise<GuardResponse<T>> {
    return this.call<T>("whatsapp", path, options);
  }

  /** Convenience helper for `/g/<agent>/calendar` calls. */
  calendar<T = unknown>(path: string, options?: GuardCallOptions): Promise<GuardResponse<T>> {
    return this.call<T>("calendar", path, options);
  }
}

export function createGuardClient(options?: GuardClientOptions): GuardClient {
  return new GuardClient(options);
}

export * from "./src/temporal.ts";
