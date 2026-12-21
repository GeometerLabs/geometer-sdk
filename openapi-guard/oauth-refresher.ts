// Generic OAuth2 Client-Credentials Token Refresher Sidecar for Geometer Guard.
//
// Zero external dependencies (Node 24+ built-ins only).
// Fetches a short-lived access token using OAuth2 `grant_type=client_credentials`,
// atomically writes the full upstream header value (mode 0600) to `secretOutFile`
// (for example `/run/secrets/api_authorization`), and immediately asks Guard to
// reload `upstream_headers` via `POST /admin/reload`.
//
// Token values, client secrets, and Guard admin tokens are never logged or included
// in thrown error messages.
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

export type OAuthAuthMethod = "basic" | "body";

export interface FetchOAuthTokenOptions {
  /** OAuth2 token endpoint URL (e.g. `https://auth.example.com/oauth/token`). */
  tokenUrl: string;
  /** OAuth2 client_id. */
  clientId: string;
  /** Path to a file containing the OAuth2 client_secret (trimmed). */
  clientSecretFile: string;
  /** Optional space-delimited OAuth2 scopes. */
  scope?: string;
  /** Optional target audience (used by Auth0, Okta, etc.). */
  audience?: string;
  /** Client authentication method: `"basic"` (Authorization: Basic, default) or `"body"` (form fields). */
  authMethod?: OAuthAuthMethod;
  /** Per-request HTTP timeout in ms (default: 15_000). */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface OAuthTokenResult {
  accessToken: string;
  tokenType: string;
  expiresInSec: number;
  scope?: string;
}

export interface ReloadGuardOptions {
  /** Base URL of Guard's admin API (e.g. `http://127.0.0.1:8082`). */
  guardAdminUrl: string;
  /** Path to a file containing Guard's admin bearer token (trimmed). */
  guardAdminTokenFile: string;
  /** Per-request HTTP timeout in ms (default: 10_000). */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface OAuthRefresherOptions extends FetchOAuthTokenOptions, ReloadGuardOptions {
  /** Output path for the upstream header file Guard reads (e.g. `/run/secrets/api_authorization`). */
  secretOutFile: string;
  /** Prefix placed before the access token (default: `"Bearer"`). Set `""` to write the raw token. */
  headerPrefix?: string;
  /** Optional random source in `[0, 1)` for deterministic jitter tests. */
  randomFn?: () => number;
  /** Optional logger for non-secret lifecycle messages. */
  log?: (line: string) => void;
  /** Optional error logger (receives sanitized messages only). */
  logError?: (line: string) => void;
  /** Base backoff in ms when a scheduled refresh fails (default: 15_000). */
  retryBaseMs?: number;
  /** Max backoff in ms when a scheduled refresh fails (default: 300_000). */
  retryMaxMs?: number;
  /** Optional timer scheduler override for testing. */
  scheduleFn?: (fn: () => void, delayMs: number) => unknown;
  /** Optional timer cancellation override for testing. */
  clearFn?: (handle: unknown) => void;
  /** Optional AbortSignal to stop the refresher loop. */
  signal?: AbortSignal;
}

export interface RefreshRunResult {
  expiresInSec: number;
  tokenType: string;
  nextRefreshMs: number;
  writtenPath: string;
  reload: Record<string, unknown>;
}

export interface RunningOAuthRefresher {
  stop(): void;
  refreshNow(): Promise<RefreshRunResult>;
}

/** Scrub any known secret values and bearer/token patterns from error strings before logging or throwing. */
export function sanitizeSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) {
      out = out.replaceAll(s, "[REDACTED]");
    }
  }
  // Also redact any JSON access_token / client_secret values that might appear in echoed error payloads
  out = out.replace(/"(access_token|refresh_token|client_secret|id_token)"\s*:\s*"[^"]*"/giu, '"$1":"[REDACTED]"');
  out = out.replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "$1 [REDACTED]");
  return out;
}

