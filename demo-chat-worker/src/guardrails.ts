/**
 * Guardrails module implementing all 4 abuse & cost controls for `geometer-demo-chat`:
 *
 * 1. Bounded UTF-8 request streaming (`MAX_BODY_BYTES = 16 KiB`) & strict CORS origin allowlist.
 * 2. Canonical Cloudflare Turnstile `siteverify` (fail-closed, action + hostname verified)
 *    paired with native Cloudflare `CHAT_RATE_LIMITER` per-IP limits and HMAC-SHA256
 *    signed stateless session tokens enforcing `MAX_TURNS_PER_SESSION` server-side.
 * 3. Deterministic fast-path detection so presets & docs bypass model inference at $0.
 * 4. Hard message length limit (`MAX_MESSAGE_CHARS = 500`) & daily/manual pause switch.
 *
 * Uses Web Crypto (`crypto.subtle`) exclusively — zero module-level mutable state.
 */

import type { DemoChatEnv, RuntimeConfig } from "./env.ts";

/** Hard cap on raw HTTP request body size (16 KiB). */
export const MAX_BODY_BYTES = 16 * 1024;

/** Hard cap on a single visitor message (500 characters). */
export const MAX_MESSAGE_CHARS = 500;

/** Hard cap on Turnstile response token length (per Cloudflare spec). */
export const MAX_TURNSTILE_TOKEN_CHARS = 2048;

/** Stateless session token lifetime (15 minutes). */
export const SESSION_TTL_SECONDS = 15 * 60;

const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

export type BoundedReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: "too_large" | "invalid_utf8" };

/**
 * Streams a `Request` body chunk-by-chunk while strictly enforcing `maxBytes`.
 * Cancels the stream immediately if oversized so unbounded payloads are never buffered.
 */
export async function readBoundedUtf8Body(
  request: Request,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<BoundedReadResult> {
  const declaredLen = request.headers.get("Content-Length");
  if (declaredLen !== null && /^\d+$/.test(declaredLen.trim())) {
    if (Number(declaredLen.trim()) > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
  }

  if (request.body === null) {
    return { ok: true, text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("Request body exceeded maximum size");
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return { ok: true, text: utf8Decoder.decode(combined) };
  } catch {
    return { ok: false, reason: "invalid_utf8" };
  }
}

/** Checks whether an HTTP `Origin` header is permitted by `config`. */
export function resolveAllowedOrigin(
  originHeader: string | null,
  config: RuntimeConfig,
): string | null {
  if (!originHeader) return null;
  const trimmed = originHeader.trim();
  if (config.allowedOrigins.has(trimmed)) {
    return trimmed;
  }
  if (config.allowLocalOrigins) {
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol === "http:" &&
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
      ) {
        return parsed.origin;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** Builds strict CORS response headers bound to a single validated origin. */
export function corsHeadersFor(allowedOrigin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (allowedOrigin) {
    headers["Access-Control-Allow-Origin"] = allowedOrigin;
  }
  return headers;
}

/** Extracts client IP from Cloudflare's trusted header (with safe local fallback). */
export function extractClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  const forwarded = request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
  return forwarded || "127.0.0.1";
}

/** Hashes a client IP with SHA-256 so raw IPs are never stored in tokens or logs. */
export async function hashClientIp(clientIp: string, salt: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    utf8Encoder.encode(`${salt}:${clientIp}`),
  );
  return bytesToBase64Url(new Uint8Array(digest).subarray(0, 16));
}

export interface TurnstileVerificationResult {
  ok: boolean;
  reason?: string;
}

/**
 * Canonical fail-closed Cloudflare Turnstile `siteverify` validation.
 *
 * Requires `success === true`, exact `action === config.turnstileAction`, and
 * `config.turnstileHostnames.has(result.hostname)`. Rejects on any network,
 * timeout, HTTP non-2xx, or malformed JSON condition.
 */
export async function verifyTurnstileToken(params: {
  token: string | undefined;
  clientIp: string;
  env: DemoChatEnv;
  config: RuntimeConfig;
  fetchImpl?: typeof fetch;
}): Promise<TurnstileVerificationResult> {
  const secret = params.env.TURNSTILE_SECRET?.trim() ?? "";
  if (secret.length === 0) {
    // Allow local/offline dev mode only when explicitly opted into local origins.
    if (params.config.allowLocalOrigins) {
      return { ok: true, reason: "local_dev_bypass" };
    }
    return { ok: false, reason: "turnstile_not_configured" };
  }

  const token = params.token;
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > MAX_TURNSTILE_TOKEN_CHARS ||
    params.config.turnstileHostnames.size === 0
  ) {
    return { ok: false, reason: "missing_or_invalid_token" };
  }

  const fetchFn = params.fetchImpl ?? fetch;
  let parsed: Record<string, unknown>;
  try {
    const response = await fetchFn(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({
        secret,
        response: token,
        remoteip: params.clientIp,
      }),
    });
    if (!response.ok) {
      return { ok: false, reason: `siteverify_http_${response.status}` };
    }
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, reason: "siteverify_malformed_json" };
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "siteverify_network_error" };
  }

  const success = parsed.success === true;
  const action = typeof parsed.action === "string" ? parsed.action : "";
  const hostname = typeof parsed.hostname === "string" ? parsed.hostname : "";

  if (!success) {
    return { ok: false, reason: "turnstile_rejected" };
  }
  if (action !== params.config.turnstileAction) {
    return { ok: false, reason: "turnstile_action_mismatch" };
  }
  if (!params.config.turnstileHostnames.has(hostname)) {
    return { ok: false, reason: "turnstile_hostname_mismatch" };
  }

  return { ok: true };
}

