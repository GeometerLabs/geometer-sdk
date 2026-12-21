import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { YamlParseError, parseYaml } from "../yaml.ts";
import { draftFromText, main as openapiMain, Refusal, specFromAccept } from "../openapi-to-spec.ts";
import { sha256 } from "../openapi-read.ts";
import { buildValidatedAccept, interactiveAccept, parseKeepRuleFlag, runAcceptDraftCli } from "../accept-draft.ts";
import { createHmac } from "node:crypto";
import {
  assertLoopbackHost,
  buildSlackApprovalMessage,
  buildTeamsApprovalMessage,
  callDigestOf,
  fetchUncertainIntents,
  handleSlackAction,
  handleTeamsAction,
  renderInboxHtml,
  renderIntentsHtml,
  resolveUncertainIntent,
  sendSignedApprovalWebhook,
  signGuardNotifyPayload,
  signWebhookPayload,
  startApprovalsInbox,
  summarizeReview,
  verifySlackRequestSignature,
  verifyTeamsRequestSignature,
  verifyWebhookSignature,
} from "../approvals-inbox.ts";
import type { GuardIntentItem, GuardReviewItem, WebhookBridgeConfig } from "../approvals-inbox.ts";
import { captureIo, tempDir } from "./helpers.ts";

const SAMPLE_OPENAPI_YAML = `---
# Refunds API in native YAML
openapi: "3.0.3"
info:
  title: Refunds Service
  version: "1.2.0"
  description: |
    Handles customer refunds and charges.
    Multi-line block scalar test.
servers:
  - url: https://api.example.test/v1
paths:
  /charges/{charge_id}:
    get:
      operationId: getCharge
      summary: Read one charge
      parameters:
        - name: charge_id
          in: path
          required: true
          schema:
            type: string
      responses:
        "200":
          description: ok
  /refunds:
    post:
      operationId: createRefund
      summary: Issue a refund
      parameters:
        - name: Idempotency-Key
          in: header
          schema:
            type: string
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/RefundRequest"
      responses:
        "201":
          description: created
  /transfers:
    post:
      operationId: createTransfer
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [from_account_id, to_account_id, amount]
              properties:
                from_account_id: { type: string }
                to_account_id: { type: string }
                amount: { type: integer, minimum: 1 }
      responses:
        "201":
          description: transferred
components:
  schemas:
    RefundRequest:
      type: object
      required:
        - charge_id
        - amount
      properties:
        charge_id:
          type: string
        amount:
          type: integer
          minimum: 1
          maximum: 500000
        note:
          type: [string, "null"]
`;

test("parseYaml handles mappings, sequences, flow collections, block scalars, and refuses dangerous tags", () => {
  const doc = parseYaml(SAMPLE_OPENAPI_YAML) as Record<string, any>;
  assert.equal(doc.openapi, "3.0.3");
  assert.equal(doc.info.title, "Refunds Service");
  assert.match(doc.info.description, /Multi-line block scalar test/u);
  assert.deepEqual(doc.components.schemas.RefundRequest.required, ["charge_id", "amount"]);
  assert.deepEqual(doc.components.schemas.RefundRequest.properties.note.type, ["string", "null"]);
  assert.throws(() => parseYaml("bad: !!js/function 'function(){}'"), YamlParseError);
});

test("openapi-to-spec natively reads OpenAPI YAML files via draftFromText and CLI draft", () => {
  const draft = draftFromText(SAMPLE_OPENAPI_YAML, { tool: "refunds" });
  assert.equal(draft.source.openapi, "3.0.3");
  assert.equal(draft.source.base_path, "/v1");
  assert.deepEqual(draft.routes.map((r) => r.operation).sort(), ["create_refund", "create_transfer", "get_charge"]);
  const refundOnce = draft.suggestions.find((s) => s.id === "create_refund-once");
  assert.equal(refundOnce?.idempotency_header, "Idempotency-Key");

  const dir = tempDir();
  const yamlPath = join(dir, "api.yaml");
  const draftPath = join(dir, "draft.json");
  writeFileSync(yamlPath, SAMPLE_OPENAPI_YAML);
  const io = captureIo();
  const code = openapiMain(["draft", yamlPath, "--out", draftPath, "--tool", "refunds"], io);
  assert.equal(code, 0, io.err_.join("\n"));
  assert.equal(existsSync(draftPath), true);
  assert.equal(existsSync(join(dir, "accept.template.json")), true);
});

