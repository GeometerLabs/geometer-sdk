/**
 * Guard CLI bridge and standalone review-bundle importer for `@geometer/init`.
 *
 * Supports two clean entry paths from `npx @geometer/init`:
 *   - `npx @geometer/init --from <review-bundle-dir> [--out <dir>] [--force]`
 *   - `npx @geometer/init guard <init|spec|test|audit|approvals|oauth|export|report> [args...]`
 *
 * Inside a `geometer-sdk` checkout (or when `GEOMETER_GUARD_CLI` is set),
 * commands delegate directly to `openapi-guard/cli.ts`. When `@geometer/init`
 * runs standalone outside the SDK checkout, `init --from <review-bundle-dir>`
 * falls back to a self-contained zero-dependency `geometer.charter/1` importer.
 *
 * Licensed under Apache-2.0.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_GUARD_CLI = resolve(SRC_DIR, "../../../openapi-guard/cli.ts");
const DEFAULT_OUT_DIR = ".geometer-guard";

const VALID_UNKNOWN_POLICIES = new Set([
  "hold_for_human",
  "deny",
  "reconcile_first",
  "escalate_and_freeze",
]);
const VALID_LEVELS = new Set(["G1", "G2", "G3", "G4"]);

/**
 * Formats the top-level help output for `@geometer/init`.
 *
 * @returns {string} Human-readable usage text.
 */
export function formatInitHelp() {
  return [
    "@geometer/init — MCP setup and Geometer Guard workflow CLI",
    "",
    "Usage:",
    "  npx @geometer/init                                 Wrap local MCP servers via `geo` (interactive)",
    "  npx @geometer/init --from <review-bundle-dir>      Import a Workflow Review bundle into .geometer-guard/",
    "  npx @geometer/init guard <command> [options]       Run unified Enterprise Guard commands",
    "  npx @geometer/init plugins <list|combos|install>   Browse or compose Geometer plugins & combined modules",
    "",
    "Guard Commands:",
    "  guard init --from <dir> [--out <dir>] [--force]    Validate Charter and scaffold .geometer-guard/",
    "  guard spec <draft|build|diff> [options]            Draft, diff, or compile OpenAPI -> Guard bundle",
    "  guard test --openapi <file> [options]              Run the 6-fault OpenAPI crash-test suite",
    "  guard audit --openapi <file> --crash-results <f>   Generate client-ready HTML/MD/JSON audit report",
    "  guard approvals [options]                          Start loopback-only Approvals Inbox UI",
    "  guard oauth [options]                              Run OAuth2 client-credentials refresher sidecar",
    "  guard export [options]                             Export incremental decisions & evidence pack",
    "  guard report --export-dir <dir> [options]          Generate monthly executive Guard report",
    "",
    "Options:",
    "  -h, --help                                         Show this help message",
  ].join("\n");
}

/**
 * Locates the unified `openapi-guard/cli.ts` script if available locally.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env] Environment variables to check.
 * @returns {string | null} Absolute path to `cli.ts`, or `null` when running standalone.
 */
export function findGuardCli(env = process.env) {
  const candidates = [];
  if (env.GEOMETER_GUARD_CLI) candidates.push(resolve(env.GEOMETER_GUARD_CLI));
  candidates.push(REPO_GUARD_CLI);
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, filePath);
}

