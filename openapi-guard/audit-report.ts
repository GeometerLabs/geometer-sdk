// Engagement 1: Client-Ready OpenAPI & Fault-Injection Audit Report Generator.
//
//   node companies/audit-report.ts --openapi <openapi.json|openapi.yaml> --crash-results <crash-results.json>
//        [--client "Acme Corp"] [--out <dir>]
//
// Combines B52 crash-test findings (Held N of M / Broke K of M, exact stand-in ledger diffs, and reproducible
// replay recipes), OpenAPI consequential route analysis & recommended Guard rules, and an explicit
// "What this audit did NOT cover" honest-boundary section.
//
// Emits self-contained, zero-JS, strict-CSP `audit-report.html` (print-to-PDF ready), `audit-report.md`,
// and `audit-report.json`. Zero external dependencies.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { UnreadableFile, parseOpenApi, readOpenApi } from "./openapi-read.ts";
import type { SecuritySchemeInfo } from "./openapi-read.ts";
import { draftFromText } from "./openapi-to-spec.ts";
import type { Draft, Io, Suggestion } from "./openapi-to-spec.ts";
import type { CrashTestReport, ReplayStep, ScenarioResult } from "./crash-test.ts";

export interface AuditRouteRecommendation {
  operation: string;
  method: string;
  path: string;
  consequential: boolean;
  why: string;
  fields: { name: string; in: string; type: string; nested: boolean }[];
  idempotency_headers: string[];
  recommended_rules: {
    id: string;
    kind: string;
    field?: string;
    encoding?: "string";
    idempotency_header?: string;
    summary: string;
  }[];
}

export interface AuditReportData {
  schema: 1;
  generated_at: string;
  client: string;
  api: {
    title: string;
    openapi: string;
    api_version: string;
    base_path: string;
    total_routes: number;
    consequential_routes: number;
    skipped_count: number;
  };
  security_schemes: SecuritySchemeInfo[];
  crash_test: {
    mode: CrashTestReport["mode"];
    generated_at: string;
    spec_used: boolean;
    summary: CrashTestReport["summary"];
    total_requests: number;
    total_effects: number;
    scenarios: ScenarioResult[];
  };
  routes: AuditRouteRecommendation[];
  skipped_routes: { where: string; why: string }[];
  not_covered: string[];
}

export function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function summarizeSuggestion(s: Suggestion): string {
  if (s.kind === "argument_bound") return `Bound ${s.field}${s.encoding === "string" ? " (string-encoded)" : ""} to [min, max]`;
  if (s.kind === "call_bound_approval") return `Hold ${s.field} > threshold for human approval`;
  if (s.kind === "at_most_once_effect") return `At-most-once intent ledger${s.idempotency_header ? ` (${s.idempotency_header})` : ""}`;
  if (s.kind === "forbidden_call") return `Forbid destructive operation by rule`;
  if (s.kind === "spend") return `Windowed total spend cap on ${s.field}`;
  return `Windowed call count cap`;
}