test("accept-draft builds validated accept.json via CLI flags and interactive mode, and refuses inverted bounds", async () => {
  const dir = tempDir();
  const draft = draftFromText(SAMPLE_OPENAPI_YAML, { tool: "refunds" });
  const draftText = `${JSON.stringify(draft, null, 2)}\n`;
  const draftPath = join(dir, "draft.json");
  const acceptPath = join(dir, "accept.json");
  writeFileSync(draftPath, draftText);

  assert.deepEqual(parseKeepRuleFlag("create_refund-amount-bound:min=1,max=50000,unit=cents"), {
    id: "create_refund-amount-bound",
    values: { min: "1", max: "50000", unit: "cents" },
  });

  const out: string[] = [];
  const err: string[] = [];
  const code = await runAcceptDraftCli([
    "--draft", draftPath,
    "--out", acceptPath,
    "--tenant", "acme",
    "--reviewed-by", "alex.reviewer",
    "--keep-route", "get_charge,create_refund",
    "--keep-rule", "create_refund-amount-bound:min=1,max=50000,unit=cents",
    "--keep-rule", "create_refund-needs-approval:threshold=10000,unit=cents",
    "--keep-rule", "create_refund-once:key_fields=charge_id",
    "--keep-rule", "create_refund-spend-per-day:cap=200000",
    "--forbid", "create_transfer",
  ], { out: (l) => out.push(l), err: (l) => err.push(l) });

  assert.equal(code, 0, err.join("\n"));
  assert.equal(existsSync(acceptPath), true);
  const acceptJson = JSON.parse(readFileSync(acceptPath, "utf8"));
  const built = specFromAccept(draft, acceptJson, sha256(draftText));
  assert.equal(built.kept.routes.length, 3);
  assert.ok(built.kept.rules.includes("create_refund-needs-approval"));
  assert.ok(built.kept.rules.includes("create_transfer-forbidden"));

  // Inverted threshold (>= max) must be refused before writing
  assert.throws(() => buildValidatedAccept({
    draft,
    draftSha256: sha256(draftText),
    tenant: "acme",
    reviewedBy: "alex.reviewer",
    keepRoutes: ["create_refund"],
    keepRules: [
      { id: "create_refund-amount-bound", values: { min: "1", max: "10000" } },
      { id: "create_refund-needs-approval", values: { threshold: "10000" } },
    ],
  }), Refusal);

  // Interactive mode Q&A produces valid accept.json
  const answers = [
    "acme",            // tenant
    "alex.reviewer",   // reviewer
    "y",               // get_charge
    "y",               // create_refund
    "forbid",          // create_transfer
    "y", "1", "50000", "cents", // create_refund-amount-bound
    "n",               // create_refund-needs-approval
    "y", "charge_id",  // create_refund-once
    "n",               // create_refund-spend-per-day
    "n",               // create_refund-count-per-day
    "n", "n", "n", "n", "n", "n", // create_transfer suggestions
  ];
  let idx = 0;
  const inter = await interactiveAccept(draft, sha256(draftText), async () => answers[idx++] ?? "n", () => {});
  assert.ok(inter.kept.rules.includes("create_refund-amount-bound"));
  assert.ok(inter.kept.rules.includes("create_transfer-forbidden"));
});

