// Engagement 1: Client-Ready Audit Report Generator tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCrashTest } from "../crash-test.ts";
import {
  buildAuditReport,
  renderAuditReportHtml,
  renderAuditReportMarkdown,
  runAuditReportCli,
  writeAuditReport,
} from "../audit-report.ts";
import { captureIo, exampleFile, exampleJson, exampleText, tempDir } from "./helpers.ts";

test("audit report combines crash-test findings, consequential routes, recommended Guard rules, and honest boundaries", async () => {
  const openApiText = exampleText("refunds-api.openapi.json");
  const crashReport = await runCrashTest({ openApiText, spec: exampleJson("spec.json"), tool: "refunds" });

  const data = buildAuditReport({ openApiText, crashReport, client: "Brightside Commerce", tool: "refunds" });
  assert.equal(data.client, "Brightside Commerce");
  assert.equal(data.api.title, "Brightside Refunds API");
  assert.equal(data.api.consequential_routes, 4);
  assert.equal(data.crash_test.summary.headline, "Held 1 of 6, Broke 5 of 6");
  assert.ok(data.not_covered.length >= 4);

  const md = renderAuditReportMarkdown(data);
  assert.match(md, /# API Agent-Boundary Audit Report — Brightside Commerce/u);
  assert.match(md, /Held 1 of 6, Broke 5 of 6/u);
  assert.match(md, /create_refund/u);
  assert.match(md, /What This Audit Did NOT Cover/u);
  assert.match(md, /curl -i -X POST/u);

  const html = renderAuditReportHtml(data);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'/u);
  assert.doesNotMatch(html, /<script\b/iu, "zero JS in audit-report.html");
  assert.doesNotMatch(html, /\bon[a-z]+\s*=/iu, "no inline event handlers");
  assert.match(html, /@media print/u, "print-to-PDF ready CSS");
  assert.match(html, /Held 1 of 6, Broke 5 of 6/u);
  assert.match(html, /What This Audit Did NOT Cover/u);
});

test("audit report HTML escapes untrusted client names and OpenAPI titles against XSS", async () => {
  const maliciousApi = JSON.stringify({
    openapi: "3.0.3",
    info: { title: 'Evil <script>alert("xss")</script> API', version: "1.0" },
    paths: {
      "/v1/refunds": {
        post: {
          operationId: "createRefund",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { amount: { type: "integer" } } } } } },
          responses: { "201": { description: "ok" } },
        },
      },
    },
    components: {
      securitySchemes: {
        Key: { type: "apiKey", in: "header", name: "X-Key" },
      },
    },
  });
  const crashReport = await runCrashTest({ openApiText: maliciousApi });
  const data = buildAuditReport({ openApiText: maliciousApi, crashReport, client: '<img src=x onerror="alert(1)">' });
  const html = renderAuditReportHtml(data);

  assert.doesNotMatch(html, /<script\b/iu);
  assert.doesNotMatch(html, /<img\b/iu);
  assert.ok(html.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"));
  assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
  assert.ok(html.includes("X-Key"));
});

test("audit-report CLI and writeAuditReport write html, md, and json files cleanly", async () => {
  const dir = tempDir();
  const crashPath = join(dir, "crash-results.json");
  const outDir = join(dir, "report");
  const crashReport = await runCrashTest({ openApiText: exampleText("refunds-api.openapi.json"), spec: exampleJson("spec.json") });
  writeFileSync(crashPath, JSON.stringify(crashReport, null, 2));

  const io = captureIo();
  const code = runAuditReportCli([
    "--openapi", exampleFile("refunds-api.openapi.json"),
    "--crash-results", crashPath,
    "--client", "Acme Corp",
    "--out", outDir,
  ], io);
  assert.equal(code, 0, io.err_.join("\n"));
  assert.equal(existsSync(join(outDir, "audit-report.html")), true);
  assert.equal(existsSync(join(outDir, "audit-report.md")), true);
  assert.equal(existsSync(join(outDir, "audit-report.json")), true);

  const parsed = JSON.parse(readFileSync(join(outDir, "audit-report.json"), "utf8"));
  assert.equal(parsed.schema, 1);
  assert.equal(parsed.client, "Acme Corp");
  assert.equal(parsed.crash_test.summary.broke, 5);

  // Direct writeAuditReport helper check
  const directDir = join(dir, "direct");
  const written = writeAuditReport(parsed, directDir);
  assert.equal(existsSync(written.html), true);
  assert.equal(existsSync(written.md), true);
  assert.equal(existsSync(written.json), true);

  // Missing required args -> exit 2
  assert.equal(runAuditReportCli([], captureIo()), 2);
});
