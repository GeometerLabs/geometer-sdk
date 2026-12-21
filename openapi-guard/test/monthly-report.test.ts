// Engagement 5: Monthly Executive Guard Report & Paginated export-record tests (pure in-memory, zero TCP sockets required).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportRecord, fetchAllDecisions } from "../export-record.ts";
import {
  buildMonthlyReport,
  renderMonthlyReportHtml,
  renderMonthlyReportMarkdown,
  runMonthlyReportCli,
} from "../monthly-report.ts";
import { captureIo, tempDir } from "./helpers.ts";

type Obj = Record<string, any>;

function makeDecision(seq: number, opts: Partial<Obj> = {}): Obj {
  return {
    id: `gd-${String(seq).padStart(5, "0")}`,
    at_ms: String(1762000000000 + seq * 1000),
    outcome: "allow",
    dispatched: true,
    operation: "create_refund",
    call: `sha256:${String(seq).padStart(64, "0")}`,
    principal: { workload: "support-bot" },
    reasons: ["dispatched once; the provider answered 201"],
    evaluations: [],
    arguments: { amount: ["int", "5000"], charge_id: ["str", `ch_${seq}`] },
    policy_digest: "sha256:" + "a".repeat(64),
    ...opts,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Paginated export-record.ts tests
// ---------------------------------------------------------------------------------------------------------------------------------------------

test("fetchAllDecisions follows ?after_seq=<n>&limit=500 pagination loops and remains backward-compatible with legacy Guards", async () => {
  const seenUrls: string[] = [];
  const all = Array.from({ length: 1200 }, (_, i) => makeDecision(i + 1));

  // Paginated Guard returning 500 items per page with has_more & next_after_seq
  const paginatedFetch: typeof fetch = async (input) => {
    const u = new URL(String(input));
    seenUrls.push(`${u.pathname}${u.search}`);
    const limit = Number(u.searchParams.get("limit") ?? 500);
    const after = Number(u.searchParams.get("after_seq") ?? 0);
    const slice = all.slice(after, after + limit);
    const next = after + slice.length;
    const hasMore = next < all.length;
    return new Response(
      JSON.stringify({ decisions: slice, has_more: hasMore, ...(hasMore ? { next_after_seq: next } : {}) }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const paged = await fetchAllDecisions("http://127.0.0.1:8082", "tok", { fetchImpl: paginatedFetch });
  assert.equal(paged.decisions.length, 1200);
  assert.equal(paged.paginated, true);
  assert.equal(paged.truncated, false);
  assert.equal(paged.pages, 3);
  assert.deepEqual(seenUrls, [
    "/admin/decisions?limit=500",
    "/admin/decisions?after_seq=500&limit=500",
    "/admin/decisions?after_seq=1000&limit=500",
  ]);

  // Legacy Guard returning { decisions: [...] } without has_more
  const legacyObj = await fetchAllDecisions("http://127.0.0.1:8082", "tok", {
    fetchImpl: async () => new Response(JSON.stringify({ decisions: all.slice(0, 3) }), { status: 200 }),
  });
  assert.equal(legacyObj.decisions.length, 3);
  assert.equal(legacyObj.paginated, false);
  assert.equal(legacyObj.pages, 1);

  // Legacy Guard returning a flat array [...]
  const legacyArray = await fetchAllDecisions("http://127.0.0.1:8082", "tok", {
    fetchImpl: async () => new Response(JSON.stringify(all.slice(0, 2)), { status: 200 }),
  });
  assert.equal(legacyArray.decisions.length, 2);
  assert.equal(legacyArray.paginated, false);
  assert.equal(legacyArray.pages, 1);

  // Safety guard against a broken server repeating the same next_after_seq cursor
  const loopSafe = await fetchAllDecisions("http://127.0.0.1:8082", "tok", {
    fetchImpl: async () =>
      new Response(JSON.stringify({ decisions: [all[0]], has_more: true, next_after_seq: 1 }), { status: 200 }),
  });
  assert.equal(loopSafe.truncated, true);
  assert.equal(loopSafe.decisions.length, 1);
});

test("exportRecord with paginated Guard drains >500 decisions across pages without false record_gap", async () => {
  const dir = tempDir();
  const stateFile = join(dir, "state.json");
  let decisions = Array.from({ length: 10 }, (_, i) => makeDecision(i + 1));

  const mockFetch: typeof fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === "/admin/decisions") {
      const limit = Number(u.searchParams.get("limit") ?? 500);
      const after = Number(u.searchParams.get("after_seq") ?? 0);
      const slice = decisions.slice(after, after + limit);
      const next = after + slice.length;
      const hasMore = next < decisions.length;
      return new Response(
        JSON.stringify({ decisions: slice, has_more: hasMore, ...(hasMore ? { next_after_seq: next } : {}) }),
        { status: 200 },
      );
    }
    if (u.pathname === "/admin/approvals") return new Response(JSON.stringify({ approvals: [] }), { status: 200 });
    return new Response(JSON.stringify({ intents: [] }), { status: 200 });
  };

  const out1 = join(dir, "exp1");
  const r1 = await exportRecord({ admin: "http://127.0.0.1:8082", token: "t", out: out1, stateFile, fetchImpl: mockFetch });
  assert.equal(r1.lines, 10);
  assert.equal(r1.windowFull, false);

  // Add 650 more decisions (>500): paginated Guard drains all 660 without losing any -> 0 record_gap
  for (let i = 11; i <= 660; i++) decisions.push(makeDecision(i));
  const out2 = join(dir, "exp2");
  const r2 = await exportRecord({ admin: "http://127.0.0.1:8082", token: "t", out: out2, stateFile, fetchImpl: mockFetch });
  assert.equal(r2.lines, 650);
  assert.equal(r2.windowFull, false);
  assert.equal(r2.gap, undefined);
  assert.equal(r2.pages, 2);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Engagement 5 Monthly Executive Guard Report tests
// ---------------------------------------------------------------------------------------------------------------------------------------------

async function buildSampleExportDir(): Promise<string> {
  const dir = tempDir();
  const out = join(dir, "export-2026-11");
  const policyDigest = "sha256:" + "b".repeat(64);

  const decisions: Obj[] = [
    makeDecision(1, { outcome: "allow", dispatched: true, operation: "create_refund", principal: { workload: "support-bot" }, policy_digest: policyDigest }),
    makeDecision(2, { outcome: "allow", dispatched: false, operation: "create_refund", reasons: ["intent already confirmed: the recorded reply is returned"], policy_digest: policyDigest }),
    makeDecision(3, { outcome: "deny", dispatched: false, operation: "create_refund", evaluations: [{ rule: "create_refund-amount-bound", decision: "deny", reason: "above max 50000" }], policy_digest: policyDigest }),
    makeDecision(4, { outcome: "deny", dispatched: false, operation: "create_refund", evaluations: [{ rule: "create_refund-amount-bound", decision: "deny", reason: "above max 50000" }], policy_digest: policyDigest }),
    makeDecision(5, { outcome: "deny", dispatched: false, operation: "create_transfer", principal: { workload: "ops-bot" }, evaluations: [{ rule: "create_transfer-forbidden", decision: "deny", reason: "forbidden" }], policy_digest: policyDigest }),
    makeDecision(6, { outcome: "hold", dispatched: false, operation: "create_refund", approval: "ap-1", evaluations: [{ rule: "create_refund-needs-approval", decision: "hold", reason: "above threshold" }], policy_digest: policyDigest }),
    makeDecision(7, { outcome: "allow", dispatched: true, operation: "create_refund", reasons: ["upstream reply lost: outcome unknown"], policy_digest: policyDigest }),
    makeDecision(8, { outcome: "allow", dispatched: false, operation: "create_refund", reasons: ["the provider was unreachable: nothing was sent"], policy_digest: policyDigest }),
  ];

  const approvals = [
    { id: "ap-1", state: "approved" },
    { id: "ap-2", state: "denied" },
    { id: "ap-3", state: "pending" },
  ];
  const intents = [{ id: "intent:1", state: "outcome_unknown" }];

  await exportRecord({
    admin: "http://127.0.0.1:8082",
    token: "t",
    out,
    fetchImpl: async (input) => {
      const u = new URL(String(input));
      if (u.pathname === "/admin/decisions") return new Response(JSON.stringify({ decisions }), { status: 200 });
      if (u.pathname === "/admin/approvals") return new Response(JSON.stringify({ approvals }), { status: 200 });
      return new Response(JSON.stringify({ intents }), { status: 200 });
    },
  });

  // Add optional evidence pack + anchor
  mkdirSync(join(out, "evidence"), { recursive: true });
  writeFileSync(join(out, "evidence", "evidence-pack.json"), JSON.stringify({ entries: [{ seq: 1, policy_digest: policyDigest }] }));
  writeFileSync(join(out, "evidence", "anchor.json"), JSON.stringify({ root: "sha256:abc", policy_digest: policyDigest }));
  return out;
}

test("monthly-report computes exact metrics, top blocked rules, policy digest, manifest verification, and honest not_run when geo-verify is absent", async () => {
  const exportDir = await buildSampleExportDir();
  const data = buildMonthlyReport({
    exportDir,
    client: "Brightside Commerce",
    period: "2026-11",
    verifierBin: "", // explicitly absent so we verify honest `not_run`
  });

  assert.equal(data.client, "Brightside Commerce");
  assert.equal(data.period, "2026-11");
  assert.equal(data.counts.total_calls, 8);
  assert.equal(data.counts.sent, 1);
  assert.equal(data.counts.replayed, 1);
  assert.equal(data.counts.refused, 3);
  assert.equal(data.counts.held, 1);
  assert.equal(data.counts.unknown, 1);
  assert.equal(data.counts.not_sent, 1);
  assert.equal(data.counts.record_gaps, 0);

  assert.deepEqual(data.approvals, { total: 3, pending: 1, approved: 1, denied: 1, consumed: 0, expired: 0 });
  assert.equal(data.open_unknown_intents, 1);
  assert.deepEqual(data.policy_digests, ["sha256:" + "b".repeat(64)]);
  assert.equal(data.manifest_check.status, "verified");
  assert.equal(data.manifest_check.checked, 5);
  assert.equal(data.evidence_verification.current_anchor_check.status, "not_run");

  assert.equal(data.top_blocked_rules[0]!.rule, "create_refund-amount-bound");
  assert.equal(data.top_blocked_rules[0]!.count, 2);
  assert.equal(data.top_blocked_rules[1]!.rule, "create_transfer-forbidden");
  assert.equal(data.top_blocked_rules[1]!.count, 1);

  const md = renderMonthlyReportMarkdown(data);
  assert.match(md, /Monthly Executive Guard Report — Brightside Commerce \(2026-11\)/u);
  assert.match(md, /OUTCOME_UNKNOWN/u);
  assert.match(md, /create_refund-amount-bound/u);
  assert.match(md, /not_run/u);

  const html = renderMonthlyReportHtml(data);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'/u);
  assert.doesNotMatch(html, /<script\b/iu);
  assert.doesNotMatch(html, /\bon[a-z]+\s*=/iu);
  assert.match(html, /@media print/u);
  assert.match(html, /OUTCOME_UNKNOWN/u);
});

test("monthly-report surfaces record_gap warnings, manifest mismatches, and --prev-anchor verification results", async () => {
  const exportDir = await buildSampleExportDir();
  const prevAnchor = join(tempDir(), "prev-anchor.json");
  writeFileSync(prevAnchor, JSON.stringify({ root: "sha256:earlier" }));

  // Inject a record_gap line into record.jsonl (which also triggers manifest mismatch!)
  const recPath = join(exportDir, "record.jsonl");
  const gapLine = JSON.stringify({
    seq: 1,
    time: "2026-11-10T00:00:00.000Z",
    agent: "",
    operation: "",
    outcome: "record_gap",
    why: "Guard lists only its 500 most recent decisions, so 42 calls fell out of the list.",
    call: "",
    arguments: { last_read: "2026-11-01T00:00:00.000Z", oldest_shown: "2026-11-10T00:00:00.000Z" },
  });
  writeFileSync(recPath, `${gapLine}\n${readFileSync(recPath, "utf8")}`);

  const data = buildMonthlyReport({
    exportDir,
    client: "Acme <Corp>",
    period: "2026-11",
    prevAnchorPath: prevAnchor,
    verifier: (_pack, anchor) =>
      anchor === prevAnchor
        ? { status: "invalid", detail: "INVALID: early entry modified", anchor_path: anchor }
        : { status: "verified", detail: "VERIFIED against current anchor", anchor_path: anchor },
  });

  assert.equal(data.counts.record_gaps, 1);
  assert.equal(data.counts.total_calls, 8, "record_gap is excluded from total_calls");
  assert.equal(data.record_gap_warnings.length, 1);
  assert.equal(data.manifest_check.status, "mismatch");
  assert.equal(data.evidence_verification.current_anchor_check.status, "verified");
  assert.equal(data.evidence_verification.prev_anchor_check?.status, "invalid");

  const html = renderMonthlyReportHtml(data);
  assert.match(html, /RECORD GAP/u);
  assert.match(html, /MANIFEST MISMATCH/u);
  assert.match(html, /PRIOR-ANCHOR CONTINUITY INVALID/u);
  assert.ok(html.includes("Acme &lt;Corp&gt;"));
});

test("monthly-report CLI writes monthly-report.html, monthly-report.md, and monthly-report.json", async () => {
  const exportDir = await buildSampleExportDir();
  const outDir = join(tempDir(), "monthly-out");
  const io = captureIo();
  const code = runMonthlyReportCli(["--export-dir", exportDir, "--client", "Brightside", "--period", "2026-11", "--out", outDir], io);
  assert.equal(code, 0, io.err_.join("\n"));
  assert.equal(existsSync(join(outDir, "monthly-report.html")), true);
  assert.equal(existsSync(join(outDir, "monthly-report.md")), true);
  assert.equal(existsSync(join(outDir, "monthly-report.json")), true);
  const parsed = JSON.parse(readFileSync(join(outDir, "monthly-report.json"), "utf8"));
  assert.equal(parsed.counts.total_calls, 8);

  // Missing --export-dir -> exit 2
  assert.equal(runMonthlyReportCli([], captureIo()), 2);
});