test("approvals-inbox enforces loopback-only binding, computes exact digests, and signs Slack/Teams webhooks", async () => {
  assert.equal(assertLoopbackHost("127.0.0.1"), "127.0.0.1");
  assert.equal(assertLoopbackHost("localhost"), "127.0.0.1");
  assert.equal(assertLoopbackHost("::1"), "::1");
  assert.throws(() => assertLoopbackHost("0.0.0.0"), /loopback-only/u);
  assert.throws(() => assertLoopbackHost("192.168.1.10"), /loopback-only/u);

  const review: GuardReviewItem = {
    id: "apr_001",
    tool: "refunds",
    operation: "create_refund",
    agent: "support-bot",
    rule: "create_refund-needs-approval",
    arguments: ["map", { charge_id: ["str", "ch_A"], amount: ["int", "20000"], reason: ["str", "late"] }],
    requested_at_ms: "1765190400000",
    expires_at_ms: "1765276800000",
  };
  const summary = summarizeReview(review);
  assert.match(summary.digest, /^sha256:[0-9a-f]{64}$/u);
  assert.equal(summary.digest, callDigestOf(review));
  assert.match(summary.plainLine, /create_refund.*amount=20000.*charge_id=ch_A/u);

  const slack = buildSlackApprovalMessage(review, "http://127.0.0.1:8787");
  assert.ok(JSON.stringify(slack).includes(summary.digest));
  const teams = buildTeamsApprovalMessage(review, "http://127.0.0.1:8787");
  assert.ok(JSON.stringify(teams).includes(summary.digest));

  const signed = signWebhookPayload("super-secret-signing-key", 1765190400, '{"ok":true}');
  assert.equal(verifyWebhookSignature("super-secret-signing-key", signed.timestamp, '{"ok":true}', signed.signature), true);
  assert.equal(verifyWebhookSignature("super-secret-signing-key", signed.timestamp, '{"ok":false}', signed.signature), false);

  let seenSig = "";
  let seenBody = "";
  const sent = await sendSignedApprovalWebhook({
    url: "https://hooks.example.test/services/T/B/X",
    format: "slack",
    secret: "super-secret-signing-key",
    review,
    inboxUrl: "http://127.0.0.1:8787",
    nowSec: 1765190400,
    fetchImpl: async (_url, init) => {
      seenSig = new Headers(init?.headers).get("x-geometer-signature") ?? "";
      seenBody = String(init?.body ?? "");
      return new Response("ok", { status: 200 });
    },
  });
  assert.equal(sent.ok, true);
  assert.equal(verifyWebhookSignature("super-secret-signing-key", sent.timestamp, seenBody, seenSig), true);
});

test("approvals-inbox loopback HTTP server shows reviews in zero-JS HTML, blocks admin token, verifies digest, and forwards named approver decisions", async () => {
  const review: GuardReviewItem = {
    id: "apr_live_1",
    tool: "refunds",
    operation: "create_refund",
    agent: "support-bot",
    arguments: ["map", { charge_id: ["str", "ch_Z"], amount: ["int", "25000"] }],
    expires_at_ms: String(Date.now() + 3_600_000),
  };
  const pending: GuardReviewItem[] = [review];
  const forwarded: { url: string; auth: string }[] = [];

  const inbox = await startApprovalsInbox({
    guardAdminUrl: "http://127.0.0.1:19999",
    readToken: "tok_reader",
    forbiddenAdminToken: "tok_admin_never",
    host: "127.0.0.1",
    port: 0,
    fetchImpl: async (url, init) => {
      const u = String(url);
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (u.endsWith("/admin/reviews")) {
        return new Response(JSON.stringify({ reviews: pending }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.endsWith("/admin/approvals/apr_live_1/approve")) {
        forwarded.push({ url: u, auth });
        pending.length = 0;
        return new Response(JSON.stringify({ state: "approved", approver: "alex.reviewer" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    },
  });

  try {
    const pageRes = await fetch(`${inbox.url}/`);
    assert.equal(pageRes.status, 200);
    const csp = pageRes.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'none'/u);
    const html = await pageRes.text();
    assert.doesNotMatch(html, /<script\b/iu);
    const digest = callDigestOf(review);
    assert.ok(html.includes(digest));
    assert.ok(html.includes("ch_Z"));

    // Admin token is rejected before ever calling Guard
    const adminAttempt = await fetch(`${inbox.url}/decide`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        _csrf: inbox.csrfToken,
        approvalId: "apr_live_1",
        expectedDigest: digest,
        approverToken: "tok_admin_never",
        action: "approve",
      }),
    });
    assert.equal(adminAttempt.status, 403);
    assert.equal(forwarded.length, 0);

    // Mismatched digest is rejected (409)
    const staleAttempt = await fetch(`${inbox.url}/decide`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        _csrf: inbox.csrfToken,
        approvalId: "apr_live_1",
        expectedDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        approverToken: "tok_alex_approver",
        action: "approve",
      }),
    });
    assert.equal(staleAttempt.status, 409);
    assert.equal(forwarded.length, 0);

    // Valid named approver token with matching digest approves cleanly
    const okAttempt = await fetch(`${inbox.url}/decide`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        _csrf: inbox.csrfToken,
        approvalId: "apr_live_1",
        expectedDigest: digest,
        approverToken: "tok_alex_approver",
        action: "approve",
      }),
    });
    assert.equal(okAttempt.status, 200);
    const okHtml = await okAttempt.text();
    assert.match(okHtml, /Recorded approved for apr_live_1 by alex\.reviewer/u);
    assert.deepEqual(forwarded, [{ url: "http://127.0.0.1:19999/admin/approvals/apr_live_1/approve", auth: "Bearer tok_alex_approver" }]);
  } finally {
    await inbox.close();
  }
});