function readSecretFile(filePath: string, label: string): string {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8").trim();
  } catch (err) {
    throw new Error(`Could not read ${label} from ${filePath}: ${(err as Error).message}`);
  }
  if (!raw) throw new Error(`${label} file ${filePath} is empty.`);
  return raw;
}

/**
 * Compute the delay before the next token refresh:
 * `max(30s, expires_in * 0.75)` with bounded subtractive jitter (up to 5%, capped at 15s, never below 30s).
 */
export function computeRefreshDelayMs(expiresInSec: number, randomFn: () => number = Math.random): number {
  const safeExpires = Number.isFinite(expiresInSec) && expiresInSec > 0 ? expiresInSec : 300;
  const baseMs = Math.max(30_000, Math.floor(safeExpires * 0.75 * 1000));
  const maxJitterMs = Math.min(15_000, Math.floor(baseMs * 0.05));
  const r = Math.min(1, Math.max(0, randomFn()));
  const jitterMs = Math.floor(r * maxJitterMs);
  return Math.max(30_000, baseMs - jitterMs);
}

/** Request an OAuth2 access token using `grant_type=client_credentials`. */
export async function fetchOAuthToken(options: FetchOAuthTokenOptions): Promise<OAuthTokenResult> {
  const clientSecret = readSecretFile(options.clientSecretFile, "OAuth client secret");
  const authMethod: OAuthAuthMethod = options.authMethod ?? "basic";
  const fetchImpl = options.fetchImpl ?? fetch;

  const form = new URLSearchParams();
  form.set("grant_type", "client_credentials");
  if (options.scope) form.set("scope", options.scope);
  if (options.audience) form.set("audience", options.audience);

  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };

  let basicEncoded = "";
  if (authMethod === "basic") {
    basicEncoded = Buffer.from(
      `${encodeURIComponent(options.clientId)}:${encodeURIComponent(clientSecret)}`,
      "utf8",
    ).toString("base64");
    headers.authorization = `Basic ${basicEncoded}`;
  } else {
    form.set("client_id", options.clientId);
    form.set("client_secret", clientSecret);
  }

  let res: Response;
  try {
    res = await fetchImpl(options.tokenUrl, {
      method: "POST",
      headers,
      body: form.toString(),
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });
  } catch (err) {
    throw new Error(
      `OAuth token request to ${options.tokenUrl} failed: ${sanitizeSecrets((err as Error).message, [clientSecret, basicEncoded])}`,
    );
  }

  const rawBody = await res.text();
  if (!res.ok) {
    const safeSnippet = sanitizeSecrets(rawBody.slice(0, 240), [clientSecret, basicEncoded]);
    throw new Error(`OAuth token endpoint returned HTTP ${res.status}: ${safeSnippet}`);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    throw new Error("OAuth token endpoint returned non-JSON response.");
  }

  const accessToken = typeof parsed.access_token === "string" ? parsed.access_token.trim() : "";
  if (!accessToken) {
    throw new Error("OAuth token response missing non-empty access_token.");
  }
  const expiresRaw = parsed.expires_in;
  const expiresInSec = typeof expiresRaw === "number"
    ? expiresRaw
    : typeof expiresRaw === "string" && /^\d+(?:\.\d+)?$/u.test(expiresRaw)
      ? Number(expiresRaw)
      : 3600;
  if (!Number.isFinite(expiresInSec) || expiresInSec <= 0) {
    throw new Error("OAuth token response contained an invalid expires_in value.");
  }

  const tokenType = typeof parsed.token_type === "string" && parsed.token_type.trim() !== ""
    ? parsed.token_type.trim()
    : "Bearer";

  return {
    accessToken,
    tokenType,
    expiresInSec,
    ...(typeof parsed.scope === "string" ? { scope: parsed.scope } : {}),
  };
}

/**
 * Write a secret value atomically to `filePath` via a sibling temp file + `rename` with mode `0600`.
 * Guard never reads a half-written token file.
 */
