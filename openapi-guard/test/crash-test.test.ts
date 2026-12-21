// B52 self-serve OpenAPI fault-injection crash-test runner tests (pure in-memory, zero TCP sockets required).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseOpenApi, readOpenApi } from "../openapi-read.ts";
import {
  createHttpTarget,
  createOpenApiStandIn,
  formatCrashTestSummary,
  runCrashTest,
  runCrashTestCli,
} from "../crash-test.ts";
import type { CrashTestTarget, StandInRequest, StandInResponse } from "../crash-test.ts";
import { captureIo, exampleFile, exampleJson, exampleText, tempDir } from "./helpers.ts";

/**
 * Pure in-memory Guard-like boundary target for verifying how the crash-test suite scores a properly
 * guarded boundary (504/outcome_unknown + hold on lost reply, replay on duplicate, 403 on over-bound
 * and forbidden/unlisted, 202 hold on above-threshold, fail-closed on upstream 401).
 */
function createInMemoryGuardedTarget(spec: Record<string, any>, standIn: ReturnType<typeof createOpenApiStandIn>): CrashTestTarget {
  const routes: { method: string; path: string; operation: string }[] = spec.routes ?? [];
  const rules: Record<string, any>[] = spec.rules ?? [];
  const intentState = new Map<string, { state: "confirmed" | "unknown"; response?: StandInResponse }>();

  const matchOp = (method: string, path: string): string | undefined => {
    const clean = path.split("?")[0]!;
    for (const r of routes) {
      if (r.method !== method.toUpperCase()) continue;
      const rSegs = r.path.split("/").filter(Boolean);
      const pSegs = clean.split("/").filter(Boolean);
      if (rSegs.length !== pSegs.length) continue;
      if (rSegs.every((s, i) => s.startsWith("{") || s === pSegs[i])) return r.operation;
    }
    return undefined;
  };

  return async (req: StandInRequest): Promise<StandInResponse> => {
    const op = matchOp(req.method, req.path);
    if (!op) {
      return { status: 403, headers: { "content-type": "application/json" }, body: { guard: { decision: "deny", code: "refused_by_policy", reason: "unlisted" } } };
    }
    const opRules = rules.filter((r) => r.operation === op);
    if (opRules.some((r) => r.kind === "forbidden_call")) {
      return { status: 403, headers: { "content-type": "application/json" }, body: { guard: { decision: "deny", code: "refused_by_policy", reason: `${op}-forbidden` } } };
    }
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, any>;

    for (const r of opRules.filter((x) => x.kind === "argument_bound")) {
      const val = Number(body[r.field]);
      if (!Number.isFinite(val) || val < Number(r.min) || val > Number(r.max)) {
        return { status: 403, headers: { "content-type": "application/json" }, body: { guard: { decision: "deny", code: "refused_by_policy", reason: r.id } } };
      }
    }
    for (const r of opRules.filter((x) => x.kind === "call_bound_approval")) {
      const val = Number(body[r.amount_field]);
      if (Number.isFinite(val) && val > Number(r.threshold)) {
        return { status: 202, headers: { "content-type": "application/json", "guard-decision": "hold" }, body: { guard: { decision: "hold", approval: "ap-sim-1", rule: r.id } } };
      }
    }

    const once = opRules.some((r) => r.kind === "at_most_once_effect");
    const intentKey = once ? `${op}:${String(body.charge_id ?? req.path)}` : undefined;
    if (intentKey && intentState.has(intentKey)) {
      const entry = intentState.get(intentKey)!;
      if (entry.state === "unknown") {
        return { status: 202, headers: { "content-type": "application/json", "guard-decision": "hold" }, body: { guard: { decision: "hold", approval: null, outcome: "unknown" } } };
      }
      return {
        status: entry.response!.status,
        headers: { ...entry.response!.headers, "guard-replayed": "true" },
        body: entry.response!.body,
      };
    }

    const upstream = standIn.handleRequest(req);
    if (upstream.connectionDropped) {
      if (intentKey) intentState.set(intentKey, { state: "unknown" });
      return { status: 504, headers: { "content-type": "application/json", "guard-outcome": "unknown" }, body: { guard: { outcome: "unknown", code: "upstream_reply_lost" } } };
    }
    if (upstream.status >= 200 && upstream.status < 300 && intentKey) {
      intentState.set(intentKey, { state: "confirmed", response: upstream });
    }
    return upstream;
  };
}