test("approvals-inbox renders B37 multi-approver progress, votes, requested_by, and may_still_decide", () => {
  const review: GuardReviewItem = {
    id: "apr_b37_1",
    tool: "razorpay",
    operation: "refund",
    agent: "support-bot",
    rule: "committee-approval",
    arguments: ["map", { amount: ["int", "150000"], payment_id: ["str", "pay_42"] }],
    approvals_needed: 2,
    approvals_given: 1,
    votes: [{ approver: "asha", decision: "approve", role: "committee", at_ms: "1765190400000" }],
    requested_by: ["ravi"],
    may_still_decide: ["meena", "vikram"],
    expires_at_ms: "1765276800000",
  };

  const summary = summarizeReview(review);
  assert.equal(summary.approvalsNeeded, 2);
  assert.equal(summary.approvalsGiven, 1);
  assert.deepEqual(summary.requestedBy, ["ravi"]);
  assert.deepEqual(summary.mayStillDecide, ["meena", "vikram"]);
  assert.equal(summary.votes?.length, 1);
  assert.equal(summary.votes?.[0].approver, "asha");
  assert.equal(summary.votes?.[0].decision, "approve");

  const html = renderInboxHtml({
    nonce: "nonce123",
    csrf: "csrf123",
    reviews: [summary],
    guardUrl: "http://127.0.0.1:8082",
  });
  assert.doesNotMatch(html, /<script\b/iu);
  assert.match(html, /1 \/ 2/u);
  assert.match(html, /asha.*approve.*committee/u);
  assert.match(html, /Requested by \(excluded from voting\).*ravi/u);
  assert.match(html, /May still decide.*meena, vikram/u);
  assert.match(html, /href="\/intents"/u);

  const slackJson = JSON.stringify(buildSlackApprovalMessage(review, "http://127.0.0.1:8787"));
  assert.match(slackJson, /1 \/ 2/u);
  assert.match(slackJson, /meena, vikram/u);
  assert.match(slackJson, /geometer_approve/u);

  const teamsJson = JSON.stringify(buildTeamsApprovalMessage(review, "http://127.0.0.1:8787"));
  assert.match(teamsJson, /1 \/ 2/u);
  assert.match(teamsJson, /Action\.Submit/u);
});

