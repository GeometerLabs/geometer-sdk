import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GuardApprovalExpiredError,
  GuardAuthError,
  GuardConflictError,
  GuardDeniedError,
  GuardOutcomeUnknownError,
  createGuardClient,
  guardServiceUrl,
  parseCredentialsEnv,
} from "../index.ts";

const jsonRes = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

test("parseCredentialsEnv parses per-Guard URLs, tokens, and legacy shared credential", () => {
  const parsed = parseCredentialsEnv([
    "# comment",
    "GEOMETER_RAZORPAY_URL=https://guard.example.test/g/my-bot/razorpay/",
    "GEOMETER_RAZORPAY_CREDENTIAL=gg_rzp_111",
    "GEOMETER_WHATSAPP_URL=https://guard.example.test/g/my-bot/whatsapp",
    "GEOMETER_WHATSAPP_CREDENTIAL=gg_wa_222",
    "GEOMETER_OWN_API_URL=https://guard.example.test/g/my-bot/own-api",
    "GEOMETER_OWN_API_CREDENTIAL=gg_own_333",
    "GEOMETER_CREDENTIAL=gg_shared_999",
  ].join("\n"));
  assert.equal(parsed.urls.razorpay, "https://guard.example.test/g/my-bot/razorpay");
  assert.equal(parsed.tokens.razorpay, "gg_rzp_111");
  assert.equal(parsed.urls["own-api"], "https://guard.example.test/g/my-bot/own-api");
  assert.equal(parsed.tokens["own-api"], "gg_own_333");
  assert.equal(parsed.sharedToken, "gg_shared_999");
  assert.equal(guardServiceUrl("https://guard.example.test/", "my-bot", "calendar"), "https://guard.example.test/g/my-bot/calendar");
});