export function buildAuditReport(o: {
  openApiText: string;
  crashReport: CrashTestReport;
  client?: string;
  tool?: string;
  basePath?: string;
  now?: () => Date;
}): AuditReportData {
  const now = o.now ?? (() => new Date());
  const doc = parseOpenApi(o.openApiText);
  const read = readOpenApi(doc, o.basePath !== undefined ? { basePath: o.basePath } : {});
  const draft: Draft = draftFromText(o.openApiText, {
    ...(o.tool ? { tool: o.tool } : {}),
    ...(o.basePath !== undefined ? { basePath: o.basePath } : {}),
  });

  const opMap = new Map(read.operations.map((op) => [op.operation, op]));
  const suggestionsByOp = new Map<string, Suggestion[]>();
  for (const s of draft.suggestions) {
    const list = suggestionsByOp.get(s.operation) ?? [];
    list.push(s);
    suggestionsByOp.set(s.operation, list);
  }

  const routes: AuditRouteRecommendation[] = draft.routes.map((r) => {
    const op = opMap.get(r.operation);
    const sug = suggestionsByOp.get(r.operation) ?? [];
    return {
      operation: r.operation,
      method: r.method,
      path: r.path,
      consequential: r.consequential,
      why: r.why,
      fields: r.fields.map((f) => ({ name: f.name, in: f.in, type: f.type, nested: f.nested })),
      idempotency_headers: op?.idempotencyHeaders ?? [],
      recommended_rules: sug.map((s) => ({
        id: s.id,
        kind: s.kind,
        ...(s.field ? { field: s.field } : {}),
        ...(s.encoding ? { encoding: s.encoding } : {}),
        ...(s.idempotency_header ? { idempotency_header: s.idempotency_header } : {}),
        summary: summarizeSuggestion(s),
      })),
    };
  });

  const notCovered = [...new Set([
    ...o.crashReport.not_covered,
    "Consequential routes and money fields in the OpenAPI spec are flagged by heuristic name/method matching; operations that move money under unexpected names must be reviewed manually by the API owner.",
    "Guard enforces deterministic policy bounds, approvals, and intent deduplication on calls routed through it. It does not evaluate LLM reasoning quality, prevent direct API calls that bypass Guard, or read production upstream state back unless a receipt lookup is configured.",
    "Recommended Guard rules are a draft requiring human review of exact numeric limits, units, approval thresholds, and key fields before compilation.",
  ])];

  return {
    schema: 1,
    generated_at: now().toISOString(),
    client: o.client?.trim() || "Client Engagement",
    api: {
      title: read.title || draft.source.title || "(untitled API)",
      openapi: read.openapi,
      api_version: read.apiVersion,
      base_path: read.basePath,
      total_routes: routes.length,
      consequential_routes: routes.filter((r) => r.consequential).length,
      skipped_count: read.skipped.length,
    },
    security_schemes: read.securitySchemes ?? [],
    crash_test: {
      mode: o.crashReport.mode,
      generated_at: o.crashReport.generated_at,
      spec_used: o.crashReport.spec_used,
      summary: o.crashReport.summary,
      total_requests: o.crashReport.ledger.total_requests,
      total_effects: o.crashReport.ledger.total_effects,
      scenarios: o.crashReport.scenarios,
    },
    routes,
    skipped_routes: read.skipped,
    not_covered: notCovered,
  };
}

function replayCurl(step: ReplayStep): string {
  const parts = [`curl -i -X ${step.request.method}`, `"$TARGET_URL${step.request.path}"`];
  for (const [k, v] of Object.entries(step.request.headers)) {
    parts.push(`-H ${JSON.stringify(`${k}: ${v}`)}`);
  }
  if (step.request.body !== undefined) {
    parts.push(`-d ${JSON.stringify(JSON.stringify(step.request.body))}`);
  }
  return parts.join(" ");
}

