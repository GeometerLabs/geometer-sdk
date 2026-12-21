// Engagement 5: Monthly Executive Guard Report Generator.
//
//   node companies/monthly-report.ts --export-dir <dir> [--client "Acme Corp"] [--period 2026-11]
//        [--prev-anchor <earlier-anchor.json>] [--out <dir>]
//
// Reads a Guard review export (`record.jsonl`, `summary.txt`, `manifest.json`, optional `approvals.json`,
// `intents.json`, `decisions.json`, and optional `evidence/evidence-pack.json` + `evidence/anchor.json`),
// verifies the file manifest sha256 digests, runs `geo-verify` if installed (or reports `not_run` honestly
// when absent), computes executive metrics, and writes print-ready zero-JS `monthly-report.html`,
// `monthly-report.md`, and `monthly-report.json`.
//
// Zero external dependencies.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { findVerifier } from "./guard-binary.ts";
import type { Io } from "./openapi-to-spec.ts";
import type { RecordLine } from "./export-record.ts";

type Obj = Record<string, any>;

export type EvidenceCheckStatus = "verified" | "invalid" | "unverifiable" | "not_run" | "no_evidence_pack" | "error";

export interface EvidenceCheckResult {
  status: EvidenceCheckStatus;
  detail: string;
  anchor_path?: string;
}

export type VerifierRunner = (packPath: string, anchorPath: string | undefined) => EvidenceCheckResult;

export interface BlockedRuleMetric {
  rule: string;
  count: number;
  share_pct: number;
  operations: string[];
}

export interface BreakdownRow {
  name: string;
  total: number;
  sent: number;
  refused: number;
  held: number;
  replayed: number;
  not_sent: number;
  unknown: number;
}

export interface GapWarning {
  seq: number;
  from?: string;
  to?: string;
  message: string;
}

export interface ApprovalsSummary {
  total: number;
  pending: number;
  approved: number;
  denied: number;
  consumed: number;
  expired: number;
}

export interface ManifestCheck {
  status: "verified" | "mismatch" | "missing";
  checked: number;
  mismatches: string[];
}

