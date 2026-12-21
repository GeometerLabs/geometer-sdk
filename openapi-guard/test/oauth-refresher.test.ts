import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeRefreshDelayMs,
  fetchOAuthToken,
  reloadGuard,
  runRefresherOnce,
  sanitizeSecrets,
  startOAuthRefresher,
  writeSecretAtomic,
} from "../oauth-refresher.ts";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "geo-oauth-refresher-"));
}

test("fetchOAuthToken supports basic and body auth methods with scope and audience", async () => {
  const dir = makeTempDir();
  try {
    const secretFile = join(dir, "client_secret");
    writeFileSync(secretFile, "super_secret_client_value_123\n", { mode: 0o600 });

    const requests: { url: string; auth: string | null; body: string }[] = [];
    const fakeFetch: typeof fetch = async (url, init) => {
      requests.push({
        url: String(url),
        auth: new Headers(init?.headers).get("authorization"),
        body: String(init?.body ?? ""),
      });
      return new Response(
        JSON.stringify({ access_token: "tok_live_abc987", token_type: "Bearer", expires_in: 3600, scope: "refunds:write" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    // Basic auth (default)
    const r1 = await fetchOAuthToken({
      tokenUrl: "https://auth.example.test/oauth/token",
      clientId: "svc-agent",
      clientSecretFile: secretFile,
      scope: "refunds:write",
      audience: "https://api.example.test",
      fetchImpl: fakeFetch,
    });
    assert.equal(r1.accessToken, "tok_live_abc987");
    assert.equal(r1.expiresInSec, 3600);
    assert.match(requests[0].auth ?? "", /^Basic /u);
    const decoded = Buffer.from(requests[0].auth!.slice("Basic ".length), "base64").toString("utf8");
    assert.equal(decoded, "svc-agent:super_secret_client_value_123");
    assert.match(requests[0].body, /grant_type=client_credentials/u);
    assert.match(requests[0].body, /scope=refunds%3Awrite/u);
    assert.match(requests[0].body, /audience=https%3A%2F%2Fapi\.example\.test/u);
    assert.doesNotMatch(requests[0].body, /client_secret=/u);

    // Body auth
    const r2 = await fetchOAuthToken({
      tokenUrl: "https://auth.example.test/oauth/token",
      clientId: "svc-agent",
      clientSecretFile: secretFile,
      authMethod: "body",
      fetchImpl: fakeFetch,
    });
    assert.equal(r2.accessToken, "tok_live_abc987");
    assert.equal(requests[1].auth, null);
    assert.match(requests[1].body, /client_id=svc-agent/u);
    assert.match(requests[1].body, /client_secret=super_secret_client_value_123/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeSecretAtomic writes full header value atomically with mode 0600", () => {
  const dir = makeTempDir();
  try {
    const outFile = join(dir, "nested", "secrets", "api_authorization");
    writeSecretAtomic(outFile, "Bearer tok_first_value");
    assert.equal(readFileSync(outFile, "utf8"), "Bearer tok_first_value\n");
    const mode1 = statSync(outFile).mode & 0o777;
    assert.equal(mode1, 0o600);

    // Overwrite atomically with a rotated token
    writeSecretAtomic(outFile, "Bearer tok_second_value");
    assert.equal(readFileSync(outFile, "utf8"), "Bearer tok_second_value\n");
    const mode2 = statSync(outFile).mode & 0o777;
    assert.equal(mode2, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("computeRefreshDelayMs uses max(30s, expires_in * 0.75) with bounded jitter", () => {
  // Short expiry clamps to 30s floor
  assert.equal(computeRefreshDelayMs(10, () => 0), 30_000);
  assert.equal(computeRefreshDelayMs(10, () => 0.99), 30_000);
  assert.equal(computeRefreshDelayMs(40, () => 0.5), 30_000);

  // 3600s -> 2700s base, bounded jitter up to 15s subtractive
  assert.equal(computeRefreshDelayMs(3600, () => 0), 2_700_000);
  const maxJittered = computeRefreshDelayMs(3600, () => 1);
  assert.ok(maxJittered >= 2_700_000 - 15_000 && maxJittered <= 2_700_000);

  // 120s -> 90s base, 5% jitter = 4.5s
  assert.equal(computeRefreshDelayMs(120, () => 0), 90_000);
  const j120 = computeRefreshDelayMs(120, () => 1);
  assert.equal(j120, 85_500);
});

test("runRefresherOnce writes token file, triggers Guard /admin/reload, and never logs token values", async () => {
  const dir = makeTempDir();
  try {
    const clientSecretFile = join(dir, "client_secret");
    const guardAdminTokenFile = join(dir, "guard_admin_token");
    const secretOutFile = join(dir, "secrets", "api_authorization");
    writeFileSync(clientSecretFile, "cs_secret_9999\n");
    writeFileSync(guardAdminTokenFile, "gg_admin_secret_7777\n");

    const logs: string[] = [];
    const seenReloads: { url: string; auth: string; fileAtReloadTime: string }[] = [];

    const fakeFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith("/oauth/token")) {
        return new Response(
          JSON.stringify({ access_token: "oauth_access_secret_xyz", token_type: "Bearer", expires_in: 600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.endsWith("/admin/reload")) {
        seenReloads.push({
          url: u,
          auth: new Headers(init?.headers).get("authorization") ?? "",
          fileAtReloadTime: readFileSync(secretOutFile, "utf8").trim(),
        });
        return new Response(JSON.stringify({ applied: ["upstream_headers"], needs_restart: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const res = await runRefresherOnce({
      tokenUrl: "https://idp.example.test/oauth/token",
      clientId: "payments-guard",
      clientSecretFile,
      secretOutFile,
      guardAdminUrl: "http://127.0.0.1:8082",
      guardAdminTokenFile,
      randomFn: () => 0,
      log: (line) => logs.push(line),
      fetchImpl: fakeFetch,
    });

    assert.equal(res.expiresInSec, 600);
    assert.equal(res.nextRefreshMs, 450_000);
    assert.equal(seenReloads.length, 1);
    assert.equal(seenReloads[0].auth, "Bearer gg_admin_secret_7777");
    assert.equal(seenReloads[0].fileAtReloadTime, "Bearer oauth_access_secret_xyz");
    assert.equal(statSync(secretOutFile).mode & 0o777, 0o600);

    // Ensure no secret value appears anywhere in logs or returned metadata
    const allText = `${logs.join("\n")}\n${JSON.stringify(res)}`;
    assert.ok(!allText.includes("oauth_access_secret_xyz"), "access token must never be logged or returned");
    assert.ok(!allText.includes("cs_secret_9999"), "client secret must never be logged");
    assert.ok(!allText.includes("gg_admin_secret_7777"), "admin token must never be logged");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startOAuthRefresher handles token expiry rotation and schedules next refresh without leaking secrets in errors", async () => {
  const dir = makeTempDir();
  try {
    const clientSecretFile = join(dir, "client_secret");
    const guardAdminTokenFile = join(dir, "guard_admin_token");
    const secretOutFile = join(dir, "api_authorization");
    writeFileSync(clientSecretFile, "secret_client_dont_leak\n");
    writeFileSync(guardAdminTokenFile, "secret_admin_dont_leak\n");

    let tokenCounter = 0;
    let reloadCount = 0;
    const scheduled: { fn: () => void; delayMs: number }[] = [];
    const errors: string[] = [];

    const fakeFetch: typeof fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/oauth/token")) {
        tokenCounter++;
        if (tokenCounter === 2) {
          // Simulate IdP echoing back sensitive secret in an error body
          return new Response(
            JSON.stringify({ error: "invalid_client", detail: "bad secret secret_client_dont_leak", access_token: "leaked_tok_val" }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ access_token: `tok_gen_${tokenCounter}`, expires_in: 120 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.endsWith("/admin/reload")) {
        reloadCount++;
        return new Response(JSON.stringify({ applied: ["upstream_headers"] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const refresher = await startOAuthRefresher({
      tokenUrl: "https://idp.example.test/oauth/token",
      clientId: "agent-a",
      clientSecretFile,
      secretOutFile,
      guardAdminUrl: "http://127.0.0.1:8082",
      guardAdminTokenFile,
      randomFn: () => 0,
      scheduleFn: (fn, delayMs) => {
        const entry = { fn, delayMs };
        scheduled.push(entry);
        return entry;
      },
      clearFn: () => {},
      logError: (line) => errors.push(line),
      retryBaseMs: 5_000,
      fetchImpl: fakeFetch,
    });

    // Initial run wrote tok_gen_1 and scheduled refresh at 90s (120 * 0.75)
    assert.equal(readFileSync(secretOutFile, "utf8").trim(), "Bearer tok_gen_1");
    assert.equal(reloadCount, 1);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delayMs, 90_000);

    // Trigger scheduled refresh #2 (fails with 401 -> backoff retry, no secret leaked!)
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(errors.length, 1);
    assert.ok(!errors[0].includes("secret_client_dont_leak"), "client secret leaked in error log");
    assert.ok(!errors[0].includes("leaked_tok_val"), "access token leaked in error log");
    assert.equal(scheduled.length, 2);
    assert.equal(scheduled[1].delayMs, 5_000);

    // Trigger retry #3 (succeeds -> writes tok_gen_3 and reloads Guard)
    scheduled[1].fn();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(readFileSync(secretOutFile, "utf8").trim(), "Bearer tok_gen_3");
    assert.equal(reloadCount, 2);

    refresher.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reloadGuard scrubs admin token from error messages and sanitizeSecrets redacts tokens", async () => {
  const dir = makeTempDir();
  try {
    const adminTokenFile = join(dir, "admin_tok");
    writeFileSync(adminTokenFile, "gg_super_secret_admin_token\n");

    await assert.rejects(
      () =>
        reloadGuard({
          guardAdminUrl: "http://127.0.0.1:8082",
          guardAdminTokenFile: adminTokenFile,
          fetchImpl: async () =>
            new Response("unauthorized token gg_super_secret_admin_token Bearer xyz123456789", { status: 401 }),
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes("gg_super_secret_admin_token"), "admin token must be redacted");
        assert.ok(!err.message.includes("xyz123456789"), "bearer token must be redacted");
        assert.match(err.message, /\[REDACTED\]/u);
        return true;
      },
    );

    const cleaned = sanitizeSecrets('{"access_token":"secret_val_99","ok":true}', ["secret_val_99"]);
    assert.ok(!cleaned.includes("secret_val_99"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