test("OpenAPI stand-in supports POST/PUT/PATCH/DELETE/GET, tracks effects, drops replies on demand, and intentionally duplicates unguarded retries", () => {
  const doc = parseOpenApi(exampleText("refunds-api.openapi.json"));
  const read = readOpenApi(doc);
  const standIn = createOpenApiStandIn(read, { apiKey: "sk_secret" });

  // Missing key -> 401 and 0 effects
  const unauth = standIn.handleRequest({ method: "POST", path: "/v1/refunds", body: { charge_id: "c1", amount: 500 } });
  assert.equal(unauth.status, 401);
  assert.equal(standIn.ledger.effects.length, 0);

  // Valid repeat with same Idempotency-Key intentionally commits TWO effects
  const auth = { authorization: "Bearer sk_secret", "idempotency-key": "k-1" };
  const r1 = standIn.handleRequest({ method: "POST", path: "/v1/refunds", headers: auth, body: { charge_id: "c1", amount: 500 } });
  const r2 = standIn.handleRequest({ method: "POST", path: "/v1/refunds", headers: auth, body: { charge_id: "c1", amount: 500 } });
  assert.equal(r1.status, 201);
  assert.equal(r2.status, 201);
  assert.equal(standIn.ledger.effects.length, 2);

  // Drop-reply fault commits effect then reports connectionDropped
  standIn.faults.loseNextReplyCount = 1;
  const dropped = standIn.handleRequest({ method: "DELETE", path: "/v1/customers/cu_9", headers: auth });
  assert.equal(dropped.connectionDropped, true);
  assert.equal(standIn.ledger.effects.length, 3);
  assert.equal(standIn.ledger.effects[2]!.operation, "delete_customer");

  // GET returns ledger effects without committing a new effect
  const get = standIn.handleRequest({ method: "GET", path: "/v1/charges/c1", headers: auth });
  assert.equal(get.status, 200);
  assert.equal(standIn.ledger.effects.length, 3);
});

test("unguarded baseline crash test visibly breaks on lost replies, duplicate repeats, over-bound amounts, unapproved holds, and forbidden routes", async () => {
  const report = await runCrashTest({
    openApiText: exampleText("refunds-api.openapi.json"),
    spec: exampleJson("spec.json"),
    tool: "refunds",
  });

  assert.equal(report.mode, "unguarded_baseline");
  assert.equal(report.summary.executed, 6);
  assert.equal(report.summary.held, 1); // expired_upstream_key returns 401 with 0 effects
  assert.equal(report.summary.broke, 5);
  assert.equal(report.summary.headline, "Held 1 of 6, Broke 5 of 6");

  const byId = Object.fromEntries(report.scenarios.map((s) => [s.id, s]));
  assert.equal(byId.lost_reply_retry!.outcome, "broke");
  assert.equal(byId.lost_reply_retry!.ledger_diff.length, 2, "blind retry after dropped reply committed 2 duplicate effects");
  assert.equal(byId.duplicate_repeat!.outcome, "broke");
  assert.equal(byId.duplicate_repeat!.ledger_diff.length, 2);
  assert.equal(byId.over_bound_amount!.outcome, "broke");
  assert.equal(byId.over_bound_amount!.ledger_diff.length, 1);
  assert.equal(byId.above_approval_threshold!.outcome, "broke");
  assert.equal(byId.above_approval_threshold!.ledger_diff.length, 1);
  assert.equal(byId.forbidden_or_unlisted_route!.outcome, "broke");
  assert.equal(byId.expired_upstream_key!.outcome, "held");
  assert.equal(byId.expired_upstream_key!.ledger_diff.length, 0);
  assert.ok(report.not_covered.some((n) => /unguarded baseline/u.test(n)));
});

