// Loopback-only Approvals Inbox Web UI + Two-Way Signed Slack/Teams Approval Bridge + Unresolved Intents UI
// for Guard's /admin/reviews, /admin/notify, and /admin/intents.
//
// Security invariants preserved:
//   - Strictly loopback-only listener (127.0.0.1 / ::1 / localhost); refuses any non-loopback host.
//   - Zero-JS, zero-CDN, strict-CSP plain HTML with per-server CSRF protection.
//   - Named approvers authenticate with their OWN approver token (issued via POST /admin/approvers),
//     NEVER with Guard's admin credential (refuses immediately if an admin token is supplied to approve/deny).
//   - Unresolved OUTCOME_UNKNOWN intents (/intents) strictly use the operator's admin credential,
//     kept completely separate from approver credentials, and display a strong verification warning.
//   - Shows the exact call digest (SHA-256 of canonical call fields) and parameters in plain language,
//     and verifies expectedDigest before forwarding approve/deny to Guard.
//   - Two-way Slack/Teams webhooks verify HMAC signatures in constant time, enforce explicit user allowlists
//     (rejecting unknown users with 403), and forward freshly signed (at_ms + cryptographic nonce) POST /admin/notify payloads.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { parseArgs } from "node:util";

export interface GuardReviewVote {
  approver: string;
  decision?: string;
  approve?: boolean;
  role?: string;
  at_ms?: string | number;
}

export interface GuardReviewItem {
  id: string;
  tool: string;
  operation: string;
  agent: string;
  rule?: string;
  state?: string;
  arguments?: unknown;
  requested_at_ms?: string | number;
  expires_at_ms?: string | number;
  you_may_decide?: boolean;
  approvals_needed?: number;
  approvals_given?: number;
  votes?: GuardReviewVote[];
  requested_by?: string[] | string;
  may_still_decide?: string[];
}

export interface PlainReviewVote {
  approver: string;
  decision: string;
  role?: string;
  atIso?: string;
}

export interface PlainReviewSummary {
  id: string;
  tool: string;
  operation: string;
  agent: string;
  rule: string;
  params: { key: string; value: string }[];
  digest: string;
  requestedAtIso?: string;
  expiresAtMs?: number;
  expiresAtIso?: string;
  plainLine: string;
  approvalsNeeded?: number;
  approvalsGiven?: number;
  votes?: PlainReviewVote[];
  requestedBy?: string[];
  mayStillDecide?: string[];
}

export interface GuardIntentItem {
  intent: string;
  state: string;
  operation?: string;
  tool?: string;
  detail?: string;
  idempotency_key?: string;
  attempts?: number;
  first_dispatch_ms?: string | number;
  [k: string]: unknown;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_WEBHOOK_SKEW_SEC = 300; // 5 minutes

/** Refuse any listen host that is not strictly loopback. */
export function assertLoopbackHost(host: string): string {
  const clean = host.trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(clean)) {
    throw new Error(`Approvals Inbox is loopback-only and refuses to bind "${host}". Use 127.0.0.1 or ::1.`);
  }
  return clean === "localhost" ? "127.0.0.1" : clean.replace(/^\[|\]$/gu, "");
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeTimingEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/** Recursively canonicalize JSON values with sorted object keys for deterministic digesting. */
function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${canonicalJson(val)}`).join(",")}}`;
}

/** Decode Guard's typed argument format (e.g. ["map", { amount: ["int", "20000"], charge_id: ["str", "ch_A"] }]) or plain JSON objects into readable key/value rows. */
export function extractReviewParams(args: unknown): { key: string; value: string }[] {
  let map: Record<string, unknown> | undefined;
  if (Array.isArray(args) && args[0] === "map" && typeof args[1] === "object" && args[1] !== null && !Array.isArray(args[1])) {
    map = args[1] as Record<string, unknown>;
  } else if (typeof args === "object" && args !== null && !Array.isArray(args)) {
    map = args as Record<string, unknown>;
  }
  if (!map) return [];
  const decodeVal = (v: unknown): string => {
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === "string") {
      if (v[0] === "str" || v[0] === "int" || v[0] === "dec" || v[0] === "bool") return String(v[1]);
      return JSON.stringify(v[1]);
    }
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
    return JSON.stringify(v);
  };
  return Object.entries(map)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, val]) => ({ key, value: decodeVal(val) }));
}

/** Compute the exact SHA-256 call digest over tool, operation, agent, and arguments. */
export function callDigestOf(review: GuardReviewItem): string {
  const payload = canonicalJson({
    id: review.id,
    tool: review.tool,
    operation: review.operation,
    agent: review.agent,
    arguments: review.arguments ?? null,
  });
  return `sha256:${createHash("sha256").update(payload).digest("hex")}`;
}

const toMs = (v: string | number | undefined): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d{1,16}$/u.test(v)) return Number(v);
  return undefined;
};