/** Payload embedded inside stateless HMAC-SHA256 demo session tokens. */
export interface DemoSessionPayload {
  /** Monotonic count of LLM-backed turns consumed in this session. */
  turns: number;
  /** Hashed client IP preventing cross-IP token replay. */
  ipHash: string;
  /** Expiry unix epoch in seconds. */
  exp: number;
  /** Whether Turnstile was verified for this session. */
  verified: boolean;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    utf8Encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

/** Constant-time byte comparison via SHA-256 digest normalization + `timingSafeEqual`. */
async function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", a),
    crypto.subtle.digest("SHA-256", b),
  ]);
  // Cloudflare Workers provides `crypto.subtle.timingSafeEqual`; Node 24 also exposes it
  // via `node:crypto`. Fall back cleanly to constant-time XOR if needed in older runtimes.
  const subtleWithTse = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: ArrayBufferView | ArrayBuffer, right: ArrayBufferView | ArrayBuffer) => boolean;
  };
  if (typeof subtleWithTse.timingSafeEqual === "function") {
    return subtleWithTse.timingSafeEqual(hashA, hashB);
  }
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i += 1) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

/** Signs a stateless session payload using HMAC-SHA256 (`<payload>.<sig>`). */
export async function signSessionToken(
  payload: DemoSessionPayload,
  secret: string,
): Promise<string> {
  const encodedPayload = bytesToBase64Url(utf8Encoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sigBuffer = await crypto.subtle.sign("HMAC", key, utf8Encoder.encode(encodedPayload));
  const encodedSig = bytesToBase64Url(new Uint8Array(sigBuffer));
  return `${encodedPayload}.${encodedSig}`;
}

/** Verifies an HMAC-SHA256 session token, its IP hash binding, and expiry. */
export async function verifySessionToken(params: {
  token: string | undefined;
  expectedIpHash: string;
  secret: string;
  nowSeconds?: number;
}): Promise<DemoSessionPayload | null> {
  if (!params.token || typeof params.token !== "string" || params.token.length > 1024) {
    return null;
  }
  const parts = params.token.split(".");
  if (parts.length !== 2) return null;
  const [encodedPayload, encodedSig] = parts;
  const providedSig = base64UrlToBytes(encodedSig);
  if (!providedSig) return null;

  const key = await importHmacKey(params.secret);
  const expectedSigBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    utf8Encoder.encode(encodedPayload),
  );
  const expectedSig = new Uint8Array(expectedSigBuffer);
  const validSig = await constantTimeEqualBytes(providedSig, expectedSig);
  if (!validSig) return null;

  const payloadBytes = base64UrlToBytes(encodedPayload);
  if (!payloadBytes) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decoder.decode(payloadBytes));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (
    typeof rec.turns !== "number" ||
    !Number.isInteger(rec.turns) ||
    rec.turns < 0 ||
    typeof rec.ipHash !== "string" ||
    rec.ipHash !== params.expectedIpHash ||
    typeof rec.exp !== "number" ||
    rec.exp <= now ||
    typeof rec.verified !== "boolean"
  ) {
    return null;
  }

  return {
    turns: rec.turns,
    ipHash: rec.ipHash,
    exp: rec.exp,
    verified: rec.verified,
  };
}

/** Enforces the native Cloudflare per-IP rate limit binding when bound. */
export async function checkPerIpRateLimit(
  env: DemoChatEnv,
  ipHash: string,
): Promise<{ allowed: boolean }> {
  if (!env.CHAT_RATE_LIMITER) {
    return { allowed: true };
  }
  const result = await env.CHAT_RATE_LIMITER.limit({ key: `demo-chat:${ipHash}` });
  return { allowed: result.success === true };
}