test("reloads credentials.env automatically on rotation overlap and recovers from 401", async () => {
  const dir = mkdtempSync(join(tmpdir(), "geo-sdk-"));
  const file = join(dir, "credentials.env");
  try {
    writeFileSync(file, [
      "GEOMETER_RAZORPAY_URL=https://guard.test/g/bot1/razorpay",
      "GEOMETER_RAZORPAY_CREDENTIAL=gg_old_token",
    ].join("\n"));

    const seenAuth: string[] = [];
    const client = createGuardClient({
      credentialsFile: file,
      fetchImpl: async (_url, init) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        seenAuth.push(auth);
        if (auth === "Bearer gg_old_token") {
          // Simulate `geometer agent rotate` writing the new token before retry
          writeFileSync(file, [
            "GEOMETER_RAZORPAY_URL=https://guard.test/g/bot1/razorpay",
            "GEOMETER_RAZORPAY_CREDENTIAL=gg_new_token",
          ].join("\n"));
          const future = new Date(Date.now() + 5_000);
          utimesSync(file, future, future);
          return jsonRes(401, { error: "expired token" });
        }
        return jsonRes(200, { ok: true, id: "pl_1" });
      },
    });

    const out = await client.razorpay<{ ok: boolean; id: string }>("/v1/payment_links", { method: "POST", body: { amount: 20000 } });
    assert.equal(out.status, 200);
    assert.equal(out.data.id, "pl_1");
    assert.deepEqual(seenAuth, ["Bearer gg_old_token", "Bearer gg_new_token"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("handles 202 approval polling with receipt until approved and surfaces replayed header", async () => {
  let clock = 1_000_000;
  let calls = 0;
  const heldNotices: unknown[] = [];
  const client = createGuardClient({
    serverBaseUrl: "https://guard.test",
    agent: "salon-bot",
    tokens: { razorpay: "gg_tok_1" },
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    pollIntervalMs: 500,
    expiryBufferMs: 100,
    fetchImpl: async (url, init) => {
      calls++;
      assert.equal(String(url), "https://guard.test/g/salon-bot/razorpay/v1/payments/pay_1/refund");
      assert.equal(new Headers(init?.headers).get("x-geometer-receipt"), "bk-42");
      if (calls < 3) {
        return jsonRes(202, {
          error: "held",
          guard: {
            decision: "hold",
            code: "held_for_approval",
            sent: "no",
            retry: "after_approval",
            reason: "above threshold",
            detail: { approval: "apr_123", status: "pending", expires_at_ms: 1_010_000 },
          },
        }, { "guard-held": "apr_123" });
      }
      return jsonRes(201, { id: "rfnd_99", amount: 20000 }, { "guard-replayed": "true" });
    },
  });

  const res = await client.razorpay<{ id: string }>("/v1/payments/pay_1/refund", {
    method: "POST",
    body: { amount: 20000 },
    receipt: "bk-42",
    onHeld: (n) => { heldNotices.push(n); },
  });
  assert.equal(calls, 3);
  assert.equal(res.status, 201);
  assert.equal(res.replayed, true);
  assert.equal(res.approval, "apr_123");
  assert.equal(res.receipt, "bk-42");
  assert.equal(res.data.id, "rfnd_99");
  assert.equal(heldNotices.length, 1);
});

test("fails closed with GuardDeniedError on 403 denied_by_approver without re-asking", async () => {
  let clock = 2_000_000;
  let calls = 0;
  const client = createGuardClient({
    baseUrls: { razorpay: "https://guard.test/g/a/razorpay" },
    tokens: { razorpay: "gg_tok" },
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    pollIntervalMs: 500,
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        return jsonRes(202, {
          guard: { decision: "hold", code: "held_for_approval", detail: { approval: "apr_deny", expires_at_ms: clock + 60_000 } },
        });
      }
      return jsonRes(403, {
        guard: {
          decision: "deny",
          code: "refused_by_policy",
          reason_code: "denied_by_approver",
          sent: "no",
          retry: "no",
          reason: "Owner said no",
          detail: { approval: "apr_deny", until_ms: clock + 86_400_000 },
        },
      });
    },
  });

  await assert.rejects(
    () => client.razorpay("/v1/refunds", { method: "POST", body: { amount: 20000 }, receipt: "rcpt-1" }),
    (err: unknown) => {
      assert.ok(err instanceof GuardDeniedError);
      assert.equal(err.deniedByApprover, true);
      assert.equal(err.approval, "apr_deny");
      assert.equal(err.receipt, "rcpt-1");
      assert.equal(err.status, 403);
      assert.ok(err.untilMs && err.untilMs > clock);
      return true;
    },
  );
  assert.equal(calls, 2, "must stop immediately after denied_by_approver");
});

test("fails closed with GuardApprovalExpiredError strictly before expires_at_ms", async () => {
  let clock = 5_000_000;
  const expiresAt = clock + 1_200;
  const sentAt: number[] = [];
  const client = createGuardClient({
    baseUrls: { razorpay: "https://guard.test/g/a/razorpay" },
    tokens: { razorpay: "gg_tok" },
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    pollIntervalMs: 500,
    expiryBufferMs: 250,
    fetchImpl: async () => {
      sentAt.push(clock);
      return jsonRes(202, {
        guard: { decision: "hold", code: "held_for_approval", detail: { approval: "apr_exp", expires_at_ms: expiresAt } },
      });
    },
  });

  await assert.rejects(
    () => client.razorpay("/v1/refunds", { method: "POST", body: { amount: 20000 } }),
    (err: unknown) => err instanceof GuardApprovalExpiredError && err.expiresAtMs === expiresAt,
  );
  assert.ok(sentAt.every((t) => t < expiresAt), `never send at or after expires_at_ms (${expiresAt}): ${sentAt.join(", ")}`);
});

test("fails closed with GuardOutcomeUnknownError on 504 guard-outcome: unknown and NEVER retries", async () => {
  let calls = 0;
  const client = createGuardClient({
    baseUrls: { razorpay: "https://guard.test/g/a/razorpay" },
    tokens: { razorpay: "gg_tok" },
    fetchImpl: async () => {
      calls++;
      return jsonRes(504, {
        guard: { code: "outcome_unknown", retry: "do_not_repeat", reason: "upstream reply lost" },
      }, { "guard-outcome": "unknown" });
    },
  });

  await assert.rejects(
    () => client.razorpay("/v1/refunds", { method: "POST", body: { amount: 5000 } }),
    (err: unknown) => err instanceof GuardOutcomeUnknownError && err.retryable === false && err.status === 504,
  );
  assert.equal(calls, 1, "504 outcome_unknown must NEVER be retried");
});

test("fails closed on 202 unknown-outcome hold (approval: null) and 409 conflict and 401 auth", async () => {
  const mk = (res: Response) => createGuardClient({
    baseUrls: { whatsapp: "https://guard.test/g/a/whatsapp", calendar: "https://guard.test/g/a/calendar" },
    tokens: { whatsapp: "gg_w", calendar: "gg_c" },
    fetchImpl: async () => res,
  });

  await assert.rejects(
    () => mk(jsonRes(202, { guard: { code: "held_for_approval", detail: { approval: null } } })).whatsapp("/v1/messages", { method: "POST", body: {} }),
    GuardOutcomeUnknownError,
  );
  await assert.rejects(
    () => mk(jsonRes(409, { guard: { code: "conflict", reason_code: "already_done" } })).calendar("/v3/events", { method: "POST", body: {} }),
    GuardConflictError,
  );
  await assert.rejects(
    () => mk(jsonRes(401, { error: "bad token" })).whatsapp("/v1/messages"),
    GuardAuthError,
  );
});

test("supports waitForApproval: false, legacy new-approval-id denial, and policy limit_exceeded with resetsAtMs", async () => {
  const clock = 9_000_000;
  const nonBlocking = createGuardClient({
    baseUrls: { razorpay: "https://guard.test/g/a/razorpay" },
    tokens: { razorpay: "gg_tok" },
    now: () => clock,
    fetchImpl: async () => jsonRes(202, {
      guard: { decision: "hold", code: "held_for_approval", detail: { approval: "apr_nb", expires_at_ms: clock + 60_000 } },
    }),
  });
  const held = await nonBlocking.razorpay("/v1/refunds", { method: "POST", body: { amount: 20000 }, receipt: "r-nb", waitForApproval: false });
  assert.equal(held.status, 202);
  assert.equal(held.held, true);
  assert.equal(held.approval, "apr_nb");
  assert.equal(held.receipt, "r-nb");

  let legacyCalls = 0;
  let t = clock;
  const legacy = createGuardClient({
    baseUrls: { razorpay: "https://guard.test/g/a/razorpay" },
    tokens: { razorpay: "gg_tok" },
    now: () => t,
    sleep: async (ms) => { t += ms; },
    pollIntervalMs: 100,
    fetchImpl: async () => {
      legacyCalls++;
      return jsonRes(202, {
        guard: { decision: "hold", code: "held_for_approval", detail: { approval: legacyCalls === 1 ? "apr_1" : "apr_2", expires_at_ms: clock + 60_000 } },
      });
    },
  });
  await assert.rejects(
    () => legacy.razorpay("/v1/refunds", { method: "POST", body: { amount: 20000 } }),
    (err: unknown) => err instanceof GuardDeniedError && err.deniedByApprover === true && err.approval === "apr_1",
  );

  const policy = createGuardClient({
    baseUrls: { razorpay: "https://guard.test/g/a/razorpay" },
    tokens: { razorpay: "gg_tok" },
    fetchImpl: async () => jsonRes(403, {
      guard: { decision: "deny", code: "refused_by_policy", reason_code: "limit_exceeded", reason: "daily spend cap", detail: { resets_at_ms: clock + 3600_000 } },
    }),
  });
  await assert.rejects(
    () => policy.razorpay("/v1/refunds", { method: "POST", body: { amount: 20000 } }),
    (err: unknown) => err instanceof GuardDeniedError && err.deniedByApprover === false && err.resetsAtMs === clock + 3600_000,
  );
});