function normalizeStringList(v: string[] | string | undefined): string[] | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "string") {
    const items = v.split(",").map((s) => s.trim()).filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  if (Array.isArray(v)) {
    const items = v.map((s) => String(s).trim()).filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

/** Summarize a Guard review item in plain language with exact digest, parameters, and B37 multi-approver fields. */
export function summarizeReview(review: GuardReviewItem): PlainReviewSummary {
  const params = extractReviewParams(review.arguments);
  const digest = callDigestOf(review);
  const reqMs = toMs(review.requested_at_ms);
  const expMs = toMs(review.expires_at_ms);
  const paramsText = params.length > 0 ? params.map((p) => `${p.key}=${p.value}`).join(", ") : "(no parameters)";
  const plainLine = `Agent "${review.agent}" wants to run ${review.operation} on ${review.tool} (${paramsText}).`;

  const votes: PlainReviewVote[] | undefined = Array.isArray(review.votes)
    ? review.votes.map((v) => {
        const atMs = toMs(v.at_ms);
        const decision = v.decision ?? (typeof v.approve === "boolean" ? (v.approve ? "approve" : "deny") : "unknown");
        return {
          approver: String(v.approver),
          decision,
          ...(v.role ? { role: String(v.role) } : {}),
          ...(atMs !== undefined ? { atIso: new Date(atMs).toISOString() } : {}),
        };
      })
    : undefined;

  const requestedBy = normalizeStringList(review.requested_by);
  const mayStillDecide = normalizeStringList(review.may_still_decide);

  return {
    id: review.id,
    tool: review.tool,
    operation: review.operation,
    agent: review.agent,
    rule: review.rule ?? "call_bound_approval",
    params,
    digest,
    ...(reqMs !== undefined ? { requestedAtIso: new Date(reqMs).toISOString() } : {}),
    ...(expMs !== undefined ? { expiresAtMs: expMs, expiresAtIso: new Date(expMs).toISOString() } : {}),
    plainLine,
    ...(typeof review.approvals_needed === "number" ? { approvalsNeeded: review.approvals_needed } : {}),
    ...(typeof review.approvals_given === "number" ? { approvalsGiven: review.approvals_given } : {}),
    ...(votes && votes.length > 0 ? { votes } : {}),
    ...(requestedBy ? { requestedBy } : {}),
    ...(mayStillDecide ? { mayStillDecide } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Signed Slack & Microsoft Teams outbound + two-way interactive webhook helpers
// ---------------------------------------------------------------------------------------------------------------------------------------------

/** Compute HMAC-SHA256 signature (`v0=<hex>`) over `v0:${timestampSec}:${body}` for webhook authenticity. */
export function signWebhookPayload(secret: string, timestampSec: number, body: string): { signature: string; timestamp: string } {
  if (!secret || secret.length < 8) throw new Error("Webhook signing secret must be at least 8 characters.");
  const ts = String(Math.floor(timestampSec));
  const mac = createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex");
  return { signature: `v0=${mac}`, timestamp: ts };
}

/** Constant-time verification of a webhook signature produced by `signWebhookPayload`. */
export function verifyWebhookSignature(secret: string, timestamp: string, body: string, signature: string): boolean {
  if (!/^\d{1,12}$/u.test(timestamp) || !signature.startsWith("v0=")) return false;
  const expected = signWebhookPayload(secret, Number(timestamp), body).signature;
  return safeTimingEqual(expected, signature);
}

/** Verify an incoming Slack request signature (`X-Slack-Signature: v0=...` + `X-Slack-Request-Timestamp` within 5 minutes). */
export function verifySlackRequestSignature(
  signingSecret: string,
  timestamp: string | undefined,
  rawBody: string,
  signature: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
  maxSkewSec = MAX_WEBHOOK_SKEW_SEC,
): boolean {
  if (!signingSecret || !timestamp || !signature) return false;
  if (!/^\d{1,12}$/u.test(timestamp) || !signature.startsWith("v0=")) return false;
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > maxSkewSec) return false;
  const expected = `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`;
  return safeTimingEqual(expected, signature);
}

/**
 * Verify an incoming Microsoft Teams webhook signature.
 * Supports:
 *   1. Standard Teams Outgoing Webhook `Authorization: HMAC <base64>` (HMAC-SHA256 over raw body).
 *   2. Geometer signed webhook headers `X-Geometer-Signature: v0=<hex>` + `X-Geometer-Timestamp` (within 5 minutes).
 */
export function verifyTeamsRequestSignature(
  hmacSecret: string,
  rawBody: string,
  headers: { authorization?: string; geometerSignature?: string; geometerTimestamp?: string },
  nowSec = Math.floor(Date.now() / 1000),
  maxSkewSec = MAX_WEBHOOK_SKEW_SEC,
): boolean {
  if (!hmacSecret) return false;
  if (headers.authorization && /^HMAC\s+/iu.test(headers.authorization)) {
    const provided = headers.authorization.replace(/^HMAC\s+/iu, "").trim();
    if (!provided) return false;
    // Teams secrets are often base64-encoded, or raw UTF-8 in custom bridges; check both safely in constant time.
    const keyUtf8 = Buffer.from(hmacSecret, "utf8");
    const expectedUtf8 = createHmac("sha256", keyUtf8).update(rawBody, "utf8").digest("base64");
    if (safeTimingEqual(expectedUtf8, provided)) return true;
    const keyB64 = Buffer.from(hmacSecret, "base64");
    if (keyB64.length > 0 && keyB64.toString("base64") === hmacSecret.trim()) {
      const expectedB64 = createHmac("sha256", keyB64).update(rawBody, "utf8").digest("base64");
      if (safeTimingEqual(expectedB64, provided)) return true;
    }
    return false;
  }
  if (headers.geometerSignature && headers.geometerTimestamp) {
    if (!/^\d{1,12}$/u.test(headers.geometerTimestamp)) return false;
    const tsNum = Number(headers.geometerTimestamp);
    if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > maxSkewSec) return false;
    return verifyWebhookSignature(hmacSecret, headers.geometerTimestamp, rawBody, headers.geometerSignature);
  }
  return false;
}

/** Build a Slack Block Kit webhook payload for a held Guard call (never includes secrets or tokens). */
export function buildSlackApprovalMessage(review: GuardReviewItem, inboxUrl: string): Record<string, unknown> {
  const s = summarizeReview(review);
  const b37Lines: string[] = [];
  if (s.approvalsNeeded !== undefined) {
    b37Lines.push(`*Approvals:* ${s.approvalsGiven ?? 0} / ${s.approvalsNeeded}`);
  }
  if (s.requestedBy && s.requestedBy.length > 0) {
    b37Lines.push(`*Requested by (excluded from voting):* ${s.requestedBy.join(", ")}`);
  }
  if (s.mayStillDecide && s.mayStillDecide.length > 0) {
    b37Lines.push(`*May still decide:* ${s.mayStillDecide.join(", ")}`);
  }
  const metaText = [
    s.plainLine,
    `*Approval ID:* \`${s.id}\``,
    `*Exact call digest:* \`${s.digest}\``,
    ...(s.expiresAtIso ? [`*Expires:* ${s.expiresAtIso}`] : []),
    ...b37Lines,
  ].join("\n");

  return {
    text: `Geometer Guard approval needed: ${s.plainLine}`,
    blocks: [
      { type: "header", text: { type: "plain_text", text: `Approval needed: ${s.operation}` } },
      { type: "section", text: { type: "mrkdwn", text: metaText } },
      {
        type: "section",
        fields: s.params.slice(0, 10).map((p) => ({ type: "mrkdwn", text: `*${p.key}:*\n\`${p.value}\`` })),
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: "geometer_approve",
            style: "primary",
            text: { type: "plain_text", text: "Approve exact call" },
            value: JSON.stringify({ approval_id: s.id, decision: "approve", digest: s.digest }),
          },
          {
            type: "button",
            action_id: "geometer_deny",
            style: "danger",
            text: { type: "plain_text", text: "Deny call" },
            value: JSON.stringify({ approval_id: s.id, decision: "deny", digest: s.digest }),
          },
        ],
      },
      { type: "context", elements: [{ type: "mrkdwn", text: `Open your local Approvals Inbox to approve or deny with your named approver token: ${inboxUrl}` }] },
    ],
  };
}

/** Build a Microsoft Teams Adaptive Card webhook payload for a held Guard call (never includes secrets or tokens). */
export function buildTeamsApprovalMessage(review: GuardReviewItem, inboxUrl: string): Record<string, unknown> {
  const s = summarizeReview(review);
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          type: "AdaptiveCard",
          version: "1.4",
          body: [
            { type: "TextBlock", weight: "Bolder", size: "Medium", text: `Geometer Guard approval needed: ${s.operation}` },
            { type: "TextBlock", wrap: true, text: s.plainLine },
            {
              type: "FactSet",
              facts: [
                { title: "Approval ID", value: s.id },
                { title: "Call digest", value: s.digest },
                ...(s.expiresAtIso ? [{ title: "Expires", value: s.expiresAtIso }] : []),
                ...(s.approvalsNeeded !== undefined ? [{ title: "Approvals", value: `${s.approvalsGiven ?? 0} / ${s.approvalsNeeded}` }] : []),
                ...(s.requestedBy ? [{ title: "Requested by", value: s.requestedBy.join(", ") }] : []),
                ...(s.mayStillDecide ? [{ title: "May still decide", value: s.mayStillDecide.join(", ") }] : []),
                ...s.params.map((p) => ({ title: p.key, value: p.value })),
              ],
            },
          ],
          actions: [
            { type: "Action.Submit", title: "Approve exact call", data: { approval_id: s.id, decision: "approve", digest: s.digest } },
            { type: "Action.Submit", title: "Deny call", data: { approval_id: s.id, decision: "deny", digest: s.digest } },
            { type: "Action.OpenUrl", title: "Review in Approvals Inbox", url: inboxUrl },
          ],
        },
      },
    ],
  };
}