test("two-way Slack webhook handler verifies signature + timestamp, rejects unknown users, and forwards signed /admin/notify", async () => {
  const nowMs = 1_765_190_400_000;
  const nowSec = Math.floor(nowMs / 1000);
  const slackSecret = "slack-signing-secret-xyz";
  const notifySecret = "guard-notify-secret-asha";
  const forwardedCalls: { url: string; sig: string; raw: string; body: Record<string, unknown> }[] = [];

  const config: WebhookBridgeConfig = {
    guardAdminUrl: "http://127.0.0.1:8082",
    slackSigningSecret: slackSecret,
    userMap: {
      U_ASHA_1: { approverId: "asha", notifySecret },
    },
    nowMs: () => nowMs,
    nonceFn: () => "nonce-slack-001",
    fetchImpl: async (url, init) => {
      const raw = String(init?.body ?? "");
      const sig = new Headers(init?.headers).get("x-geo-signature") ?? "";
      forwardedCalls.push({ url: String(url), sig, raw, body: JSON.parse(raw) });
      return new Response(JSON.stringify({ id: "apr_b37_1", state: "approved", approver: "asha" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  };

  const makeSlackBody = (userId: string) =>
    new URLSearchParams({
      payload: JSON.stringify({
        user: { id: userId },
        actions: [
          {
            action_id: "geometer_approve",
            value: JSON.stringify({ approval_id: "apr_b37_1", decision: "approve" }),
          },
        ],
      }),
    }).toString();

  const signSlack = (ts: number, body: string) =>
    `v0=${createHmac("sha256", slackSecret).update(`v0:${ts}:${body}`).digest("hex")}`;

  // 1. Invalid signature rejected 401
  const validBody = makeSlackBody("U_ASHA_1");
  const badSig = await handleSlackAction(
    {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": "v0=0000000000000000000000000000000000000000000000000000000000000000",
      },
      rawBody: validBody,
    },
    config,
  );
  assert.equal(badSig.status, 401);
  assert.equal(forwardedCalls.length, 0);

  // 2. Stale timestamp (> 5 min) rejected 401
  const staleTs = nowSec - 301;
  assert.equal(verifySlackRequestSignature(slackSecret, String(staleTs), validBody, signSlack(staleTs, validBody), nowSec), false);
  const staleRes = await handleSlackAction(
    {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": String(staleTs),
        "x-slack-signature": signSlack(staleTs, validBody),
      },
      rawBody: validBody,
    },
    config,
  );
  assert.equal(staleRes.status, 401);

  // 3. Unknown Slack user rejected 403
  const unknownBody = makeSlackBody("U_STRANGER_99");
  const unknownRes = await handleSlackAction(
    {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": signSlack(nowSec, unknownBody),
      },
      rawBody: unknownBody,
    },
    config,
  );
  assert.equal(unknownRes.status, 403);
  assert.equal(forwardedCalls.length, 0);

  // 4. Verified allowlisted user forwards properly signed POST /admin/notify
  const okRes = await handleSlackAction(
    {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": signSlack(nowSec, validBody),
      },
      rawBody: validBody,
    },
    config,
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.ok, true);
  assert.equal(forwardedCalls.length, 1);
  assert.equal(forwardedCalls[0].url, "http://127.0.0.1:8082/admin/notify");
  assert.deepEqual(forwardedCalls[0].body, {
    approval: "apr_b37_1",
    decision: "approve",
    approver: "asha",
    at_ms: String(nowMs),
    nonce: "nonce-slack-001",
  });
  const expected = signGuardNotifyPayload(notifySecret, forwardedCalls[0].body as any);
  assert.equal(forwardedCalls[0].sig, expected.signature);
});

