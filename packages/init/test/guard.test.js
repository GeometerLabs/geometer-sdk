/**
 * Tests for the unified Guard CLI integration in `@geometer/init`:
 *   - `npx @geometer/init --help`
 *   - `npx @geometer/init --from <review-bundle-dir> [--out <dir>]`
 *   - `npx @geometer/init guard <subcommand> [args...]`
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/init.js";

const bin = new URL("../bin/init.js", import.meta.url).pathname;

function makeSampleBundle(dir) {
  mkdirSync(join(dir, "scenarios"), { recursive: true });
  const charter = {
    spec: "geometer.charter/1",
    id: "support.ticket-guard",
    version: "1.0.0",
    title: "Support Ticket Escalation Guard",
    owner: {
      role: "VP of Support Operations",
      approval_system: "Support Ops Review",
      contact: "support-ops@example.com",
    },
    action: {
      name: "support.refund.issue",
      target: "https://support-api.internal/v1/credits",
      system_of_record: "billing_credit_ledger",
      description: "Issue bounded customer credits on verified support tickets.",
    },
    autonomy: {
      allow: ["Issue credits up to 2500 cents on verified tickets."],
      require_human: ["Credits between 2501 and 15000 cents."],
      forbid: ["Account deletion or credits above 15000 cents."],
      on_unknown_outcome: "hold_for_human",
    },
    modules: {},
    tests: {
      required_faults: ["timeout_after_effect", "duplicate_delivery"],
      runner: {
        kind: "geometer-explore",
        command: "node openapi-guard/cli.ts test --openapi ./openapi.json",
      },
    },
    coverage: {
      covered_paths: ["All automated credit tool calls routed through geo-guard"],
      exclusions: ["Manual billing adjustments made directly in the ERP console"],
    },
    target_level: "G2",
  };
  writeFileSync(join(dir, "charter.json"), JSON.stringify(charter, null, 2));
  writeFileSync(join(dir, "scenarios", "credit-smoke.json"), '{"credit_cents":1000}\n');
}

test("@geometer/init --help documents both MCP wrap and Guard commands", () => {
  const res = spawnSync(process.execPath, [bin, "--help"], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes("--from <review-bundle-dir>"));
  assert.ok(res.stdout.includes("guard init"));
  assert.ok(res.stdout.includes("guard spec"));
});

test("@geometer/init --from <review-bundle> imports Charter and scaffolds .geometer-guard/", () => {
  const work = mkdtempSync(join(tmpdir(), "init-guard-from-"));
  try {
    const bundleDir = join(work, "bundle");
    const outDir = join(work, ".geometer-guard");
    makeSampleBundle(bundleDir);

    const res = spawnSync(
      process.execPath,
      [bin, "--from", bundleDir, "--out", outDir],
      { cwd: work, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(join(outDir, "charter.json")), true);
    assert.equal(existsSync(join(outDir, "guard-config.json")), true);
    assert.equal(existsSync(join(outDir, "README.md")), true);
    assert.equal(existsSync(join(outDir, "scenarios", "credit-smoke.json")), true);

    const cfg = JSON.parse(readFileSync(join(outDir, "guard-config.json"), "utf8"));
    assert.equal(cfg.charter_id, "support.ticket-guard");
    assert.match(cfg.charter_digest, /^sha256:[0-9a-f]{64}$/u);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("@geometer/init guard subcommand supports --help, init, and rejects unknown subcommands with exit 2", async () => {
  const out = [];
  const err = [];
  const helpCode = await run({
    argv: ["guard", "--help"],
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  });
  assert.equal(helpCode, 0);
  assert.ok(out.join("\n").includes("Geometer Enterprise Guard CLI"));

  const badOut = [];
  const badErr = [];
  const badCode = await run({
    argv: ["guard", "not-a-command"],
    out: (s) => badOut.push(s),
    err: (s) => badErr.push(s),
  });
  assert.equal(badCode, 2);
  assert.match(badErr.join("\n"), /Unknown Guard command: "not-a-command"/u);
});