/** Send a signed Slack or Teams webhook notification for a held Guard call. */
export async function sendSignedApprovalWebhook(o: {
  url: string;
  format: "slack" | "teams";
  secret: string;
  review: GuardReviewItem;
  inboxUrl: string;
  nowSec?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; status: number; signature: string; timestamp: string }> {
  const payload = o.format === "teams"
    ? buildTeamsApprovalMessage(o.review, o.inboxUrl)
    : buildSlackApprovalMessage(o.review, o.inboxUrl);
  const body = JSON.stringify(payload);
  const { signature, timestamp } = signWebhookPayload(o.secret, o.nowSec ?? Math.floor(Date.now() / 1000), body);
  const res = await (o.fetchImpl ?? fetch)(o.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-geometer-timestamp": timestamp,
      "x-geometer-signature": signature,
    },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  return { ok: res.ok, status: res.status, signature, timestamp };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Guard POST /admin/notify signing & Two-Way Slack / Teams Interactive Webhook Handlers
// ---------------------------------------------------------------------------------------------------------------------------------------------

export interface GuardNotifyPayload {
  approval: string;
  decision: "approve" | "deny";
  approver: string;
  at_ms: string;
  nonce: string;
}

export interface ApproverBridgeEntry {
  /** Guard approver id declared in guard.toml `[[approvers]]`. */
  approverId: string;
  /** Shared secret from guard.toml `[notify_secrets]` for this approver. */
  notifySecret: string;
}

export interface WebhookBridgeConfig {
  /** Guard admin API base URL (e.g. `http://127.0.0.1:8082`). */
  guardAdminUrl: string;
  /** Explicit allowlist mapping verified Slack/Teams user IDs to Guard approver IDs and notify secrets. */
  userMap: Record<string, ApproverBridgeEntry>;
  /** Slack App Signing Secret used to verify `X-Slack-Signature` + `X-Slack-Request-Timestamp`. */
  slackSigningSecret?: string;
  /** Teams HMAC secret used to verify `Authorization: HMAC ...` or `X-Geometer-Signature`. */
  teamsHmacSecret?: string;
  /** Clock override for testing (returns epoch ms). */
  nowMs?: () => number;
  /** Cryptographic nonce generator override for testing. */
  nonceFn?: () => string;
  /** Maximum accepted timestamp skew in seconds (default: 300). */
  maxTimestampSkewSec?: number;
  fetchImpl?: typeof fetch;
}

export interface WebhookActionResult {
  status: number;
  ok: boolean;
  body: Record<string, unknown>;
  forwarded?: {
    approval_id: string;
    decision: "approve" | "deny";
    approver: string;
    at_ms: string;
    nonce: string;
    signature: string;
  };
}

/**
 * Sign a Guard `POST /admin/notify` body using Guard's exact wire contract:
 * `X-Geo-Signature: <hex HMAC-SHA256 of raw request body keyed by notifySecret>`.
 */
export function signGuardNotifyPayload(secret: string, payload: GuardNotifyPayload): { raw: string; signature: string } {
  if (!secret) throw new Error("Guard notify secret must not be empty.");
  const raw = JSON.stringify(payload);
  const signature = createHmac("sha256", secret).update(raw, "utf8").digest("hex");
  return { raw, signature };
}

/** Forward a freshly signed approval/denial to Guard's `POST /admin/notify` with fresh `at_ms` and cryptographic `nonce`. */
export async function forwardSignedGuardNotify(o: {
  guardAdminUrl: string;
  approvalId: string;
  decision: "approve" | "deny";
  approver: ApproverBridgeEntry;
  nowMs?: () => number;
  nonceFn?: () => string;
  fetchImpl?: typeof fetch;
}): Promise<WebhookActionResult> {
  const at_ms = String((o.nowMs ?? Date.now)());
  const nonce = (o.nonceFn ?? (() => randomBytes(16).toString("hex")))();
  const payload: GuardNotifyPayload = {
    approval: o.approvalId,
    decision: o.decision,
    approver: o.approver.approverId,
    at_ms,
    nonce,
  };
  const { raw, signature } = signGuardNotifyPayload(o.approver.notifySecret, payload);
  const base = o.guardAdminUrl.replace(/\/+$/u, "");
  const res = await (o.fetchImpl ?? fetch)(`${base}/admin/notify`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-geo-signature": signature,
    },
    body: raw,
    signal: AbortSignal.timeout(8_000),
  });
  const guardBody = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return {
    status: res.status,
    ok: res.ok,
    body: guardBody,
    forwarded: {
      approval_id: o.approvalId,
      decision: o.decision,
      approver: o.approver.approverId,
      at_ms,
      nonce,
      signature,
    },
  };
}