export function writeSecretAtomic(filePath: string, value: string): string {
  const target = resolve(filePath);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  const tmp = `${target}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmp, `${value}\n`, { mode: 0o600, encoding: "utf8" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
    return target;
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw new Error(`Failed to atomically write secret to ${target}: ${(err as Error).message}`);
  }
}

/** Ask Guard's admin API (`POST /admin/reload`) to reload `upstream_headers` from disk. */
export async function reloadGuard(options: ReloadGuardOptions): Promise<Record<string, unknown>> {
  const adminToken = readSecretFile(options.guardAdminTokenFile, "Guard admin token");
  const base = options.guardAdminUrl.replace(/\/+$/u, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  let res: Response;
  try {
    res = await fetchImpl(`${base}/admin/reload`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
  } catch (err) {
    throw new Error(`Guard /admin/reload failed: ${sanitizeSecrets((err as Error).message, [adminToken])}`);
  }

  const rawBody = await res.text();
  if (!res.ok) {
    const safeSnippet = sanitizeSecrets(rawBody.slice(0, 240), [adminToken]);
    throw new Error(`Guard /admin/reload returned HTTP ${res.status}: ${safeSnippet}`);
  }

  try {
    return (rawBody ? JSON.parse(rawBody) : {}) as Record<string, unknown>;
  } catch {
    return { message: "reloaded" };
  }
}

/**
 * Perform one complete refresh cycle:
 *   1. Fetch OAuth2 client-credentials token.
 *   2. Atomically write `<headerPrefix> <access_token>` (mode `0600`) to `secretOutFile`.
 *   3. Call `POST /admin/reload` on Guard.
 *   4. Return scheduling metadata (never exposing raw token bytes).
 */
export async function runRefresherOnce(options: OAuthRefresherOptions): Promise<RefreshRunResult> {
  const token = await fetchOAuthToken(options);
  const prefix = options.headerPrefix === undefined ? "Bearer" : options.headerPrefix;
  const headerValue = prefix ? `${prefix} ${token.accessToken}` : token.accessToken;

  let writtenPath: string;
  try {
    writtenPath = writeSecretAtomic(options.secretOutFile, headerValue);
  } catch (err) {
    throw new Error(sanitizeSecrets((err as Error).message, [token.accessToken, headerValue]));
  }

  let reload: Record<string, unknown>;
  try {
    reload = await reloadGuard(options);
  } catch (err) {
    throw new Error(sanitizeSecrets((err as Error).message, [token.accessToken, headerValue]));
  }

  const nextRefreshMs = computeRefreshDelayMs(token.expiresInSec, options.randomFn);
  options.log?.(
    `Refreshed OAuth token (${token.tokenType}, expires_in=${token.expiresInSec}s), updated ${writtenPath}, reloaded Guard; next refresh in ${Math.round(nextRefreshMs / 1000)}s.`,
  );

  return {
    expiresInSec: token.expiresInSec,
    tokenType: token.tokenType,
    nextRefreshMs,
    writtenPath,
    reload,
  };
}

/**
 * Start the continuous OAuth2 token refresher loop.
 * Performs an initial refresh immediately and schedules subsequent refreshes at
 * `max(30s, expires_in * 0.75)` with bounded jitter.
 */
export async function startOAuthRefresher(options: OAuthRefresherOptions): Promise<RunningOAuthRefresher> {
  const scheduleFn = options.scheduleFn ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearFn = options.clearFn ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const retryBaseMs = Math.max(1_000, options.retryBaseMs ?? 15_000);
  const retryMaxMs = Math.max(retryBaseMs, options.retryMaxMs ?? 300_000);

  let stopped = false;
  let timer: unknown | undefined;
  let consecutiveFailures = 0;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) {
      clearFn(timer);
      timer = undefined;
    }
  };

  if (options.signal) {
    if (options.signal.aborted) stop();
    else options.signal.addEventListener("abort", stop, { once: true });
  }

  const scheduleNext = (delayMs: number) => {
    if (stopped) return;
    if (timer !== undefined) clearFn(timer);
    timer = scheduleFn(() => {
      timer = undefined;
      void tick();
    }, delayMs);
  };

  const refreshNow = async (): Promise<RefreshRunResult> => {
    const result = await runRefresherOnce(options);
    consecutiveFailures = 0;
    scheduleNext(result.nextRefreshMs);
    return result;
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      await refreshNow();
    } catch (err) {
      consecutiveFailures++;
      const backoff = Math.min(retryMaxMs, retryBaseMs * 2 ** (consecutiveFailures - 1));
      options.logError?.(`OAuth refresh failed (attempt ${consecutiveFailures}): ${(err as Error).message}; retrying in ${Math.round(backoff / 1000)}s.`);
      scheduleNext(backoff);
    }
  };

  if (!stopped) {
    await refreshNow();
  }

  return { stop, refreshNow };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "token-url": { type: "string" },
      "client-id": { type: "string" },
      "client-secret-file": { type: "string" },
      "secret-out": { type: "string" },
      "guard-admin-url": { type: "string" },
      "guard-admin-token-file": { type: "string" },
      scope: { type: "string" },
      audience: { type: "string" },
      "header-prefix": { type: "string" },
      "auth-method": { type: "string" },
      once: { type: "boolean" },
    },
  });

  const tokenUrl = values["token-url"] ?? process.env.OAUTH_TOKEN_URL;
  const clientId = values["client-id"] ?? process.env.OAUTH_CLIENT_ID;
  const clientSecretFile = values["client-secret-file"] ?? process.env.OAUTH_CLIENT_SECRET_FILE;
  const secretOutFile = values["secret-out"] ?? process.env.SECRET_OUT_FILE;
  const guardAdminUrl = values["guard-admin-url"] ?? process.env.GUARD_ADMIN_URL ?? "http://127.0.0.1:8082";
  const guardAdminTokenFile = values["guard-admin-token-file"] ?? process.env.GUARD_ADMIN_TOKEN_FILE;
  const scope = values.scope ?? process.env.OAUTH_SCOPE;
  const audience = values.audience ?? process.env.OAUTH_AUDIENCE;
  const headerPrefix = values["header-prefix"] ?? process.env.OAUTH_HEADER_PREFIX ?? "Bearer";
  const authMethodRaw = values["auth-method"] ?? process.env.OAUTH_AUTH_METHOD ?? "basic";

  if (!tokenUrl || !clientId || !clientSecretFile || !secretOutFile || !guardAdminTokenFile) {
    console.error(
      "Usage: node companies/oauth-refresher.ts --token-url <url> --client-id <id> --client-secret-file <path> " +
        "--secret-out <path> --guard-admin-url <url> --guard-admin-token-file <path> " +
        "[--scope <scope>] [--audience <aud>] [--header-prefix Bearer] [--auth-method basic|body] [--once]",
    );
    process.exit(2);
  }
  if (authMethodRaw !== "basic" && authMethodRaw !== "body") {
    console.error(`Invalid --auth-method "${authMethodRaw}". Expected "basic" or "body".`);
    process.exit(2);
  }

  const opts: OAuthRefresherOptions = {
    tokenUrl,
    clientId,
    clientSecretFile,
    secretOutFile,
    guardAdminUrl,
    guardAdminTokenFile,
    ...(scope ? { scope } : {}),
    ...(audience ? { audience } : {}),
    headerPrefix,
    authMethod: authMethodRaw,
    log: (line) => console.log(line),
    logError: (line) => console.error(line),
  };

  if (values.once) {
    await runRefresherOnce(opts);
  } else {
    const running = await startOAuthRefresher(opts);
    const shutdown = () => {
      running.stop();
      process.exit(0);
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  }
}