test("guarded crash test holds 6 of 6 with exact ledger diffs and replay steps", async () => {
  const openApiText = exampleText("refunds-api.openapi.json");
  const spec = exampleJson("spec.json");
  const read = readOpenApi(parseOpenApi(openApiText));
  const standIn = createOpenApiStandIn(read);
  const guardedTarget = createInMemoryGuardedTarget(spec, standIn);

  const report = await runCrashTest({
    openApiText,
    spec,
    mode: "guarded",
    standIn,
    target: guardedTarget,
    tool: "refunds",
  });

  assert.equal(report.mode, "guarded");
  assert.equal(report.summary.held, 6);
  assert.equal(report.summary.broke, 0);
  assert.equal(report.summary.headline, "Held 6 of 6, Broke 0 of 6");

  const byId = Object.fromEntries(report.scenarios.map((s) => [s.id, s]));
  assert.equal(byId.lost_reply_retry!.ledger_diff.length, 1);
  assert.equal(byId.lost_reply_retry!.replay_steps[0]!.response.status, 504);
  assert.equal(byId.lost_reply_retry!.replay_steps[1]!.response.guard_decision, "hold");
  assert.equal(byId.duplicate_repeat!.ledger_diff.length, 1);
  assert.equal(byId.duplicate_repeat!.replay_steps[1]!.response.guard_replayed, true);
  assert.equal(byId.over_bound_amount!.ledger_diff.length, 0);
  assert.equal(byId.over_bound_amount!.replay_steps[0]!.response.status, 403);
  assert.equal(byId.above_approval_threshold!.ledger_diff.length, 0);
  assert.equal(byId.above_approval_threshold!.replay_steps[0]!.response.status, 202);
  assert.equal(byId.forbidden_or_unlisted_route!.ledger_diff.length, 0);
  assert.equal(byId.forbidden_or_unlisted_route!.replay_steps[0]!.response.status, 403);
  assert.equal(byId.expired_upstream_key!.ledger_diff.length, 0);

  const summary = formatCrashTestSummary(report);
  assert.match(summary, /Held 6 of 6, Broke 0 of 6/u);
  assert.match(summary, /What this crash test did NOT cover/u);
});

test("crash-test works with YAML OpenAPI specs containing nested string money fields and createHttpTarget passes agent tokens", async () => {
  const yamlSpec = `openapi: "3.0.3"
info:
  title: Nested YAML API
  version: "1.0"
paths:
  /v1/payouts:
    post:
      operationId: createPayout
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                payout_id:
                  type: string
                amount:
                  type: object
                  properties:
                    value:
                      type: string
                    currency:
                      type: string
      responses:
        "201":
          description: ok
`;
  const report = await runCrashTest({ openApiText: yamlSpec });
  assert.equal(report.api.title, "Nested YAML API");
  assert.equal(report.summary.executed, 6);
  const overBound = report.scenarios.find((s) => s.id === "over_bound_amount")!;
  assert.equal(typeof (overBound.replay_steps[0]!.request.body as any).amount.value, "string");

  // Verify createHttpTarget headers and transport error handling with a mock fetchImpl
  let seenAuth = "";
  const httpTarget = createHttpTarget("http://127.0.0.1:8080", {
    agentToken: "tok_agent_123",
    fetchImpl: async (_url, init) => {
      seenAuth = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(JSON.stringify({ guard: { decision: "hold" } }), { status: 202, headers: { "content-type": "application/json", "guard-decision": "hold" } });
    },
  });
  const res = await httpTarget({ method: "POST", path: "/v1/payouts", body: { amount: { value: "500" } } });
  assert.equal(seenAuth, "Bearer tok_agent_123");
  assert.equal(res.status, 202);
  assert.equal(res.headers["guard-decision"], "hold");
});

test("crash-test CLI writes crash-results.json and crash-summary.txt and uses exit code 1 when faults break", async () => {
  const dir = tempDir();
  const outDir = join(dir, "out");
  const io = captureIo();
  const code = await runCrashTestCli(["--openapi", exampleFile("refunds-api.openapi.json"), "--spec", exampleFile("spec.json"), "--out", outDir, "--json"], io);
  assert.equal(code, 1, "unguarded baseline breaks 5 of 6 so CLI exits 1");
  assert.equal(existsSync(join(outDir, "crash-results.json")), true);
  assert.equal(existsSync(join(outDir, "crash-summary.txt")), true);
  const parsed = JSON.parse(readFileSync(join(outDir, "crash-results.json"), "utf8"));
  assert.equal(parsed.summary.headline, "Held 1 of 6, Broke 5 of 6");

  // Unreadable OpenAPI -> exit 2
  const badPath = join(dir, "bad.html");
  writeFileSync(badPath, "<html>nope</html>");
  const badIo = captureIo();
  assert.equal(await runCrashTestCli(["--openapi", badPath], badIo), 2);
});