function copyDirSafely(srcDir, dstDir, rootSrc = srcDir) {
  const copied = [];
  mkdirSync(dstDir, { recursive: true });
  for (const name of readdirSync(srcDir).sort()) {
    const srcPath = join(srcDir, name);
    const dstPath = join(dstDir, name);
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused to import symlink "${relative(rootSrc, srcPath)}" inside review bundle.`);
    }
    if (st.isDirectory()) copied.push(...copyDirSafely(srcPath, dstPath, rootSrc));
    else if (st.isFile()) {
      copyFileSync(srcPath, dstPath);
      copied.push(relative(rootSrc, srcPath).split("\\").join("/"));
    }
  }
  return copied;
}

function validateBasicCharterJson(obj) {
  const errors = [];
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return ["charter root must be a JSON object"];
  }
  if (obj.spec !== "geometer.charter/1") errors.push(`spec must be "geometer.charter/1"`);
  if (typeof obj.id !== "string" || !obj.id.trim()) errors.push("id must be a non-empty string");
  if (typeof obj.version !== "string" || !obj.version.trim()) errors.push("version must be non-empty");
  if (typeof obj.title !== "string" || obj.title.trim().length < 3) errors.push("title must be >= 3 chars");
  if (!obj.autonomy || typeof obj.autonomy !== "object") {
    errors.push("autonomy is required");
  } else {
    if (!Array.isArray(obj.autonomy.allow) || obj.autonomy.allow.length === 0) {
      errors.push("autonomy.allow must be a non-empty array");
    }
    if (!Array.isArray(obj.autonomy.forbid) || obj.autonomy.forbid.length === 0) {
      errors.push("autonomy.forbid must be a non-empty array");
    }
    if (!VALID_UNKNOWN_POLICIES.has(obj.autonomy.on_unknown_outcome)) {
      errors.push("autonomy.on_unknown_outcome must be a valid fail-closed policy");
    }
  }
  if (!obj.coverage || !Array.isArray(obj.coverage.exclusions) || obj.coverage.exclusions.length === 0) {
    errors.push("coverage.exclusions must contain at least 1 non-empty exclusion (Honesty Invariant)");
  }
  if (!VALID_LEVELS.has(obj.target_level)) {
    errors.push("target_level must be one of G1, G2, G3, G4");
  }
  return errors;
}

function initFromBundleFallback(args, io) {
  const { values } = parseArgs({
    args,
    options: {
      from: { type: "string" },
      out: { type: "string" },
      force: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    io.out("Usage: npx @geometer/init --from <review-bundle-dir> [--out <dir>] [--force]");
    return 0;
  }
  if (!values.from) {
    io.err("Missing required flag: --from <review-bundle-dir>");
    return 2;
  }

  const cwd = io.cwd ?? process.cwd();
  const fromDir = resolve(cwd, values.from);
  const outDir = resolve(cwd, values.out ?? DEFAULT_OUT_DIR);
  const configPath = join(outDir, "guard-config.json");
  if (existsSync(configPath) && !values.force) {
    io.err(`Refused to overwrite existing Guard workspace at "${outDir}". Pass --force to replace it.`);
    return 2;
  }

  const charterJsonPath = join(fromDir, "charter.json");
  if (!existsSync(charterJsonPath)) {
    io.err(`Review bundle at "${fromDir}" is missing charter.json.`);
    return 2;
  }
  const charter = JSON.parse(readFileSync(charterJsonPath, "utf8"));
  const errors = validateBasicCharterJson(charter);
  if (errors.length > 0) {
    io.err(`Charter validation failed:\n${errors.map((e) => `  - ${e}`).join("\n")}`);
    return 2;
  }

  const digest = `sha256:${createHash("sha256").update(canonicalJson(charter)).digest("hex")}`;
  const manifestPath = join(fromDir, "manifest.json");
  let manifest;
  if (existsSync(manifestPath)) {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (typeof manifest.charter_digest === "string" && manifest.charter_digest !== digest) {
      io.err(`Review bundle integrity mismatch: expected ${manifest.charter_digest}, got ${digest}.`);
      return 2;
    }
  }

  mkdirSync(outDir, { recursive: true });
  const scenarios = existsSync(join(fromDir, "scenarios"))
    ? copyDirSafely(join(fromDir, "scenarios"), join(outDir, "scenarios"))
    : [];
  const faults = existsSync(join(fromDir, "faults"))
    ? copyDirSafely(join(fromDir, "faults"), join(outDir, "faults"))
    : [];

  writeAtomic(join(outDir, "charter.json"), `${JSON.stringify(charter, null, 2)}\n`);
  if (manifest) writeAtomic(join(outDir, "review-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeAtomic(
    configPath,
    `${JSON.stringify(
      {
        schema: "geometer.guard-workspace/1",
        charter_file: "charter.json",
        charter_id: charter.id,
        charter_version: charter.version,
        charter_digest: digest,
        target_level: charter.target_level,
        autonomy: { on_unknown_outcome: charter.autonomy.on_unknown_outcome },
        exclusions: charter.coverage.exclusions,
        source_bundle: { charter_file: "charter.json", format: "json", scenarios, faults },
      },
      null,
      2,
    )}\n`,
  );
  writeAtomic(
    join(outDir, "README.md"),
    `# Geometer Guard Workspace — \`${charter.id}\`\n\nDigest: \`${digest}\`\n`,
  );
  io.out(`Initialized Geometer Guard workspace at ${outDir} (${charter.id}, ${digest})`);
  return 0;
}

/**
 * Executes a unified Guard subcommand (`init`, `spec`, `test`, `audit`,
 * `approvals`, `oauth`, `export`, `report`, or `--help`) from `@geometer/init`.
 *
 * @param {string[]} args Arguments following `guard`.
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, out?: (s: string) => void, err?: (s: string) => void }} [io]
 * @returns {number} Exit code (`0` on success, non-zero on failure).
 */
export function runGuardCommand(args, io = {}) {
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const out = io.out ?? ((s) => process.stdout.write(`${s}\n`));
  const err = io.err ?? ((s) => process.stderr.write(`${s}\n`));

  const guardCli = findGuardCli(env);
  if (guardCli) {
    const res = spawnSync(process.execPath, [guardCli, ...args], {
      cwd,
      env,
      encoding: "utf8",
      stdio: "pipe",
    });
    if (res.stdout) out(res.stdout.trimEnd());
    if (res.stderr) err(res.stderr.trimEnd());
    if (res.error) {
      err(`Failed to execute Guard CLI (${guardCli}): ${res.error.message}`);
      return 1;
    }
    return res.status ?? 1;
  }

  // Standalone npm install fallback: support --help and `init --from <dir>` offline.
  const [sub, ...rest] = args;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    out(formatInitHelp());
    return 0;
  }
  if (sub === "init") {
    try {
      return initFromBundleFallback(rest, { cwd, env, out, err });
    } catch (e) {
      err(e instanceof Error ? e.message : String(e));
      return 2;
    }
  }
  err(
    `Guard subcommand "${sub}" requires the Geometer Guard kit (openapi-guard/cli.ts). ` +
      `Set GEOMETER_GUARD_CLI or run from a geometer-sdk checkout.`,
  );
  return 2;
}