function headerLookup(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

function parseDecision(v: unknown): "approve" | "deny" | undefined {
  if (v === "approve" || v === "deny") return v;
  return undefined;
}

const APPROVAL_ID_RE = /^[A-Za-z0-9_.:-]{3,128}$/u;

/**
 * Two-way Slack interactive action handler.
 * Verifies Slack's `X-Slack-Signature` + `X-Slack-Request-Timestamp` (<= 5 min),
 * enforces the explicit `userMap` allowlist (rejecting unknown Slack users with 403),
 * and forwards a freshly signed `POST /admin/notify` request to Guard.
 */
export async function handleSlackAction(
  req: { headers: Record<string, string | string[] | undefined>; rawBody: string },
  config: WebhookBridgeConfig,
): Promise<WebhookActionResult> {
  const nowSec = Math.floor((config.nowMs ?? Date.now)() / 1000);
  const sig = headerLookup(req.headers, "x-slack-signature");
  const ts = headerLookup(req.headers, "x-slack-request-timestamp");
  if (!config.slackSigningSecret || !verifySlackRequestSignature(config.slackSigningSecret, ts, req.rawBody, sig, nowSec, config.maxTimestampSkewSec ?? MAX_WEBHOOK_SKEW_SEC)) {
    return { status: 401, ok: false, body: { error: "invalid or expired Slack signature" } };
  }

  let payload: Record<string, any>;
  const contentType = (headerLookup(req.headers, "content-type") ?? "").toLowerCase();
  try {
    if (contentType.includes("application/json") || req.rawBody.trimStart().startsWith("{")) {
      payload = JSON.parse(req.rawBody) as Record<string, any>;
    } else {
      const params = new URLSearchParams(req.rawBody);
      const rawPayload = params.get("payload");
      if (!rawPayload) return { status: 400, ok: false, body: { error: "missing Slack interactive payload" } };
      payload = JSON.parse(rawPayload) as Record<string, any>;
    }
  } catch {
    return { status: 400, ok: false, body: { error: "malformed Slack payload JSON" } };
  }

  const slackUserId = typeof payload.user?.id === "string" ? payload.user.id.trim() : "";
  if (!slackUserId || !Object.hasOwn(config.userMap, slackUserId)) {
    return { status: 403, ok: false, body: { error: `Slack user "${slackUserId || "unknown"}" is not in the approver allowlist` } };
  }

  const firstAction = Array.isArray(payload.actions) ? payload.actions[0] : undefined;
  let approvalId = "";
  let decision: "approve" | "deny" | undefined;

  if (firstAction && typeof firstAction.value === "string") {
    try {
      const parsedVal = JSON.parse(firstAction.value) as Record<string, unknown>;
      if (typeof parsedVal.approval_id === "string") approvalId = parsedVal.approval_id.trim();
      else if (typeof parsedVal.approvalId === "string") approvalId = parsedVal.approvalId.trim();
      decision = parseDecision(parsedVal.decision);
    } catch {
      approvalId = firstAction.value.trim();
    }
  }
  if (!decision && firstAction && typeof firstAction.action_id === "string") {
    if (firstAction.action_id.includes("approve")) decision = "approve";
    else if (firstAction.action_id.includes("deny")) decision = "deny";
  }
  if (!approvalId && typeof payload.approval_id === "string") approvalId = payload.approval_id.trim();
  if (!decision) decision = parseDecision(payload.decision);

  if (!APPROVAL_ID_RE.test(approvalId) || !decision) {
    return { status: 400, ok: false, body: { error: "missing or invalid approval_id or decision" } };
  }

  return await forwardSignedGuardNotify({
    guardAdminUrl: config.guardAdminUrl,
    approvalId,
    decision,
    approver: config.userMap[slackUserId],
    nowMs: config.nowMs,
    nonceFn: config.nonceFn,
    fetchImpl: config.fetchImpl,
  });
}

/**
 * Two-way Microsoft Teams interactive action handler.
 * Verifies Teams `Authorization: HMAC ...` or `X-Geometer-Signature` + `X-Geometer-Timestamp`,
 * enforces the explicit `userMap` allowlist (rejecting unknown Teams users with 403),
 * and forwards a freshly signed `POST /admin/notify` request to Guard.
 */
export async function handleTeamsAction(
  req: { headers: Record<string, string | string[] | undefined>; rawBody: string },
  config: WebhookBridgeConfig,
): Promise<WebhookActionResult> {
  const nowSec = Math.floor((config.nowMs ?? Date.now)() / 1000);
  const auth = headerLookup(req.headers, "authorization");
  const geoSig = headerLookup(req.headers, "x-geometer-signature");
  const geoTs = headerLookup(req.headers, "x-geometer-timestamp");
  if (!config.teamsHmacSecret || !verifyTeamsRequestSignature(config.teamsHmacSecret, req.rawBody, { authorization: auth, geometerSignature: geoSig, geometerTimestamp: geoTs }, nowSec, config.maxTimestampSkewSec ?? MAX_WEBHOOK_SKEW_SEC)) {
    return { status: 401, ok: false, body: { error: "invalid or expired Teams HMAC signature" } };
  }

  let payload: Record<string, any>;
  try {
    payload = JSON.parse(req.rawBody) as Record<string, any>;
  } catch {
    return { status: 400, ok: false, body: { error: "malformed Teams JSON body" } };
  }

  const teamsUserId = String(
    payload.from?.aadObjectId ?? payload.from?.id ?? payload.user?.id ?? "",
  ).trim();
  if (!teamsUserId || !Object.hasOwn(config.userMap, teamsUserId)) {
    return { status: 403, ok: false, body: { error: `Teams user "${teamsUserId || "unknown"}" is not in the approver allowlist` } };
  }

  const data = (typeof payload.value === "object" && payload.value !== null ? payload.value : payload) as Record<string, unknown>;
  const approvalId = String(data.approval_id ?? data.approvalId ?? payload.approval_id ?? "").trim();
  const decision = parseDecision(data.decision ?? payload.decision);

  if (!APPROVAL_ID_RE.test(approvalId) || !decision) {
    return { status: 400, ok: false, body: { error: "missing or invalid approval_id or decision" } };
  }

  return await forwardSignedGuardNotify({
    guardAdminUrl: config.guardAdminUrl,
    approvalId,
    decision,
    approver: config.userMap[teamsUserId],
    nowMs: config.nowMs,
    nonceFn: config.nonceFn,
    fetchImpl: config.fetchImpl,
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Unresolved OUTCOME_UNKNOWN Intents API helpers (strictly admin credential only)
// ---------------------------------------------------------------------------------------------------------------------------------------------

const INTENT_ID_RE = /^[A-Za-z0-9_.:-]{6,160}$/u;

/** Fetch uncertain intents from Guard's `GET /admin/intents` using an admin credential. */
export async function fetchUncertainIntents(o: {
  guardAdminUrl: string;
  adminToken: string;
  fetchImpl?: typeof fetch;
}): Promise<GuardIntentItem[]> {
  if (!o.adminToken) throw new Error("Guard admin token is required to list /admin/intents.");
  const base = o.guardAdminUrl.replace(/\/+$/u, "");
  const res = await (o.fetchImpl ?? fetch)(`${base}/admin/intents`, {
    method: "GET",
    headers: { authorization: `Bearer ${o.adminToken}` },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`Guard /admin/intents returned HTTP ${res.status}.`);
  const body = (await res.json()) as { intents?: GuardIntentItem[] } | GuardIntentItem[];
  const list = Array.isArray(body) ? body : (body.intents ?? []);
  return list.filter((item) => item.state === "outcome_unknown");
}

/** Resolve an uncertain intent via Guard's `POST /admin/intents/resolve` using an admin credential. */
export async function resolveUncertainIntent(o: {
  guardAdminUrl: string;
  adminToken: string;
  intent: string;
  resolution: "happened" | "did_not_happen";
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  if (!o.adminToken) throw new Error("Guard admin token is required to resolve an intent.");
  if (!INTENT_ID_RE.test(o.intent)) throw new Error("Invalid intent id.");
  const base = o.guardAdminUrl.replace(/\/+$/u, "");
  const res = await (o.fetchImpl ?? fetch)(`${base}/admin/intents/resolve`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${o.adminToken}`,
    },
    body: JSON.stringify({ intent: o.intent, resolution: o.resolution }),
    signal: AbortSignal.timeout(8_000),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, body };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Loopback-only Approvals Inbox HTTP Server (Zero-JS, strict CSP, named approver token only)
// ---------------------------------------------------------------------------------------------------------------------------------------------

export interface ApprovalsInboxOptions {
  /** Base URL of Guard's admin API (e.g. `http://127.0.0.1:9090`). */
  guardAdminUrl: string;
  /** Optional read-only approver token used to fetch GET /admin/reviews when no token is typed in the session. Never used to approve/deny! */
  readToken?: string;
  /** Optional known admin token so the inbox can actively reject any attempt to paste Guard's admin credential into the approver box. */
  forbiddenAdminToken?: string;
  /** Optional admin credential strictly for reading `GET /admin/intents` on `/intents`. Never used for `/decide`! */
  intentsAdminReadToken?: string;
  /** Optional two-way Slack/Teams interactive webhook bridge configuration (`/webhooks/slack`, `/webhooks/teams`). */
  webhookBridge?: Omit<WebhookBridgeConfig, "guardAdminUrl" | "fetchImpl">;
  /** Loopback listen host (default: `127.0.0.1`). Any non-loopback host is refused. */
  host?: string;
  /** Listen port (default: `8787`, or `0` for ephemeral in tests). */
  port?: number;
  fetchImpl?: typeof fetch;
}

export interface RunningInbox {
  host: string;
  port: number;
  url: string;
  csrfToken: string;
  close(): Promise<void>;
}

const CSS = `body{font-family:system-ui,-apple-system,sans-serif;max-width:820px;margin:24px auto;padding:0 16px;color:#111;background:#fafafa}
nav{display:flex;gap:16px;margin:12px 0 18px;padding-bottom:10px;border-bottom:1px solid #ddd}
nav a{color:#0f4c81;text-decoration:none;font-weight:600}
.card{background:#fff;border:1px solid #ddd;border-radius:10px;padding:16px;margin:16px 0}
.digest{font-family:ui-monospace,monospace;font-size:12px;word-break:break-all;background:#f2f4f7;padding:6px 8px;border-radius:6px}
.b37{background:#f0f6ff;border:1px solid #bfdbfe;padding:10px 12px;border-radius:8px;margin:10px 0;font-size:14px}
.warn{background:#fffaeb;border:2px solid #f79009;color:#7a2e0e;padding:12px 14px;border-radius:8px;margin:12px 0;font-weight:600}
table{width:100%;border-collapse:collapse;margin:10px 0}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #eee}
.notice{background:#ecfdf3;border:1px solid #a6f4c5;padding:12px;border-radius:8px;margin:12px 0}
.err{background:#fef3f2;border:1px solid #fecdca;padding:12px;border-radius:8px;margin:12px 0}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:10px}
input[type=password],input[type=text]{padding:8px;border:1px solid #bbb;border-radius:6px;min-width:260px}
button{padding:8px 14px;border-radius:6px;border:1px solid #999;background:#fff;cursor:pointer;font-weight:600}
button.approve{background:#0f6b45;color:#fff;border-color:#0f6b45}
button.deny{background:#b42318;color:#fff;border-color:#b42318}`;

function renderB37Block(r: PlainReviewSummary): string {
  const hasMulti = r.approvalsNeeded !== undefined || (r.votes && r.votes.length > 0) || (r.requestedBy && r.requestedBy.length > 0) || (r.mayStillDecide && r.mayStillDecide.length > 0);
  if (!hasMulti) return "";
  const lines: string[] = [];
  if (r.approvalsNeeded !== undefined) {
    lines.push(`<div><b>Multi-approver progress:</b> ${escapeHtml(String(r.approvalsGiven ?? 0))} / ${escapeHtml(String(r.approvalsNeeded))}</div>`);
  }
  if (r.requestedBy && r.requestedBy.length > 0) {
    lines.push(`<div><b>Requested by (excluded from voting):</b> ${escapeHtml(r.requestedBy.join(", "))}</div>`);
  }
  if (r.mayStillDecide && r.mayStillDecide.length > 0) {
    lines.push(`<div><b>May still decide:</b> ${escapeHtml(r.mayStillDecide.join(", "))}</div>`);
  }
  if (r.votes && r.votes.length > 0) {
    const items = r.votes
      .map((v) => `<li><b>${escapeHtml(v.approver)}</b>: ${escapeHtml(v.decision)}${v.role ? ` (${escapeHtml(v.role)})` : ""}${v.atIso ? ` at ${escapeHtml(v.atIso)}` : ""}</li>`)
      .join("");
    lines.push(`<div><b>Recorded votes:</b><ul>${items}</ul></div>`);
  }
  return `<div class="b37">${lines.join("")}</div>`;
}

/** Render the zero-JS HTML Approvals Inbox page (including B37 multi-approver progress, votes, requested_by, and may_still_decide). */
export function renderInboxHtml(o: {
  nonce: string;
  csrf: string;
  reviews: PlainReviewSummary[];
  notice?: string;
  error?: string;
  guardUrl: string;
}): string {
  const cards = o.reviews.length === 0
    ? `<p>No pending approvals waiting in Guard.</p>`
    : o.reviews.map((r) => `
<div class="card">
  <h2>${escapeHtml(r.operation)} <small>(${escapeHtml(r.tool)} · agent ${escapeHtml(r.agent)})</small></h2>
  <p>${escapeHtml(r.plainLine)}</p>
  ${renderB37Block(r)}
  <p class="digest"><b>Approval ID:</b> ${escapeHtml(r.id)}<br><b>Exact call digest:</b> ${escapeHtml(r.digest)}${r.expiresAtIso ? `<br><b>Expires:</b> ${escapeHtml(r.expiresAtIso)}` : ""}</p>
  ${r.params.length > 0 ? `<table><thead><tr><th>Field</th><th>Value</th></tr></thead><tbody>${r.params.map((p) => `<tr><td>${escapeHtml(p.key)}</td><td><code>${escapeHtml(p.value)}</code></td></tr>`).join("")}</tbody></table>` : ""}
  <form method="post" action="/decide" autocomplete="off">
    <input type="hidden" name="_csrf" value="${escapeHtml(o.csrf)}">
    <input type="hidden" name="approvalId" value="${escapeHtml(r.id)}">
    <input type="hidden" name="expectedDigest" value="${escapeHtml(r.digest)}">
    <div class="row">
      <label>Your named approver token: <input type="password" name="approverToken" autocomplete="off" required placeholder="Paste your personal approver token"></label>
    </div>
    <div class="row">
      <button class="approve" type="submit" name="action" value="approve">Approve exact call</button>
      <button class="deny" type="submit" name="action" value="deny">Deny call</button>
    </div>
  </form>
</div>`).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Geometer Guard Approvals Inbox</title>
<style nonce="${escapeHtml(o.nonce)}">${CSS}</style>
</head>
<body>
<h1>Geometer Guard Approvals Inbox</h1>
<nav><a href="/">Pending Approvals</a><a href="/intents">Uncertain Intents (OUTCOME_UNKNOWN)</a></nav>
<p>Connected to <code>${escapeHtml(o.guardUrl)}</code> (loopback-only). Named approver credentials only — Guard admin credentials are never accepted to approve or deny.</p>
${o.notice ? `<div class="notice" role="status">${escapeHtml(o.notice)}</div>` : ""}
${o.error ? `<div class="err" role="alert">${escapeHtml(o.error)}</div>` : ""}
<p><a href="/">Refresh pending approvals</a></p>
${cards}
</body>
</html>`;
}

/** Render the zero-JS HTML Unresolved OUTCOME_UNKNOWN Intents view (strictly admin credential only). */
export function renderIntentsHtml(o: {
  nonce: string;
  csrf: string;
  intents: GuardIntentItem[];
  notice?: string;
  error?: string;
  guardUrl: string;
}): string {
  const cards = o.intents.length === 0
    ? `<p>No unresolved <code>outcome_unknown</code> intents in Guard.</p>`
    : o.intents.map((item) => {
        const firstMs = toMs(item.first_dispatch_ms);
        const firstIso = firstMs !== undefined ? new Date(firstMs).toISOString() : undefined;
        return `
<div class="card">
  <h2>${escapeHtml(item.operation ?? "uncertain call")} <small>(${escapeHtml(item.state)})</small></h2>
  <p class="digest"><b>Intent ID:</b> ${escapeHtml(item.intent)}${item.idempotency_key ? `<br><b>Idempotency key:</b> ${escapeHtml(item.idempotency_key)}` : ""}${item.attempts !== undefined ? `<br><b>Attempts:</b> ${escapeHtml(String(item.attempts))}` : ""}${firstIso ? `<br><b>First dispatch:</b> ${escapeHtml(firstIso)}` : ""}${item.detail ? `<br><b>Detail:</b> ${escapeHtml(item.detail)}` : ""}</p>
  <form method="post" action="/intents/resolve" autocomplete="off">
    <input type="hidden" name="_csrf" value="${escapeHtml(o.csrf)}">
    <input type="hidden" name="intent" value="${escapeHtml(item.intent)}">
    <div class="row">
      <label>Guard admin token (separate from approver tokens): <input type="password" name="adminToken" autocomplete="off" required placeholder="Paste Guard admin token"></label>
    </div>
    <div class="row">
      <label><input type="checkbox" name="confirmVerified" value="yes"> I have verified at the upstream API whether this side effect occurred (required for did_not_happen).</label>
    </div>
    <div class="row">
      <button class="approve" type="submit" name="resolution" value="happened">Mark happened (reconciled)</button>
      <button class="deny" type="submit" name="resolution" value="did_not_happen">Mark did_not_happen (allow retry)</button>
    </div>
  </form>
</div>`;
      }).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Geometer Guard — Unresolved Intents</title>
<style nonce="${escapeHtml(o.nonce)}">${CSS}</style>
</head>
<body>
<h1>Unresolved OUTCOME_UNKNOWN Intents</h1>
<nav><a href="/">Pending Approvals</a><a href="/intents">Uncertain Intents (OUTCOME_UNKNOWN)</a></nav>
<p>Connected to <code>${escapeHtml(o.guardUrl)}</code> (loopback-only). Resolving uncertain intents requires Guard's <b>admin credential</b> (kept strictly separate from named approver tokens).</p>
<div class="warn" role="alert">WARNING: Only choose did_not_happen after verifying at the upstream API that the side effect did not occur. Marking an already-executed payment or refund as did_not_happen allows it to be executed a second time.</div>
${o.notice ? `<div class="notice" role="status">${escapeHtml(o.notice)}</div>` : ""}
${o.error ? `<div class="err" role="alert">${escapeHtml(o.error)}</div>` : ""}
<p><a href="/intents">Refresh uncertain intents</a></p>
${cards}
</body>
</html>`;
}

async function readRawBody(req: IncomingMessage, maxBytes = 65_536): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += buf.length;
    if (total > maxBytes) throw new Error("Request body too large.");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readForm(req: IncomingMessage): Promise<Record<string, string>> {
  const raw = await readRawBody(req, 32_768);
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(raw)) out[k] = v;
  return out;
}

/** Start the loopback-only Approvals Inbox web server. */
export async function startApprovalsInbox(options: ApprovalsInboxOptions): Promise<RunningInbox> {
  const host = assertLoopbackHost(options.host ?? "127.0.0.1");
  const guardBase = options.guardAdminUrl.replace(/\/+$/u, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const csrfToken = randomBytes(24).toString("hex");

  const fetchReviews = async (token?: string): Promise<GuardReviewItem[]> => {
    const auth = token ?? options.readToken;
    const res = await fetchImpl(`${guardBase}/admin/reviews`, {
      method: "GET",
      headers: auth ? { authorization: `Bearer ${auth}` } : {},
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`Guard /admin/reviews returned HTTP ${res.status}.`);
    const body = (await res.json()) as { reviews?: GuardReviewItem[]; items?: GuardReviewItem[] } | GuardReviewItem[];
    if (Array.isArray(body)) return body;
    return body.reviews ?? body.items ?? [];
  };

  const loadIntents = async (token?: string): Promise<GuardIntentItem[]> => {
    const auth = token ?? options.intentsAdminReadToken;
    if (!auth) throw new Error("No admin token configured for reading /admin/intents (set intentsAdminReadToken or submit one).");
    return await fetchUncertainIntents({ guardAdminUrl: guardBase, adminToken: auth, fetchImpl });
  };

  const sendHtml = (res: ServerResponse, status: number, nonce: string, html: string) => {
    res.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    });
    res.end(html);
  };

  const sendPage = (res: ServerResponse, status: number, reviews: PlainReviewSummary[], notice?: string, error?: string) => {
    const nonce = randomBytes(16).toString("hex");
    sendHtml(res, status, nonce, renderInboxHtml({ nonce, csrf: csrfToken, reviews, notice, error, guardUrl: guardBase }));
  };

  const sendIntentsPage = (res: ServerResponse, status: number, intents: GuardIntentItem[], notice?: string, error?: string) => {
    const nonce = randomBytes(16).toString("hex");
    sendHtml(res, status, nonce, renderIntentsHtml({ nonce, csrf: csrfToken, intents, notice, error, guardUrl: guardBase }));
  };

  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${host}`);
      if (req.method === "GET" && url.pathname === "/healthz") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("ok\n");
        return;
      }
      if (req.method === "GET" && url.pathname === "/") {
        try {
          const reviews = (await fetchReviews()).map(summarizeReview);
          sendPage(res, 200, reviews);
        } catch (e) {
          sendPage(res, 502, [], undefined, `Could not load pending reviews from Guard: ${(e as Error).message}`);
        }
        return;
      }
      if (req.method === "POST" && url.pathname === "/decide") {
        const form = await readForm(req);
        if (form._csrf !== csrfToken) {
          sendPage(res, 403, [], undefined, "Invalid CSRF token. Reload the page and try again.");
          return;
        }
        const approvalId = (form.approvalId ?? "").trim();
        const action = form.action === "approve" ? "approve" : form.action === "deny" ? "deny" : "";
        const expectedDigest = (form.expectedDigest ?? "").trim();
        const approverToken = (form.approverToken ?? "").trim();
        if (!/^[A-Za-z0-9_.:-]{3,128}$/u.test(approvalId) || !action || !approverToken) {
          sendPage(res, 400, [], undefined, "Missing approval id, action, or named approver token.");
          return;
        }
        if (
          (options.forbiddenAdminToken && approverToken === options.forbiddenAdminToken) ||
          (options.intentsAdminReadToken && approverToken === options.intentsAdminReadToken)
        ) {
          const reviews = await fetchReviews().then((r) => r.map(summarizeReview)).catch(() => []);
          sendPage(res, 403, reviews, undefined, "Refused: Guard admin credentials can never approve or deny held calls. Use your own named approver token.");
          return;
        }

        // Re-fetch pending reviews and verify the exact call digest matches what the approver inspected!
        let currentReviews: GuardReviewItem[] = [];
        try {
          currentReviews = await fetchReviews(approverToken);
        } catch {
          currentReviews = await fetchReviews().catch(() => []);
        }
        const matched = currentReviews.find((x) => x.id === approvalId);
        if (matched && expectedDigest && callDigestOf(matched) !== expectedDigest) {
          sendPage(res, 409, currentReviews.map(summarizeReview), undefined, "Refused: the call digest changed since you loaded the page. Review again before deciding.");
          return;
        }

        const guardRes = await fetchImpl(`${guardBase}/admin/approvals/${encodeURIComponent(approvalId)}/${action}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${approverToken}`,
          },
          body: JSON.stringify({}),
          signal: AbortSignal.timeout(8_000),
        });
        const guardJson = (await guardRes.json().catch(() => ({}))) as { state?: string; approver?: string; error?: string };
        const after = await fetchReviews().then((r) => r.map(summarizeReview)).catch(() => []);
        if (!guardRes.ok) {
          sendPage(res, guardRes.status, after, undefined, `Guard refused ${action} (HTTP ${guardRes.status}): ${guardJson.error ?? "check that you used a valid named approver token"}.`);
          return;
        }
        const who = guardJson.approver ? ` by ${guardJson.approver}` : "";
        sendPage(res, 200, after, `Recorded ${guardJson.state ?? `${action}d`} for ${approvalId}${who}.`);
        return;
      }

      if (req.method === "GET" && url.pathname === "/intents") {
        try {
          const intents = await loadIntents();
          sendIntentsPage(res, 200, intents);
        } catch (e) {
          sendIntentsPage(res, 502, [], undefined, `Could not load uncertain intents from Guard: ${(e as Error).message}`);
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/intents/resolve") {
        const form = await readForm(req);
        if (form._csrf !== csrfToken) {
          sendIntentsPage(res, 403, [], undefined, "Invalid CSRF token. Reload the page and try again.");
          return;
        }
        const intent = (form.intent ?? "").trim();
        const resolution = form.resolution === "happened" ? "happened" : form.resolution === "did_not_happen" ? "did_not_happen" : "";
        const adminToken = (form.adminToken ?? "").trim();
        const confirmVerified = form.confirmVerified === "yes";

        if (!INTENT_ID_RE.test(intent) || !resolution || !adminToken) {
          const current = await loadIntents().catch(() => []);
          sendIntentsPage(res, 400, current, undefined, "Missing intent id, resolution, or Guard admin token.");
          return;
        }
        if (options.readToken && adminToken === options.readToken) {
          const current = await loadIntents().catch(() => []);
          sendIntentsPage(res, 403, current, undefined, "Refused: approver tokens cannot resolve uncertain intents. Use Guard's admin token.");
          return;
        }
        if (resolution === "did_not_happen" && !confirmVerified) {
          const current = await loadIntents(adminToken).catch(() => []);
          sendIntentsPage(res, 400, current, undefined, "Refused: Only choose did_not_happen after verifying at the upstream API (check the confirmation box).");
          return;
        }

        const resolved = await resolveUncertainIntent({
          guardAdminUrl: guardBase,
          adminToken,
          intent,
          resolution,
          fetchImpl,
        });
        const after = await loadIntents(adminToken).catch(() => []);
        if (!resolved.ok) {
          sendIntentsPage(res, resolved.status, after, undefined, `Guard refused intent resolution (HTTP ${resolved.status}): ${String(resolved.body.error ?? "check admin credential")}.`);
          return;
        }
        sendIntentsPage(res, 200, after, `Resolved intent ${intent} as ${resolution} (state: ${String(resolved.body.state ?? "updated")}).`);
        return;
      }

      if (req.method === "POST" && (url.pathname === "/webhooks/slack" || url.pathname === "/webhooks/teams")) {
        if (!options.webhookBridge) {
          res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "webhook bridge not configured" }));
          return;
        }
        const rawBody = await readRawBody(req);
        const bridgeCfg: WebhookBridgeConfig = {
          ...options.webhookBridge,
          guardAdminUrl: guardBase,
          fetchImpl,
        };
        const result = url.pathname === "/webhooks/slack"
          ? await handleSlackAction({ headers: req.headers, rawBody }, bridgeCfg)
          : await handleTeamsAction({ headers: req.headers, rawBody }, bridgeCfg);
        res.writeHead(result.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(result.body));
        return;
      }

      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found\n");
    } catch (e) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end(`Error: ${(e as Error).message}\n`);
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.port ?? 8787, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : (options.port ?? 8787);
  const url = `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}`;
  return {
    host,
    port: actualPort,
    url,
    csrfToken,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "guard-url": { type: "string" },
      listen: { type: "string" },
      "read-token-env": { type: "string" },
      "intents-admin-token-env": { type: "string" },
    },
  });
  const guardUrl = values["guard-url"] ?? process.env.GUARD_ADMIN_URL ?? "http://127.0.0.1:9090";
  const listen = values.listen ?? "127.0.0.1:8787";
  const idx = listen.lastIndexOf(":");
  const host = idx > 0 ? listen.slice(0, idx) : "127.0.0.1";
  const port = idx > 0 ? Number(listen.slice(idx + 1)) : 8787;
  const readToken = values["read-token-env"] ? process.env[values["read-token-env"]] : process.env.GUARD_READ_TOKEN;
  const intentsAdminReadToken = values["intents-admin-token-env"]
    ? process.env[values["intents-admin-token-env"]]
    : process.env.GUARD_INTENTS_ADMIN_TOKEN;
  const inbox = await startApprovalsInbox({
    guardAdminUrl: guardUrl,
    host,
    port,
    ...(readToken ? { readToken } : {}),
    ...(intentsAdminReadToken ? { intentsAdminReadToken } : {}),
  });
  console.log(`Geometer Guard Approvals Inbox listening on ${inbox.url} (loopback-only) -> ${guardUrl}`);
}