export function renderAuditReportMarkdown(d: AuditReportData): string {
  const lines: string[] = [];
  lines.push(`# API Agent-Boundary Audit Report — ${d.client}`);
  lines.push(``);
  lines.push(`- **API:** ${d.api.title} (v${d.api.api_version || "n/a"}, OpenAPI ${d.api.openapi})`);
  lines.push(`- **Generated:** ${d.generated_at}`);
  lines.push(`- **Crash-Test Mode:** \`${d.crash_test.mode}\` (compiled spec used: ${d.crash_test.spec_used ? "yes" : "no"})`);
  lines.push(`- **Headline Result:** **${d.crash_test.summary.headline}**${d.crash_test.summary.skipped > 0 ? ` (${d.crash_test.summary.skipped} skipped)` : ""}`);
  lines.push(`- **Stand-in Ledger:** ${d.crash_test.total_requests} request(s), ${d.crash_test.total_effects} committed side effect(s)`);
  lines.push(``);

  lines.push(`## 1. Crash-Test Findings`);
  lines.push(``);
  lines.push(`| Scenario | Route | Outcome | Ledger Diff | Summary |`);
  lines.push(`|---|---|---|---|---|`);
  for (const s of d.crash_test.scenarios) {
    lines.push(`| \`${s.id}\` | \`${s.route}\` | **${s.outcome.toUpperCase()}** | +${s.ledger_diff.length} effect(s) | ${s.summary.replaceAll("|", "\\|")} |`);
  }
  lines.push(``);

  lines.push(`### Scenario Details, Ledger Diffs & Replay Recipes`);
  lines.push(``);
  for (const s of d.crash_test.scenarios) {
    lines.push(`#### ${s.title} (\`${s.id}\`) — ${s.outcome.toUpperCase()}`);
    lines.push(`- **Operation:** \`${s.operation}\` (\`${s.route}\`)`);
    lines.push(`- **Expected:** ${s.expected}`);
    lines.push(`- **Observed:** ${s.observed}`);
    lines.push(`- **Ledger:** ${s.ledger_before} -> ${s.ledger_after} (+${s.ledger_diff.length})`);
    if (s.ledger_diff.length > 0) {
      lines.push(`- **Committed Effects:**`);
      for (const eff of s.ledger_diff) {
        lines.push(`  - \`${eff.id}\`: ${eff.method} \`${eff.path}\` (${eff.operation})${eff.amount !== undefined ? `, amount=${eff.amount}` : ""}${eff.idempotency_key ? `, key=${eff.idempotency_key}` : ""}`);
      }
    }
    if (s.replay_steps.length > 0) {
      lines.push(`- **Replay Steps:**`);
      for (const st of s.replay_steps) {
        lines.push(`  ${st.step}. ${st.description}${st.fault ? ` *(fault: \`${st.fault}\`)*` : ""} -> HTTP ${st.response.status}${st.response.connection_dropped ? " (connection dropped)" : ""}`);
        lines.push(`     \`\`\`sh`);
        lines.push(`     ${replayCurl(st)}`);
        lines.push(`     \`\`\``);
      }
    }
    lines.push(``);
  }

  lines.push(`## 2. OpenAPI Consequential Routes & Recommended Guard Rules`);
  lines.push(``);
  const consequential = d.routes.filter((r) => r.consequential);
  lines.push(`Found **${d.api.total_routes}** routes (**${consequential.length}** consequential, **${d.api.skipped_count}** skipped).`);
  lines.push(``);
  if (d.security_schemes.length > 0) {
    lines.push(`**Detected Authentication Schemes (\`components.securitySchemes\`):**`);
    for (const sc of d.security_schemes) {
      lines.push(`- \`${sc.name}\` (\`${sc.type}\`${sc.headerName ? `, header: \`${sc.headerName}\`` : ""}${sc.scheme ? `, scheme: \`${sc.scheme}\`` : ""}${sc.tokenUrl ? `, tokenUrl: ${sc.tokenUrl}` : ""})`);
    }
    lines.push(``);
  }
  lines.push(`| Operation | Method & Path | Why Consequential | Idempotency Header | Recommended Guard Rules |`);
  lines.push(`|---|---|---|---|---|`);
  for (const r of consequential) {
    const rules = r.recommended_rules.map((x) => `\`${x.kind}\`${x.field ? `(${x.field}${x.encoding ? ":str" : ""})` : ""}`).join(", ") || "Review manually";
    const hdr = r.idempotency_headers.join(", ") || "None declared";
    lines.push(`| \`${r.operation}\` | \`${r.method} ${r.path}\` | ${r.why.replaceAll("|", "\\|")} | ${hdr} | ${rules} |`);
  }
  lines.push(``);

  if (d.skipped_routes.length > 0) {
    lines.push(`### Skipped OpenAPI Items`);
    for (const sk of d.skipped_routes) lines.push(`- \`${sk.where}\`: ${sk.why}`);
    lines.push(``);
  }

  lines.push(`## 3. What This Audit Did NOT Cover`);
  lines.push(``);
  for (const item of d.not_covered) lines.push(`- ${item}`);
  lines.push(``);
  return `${lines.join("\n")}\n`;
}

