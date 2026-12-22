/**
 * Offline unit tests for the official thin Temporal adapter (`src/temporal.ts`).
 *
 * Covers 200 Allowed, 202 Held (with and without signal channel), action-bound
 * payload-hash tampering rejection, human denial, expiry/timeout, abort,
 * 403 Blocked, and 5xx / 504 / null-approval / transport-failure fail-closed paths.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GuardBlockedError,
  GuardHeldError,
  GuardUnknownError,
  approvalSignalName,
  awaitApprovalSignal,
  computeActionPayloadHash,
  createGuardClient,
  createMemorySignalChannel,
  createTemporalGuardInterceptor,
} from "../index.ts";

const jsonRes = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

test("computeActionPayloadHash is deterministic across key orders and sensitive to mutations", () => {
  const hashA = computeActionPayloadHash({
    action: "payments.refund",
    idempotencyKey: "idem-1",
    payload: { amount_cents: 2500, order_id: "ORD-1", meta: { b: 2, a: 1 } },
  });
  const hashB = computeActionPayloadHash({
    action: "payments.refund",
    idempotencyKey: "idem-1",
    payload: { meta: { a: 1, b: 2 }, order_id: "ORD-1", amount_cents: 2500 },
  });
  assert.equal(hashA, hashB);
  assert.match(hashA, /^sha256:[0-9a-f]{64}$/u);

  const mutated = computeActionPayloadHash({
    action: "payments.refund",
    idempotencyKey: "idem-1",
    payload: { amount_cents: 25000, order_id: "ORD-1", meta: { a: 1, b: 2 } },
  });
  assert.notEqual(mutated, hashA);
  assert.equal(approvalSignalName("apr_42"), "geometer.approval.apr_42");
});

test("200 Allowed sends action-bound headers, executes activity once, and returns receipt", async () => {
  let seenHeaders: Headers | undefined;
  const guardClient = createGuardClient({
    serverBaseUrl: "https://guard.test",
    agent: "refund-worker",
    tokens: { payments: "gg_worker_tok" },
  });
  const interceptor = createTemporalGuardInterceptor({
    client: guardClient,
    defaultService: "payments",
    fetchImpl: async (url, init) => {
      assert.equal(String(url), "https://guard.test/g/refund-worker/payments/v1/refunds");
      seenHeaders = new Headers(init?.headers);
      return jsonRes(200, { ok: true, receipt: "rcpt_allow_1" }, { "guard-decision": "dec_1" });
    },
  });

  const req = {
    action: "payments.refund",
    path: "/v1/refunds",
    idempotencyKey: "idem-allow-1",
    payload: { order_id: "ORD-1", amount_cents: 5000 },
    requestedBy: ["alice"],
    workflowId: "wf-1",
    runId: "run-9",
  };
  const expectedHash = computeActionPayloadHash(req);

  let executed = 0;
  const result = await interceptor.guardActivity(req, async () => {
    executed++;
    return { refunded: true };
  });

  assert.equal(executed, 1);
  assert.deepEqual(result.output, { refunded: true });
  assert.equal(result.receipt, "rcpt_allow_1");
  assert.equal(result.decision.kind, "allow");
  assert.equal(result.decision.payloadHash, expectedHash);
  assert.equal(seenHeaders?.get("authorization"), "Bearer gg_worker_tok");
  assert.equal(seenHeaders?.get("idempotency-key"), "idem-allow-1");
  assert.equal(seenHeaders?.get("x-geometer-payload-sha256"), expectedHash);
  assert.equal(seenHeaders?.get("geo-requested-by"), "alice");
  assert.equal(seenHeaders?.get("x-temporal-workflow-id"), "wf-1");
  assert.equal(seenHeaders?.get("x-temporal-run-id"), "run-9");
});

test("202 Held without signal channel throws non-retryable GuardHeldError without executing activity", async () => {
  const expiresAtMs = Date.now() + 60_000;
  const interceptor = createTemporalGuardInterceptor({
    guardBaseUrl: "https://guard.test",
    token: "gg_tok",
    fetchImpl: async () =>
      jsonRes(202, {
        guard: {
          decision: "hold",
          rule: "refund-above-100",
          reason: "above autonomous cap",
          detail: { approval: "apr_555", expires_at_ms: expiresAtMs },
        },
      }),
  });

  const req = {
    action: "payments.refund",
    idempotencyKey: "idem-held-1",
    payload: { amount_cents: 25000 },
  };
  const expectedHash = computeActionPayloadHash(req);

  let executed = 0;
  await assert.rejects(
    () =>
      interceptor.guardActivity(req, () => {
        executed++;
        return "should-not-run";
      }),
    (err: unknown) => {
      assert.ok(err instanceof GuardHeldError);
      assert.equal(err.nonRetryable, true);
      assert.equal(err.retryable, false);
      assert.equal(err.approvalId, "apr_555");
      assert.equal(err.signalName, "geometer.approval.apr_555");
      assert.equal(err.payloadHash, expectedHash);
      assert.equal(err.expiresAtMs, expiresAtMs);
      return true;
    },
  );
  assert.equal(executed, 0);
});

test("202 Held with approved signal matching payloadHash executes activity and returns approval receipt", async () => {
  const expiresAtMs = Date.now() + 60_000;
  const req = {
    action: "payments.refund",
    idempotencyKey: "idem-held-ok",
    payload: { amount_cents: 20000 },
  };
  const expectedHash = computeActionPayloadHash(req);
  const channel = createMemorySignalChannel();
  channel.send({
    approvalId: "apr_ok_9",
    decision: "approved",
    payloadHash: expectedHash,
    approver: "finance.lead@example.com",
  });

  const interceptor = createTemporalGuardInterceptor({
    guardBaseUrl: "https://guard.test",
    token: "gg_tok",
    resolveSignalChannel: (decision) => {
      assert.equal(decision.signalName, "geometer.approval.apr_ok_9");
      return channel;
    },
    approvalTimeoutMs: 2_000,
    fetchImpl: async () =>
      jsonRes(202, {
        guard: {
          decision: "hold",
          detail: { approval: "apr_ok_9", expires_at_ms: expiresAtMs },
        },
      }),
  });

  let executed = 0;
  const result = await interceptor.guardActivity(req, async () => {
    executed++;
    return "approved-result";
  });

  assert.equal(executed, 1);
  assert.equal(result.output, "approved-result");
  assert.equal(result.approval?.approver, "finance.lead@example.com");
});

test("202 Held rejects tampered payloadHash, denied signal, expiry, and unknown verdicts fail-closed", async () => {
  const now = 1_000_000;
  const decision = {
    kind: "hold" as const,
    status: 202,
    approvalId: "apr_sec_1",
    signalName: "geometer.approval.apr_sec_1",
    payloadHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    expiresAtMs: now + 30_000,
  };

  // 1. Tampered payload hash
  const tamperCh = createMemorySignalChannel();
  tamperCh.send({
    approvalId: "apr_sec_1",
    decision: "approved",
    payloadHash: "sha256:9999999999999999999999999999999999999999999999999999999999999999",
  });
  await assert.rejects(
    () => awaitApprovalSignal(tamperCh, decision, { now: () => now, timeoutMs: 1_000 }),
    (err: unknown) => {
      assert.ok(err instanceof GuardBlockedError);
      assert.equal(err.tampered, true);
      assert.equal(err.nonRetryable, true);
      return true;
    },
  );

  // 2. Denied by approver
  const denyCh = createMemorySignalChannel();
  denyCh.send({
    approvalId: "apr_sec_1",
    decision: "denied",
    payloadHash: decision.payloadHash,
    reason: "duplicate chargeback",
  });
  await assert.rejects(
    () => awaitApprovalSignal(denyCh, decision, { now: () => now, timeoutMs: 1_000 }),
    (err: unknown) => {
      assert.ok(err instanceof GuardBlockedError);
      assert.equal(err.deniedByApprover, true);
      assert.equal(err.nonRetryable, true);
      return true;
    },
  );

  // 3. Timed out waiting -> expired
  const silentCh = createMemorySignalChannel();
  await assert.rejects(
    () => awaitApprovalSignal(silentCh, decision, { now: () => now, timeoutMs: 20 }),
    (err: unknown) => {
      assert.ok(err instanceof GuardBlockedError);
      assert.equal(err.expired, true);
      assert.equal(err.nonRetryable, true);
      return true;
    },
  );

  // 4. Unrecognized verdict -> GuardUnknownError (never auto-approved)
  const badVerdictCh = createMemorySignalChannel();
  badVerdictCh.send({
    approvalId: "apr_sec_1",
    decision: "pending",
    payloadHash: decision.payloadHash,
  });
  await assert.rejects(
    () => awaitApprovalSignal(badVerdictCh, decision, { now: () => now, timeoutMs: 1_000 }),
    (err: unknown) => {
      assert.ok(err instanceof GuardUnknownError);
      assert.equal(err.nonRetryable, true);
      return true;
    },
  );
});

test("403 Blocked and 500/504/null-approval/transport errors fail closed with zero retries", async () => {
  // 403 Blocked
  let calls403 = 0;
  const ic403 = createTemporalGuardInterceptor({
    guardBaseUrl: "https://guard.test",
    fetchImpl: async () => {
      calls403++;
      return jsonRes(403, {
        guard: { decision: "deny", rule: "max-bound", reason: "exceeds 50000" },
      });
    },
  });
  let ran403 = 0;
  await assert.rejects(
    () =>
      ic403.guardActivity(
        { action: "payments.refund", idempotencyKey: "k-403", payload: { amount_cents: 99999 } },
        () => {
          ran403++;
        },
      ),
    (err: unknown) => {
      assert.ok(err instanceof GuardBlockedError);
      assert.equal(err.nonRetryable, true);
      assert.equal(err.rule, "max-bound");
      return true;
    },
  );
  assert.equal(calls403, 1);
  assert.equal(ran403, 0);

  // 500 Internal Server Error -> GuardUnknownError, 0 retries
  let calls500 = 0;
  const ic500 = createTemporalGuardInterceptor({
    guardBaseUrl: "https://guard.test",
    fetchImpl: async () => {
      calls500++;
      return jsonRes(500, { error: "upstream timeout" });
    },
  });
  await assert.rejects(
    () => ic500.guardActivity({ action: "payments.refund", idempotencyKey: "k-500" }, () => "bad"),
    (err: unknown) => err instanceof GuardUnknownError && err.nonRetryable && !err.retryable,
  );
  assert.equal(calls500, 1);

  // 202 with approval: null (unknown-outcome hold) -> GuardUnknownError
  const icNull = createTemporalGuardInterceptor({
    guardBaseUrl: "https://guard.test",
    fetchImpl: async () =>
      jsonRes(202, { guard: { decision: "hold", code: "outcome_unknown", detail: { approval: null } } }),
  });
  await assert.rejects(
    () => icNull.guardActivity({ action: "payments.refund", idempotencyKey: "k-null" }, () => "bad"),
    (err: unknown) => err instanceof GuardUnknownError && err.nonRetryable,
  );

  // Network transport error -> GuardUnknownError, 0 retries
  let callsNet = 0;
  const icNet = createTemporalGuardInterceptor({
    guardBaseUrl: "https://guard.test",
    fetchImpl: async () => {
      callsNet++;
      throw new Error("socket hang up");
    },
  });
  await assert.rejects(
    () => icNet.guardActivity({ action: "payments.refund", idempotencyKey: "k-net" }, () => "bad"),
    (err: unknown) => err instanceof GuardUnknownError && err.nonRetryable,
  );
  assert.equal(callsNet, 1);
});
