/**
 * Unit and end-to-end CLI tests for the unified Enterprise Guard CLI (`openapi-guard/cli.ts`).
 *
 * Runs 100% offline with zero sockets and zero external dependencies.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { charterDigest, parseCharter } from "../../typescript/src/charter.ts";
import {
  GUARD_SUBCOMMANDS,
  formatGuardHelp,
  runGuardCli,
  runGuardInit,
} from "../cli.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const KIT_DIR = resolve(TEST_DIR, "..");
const CLI_PATH = join(KIT_DIR, "cli.ts");

function sampleValidCharter(): Record<string, unknown> {
  return {
    spec: "geometer.charter/1",
    id: "payments.refund-guard",
    version: "1.0.0",
    title: "Automated Customer Refund Guard",
    owner: {
      role: "Head of Payments Operations",
      approval_system: "Finance Ops Review + GitHub CODEOWNERS",
      contact: "payments-ops@example.com",
    },
    action: {
      name: "payments.refund.create",
      target: "https://refunds.example.internal/v1/refunds",
      system_of_record: "stripe_settlement_ledger",
      description: "Issue customer refunds bounded by per-call and daily limits.",
    },
    autonomy: {
      allow: ["Issue refunds <= 10000 cents on verified settled charges."],
      require_human: ["Any refund between 10001 and 50000 cents."],
      forbid: ["Any refund > 50000 cents or bank account transfers."],
      on_unknown_outcome: "hold_for_human",
    },
    modules: {
      privacy: {
        enabled: true,
        redact_fields: ["customer_email"],
        evidence_visibility: "restricted_auditor",
        block_secret_egress: true,
      },
      signing: {
        enabled: true,
        suite: "ed25519",
        profile: "commerce",
        tee_attestation: "none",
      },
    },
    tests: {
      required_faults: ["timeout_after_effect", "duplicate_delivery", "ack_loss"],
      runner: {
        kind: "geometer-explore",
        command: "node openapi-guard/cli.ts test --openapi ./openapi.json",
        doubles_only: true,
        timeout_seconds: 120,
      },
    },
    coverage: {
      covered_paths: ["All agent refund calls routed through geo-guard"],
      exclusions: [
        "Manual refunds issued directly in the Stripe dashboard",
        "Chargebacks initiated by issuing banks",
      ],
    },
    target_level: "G3",
  };
}

function sampleValidCharterYaml(): string {
  return [
    'spec: "geometer.charter/1"',
    'id: "payments.refund-guard"',
    'version: "1.0.0"',
    'title: "Automated Customer Refund Guard"',
    "owner:",
    '  role: "Head of Payments Operations"',
    '  approval_system: "Finance Ops Review + GitHub CODEOWNERS"',
    '  contact: "payments-ops@example.com"',
    "action:",
    '  name: "payments.refund.create"',
    '  target: "https://refunds.example.internal/v1/refunds"',
    '  system_of_record: "stripe_settlement_ledger"',
    '  description: "Issue customer refunds bounded by per-call and daily limits."',
    "autonomy:",
    "  allow:",
    '    - "Issue refunds <= 10000 cents on verified settled charges."',
    "  require_human:",
    '    - "Any refund between 10001 and 50000 cents."',
    "  forbid:",
    '    - "Any refund > 50000 cents or bank account transfers."',
    '  on_unknown_outcome: "hold_for_human"',
    "modules:",
    "  signing:",
    "    enabled: true",
    '    suite: "ed25519"',
    '    profile: "commerce"',
    '    tee_attestation: "none"',
    "tests:",
    "  required_faults:",
    '    - "timeout_after_effect"',
    '    - "duplicate_delivery"',
    "  runner:",
    '    kind: "geometer-explore"',
    '    command: "node openapi-guard/cli.ts test --openapi ./openapi.json"',
    "    doubles_only: true",
    "    timeout_seconds: 120",
    "coverage:",
    "  covered_paths:",
    '    - "All agent refund calls routed through geo-guard"',
    "  exclusions:",
    '    - "Manual refunds issued directly in the Stripe dashboard"',
    'target_level: "G3"',
    "",
  ].join("\n");
}

function collectIo(cwd?: string) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      out: (line: string) => stdout.push(line),
      err: (line: string) => stderr.push(line),
      ...(cwd ? { cwd } : {}),
    },
  };
}

test("--help and -h print the unified command table and exit 0", () => {
  for (const flag of ["--help", "-h", "help"]) {
    const res = spawnSync(process.execPath, [CLI_PATH, flag], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes("Geometer Enterprise Guard CLI"));
    assert.ok(res.stdout.includes("init"));
    for (const cmd of GUARD_SUBCOMMANDS) {
      assert.ok(res.stdout.includes(cmd.name), `help output should list ${cmd.name}`);
    }
  }
  assert.ok(formatGuardHelp("geometer-guard").includes("geometer-guard <command>"));
});

test("unknown subcommand exits with code 2 and prints helpful error", () => {
  const res = spawnSync(process.execPath, [CLI_PATH, "nonexistent-cmd"], { encoding: "utf8" });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /Unknown Guard command: "nonexistent-cmd"/u);
  assert.match(res.stderr, /Available commands: init, spec, test, audit, approvals, oauth, export, report/u);
});

test("guard init --from imports JSON review bundle with manifest, scenarios, and faults end-to-end", () => {
  const work = mkdtempSync(join(tmpdir(), "geo-guard-cli-json-"));
  try {
    const bundleDir = join(work, "review-bundle");
    const outDir = join(work, ".geometer-guard");
    mkdirSync(join(bundleDir, "scenarios"), { recursive: true });
    mkdirSync(join(bundleDir, "faults"), { recursive: true });

    const charterObj = sampleValidCharter();
    const expectedDigest = charterDigest(parseCharter(JSON.stringify(charterObj)));
    writeFileSync(join(bundleDir, "charter.json"), JSON.stringify(charterObj, null, 2));
    writeFileSync(
      join(bundleDir, "manifest.json"),
      JSON.stringify({
        bundle_version: 1,
        reviewer: "alice@example.com",
        charter_digest: expectedDigest,
      }),
    );
    writeFileSync(join(bundleDir, "scenarios", "refund-happy.json"), '{"case":"happy"}\n');
    writeFileSync(join(bundleDir, "faults", "lost-reply.json"), '{"fault":"ack_loss"}\n');

    const res = spawnSync(
      process.execPath,
      [CLI_PATH, "init", "--from", bundleDir, "--out", outDir],
      { cwd: work, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Initialized Geometer Guard workspace/u);
    assert.ok(res.stdout.includes(expectedDigest));
    assert.ok(res.stdout.includes("hold_for_human"));

    // Verify scaffolded files
    assert.equal(existsSync(join(outDir, "charter.json")), true);
    assert.equal(existsSync(join(outDir, "guard-config.json")), true);
    assert.equal(existsSync(join(outDir, "README.md")), true);
    assert.equal(existsSync(join(outDir, "review-manifest.json")), true);
    assert.equal(existsSync(join(outDir, "scenarios", "refund-happy.json")), true);
    assert.equal(existsSync(join(outDir, "faults", "lost-reply.json")), true);

    const cfg = JSON.parse(readFileSync(join(outDir, "guard-config.json"), "utf8")) as Record<string, any>;
    assert.equal(cfg.schema, "geometer.guard-workspace/1");
    assert.equal(cfg.charter_id, "payments.refund-guard");
    assert.equal(cfg.charter_digest, expectedDigest);
    assert.equal(cfg.target_level, "G3");
    assert.equal(cfg.autonomy.on_unknown_outcome, "hold_for_human");
    assert.deepEqual(cfg.source_bundle.scenarios, ["refund-happy.json"]);
    assert.deepEqual(cfg.source_bundle.faults, ["lost-reply.json"]);

    const readme = readFileSync(join(outDir, "README.md"), "utf8");
    assert.ok(readme.includes("payments.refund-guard"));
    assert.ok(readme.includes("Manual refunds issued directly in the Stripe dashboard"));
    assert.ok(readme.includes("cli.ts spec draft"));

    // Re-running without --force must fail closed and refuse overwrite
    const second = spawnSync(
      process.execPath,
      [CLI_PATH, "init", "--from", bundleDir, "--out", outDir],
      { cwd: work, encoding: "utf8" },
    );
    assert.equal(second.status, 2);
    assert.match(second.stderr, /Refused to overwrite existing Guard workspace/u);

    // Re-running with --force succeeds cleanly
    const forced = spawnSync(
      process.execPath,
      [CLI_PATH, "init", "--from", bundleDir, "--out", outDir, "--force"],
      { cwd: work, encoding: "utf8" },
    );
    assert.equal(forced.status, 0, forced.stderr);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("guard init --from imports YAML charter and scaffolds valid canonical charter.json", () => {
  const work = mkdtempSync(join(tmpdir(), "geo-guard-cli-yaml-"));
  try {
    const bundleDir = join(work, "yaml-bundle");
    const outDir = join(work, "out");
    mkdirSync(bundleDir, { recursive: true });
    writeFileSync(join(bundleDir, "charter.yaml"), sampleValidCharterYaml());

    const result = runGuardInit({ fromDir: bundleDir, outDir, cwd: work });
    assert.equal(result.sourceFormat, "yaml");
    assert.equal(result.sourceCharterFile, "charter.yaml");
    assert.equal(result.charter.id, "payments.refund-guard");
    assert.match(result.charterDigest, /^sha256:[0-9a-f]{64}$/u);

    // The emitted charter.json must pass strict parseCharter
    const reparsed = parseCharter(readFileSync(result.charterPath, "utf8"));
    assert.equal(charterDigest(reparsed), result.charterDigest);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("guard init fails closed on invalid charter, digest mismatch, or symlink escape", () => {
  const work = mkdtempSync(join(tmpdir(), "geo-guard-cli-invalid-"));
  try {
    // 1. Invalid charter (empty exclusions violates Honesty Invariant)
    const badBundle = join(work, "bad-bundle");
    const badOut = join(work, "bad-out");
    mkdirSync(badBundle, { recursive: true });
    const invalidCharter = sampleValidCharter();
    (invalidCharter.coverage as Record<string, unknown>).exclusions = [];
    writeFileSync(join(badBundle, "charter.json"), JSON.stringify(invalidCharter));

    const { stderr, io } = collectIo(work);
    const code = runGuardCli(["init", "--from", badBundle, "--out", badOut], io);
    assert.equal(code, 2);
    assert.match(stderr.join("\n"), /Charter validation failed/u);
    assert.match(stderr.join("\n"), /exclusions/u);
    assert.equal(existsSync(badOut), false, "invalid bundle must not create partial output dir");

    // 2. Tampered manifest charter_digest mismatch
    const tamperedBundle = join(work, "tampered-bundle");
    mkdirSync(tamperedBundle, { recursive: true });
    writeFileSync(join(tamperedBundle, "charter.json"), JSON.stringify(sampleValidCharter()));
    writeFileSync(
      join(tamperedBundle, "manifest.json"),
      JSON.stringify({ charter_digest: `sha256:${"0".repeat(64)}` }),
    );
    const tampered = collectIo(work);
    assert.equal(
      runGuardCli(["init", "--from", tamperedBundle, "--out", join(work, "tampered-out")], tampered.io),
      2,
    );
    assert.match(tampered.stderr.join("\n"), /integrity mismatch/u);

    // 3. Symlink inside scenarios/ is refused
    const symBundle = join(work, "sym-bundle");
    mkdirSync(join(symBundle, "scenarios"), { recursive: true });
    writeFileSync(join(symBundle, "charter.json"), JSON.stringify(sampleValidCharter()));
    writeFileSync(join(work, "outside.txt"), "secret");
    symlinkSync(join(work, "outside.txt"), join(symBundle, "scenarios", "escape.txt"));
    const sym = collectIo(work);
    assert.equal(
      runGuardCli(["init", "--from", symBundle, "--out", join(work, "sym-out")], sym.io),
      2,
    );
    assert.match(sym.stderr.join("\n"), /Refused to import symlink/u);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("delegated subcommands map cleanly to all 7 enterprise scripts and execute spec draft end-to-end", () => {
  // Verify exact script mapping via injectable spawn
  for (const cmd of GUARD_SUBCOMMANDS) {
    const calls: { command: string; args: readonly string[] }[] = [];
    const { io } = collectIo(KIT_DIR);
    const exitCode = runGuardCli([cmd.name, "--example-flag", "value"], {
      ...io,
      spawn: (command, args) => {
        calls.push({ command, args });
        return { status: 0 };
      },
    });
    assert.equal(exitCode, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, process.execPath);
    assert.equal(calls[0]!.args[0], join(KIT_DIR, cmd.script));
    assert.deepEqual(calls[0]!.args.slice(1), ["--example-flag", "value"]);
  }

  // Real end-to-end delegation: `guard spec draft` on the bundled refunds-api OpenAPI example
  const work = mkdtempSync(join(tmpdir(), "geo-guard-cli-spec-"));
  try {
    const outDraft = join(work, "draft.json");
    const openapiPath = join(KIT_DIR, "examples", "refunds-api", "refunds-api.openapi.json");
    const res = spawnSync(
      process.execPath,
      [CLI_PATH, "spec", "draft", openapiPath, "--out", outDraft, "--tool", "refunds"],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(outDraft), true);
    assert.equal(existsSync(join(work, "accept.template.json")), true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