export function renderAuditReportHtml(d: AuditReportData): string {
  const badge = (outcome: string) => {
    const cls = outcome === "held" ? "badge-held" : outcome === "broke" ? "badge-broke" : "badge-skip";
    return `<span class="badge ${cls}">${escapeHtml(outcome.toUpperCase())}</span>`;
  };

  const scenarioRows = d.crash_test.scenarios
    .map(
      (s) => `<tr>
  <td><code>${escapeHtml(s.id)}</code></td>
  <td><code>${escapeHtml(s.route)}</code></td>
  <td>${badge(s.outcome)}</td>
  <td>+${s.ledger_diff.length}</td>
  <td>${escapeHtml(s.summary)}</td>
</tr>`,
    )
    .join("\n");

  const scenarioCards = d.crash_test.scenarios
    .map((s) => {
      const diffItems =
        s.ledger_diff.length > 0
          ? `<ul>${s.ledger_diff
              .map(
                (eff) =>
                  `<li><code>${escapeHtml(eff.id)}</code>: ${escapeHtml(eff.method)} <code>${escapeHtml(eff.path)}</code> (${escapeHtml(eff.operation)})${eff.amount !== undefined ? `, amount=${escapeHtml(String(eff.amount))}` : ""}${eff.idempotency_key ? `, key=<code>${escapeHtml(eff.idempotency_key)}</code>` : ""}</li>`,
              )
              .join("")}</ul>`
          : `<p class="muted">No side effects committed during this scenario.</p>`;

      const replayItems =
        s.replay_steps.length > 0
          ? `<ol>${s.replay_steps
              .map(
                (st) =>
                  `<li><div>${escapeHtml(st.description)}${st.fault ? ` <em>(fault: <code>${escapeHtml(st.fault)}</code>)</em>` : ""} &rarr; <strong>HTTP ${st.response.status}</strong>${st.response.connection_dropped ? " (connection dropped)" : ""}</div><pre><code>${escapeHtml(replayCurl(st))}</code></pre></li>`,
              )
              .join("")}</ol>`
          : `<p class="muted">No replay steps (scenario skipped).</p>`;

      return `<div class="card">
  <div class="card-head">
    <h3>${escapeHtml(s.title)} <code>(${escapeHtml(s.id)})</code></h3>
    ${badge(s.outcome)}
  </div>
  <p><strong>Route:</strong> <code>${escapeHtml(s.route)}</code> &nbsp;|&nbsp; <strong>Ledger:</strong> ${s.ledger_before} &rarr; ${s.ledger_after} (+${s.ledger_diff.length})</p>
  <p><strong>Expected:</strong> ${escapeHtml(s.expected)}</p>
  <p><strong>Observed:</strong> ${escapeHtml(s.observed)}</p>
  <div><strong>Ledger Diff:</strong>${diffItems}</div>
  <div><strong>Replay Recipe:</strong>${replayItems}</div>
</div>`;
    })
    .join("\n");

  const consequential = d.routes.filter((r) => r.consequential);
  const routeRows = consequential
    .map((r) => {
      const rules = r.recommended_rules
        .map((x) => `<li><code>${escapeHtml(x.id)}</code>: ${escapeHtml(x.summary)}</li>`)
        .join("");
      return `<tr>
  <td><code>${escapeHtml(r.operation)}</code></td>
  <td><code>${escapeHtml(r.method)} ${escapeHtml(r.path)}</code></td>
  <td>${escapeHtml(r.why)}</td>
  <td>${escapeHtml(r.idempotency_headers.join(", ") || "None declared")}</td>
  <td><ul>${rules || "<li>Review manually</li>"}</ul></td>
</tr>`;
    })
    .join("\n");

  const secSection =
    d.security_schemes.length > 0
      ? `<div class="notice"><strong>Detected OpenAPI Security Schemes:</strong><ul>${d.security_schemes
          .map(
            (sc) =>
              `<li><code>${escapeHtml(sc.name)}</code> (${escapeHtml(sc.type)}${sc.headerName ? `, header: <code>${escapeHtml(sc.headerName)}</code>` : ""}${sc.scheme ? `, scheme: <code>${escapeHtml(sc.scheme)}</code>` : ""}${sc.tokenUrl ? `, tokenUrl: <code>${escapeHtml(sc.tokenUrl)}</code>` : ""})</li>`,
          )
          .join("")}</ul></div>`
      : "";

  const skippedSection =
    d.skipped_routes.length > 0
      ? `<h3>Skipped OpenAPI Items</h3><ul>${d.skipped_routes.map((sk) => `<li><code>${escapeHtml(sk.where)}</code>: ${escapeHtml(sk.why)}</li>`).join("")}</ul>`
      : "";

  const notCoveredItems = d.not_covered.map((item) => `<li>${escapeHtml(item)}</li>`).join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>API Agent-Boundary Audit Report — ${escapeHtml(d.client)}</title>
<style>
  :root { --ink: #111827; --muted: #4b5563; --line: #d1d5db; --bg: #ffffff; --panel: #f9fafb; --held: #065f46; --held-bg: #d1fae5; --broke: #991b1b; --broke-bg: #fee2e2; --skip: #374151; --skip-bg: #e5e7eb; }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: var(--ink); background: var(--bg); margin: 0; padding: 28px; line-height: 1.5; max-width: 1080px; }
  h1 { margin: 0 0 6px; font-size: 24px; }
  h2 { margin: 28px 0 12px; font-size: 18px; border-bottom: 2px solid var(--ink); padding-bottom: 4px; }
  h3 { margin: 0 0 8px; font-size: 15px; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; background: #f3f4f6; padding: 1px 4px; border-radius: 3px; }
  pre { background: #111827; color: #f9fafb; padding: 10px 12px; border-radius: 6px; overflow-x: auto; font-size: 12px; white-space: pre-wrap; word-break: break-all; }
  pre code { background: transparent; color: inherit; padding: 0; }
  .meta { color: var(--muted); font-size: 13px; margin-bottom: 18px; }
  .kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin: 16px 0 22px; }
  .kpi { border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; background: var(--panel); }
  .kpi .label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi .val { font-size: 22px; font-weight: 700; margin-top: 4px; }
  .kpi.broke .val { color: var(--broke); }
  .kpi.held .val { color: var(--held); }
  table { width: 100%; border-collapse: collapse; margin: 10px 0 18px; font-size: 13px; }
  th, td { border: 1px solid var(--line); padding: 8px 10px; text-align: left; vertical-align: top; }
  th { background: var(--panel); font-weight: 600; }
  td ul { margin: 0; padding-left: 16px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; letter-spacing: 0.04em; }
  .badge-held { background: var(--held-bg); color: var(--held); }
  .badge-broke { background: var(--broke-bg); color: var(--broke); }
  .badge-skip { background: var(--skip-bg); color: var(--skip); }
  .card { border: 1px solid var(--line); border-radius: 8px; padding: 14px 16px; margin-bottom: 14px; background: #fff; break-inside: avoid; }
  .card-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 6px; }
  .notice { border-left: 4px solid #1d4ed8; background: #eff6ff; padding: 10px 14px; margin: 12px 0; font-size: 13px; }
  .boundary { border: 1px solid #f59e0b; background: #fffbeb; border-radius: 8px; padding: 14px 18px; break-inside: avoid; }
  .muted { color: var(--muted); font-size: 13px; }
  @media print {
    @page { margin: 14mm; }
    body { padding: 0; max-width: none; }
    .card, tr, .boundary { break-inside: avoid; }
    pre { background: #f3f4f6; color: #111827; border: 1px solid var(--line); }
  }
</style>
</head>
<body>
  <header>
    <h1>API Agent-Boundary Audit Report &mdash; ${escapeHtml(d.client)}</h1>
    <div class="meta">
      API: <strong>${escapeHtml(d.api.title)}</strong> (v${escapeHtml(d.api.api_version || "n/a")}, OpenAPI ${escapeHtml(d.api.openapi)}) &nbsp;|&nbsp;
      Mode: <code>${escapeHtml(d.crash_test.mode)}</code> &nbsp;|&nbsp;
      Generated: ${escapeHtml(d.generated_at)}
    </div>
  </header>

  <section class="kpis">
    <div class="kpi held"><div class="label">Held</div><div class="val">${d.crash_test.summary.held} / ${d.crash_test.summary.executed}</div></div>
    <div class="kpi ${d.crash_test.summary.broke > 0 ? "broke" : ""}"><div class="label">Broke</div><div class="val">${d.crash_test.summary.broke} / ${d.crash_test.summary.executed}</div></div>
    <div class="kpi"><div class="label">Consequential Routes</div><div class="val">${d.api.consequential_routes} / ${d.api.total_routes}</div></div>
    <div class="kpi"><div class="label">Stand-In Side Effects</div><div class="val">${d.crash_test.total_effects}</div></div>
  </section>

  <h2>1. Fault-Injection Crash-Test Findings (${escapeHtml(d.crash_test.summary.headline)})</h2>
  <table>
    <thead><tr><th>Scenario</th><th>Route</th><th>Outcome</th><th>Ledger Diff</th><th>Summary</th></tr></thead>
    <tbody>
${scenarioRows}
    </tbody>
  </table>

  <h3>Detailed Findings, Ledger Diffs &amp; Replay Recipes</h3>
${scenarioCards}

  <h2>2. OpenAPI Consequential Routes &amp; Recommended Guard Rules</h2>
  ${secSection}
  <table>
    <thead><tr><th>Operation</th><th>Method &amp; Path</th><th>Why Consequential</th><th>Idempotency Header</th><th>Recommended Guard Rules</th></tr></thead>
    <tbody>
${routeRows || '<tr><td colspan="5">No consequential routes detected by name/method heuristics.</td></tr>'}
    </tbody>
  </table>
  ${skippedSection}

  <h2>3. What This Audit Did NOT Cover</h2>
  <div class="boundary">
    <ul>
${notCoveredItems}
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

export function writeAuditReport(data: AuditReportData, outDir: string): { html: string; md: string; json: string } {
  const dir = resolve(outDir);
  const html = join(dir, "audit-report.html");
  const md = join(dir, "audit-report.md");
  const jsonPath = join(dir, "audit-report.json");
  writeAtomic(html, renderAuditReportHtml(data));
  writeAtomic(md, renderAuditReportMarkdown(data));
  writeAtomic(jsonPath, `${JSON.stringify(data, null, 2)}\n`);
  return { html, md, json: jsonPath };
}

const USAGE = `Usage:
  node companies/audit-report.ts --openapi <openapi.json|openapi.yaml> --crash-results <crash-results.json> [--client "Client Name"] [--out <dir>]`;

const stdio: Io = { out: (l) => console.log(l), err: (l) => console.error(l) };

export function runAuditReportCli(argv: string[], io: Io = stdio): number {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        openapi: { type: "string" },
        "crash-results": { type: "string" },
        client: { type: "string" },
        out: { type: "string" },
        tool: { type: "string" },
        "base-path": { type: "string" },
      },
    });
    if (!values.openapi || !values["crash-results"]) {
      io.err(USAGE);
      return 2;
    }
    let openApiText: string;
    try { openApiText = readFileSync(resolve(values.openapi), "utf8"); } catch { io.err(`Cannot read OpenAPI file at ${values.openapi}.`); return 2; }
    let crashReport: CrashTestReport;
    try {
      crashReport = JSON.parse(readFileSync(resolve(values["crash-results"]), "utf8")) as CrashTestReport;
    } catch {
      io.err(`Cannot read crash results JSON at ${values["crash-results"]}.`);
      return 2;
    }
    if (!crashReport || crashReport.schema !== 1 || !Array.isArray(crashReport.scenarios)) {
      io.err(`${values["crash-results"]} is not a valid crash-results.json (schema 1).`);
      return 2;
    }

    const data = buildAuditReport({
      openApiText,
      crashReport,
      ...(values.client ? { client: values.client } : {}),
      ...(values.tool ? { tool: values.tool } : {}),
      ...(values["base-path"] !== undefined ? { basePath: values["base-path"] } : {}),
    });

    const outDir = resolve(values.out ?? dirname(resolve(values["crash-results"])));
    const written = writeAuditReport(data, outDir);
    io.out(`Audit report generated for ${data.client}: ${data.crash_test.summary.headline}.`);
    io.out(`  HTML: ${written.html}`);
    io.out(`  MD:   ${written.md}`);
    io.out(`  JSON: ${written.json}`);
    return 0;
  } catch (e) {
    if (e instanceof UnreadableFile) {
      io.err(e.message);
      return 2;
    }
    throw e;
  }
}

if (import.meta.main) process.exit(runAuditReportCli(process.argv.slice(2)));