test("two-way Teams webhook handler verifies HMAC / Geometer signature, rejects unknown users, and forwards signed /admin/notify", async () => {
  const nowMs = 1_765_190_500_000;
  const nowSec = Math.floor(nowMs / 1000);
  const teamsSecret = "teams-hmac-secret-key-123";
  const notifySecret = "guard-notify-secret-meena";
  const forwarded: { url: string; sig: string; body: Record<string, unknown> }[] = [];

  const config: WebhookBridgeConfig = {
    guardAdminUrl: "http://127.0.0.1:8082",
    teamsHmacSecret: teamsSecret,
    userMap: {
      "aad-meena-42": { approverId: "meena", notifySecret },
    },
    nowMs: () => nowMs,
    nonceFn: () => "nonce-teams-002",
    fetchImpl: async (url, init) => {
      const raw = String(init?.body ?? "");
      const sig = new Headers(init?.headers).get("x-geo-signature") ?? "";
      forwarded.push({ url: String(url), sig, body: JSON.parse(raw) });
      return new Response(JSON.stringify({ id: "apr_b37_1", state: "denied", approver: "meena" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  };

  const teamsBody = JSON.stringify({
    from: { aadObjectId: "aad-meena-42", name: "Meena" },
    value: { approval_id: "apr_b37_1", decision: "deny" },
  });
  const teamsHmac = createHmac("sha256", Buffer.from(teamsSecret, "utf8")).update(teamsBody, "utf8").digest("base64");
  assert.equal(verifyTeamsRequestSignature(teamsSecret, teamsBody, { authorization: `HMAC ${teamsHmac}` }, nowSec), true);

  // Invalid HMAC -> 401
  const badRes = await handleTeamsAction(
    { headers: { authorization: "HMAC invalid==" }, rawBody: teamsBody },
    config,
  );
  assert.equal(badRes.status, 401);

  // Unknown Teams user -> 403
  const unknownBody = JSON.stringify({
    from: { aadObjectId: "aad-outsider" },
    value: { approval_id: "apr_b37_1", decision: "approve" },
  });
  const unknownSigned = signWebhookPayload(teamsSecret, nowSec, unknownBody);
  const unknownRes = await handleTeamsAction(
    {
      headers: {
        "x-geometer-signature": unknownSigned.signature,
        "x-geometer-timestamp": unknownSigned.timestamp,
      },
      rawBody: unknownBody,
    },
    config,
  );
  assert.equal(unknownRes.status, 403);
  assert.equal(forwarded.length, 0);

  // Valid Teams HMAC -> signed POST /admin/notify
  const okRes = await handleTeamsAction(
    { headers: { authorization: `HMAC ${teamsHmac}` }, rawBody: teamsBody },
    config,
  );
  assert.equal(okRes.status, 200);
  assert.equal(forwarded.length, 1);
  assert.deepEqual(forwarded[0].body, {
    approval: "apr_b37_1",
    decision: "deny",
    approver: "meena",
    at_ms: String(nowMs),
    nonce: "nonce-teams-002",
  });
  const expected = signGuardNotifyPayload(notifySecret, forwarded[0].body as any);
  assert.equal(forwarded[0].sig, expected.signature);
});

test("unresolved OUTCOME_UNKNOWN intents view renders verification warning and resolves via admin credential", async () => {
  const sampleIntents: GuardIntentItem[] = [
    {
      intent: "intent:fa8690f73eaf3d0bf595ede05afa4191ba220087f250a549812e8ce816736da9",
      state: "outcome_unknown",
      operation: "refund",
      detail: "the provider answered 500",
      idempotency_key: "geo-fa8690f73eaf3d0bf595ede05afa4191-0",
      attempts: 1,
      first_dispatch_ms: "1765190400000",
    },
    {
      intent: "intent:1111111111111111111111111111111111111111111111111111111111111111",
      state: "reconciled",
      operation: "refund",
    },
  ];

  const seenCalls: { url: string; method: string; auth: string; body?: unknown }[] = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    seenCalls.push({ url: u, method, auth, body });
    if (u.endsWith("/admin/intents")) {
      return new Response(JSON.stringify({ intents: sampleIntents }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (u.endsWith("/admin/intents/resolve")) {
      return new Response(JSON.stringify({ intent: body.intent, state: body.resolution === "happened" ? "reconciled" : "rejected_without_effect" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const uncertain = await fetchUncertainIntents({
    guardAdminUrl: "http://127.0.0.1:8082",
    adminToken: "tok_admin_only",
    fetchImpl: fakeFetch,
  });
  assert.equal(uncertain.length, 1);
  assert.equal(uncertain[0].state, "outcome_unknown");

  const html = renderIntentsHtml({
    nonce: "n1",
    csrf: "c1",
    intents: uncertain,
    guardUrl: "http://127.0.0.1:8082",
  });
  assert.doesNotMatch(html, /<script\b/iu);
  assert.match(html, /Only choose did_not_happen after verifying at the upstream API/u);
  assert.ok(html.includes(uncertain[0].intent));
  assert.match(html, /action="\/intents\/resolve"/u);

  const resolved = await resolveUncertainIntent({
    guardAdminUrl: "http://127.0.0.1:8082",
    adminToken: "tok_admin_only",
    intent: uncertain[0].intent,
    resolution: "happened",
    fetchImpl: fakeFetch,
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.body.state, "reconciled");
  assert.equal(seenCalls[1].auth, "Bearer tok_admin_only");
  assert.deepEqual(seenCalls[1].body, { intent: uncertain[0].intent, resolution: "happened" });
});