export interface MonthlyReportData {
  schema: 1;
  generated_at: string;
  client: string;
  period: string;
  export_dir: string;
  time_range: { first?: string; last?: string };
  counts: {
    total_calls: number;
    sent: number;
    refused: number;
    held: number;
    replayed: number;
    not_sent: number;
    unknown: number;
    record_gaps: number;
  };
  approvals: ApprovalsSummary | null;
  open_unknown_intents: number | null;
  policy_digests: string[];
  refused_by_rule: BlockedRuleMetric[];
  top_blocked_rules: BlockedRuleMetric[];
  by_operation: BreakdownRow[];
  by_agent: BreakdownRow[];
  record_gap_warnings: GapWarning[];
  summary_txt_present: boolean;
  manifest_check: ManifestCheck;
  evidence_verification: {
    pack_present: boolean;
    anchor_present: boolean;
    prev_anchor_provided: boolean;
    verifier_available: boolean;
    current_anchor_check: EvidenceCheckResult;
    prev_anchor_check: EvidenceCheckResult | null;
  };
  honest_limitations: string[];
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sha256File(path: string): string {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

function tryReadJson(path: string): any | undefined {
  if (!existsSync(path)) return undefined;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

function extractDigests(obj: unknown, out: Set<string>): void {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (const item of obj) extractDigests(item, out);
    return;
  }
  const rec = obj as Obj;
  for (const key of ["policy_digest", "bundle_digest", "policy_sha256", "policy"]) {
    const val = rec[key];
    if (typeof val === "string" && /^(?:sha256:)?[0-9a-f]{16,}$/iu.test(val)) {
      out.add(val.startsWith("sha256:") ? val : `sha256:${val}`);
    }
  }
  for (const listKey of ["entries", "decisions"]) {
    if (Array.isArray(rec[listKey])) {
      for (const item of rec[listKey]) {
        if (item && typeof item === "object") {
          for (const key of ["policy_digest", "bundle_digest", "policy_sha256", "policy"]) {
            const val = (item as Obj)[key];
            if (typeof val === "string" && /^(?:sha256:)?[0-9a-f]{16,}$/iu.test(val)) {
              out.add(val.startsWith("sha256:") ? val : `sha256:${val}`);
            }
          }
        }
      }
    }
  }
}

export function defaultVerifierRunner(bin: string | undefined): VerifierRunner {
  return (packPath: string, anchorPath: string | undefined): EvidenceCheckResult => {
    if (!existsSync(packPath)) {
      return { status: "no_evidence_pack", detail: `Evidence pack not found at ${packPath}.` };
    }
    if (!bin) {
      return {
        status: "not_run",
        detail: "geo-verify binary was not found on PATH or GEO_VERIFY_BIN; evidence pack was NOT cryptographically verified.",
        ...(anchorPath ? { anchor_path: anchorPath } : {}),
      };
    }
    const args = anchorPath ? [packPath, "--anchor", anchorPath] : [packPath];
    const r = spawnSync(bin, args, { encoding: "utf8" });
    const output = (r.stdout || r.stderr || "").trim().replace(/\s+/gu, " ").slice(0, 300);
    if (r.status === 0) {
      return { status: "verified", detail: output || "VERIFIED", ...(anchorPath ? { anchor_path: anchorPath } : {}) };
    }
    if (r.status === 1) {
      return { status: "invalid", detail: output || "INVALID (tampering or anchor mismatch)", ...(anchorPath ? { anchor_path: anchorPath } : {}) };
    }
    if (r.status === 3) {
      return { status: "unverifiable", detail: output || "UNVERIFIABLE (no anchor)", ...(anchorPath ? { anchor_path: anchorPath } : {}) };
    }
    return { status: "error", detail: output || `geo-verify exited with code ${r.status ?? "unknown"}`, ...(anchorPath ? { anchor_path: anchorPath } : {}) };
  };
}

function verifyManifest(exportDir: string): ManifestCheck {
  const manifestPath = join(exportDir, "manifest.json");
  const manifest = tryReadJson(manifestPath);
  if (!manifest || !manifest.files || typeof manifest.files !== "object") {
    return { status: "missing", checked: 0, mismatches: [] };
  }
  const mismatches: string[] = [];
  let checked = 0;
  for (const [name, expected] of Object.entries(manifest.files as Record<string, string>)) {
    checked++;
    const full = join(exportDir, name);
    if (!existsSync(full)) {
      mismatches.push(`${name} (file missing)`);
      continue;
    }
    const actual = sha256File(full);
    if (actual !== expected) {
      mismatches.push(`${name} (expected ${expected}, got ${actual})`);
    }
  }
  return { status: mismatches.length === 0 ? "verified" : "mismatch", checked, mismatches };
}

function inferPeriod(lines: RecordLine[], fallback: Date): string {
  const times = lines
    .filter((l) => l.outcome !== "record_gap" && typeof l.time === "string" && l.time.length >= 7)
    .map((l) => l.time)
    .sort();
  if (times.length === 0) return fallback.toISOString().slice(0, 7);
  const firstMonth = times[0]!.slice(0, 7);
  const lastMonth = times.at(-1)!.slice(0, 7);
  return firstMonth === lastMonth ? firstMonth : `${firstMonth}..${lastMonth}`;
}

function buildBreakdown(lines: RecordLine[], keyFn: (l: RecordLine) => string): BreakdownRow[] {
  const map = new Map<string, BreakdownRow>();
  for (const l of lines) {
    if (l.outcome === "record_gap") continue;
    const key = keyFn(l) || "(unknown)";
    let row = map.get(key);
    if (!row) {
      row = { name: key, total: 0, sent: 0, refused: 0, held: 0, replayed: 0, not_sent: 0, unknown: 0 };
      map.set(key, row);
    }
    row.total++;
    if (l.outcome === "sent") row.sent++;
    else if (l.outcome === "refused") row.refused++;
    else if (l.outcome === "held") row.held++;
    else if (l.outcome === "replayed") row.replayed++;
    else if (l.outcome === "not_sent") row.not_sent++;
    else if (l.outcome === "unknown") row.unknown++;
  }
  return [...map.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

export function buildMonthlyReport(o: {
  exportDir: string;
  client?: string;
  period?: string;
  prevAnchorPath?: string;
  verifier?: VerifierRunner;
  verifierBin?: string | undefined;
  now?: () => Date;
}): MonthlyReportData {
  const now = o.now ?? (() => new Date());
  const exportDir = resolve(o.exportDir);
  const recordPath = join(exportDir, "record.jsonl");
  if (!existsSync(recordPath)) {
    throw new Error(`Export directory ${exportDir} is missing record.jsonl.`);
  }

  const rawRecord = readFileSync(recordPath, "utf8");
  const lines: RecordLine[] = rawRecord
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RecordLine);

  const decisionLines = lines.filter((l) => l.outcome !== "record_gap");
  const gapLines = lines.filter((l) => l.outcome === "record_gap");

  const countOf = (outcome: RecordLine["outcome"]) => decisionLines.filter((l) => l.outcome === outcome).length;
  const counts = {
    total_calls: decisionLines.length,
    sent: countOf("sent"),
    refused: countOf("refused"),
    held: countOf("held"),
    replayed: countOf("replayed"),
    not_sent: countOf("not_sent"),
    unknown: countOf("unknown"),
    record_gaps: gapLines.length,
  };

  // Refused by rule & top blocked rules
  const refusedMap = new Map<string, { count: number; ops: Set<string> }>();
  for (const l of decisionLines) {
    if (l.outcome !== "refused") continue;
    const rule = l.rule && l.rule.trim() !== "" ? l.rule : "(unlisted / policy)";
    let entry = refusedMap.get(rule);
    if (!entry) {
      entry = { count: 0, ops: new Set<string>() };
      refusedMap.set(rule, entry);
    }
    entry.count++;
    if (l.operation) entry.ops.add(l.operation);
  }
  const refusedByRule: BlockedRuleMetric[] = [...refusedMap.entries()]
    .map(([rule, v]) => ({
      rule,
      count: v.count,
      share_pct: counts.refused > 0 ? Math.round((v.count / counts.refused) * 1000) / 10 : 0,
      operations: [...v.ops].sort(),
    }))
    .sort((a, b) => b.count - a.count || a.rule.localeCompare(b.rule));

  const recordGapWarnings: GapWarning[] = gapLines.map((g) => ({
    seq: g.seq,
    ...(g.arguments?.last_read ? { from: g.arguments.last_read } : {}),
    ...(g.arguments?.oldest_shown ? { to: g.arguments.oldest_shown } : {}),
    message: g.why || "Decisions fell out of Guard's list before they were exported.",
  }));

  // Approvals & intents
  const approvalsJson = tryReadJson(join(exportDir, "approvals.json"));
  let approvals: ApprovalsSummary | null = null;
  if (approvalsJson && Array.isArray(approvalsJson.approvals)) {
    const arr = approvalsJson.approvals as Obj[];
    const st = (s: string) => arr.filter((a) => a.state === s).length;
    approvals = {
      total: arr.length,
      pending: st("pending"),
      approved: st("approved"),
      denied: st("denied"),
      consumed: st("consumed"),
      expired: st("expired"),
    };
  }

  const intentsJson = tryReadJson(join(exportDir, "intents.json"));
  const openUnknownIntents: number | null =
    intentsJson && Array.isArray(intentsJson.intents)
      ? (intentsJson.intents as Obj[]).filter((i) => i.state === "outcome_unknown").length
      : null;

  // Policy digests across evidence-pack, anchor, and decisions
  const digestSet = new Set<string>();
  const packPath = join(exportDir, "evidence", "evidence-pack.json");
  const anchorPath = join(exportDir, "evidence", "anchor.json");
  const packPresent = existsSync(packPath);
  const anchorPresent = existsSync(anchorPath);

  extractDigests(tryReadJson(packPath), digestSet);
  extractDigests(tryReadJson(anchorPath), digestSet);
  extractDigests(tryReadJson(join(exportDir, "decisions.json")), digestSet);

  const manifestCheck = verifyManifest(exportDir);
  const summaryTxtPresent = existsSync(join(exportDir, "summary.txt"));

  // Evidence verification
  const resolvedBin = o.verifierBin !== undefined ? o.verifierBin : findVerifier();
  const runVerifier = o.verifier ?? defaultVerifierRunner(resolvedBin);
  const verifierAvailable = Boolean(o.verifier || resolvedBin);

  const currentAnchorCheck: EvidenceCheckResult = packPresent
    ? runVerifier(packPath, anchorPresent ? anchorPath : undefined)
    : { status: "no_evidence_pack", detail: "No evidence/evidence-pack.json was included in this export." };

  let prevAnchorCheck: EvidenceCheckResult | null = null;
  if (o.prevAnchorPath) {
    const prevResolved = resolve(o.prevAnchorPath);
    if (!packPresent) {
      prevAnchorCheck = { status: "no_evidence_pack", detail: "Cannot verify against previous anchor because evidence/evidence-pack.json is absent.", anchor_path: prevResolved };
    } else if (!existsSync(prevResolved)) {
      prevAnchorCheck = { status: "error", detail: `Previous anchor file not found at ${prevResolved}.`, anchor_path: prevResolved };
    } else {
      prevAnchorCheck = runVerifier(packPath, prevResolved);
    }
  }

  const times = decisionLines.map((l) => l.time).filter(Boolean).sort();
  const timeRange = times.length > 0 ? { first: times[0]!, last: times.at(-1)! } : {};

  const honestLimitations: string[] = [
    "This report summarizes Guard's recorded decisions and the HTTP status returned by the upstream API. Unless a receipt lookup was configured, 'sent' means the upstream answered — not independent verification of downstream state.",
    "Only calls routed through this Guard instance are reflected. Calls that bypassed Guard or used leaked upstream credentials cannot appear here.",
  ];
  if (!packPresent) {
    honestLimitations.push("No tamper-evident evidence pack (evidence/evidence-pack.json) was present in this export; these figures come from editable JSONL/JSON files.");
  } else if (currentAnchorCheck.status === "not_run") {
    honestLimitations.push("geo-verify was not installed on this host, so the evidence pack was NOT cryptographically verified (status: not_run).");
  } else if (!o.prevAnchorPath) {
    honestLimitations.push("Only the same-export anchor was checked; that proves the pack was not edited after export, not that Guard's earlier history was never rewritten. Pass --prev-anchor <earlier-anchor.json> to check continuity against a prior period's anchor.");
  }
  if (recordGapWarnings.length > 0) {
    honestLimitations.push(`${recordGapWarnings.length} record_gap warning(s) were recorded: some decisions fell out of Guard's window before export, so totals in record.jsonl are a lower bound.`);
  }

  return {
    schema: 1,
    generated_at: now().toISOString(),
    client: o.client?.trim() || "Client Deployment",
    period: o.period?.trim() || inferPeriod(lines, now()),
    export_dir: exportDir,
    time_range: timeRange,
    counts,
    approvals,
    open_unknown_intents: openUnknownIntents,
    policy_digests: [...digestSet].sort(),
    refused_by_rule: refusedByRule,
    top_blocked_rules: refusedByRule.slice(0, 10),
    by_operation: buildBreakdown(lines, (l) => l.operation),
    by_agent: buildBreakdown(lines, (l) => l.agent),
    record_gap_warnings: recordGapWarnings,
    summary_txt_present: summaryTxtPresent,
    manifest_check: manifestCheck,
    evidence_verification: {
      pack_present: packPresent,
      anchor_present: anchorPresent,
      prev_anchor_provided: Boolean(o.prevAnchorPath),
      verifier_available: verifierAvailable,
      current_anchor_check: currentAnchorCheck,
      prev_anchor_check: prevAnchorCheck,
    },
    honest_limitations: honestLimitations,
  };
}

export function renderMonthlyReportMarkdown(d: MonthlyReportData): string {
  const lines: string[] = [];
  lines.push(`# Monthly Executive Guard Report — ${d.client} (${d.period})`);
  lines.push(``);
  lines.push(`- **Generated:** ${d.generated_at}`);
  lines.push(`- **Window:** ${d.time_range.first ? `${d.time_range.first} -> ${d.time_range.last}` : "No decisions recorded"}`);
  lines.push(`- **Policy Digest(s):** ${d.policy_digests.length > 0 ? d.policy_digests.map((p) => `\`${p}\``).join(", ") : "Not present in export"}`);
  lines.push(`- **Manifest Integrity:** \`${d.manifest_check.status}\` (${d.manifest_check.checked} file(s) checked${d.manifest_check.mismatches.length > 0 ? `, mismatches: ${d.manifest_check.mismatches.join("; ")}` : ""})`);
  lines.push(`- **Evidence Pack Verification:** \`${d.evidence_verification.current_anchor_check.status}\` — ${d.evidence_verification.current_anchor_check.detail}`);
  if (d.evidence_verification.prev_anchor_check) {
    lines.push(`- **Prior-Anchor Continuity Check:** \`${d.evidence_verification.prev_anchor_check.status}\` — ${d.evidence_verification.prev_anchor_check.detail}`);
  }
  lines.push(``);

  if (d.record_gap_warnings.length > 0 || d.counts.unknown > 0 || d.manifest_check.status === "mismatch" || d.evidence_verification.current_anchor_check.status === "invalid" || d.evidence_verification.prev_anchor_check?.status === "invalid") {
    lines.push(`## Alerts & Exceptions`);
    lines.push(``);
    for (const g of d.record_gap_warnings) {
      lines.push(`- **RECORD GAP (seq ${g.seq}):** ${g.message}`);
    }
    if (d.counts.unknown > 0) {
      lines.push(`- **OUTCOME_UNKNOWN:** ${d.counts.unknown} call(s) had an unknown upstream outcome${d.open_unknown_intents !== null ? ` (${d.open_unknown_intents} still open in intents.json)` : ""}.`);
    }
    if (d.manifest_check.status === "mismatch") {
      lines.push(`- **MANIFEST MISMATCH:** ${d.manifest_check.mismatches.join("; ")}`);
    }
    if (d.evidence_verification.current_anchor_check.status === "invalid") {
      lines.push(`- **EVIDENCE VERIFICATION FAILED:** ${d.evidence_verification.current_anchor_check.detail}`);
    }
    if (d.evidence_verification.prev_anchor_check?.status === "invalid") {
      lines.push(`- **PRIOR ANCHOR CONTINUITY FAILED:** ${d.evidence_verification.prev_anchor_check.detail}`);
    }
    lines.push(``);
  }

  lines.push(`## 1. Decision Summary`);
  lines.push(``);
  lines.push(`| Metric | Count |`);
  lines.push(`|---|---:|`);
  lines.push(`| Total Guard Decisions | ${d.counts.total_calls} |`);
  lines.push(`| Sent (dispatched to API) | ${d.counts.sent} |`);
  lines.push(`| Refused by Policy | ${d.counts.refused} |`);
  lines.push(`| Held (awaiting approval / settlement) | ${d.counts.held} |`);
  lines.push(`| Replayed (answered from intent record) | ${d.counts.replayed} |`);
  lines.push(`| Not Sent (upstream unreachable) | ${d.counts.not_sent} |`);
  lines.push(`| OUTCOME_UNKNOWN | ${d.counts.unknown} |`);
  lines.push(`| Record Gaps | ${d.counts.record_gaps} |`);
  lines.push(``);

  if (d.approvals) {
    lines.push(`### Human Approvals`);
    lines.push(``);
    lines.push(`Total: **${d.approvals.total}** — ${d.approvals.approved} approved, ${d.approvals.consumed} consumed, ${d.approvals.denied} denied, ${d.approvals.pending} pending, ${d.approvals.expired} expired.`);
    lines.push(``);
  }

  lines.push(`## 2. Top Blocked Rules`);
  lines.push(``);
  if (d.top_blocked_rules.length === 0) {
    lines.push(`No calls were refused in this period.`);
  } else {
    lines.push(`| Rule | Refusals | Share of Refusals | Operations |`);
    lines.push(`|---|---:|---:|---|`);
    for (const r of d.top_blocked_rules) {
      lines.push(`| \`${r.rule}\` | ${r.count} | ${r.share_pct}% | ${r.operations.join(", ") || "—"} |`);
    }
  }
  lines.push(``);

  lines.push(`## 3. Breakdown by Operation`);
  lines.push(``);
  if (d.by_operation.length === 0) {
    lines.push(`No operations recorded.`);
  } else {
    lines.push(`| Operation | Total | Sent | Refused | Held | Replayed | Not Sent | Unknown |`);
    lines.push(`|---|---:|---:|---:|---:|---:|---:|---:|`);
    for (const row of d.by_operation) {
      lines.push(`| \`${row.name}\` | ${row.total} | ${row.sent} | ${row.refused} | ${row.held} | ${row.replayed} | ${row.not_sent} | ${row.unknown} |`);
    }
  }
  lines.push(``);

  lines.push(`## 4. Breakdown by Agent`);
  lines.push(``);
  if (d.by_agent.length === 0) {
    lines.push(`No agents recorded.`);
  } else {
    lines.push(`| Agent | Total | Sent | Refused | Held | Replayed | Not Sent | Unknown |`);
    lines.push(`|---|---:|---:|---:|---:|---:|---:|---:|`);
    for (const row of d.by_agent) {
      lines.push(`| \`${row.name}\` | ${row.total} | ${row.sent} | ${row.refused} | ${row.held} | ${row.replayed} | ${row.not_sent} | ${row.unknown} |`);
    }
  }
  lines.push(``);

  lines.push(`## 5. Honest Scope & Limitations`);
  lines.push(``);
  for (const item of d.honest_limitations) lines.push(`- ${item}`);
  lines.push(``);

  return `${lines.join("\n")}\n`;
}

export function renderMonthlyReportHtml(d: MonthlyReportData): string {
  const statusPill = (status: string) => {
    const cls =
      status === "verified" ? "pill-ok"
      : status === "invalid" || status === "mismatch" || status === "error" ? "pill-bad"
      : "pill-warn";
    return `<span class="pill ${cls}">${escapeHtml(status.toUpperCase())}</span>`;
  };

  const alerts: string[] = [];
  for (const g of d.record_gap_warnings) {
    alerts.push(`<li><strong>RECORD GAP (seq ${g.seq}):</strong> ${escapeHtml(g.message)}</li>`);
  }
  if (d.counts.unknown > 0) {
    alerts.push(`<li><strong>OUTCOME_UNKNOWN:</strong> ${d.counts.unknown} call(s) had an uncertain upstream outcome${d.open_unknown_intents !== null ? ` (${d.open_unknown_intents} still open)` : ""}.</li>`);
  }
  if (d.manifest_check.status === "mismatch") {
    alerts.push(`<li><strong>MANIFEST MISMATCH:</strong> ${escapeHtml(d.manifest_check.mismatches.join("; "))}</li>`);
  }
  if (d.evidence_verification.current_anchor_check.status === "invalid") {
    alerts.push(`<li><strong>EVIDENCE INVALID:</strong> ${escapeHtml(d.evidence_verification.current_anchor_check.detail)}</li>`);
  }
  if (d.evidence_verification.prev_anchor_check?.status === "invalid") {
    alerts.push(`<li><strong>PRIOR-ANCHOR CONTINUITY INVALID:</strong> ${escapeHtml(d.evidence_verification.prev_anchor_check.detail)}</li>`);
  }

  const alertBanner = alerts.length > 0 ? `<div class="alert"><strong>Exceptions &amp; Warnings</strong><ul>${alerts.join("")}</ul></div>` : "";

  const maxRuleCount = Math.max(1, ...d.top_blocked_rules.map((r) => r.count));
  const blockedRows = d.top_blocked_rules
    .map((r) => {
      const pct = Math.max(2, Math.round((r.count / maxRuleCount) * 100));
      return `<tr>
  <td><code>${escapeHtml(r.rule)}</code></td>
  <td class="num">${r.count}</td>
  <td class="num">${r.share_pct}%</td>
  <td><div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div></td>
  <td>${escapeHtml(r.operations.join(", ") || "—")}</td>
</tr>`;
    })
    .join("\n");

  const opRows = d.by_operation
    .map(
      (r) => `<tr><td><code>${escapeHtml(r.name)}</code></td><td class="num">${r.total}</td><td class="num">${r.sent}</td><td class="num">${r.refused}</td><td class="num">${r.held}</td><td class="num">${r.replayed}</td><td class="num">${r.not_sent}</td><td class="num">${r.unknown}</td></tr>`,
    )
    .join("\n");

  const agentRows = d.by_agent
    .map(
      (r) => `<tr><td><code>${escapeHtml(r.name)}</code></td><td class="num">${r.total}</td><td class="num">${r.sent}</td><td class="num">${r.refused}</td><td class="num">${r.held}</td><td class="num">${r.replayed}</td><td class="num">${r.not_sent}</td><td class="num">${r.unknown}</td></tr>`,
    )
    .join("\n");

  const approvalsSection = d.approvals
    ? `<div class="panel"><strong>Human Approvals:</strong> ${d.approvals.total} total &mdash; ${d.approvals.approved} approved, ${d.approvals.consumed} consumed, ${d.approvals.denied} denied, ${d.approvals.pending} pending, ${d.approvals.expired} expired.</div>`
    : `<div class="panel muted">No <code>approvals.json</code> found in export directory.</div>`;

  const prevRow = d.evidence_verification.prev_anchor_check
    ? `<tr><td>Prior-Anchor Continuity</td><td>${statusPill(d.evidence_verification.prev_anchor_check.status)}</td><td>${escapeHtml(d.evidence_verification.prev_anchor_check.detail)}</td></tr>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>Monthly Executive Guard Report — ${escapeHtml(d.client)} (${escapeHtml(d.period)})</title>
<style>
  :root { --ink: #111827; --muted: #4b5563; --line: #d1d5db; --panel: #f9fafb; --ok: #065f46; --ok-bg: #d1fae5; --bad: #991b1b; --bad-bg: #fee2e2; --warn: #92400e; --warn-bg: #fef3c7; }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: var(--ink); background: #fff; margin: 0; padding: 28px; line-height: 1.5; max-width: 1080px; }
  h1 { margin: 0 0 6px; font-size: 24px; }
  h2 { margin: 26px 0 10px; font-size: 17px; border-bottom: 2px solid var(--ink); padding-bottom: 4px; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; background: #f3f4f6; padding: 1px 4px; border-radius: 3px; }
  .meta { color: var(--muted); font-size: 13px; margin-bottom: 16px; }
  .kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin: 14px 0 18px; }
  .kpi { border: 1px solid var(--line); border-radius: 8px; padding: 11px 13px; background: var(--panel); }
  .kpi .label { font-size: 11.5px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi .val { font-size: 22px; font-weight: 700; margin-top: 3px; }
  .kpi.danger .val { color: var(--bad); }
  .alert { border: 1px solid #ef4444; background: #fef2f2; color: #7f1d1d; border-radius: 8px; padding: 12px 16px; margin: 14px 0; break-inside: avoid; }
  .alert ul { margin: 6px 0 0; padding-left: 18px; }
  .panel { border: 1px solid var(--line); background: var(--panel); border-radius: 8px; padding: 10px 14px; margin: 12px 0; font-size: 13.5px; }
  .muted { color: var(--muted); }
  table { width: 100%; border-collapse: collapse; margin: 10px 0 18px; font-size: 13px; }
  th, td { border: 1px solid var(--line); padding: 7px 9px; text-align: left; vertical-align: top; }
  th { background: var(--panel); font-weight: 600; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; }
  .pill-ok { background: var(--ok-bg); color: var(--ok); }
  .pill-bad { background: var(--bad-bg); color: var(--bad); }
  .pill-warn { background: var(--warn-bg); color: var(--warn); }
  .bar-track { background: #e5e7eb; height: 10px; border-radius: 5px; overflow: hidden; min-width: 90px; }
  .bar-fill { background: #dc2626; height: 100%; }
  .boundary { border: 1px solid #f59e0b; background: #fffbeb; border-radius: 8px; padding: 12px 16px; break-inside: avoid; }
  @media print {
    @page { margin: 14mm; }
    body { padding: 0; max-width: none; }
    .alert, .boundary, tr { break-inside: avoid; }
  }
</style>
</head>
<body>
  <header>
    <h1>Monthly Executive Guard Report &mdash; ${escapeHtml(d.client)}</h1>
    <div class="meta">
      Period: <strong>${escapeHtml(d.period)}</strong> &nbsp;|&nbsp;
      Window: ${escapeHtml(d.time_range.first ? `${d.time_range.first} to ${d.time_range.last}` : "No decisions")} &nbsp;|&nbsp;
      Policy Digest(s): ${d.policy_digests.length > 0 ? d.policy_digests.map((p) => `<code>${escapeHtml(p)}</code>`).join(", ") : "<em>Not present in export</em>"} &nbsp;|&nbsp;
      Generated: ${escapeHtml(d.generated_at)}
    </div>
  </header>

  ${alertBanner}

  <section class="kpis">
    <div class="kpi"><div class="label">Total Decisions</div><div class="val">${d.counts.total_calls}</div></div>
    <div class="kpi"><div class="label">Sent</div><div class="val">${d.counts.sent}</div></div>
    <div class="kpi"><div class="label">Refused</div><div class="val">${d.counts.refused}</div></div>
    <div class="kpi"><div class="label">Held</div><div class="val">${d.counts.held}</div></div>
    <div class="kpi"><div class="label">Replayed</div><div class="val">${d.counts.replayed}</div></div>
    <div class="kpi"><div class="label">Not Sent</div><div class="val">${d.counts.not_sent}</div></div>
    <div class="kpi ${d.counts.unknown > 0 ? "danger" : ""}"><div class="label">OUTCOME_UNKNOWN</div><div class="val">${d.counts.unknown}</div></div>
    <div class="kpi ${d.counts.record_gaps > 0 ? "danger" : ""}"><div class="label">Record Gaps</div><div class="val">${d.counts.record_gaps}</div></div>
  </section>

  ${approvalsSection}

  <h2>1. Evidence &amp; Record Integrity</h2>
  <table>
    <thead><tr><th>Check</th><th>Status</th><th>Detail</th></tr></thead>
    <tbody>
      <tr><td>Manifest SHA-256 Check</td><td>${statusPill(d.manifest_check.status)}</td><td>${d.manifest_check.checked} file(s) checked${d.manifest_check.mismatches.length > 0 ? `: ${escapeHtml(d.manifest_check.mismatches.join("; "))}` : ""}</td></tr>
      <tr><td>Evidence Pack (Current Anchor)</td><td>${statusPill(d.evidence_verification.current_anchor_check.status)}</td><td>${escapeHtml(d.evidence_verification.current_anchor_check.detail)}</td></tr>
      ${prevRow}
    </tbody>
  </table>

  <h2>2. Top Blocked Rules</h2>
  <table>
    <thead><tr><th>Rule</th><th class="num">Refusals</th><th class="num">Share</th><th>Volume</th><th>Operations</th></tr></thead>
    <tbody>
${blockedRows || '<tr><td colspan="5">No calls were refused in this period.</td></tr>'}
    </tbody>
  </table>

  <h2>3. Breakdown by Operation</h2>
  <table>
    <thead><tr><th>Operation</th><th class="num">Total</th><th class="num">Sent</th><th class="num">Refused</th><th class="num">Held</th><th class="num">Replayed</th><th class="num">Not Sent</th><th class="num">Unknown</th></tr></thead>
    <tbody>
${opRows || '<tr><td colspan="8">No operations recorded.</td></tr>'}
    </tbody>
  </table>

  <h2>4. Breakdown by Agent</h2>
  <table>
    <thead><tr><th>Agent</th><th class="num">Total</th><th class="num">Sent</th><th class="num">Refused</th><th class="num">Held</th><th class="num">Replayed</th><th class="num">Not Sent</th><th class="num">Unknown</th></tr></thead>
    <tbody>
${agentRows || '<tr><td colspan="8">No agents recorded.</td></tr>'}
    </tbody>
  </table>

  <h2>5. Honest Scope &amp; Limitations</h2>
  <div class="boundary">
    <ul>
${d.honest_limitations.map((item) => `      <li>${escapeHtml(item)}</li>`).join("\n")}
    </ul>
  </div>
</body>
</html>
`;
}

function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

export function writeMonthlyReport(data: MonthlyReportData, outDir: string): { html: string; md: string; json: string } {
  const dir = resolve(outDir);
  const html = join(dir, "monthly-report.html");
  const md = join(dir, "monthly-report.md");
  const jsonPath = join(dir, "monthly-report.json");
  writeAtomic(html, renderMonthlyReportHtml(data));
  writeAtomic(md, renderMonthlyReportMarkdown(data));
  writeAtomic(jsonPath, `${JSON.stringify(data, null, 2)}\n`);
  return { html, md, json: jsonPath };
}

const USAGE = `Usage:
  node companies/monthly-report.ts --export-dir <dir> [--client "Client Name"] [--period YYYY-MM] [--prev-anchor <anchor.json>] [--out <dir>]`;

const stdio: Io = { out: (l) => console.log(l), err: (l) => console.error(l) };

export function runMonthlyReportCli(argv: string[], io: Io = stdio): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      "export-dir": { type: "string" },
      client: { type: "string" },
      period: { type: "string" },
      "prev-anchor": { type: "string" },
      out: { type: "string" },
    },
  });
  if (!values["export-dir"]) {
    io.err(USAGE);
    return 2;
  }
  try {
    const data = buildMonthlyReport({
      exportDir: values["export-dir"],
      ...(values.client ? { client: values.client } : {}),
      ...(values.period ? { period: values.period } : {}),
      ...(values["prev-anchor"] ? { prevAnchorPath: values["prev-anchor"] } : {}),
    });
    const outDir = resolve(values.out ?? values["export-dir"]);
    const written = writeMonthlyReport(data, outDir);
    io.out(`Monthly executive report generated for ${data.client} (${data.period}): ${data.counts.total_calls} decisions (${data.counts.sent} sent, ${data.counts.refused} refused, ${data.counts.held} held, ${data.counts.unknown} unknown, ${data.counts.record_gaps} gap(s)).`);
    io.out(`  HTML: ${written.html}`);
    io.out(`  MD:   ${written.md}`);
    io.out(`  JSON: ${written.json}`);
    return 0;
  } catch (e) {
    io.err(e instanceof Error ? e.message : String(e));
    return 2;
  }
}

if (import.meta.main) process.exit(runMonthlyReportCli(process.argv.slice(2)));
