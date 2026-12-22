#!/usr/bin/env node
/**
 * Unified Enterprise Guard CLI (`geometer-sdk/openapi-guard/cli.ts`).
 *
 * Provides a single, self-documented command entrypoint over Geometer's
 * enterprise OpenAPI Guard kit so teams never have to hunt across separate
 * standalone scripts:
 *
 *   - `guard init --from <review-bundle-dir> [--out <dir>] [--force]`
 *       Imports a portable Workflow Review handoff directory (`charter.json` or
 *       `charter.yaml`, optional `manifest.json`, optional `scenarios/` and
 *       `faults/`), validates the Charter strictly against `geometer.charter/1`,
 *       and scaffolds a ready-to-use `.geometer-guard/` directory.
 *   - `guard spec <args...>`      -> `openapi-to-spec.ts`
 *   - `guard test <args...>`      -> `crash-test.ts`
 *   - `guard audit <args...>`     -> `audit-report.ts`
 *   - `guard approvals <args...>` -> `approvals-inbox.ts`
 *   - `guard oauth <args...>`     -> `oauth-refresher.ts`
 *   - `guard export <args...>`    -> `export-record.ts`
 *   - `guard report <args...>`    -> `monthly-report.ts`
 *
 * Zero third-party runtime dependencies (Node.js 24+ built-ins + local SDK modules).
 * Licensed under Apache-2.0.
 */

import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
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
import {
  CharterValidationError,
  charterDigest,
  parseCharter,
  validateCharter,
} from "../typescript/src/charter.ts";
import type { Charter } from "../typescript/src/charter.ts";
import { YamlParseError, parseYaml } from "./yaml.ts";

/** Directory containing `cli.ts` and the delegated enterprise Guard scripts. */
const CLI_DIR = dirname(fileURLToPath(import.meta.url));

/** Default project output directory created by `guard init`. */
export const DEFAULT_GUARD_OUT_DIR = ".geometer-guard";

/** Metadata describing a delegated Guard CLI subcommand. */
export interface DelegatedSubcommand {
  /** Subcommand token accepted after `guard`. */
  readonly name: string;
  /** Target TypeScript entrypoint filename inside `openapi-guard/`. */
  readonly script: string;
  /** One-line human description shown in `--help`. */
  readonly summary: string;
  /** Compact usage hint shown in `--help`. */
  readonly usage: string;
}

/** Ordered table of delegated enterprise Guard subcommands. */
export const GUARD_SUBCOMMANDS: readonly DelegatedSubcommand[] = [
  {
    name: "spec",
    script: "openapi-to-spec.ts",
    summary: "Draft, diff, and compile OpenAPI 3.x specs into Guard bundles",
    usage: "guard spec <draft|build|diff> [options]",
  },
  {
    name: "test",
    script: "crash-test.ts",
    summary: "Run the 6-fault OpenAPI crash-test suite against a stand-in or Guard",
    usage: "guard test --openapi <file> [options]",
  },
  {
    name: "audit",
    script: "audit-report.ts",
    summary: "Generate a client-ready HTML/MD/JSON OpenAPI & fault audit report",
    usage: "guard audit --openapi <file> --crash-results <file> [options]",
  },
  {
    name: "approvals",
    script: "approvals-inbox.ts",
    summary: "Run the loopback-only Approvals Inbox UI and signed Slack/Teams bridge",
    usage: "guard approvals [--guard-url <url>] [--listen 127.0.0.1:8787]",
  },
  {
    name: "oauth",
    script: "oauth-refresher.ts",
    summary: "Run the OAuth2 client-credentials token refresher sidecar for Guard",
    usage: "guard oauth --token-url <url> --client-id <id> ... [--once]",
  },
  {
    name: "export",
    script: "export-record.ts",
    summary: "Export incremental Guard decisions, manifest, and evidence pack",
    usage: "guard export --admin <url> --token-file <path> --out <dir>",
  },
  {
    name: "report",
    script: "monthly-report.ts",
    summary: "Generate an executive monthly Guard report from an export directory",
    usage: "guard report --export-dir <dir> [options]",
  },
] as const;

const SUBCOMMAND_BY_NAME = new Map<string, DelegatedSubcommand>(
  GUARD_SUBCOMMANDS.map((cmd) => [cmd.name, cmd]),
);

/** Injectable I/O hooks for deterministic unit testing of the Guard CLI. */
export interface GuardCliIo {
  /** Writes a single line to standard output. */
  out: (line: string) => void;
  /** Writes a single line to standard error. */
  err: (line: string) => void;
  /** Working directory used to resolve relative paths (defaults to `process.cwd()`). */
  cwd?: string;
  /** Environment variables forwarded to delegated child scripts. */
  env?: NodeJS.ProcessEnv;
  /** Optional clock override for deterministic timestamps in `guard-config.json`. */
  now?: () => Date;
  /** Optional child-process runner override for unit testing delegation. */
  spawn?: (
    command: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ) => Pick<SpawnSyncReturns<string>, "status" | "error">;
}

/** Options accepted by {@link runGuardInit}. */
export interface GuardInitOptions {
  /** Path to the portable Workflow Review handoff directory. */
  fromDir: string;
  /** Destination project directory (defaults to `.geometer-guard` inside `cwd`). */
  outDir?: string;
  /** Allow overwriting an existing `guard-config.json` in `outDir`. */
  force?: boolean;
  /** Working directory for resolving relative paths. */
  cwd?: string;
  /** Optional clock override for deterministic timestamps. */
  now?: () => Date;
}

/** Structured summary returned when {@link runGuardInit} succeeds. */
export interface GuardInitResult {
  /** Resolved path to the scaffolded `.geometer-guard/` directory. */
  outDir: string;
  /** Validated `geometer.charter/1` object imported from the bundle. */
  charter: Charter;
  /** Canonical SHA-256 digest (`sha256:<hex>`) of the imported Charter. */
  charterDigest: string;
  /** Format of the source Charter file (`"json"` or `"yaml"`). */
  sourceFormat: "json" | "yaml";
  /** Relative path to the Charter file inside the source bundle. */
  sourceCharterFile: string;
  /** Parsed `manifest.json` object when present in the source bundle. */
  manifest?: Record<string, unknown>;
  /** Relative paths of files copied from `scenarios/`. */
  scenarios: string[];
  /** Relative paths of files copied from `faults/`. */
  faults: string[];
  /** Path to the generated `guard-config.json` file. */
  configPath: string;
  /** Path to the generated `charter.json` file. */
  charterPath: string;
  /** Path to the generated `README.md` file. */
  readmePath: string;
}

/** Error thrown when `guard init` input arguments or bundle files are invalid. */
export class GuardCliError extends Error {
  /** Suggested process exit code (defaults to `2` for usage/validation failures). */
  readonly exitCode: number;

  /** Constructs a typed Guard CLI error with an explicit process exit code. */
  constructor(message: string, exitCode = 2, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GuardCliError";
    this.exitCode = exitCode;
  }
}

const DEFAULT_IO: GuardCliIo = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

const INIT_USAGE = [
  "Usage:",
  "  guard init --from <review-bundle-dir> [--out <dir>] [--force]",
  "",
  "Imports a portable Workflow Review handoff directory containing charter.json",
  "or charter.yaml (plus optional manifest.json, scenarios/, and faults/),",
  "validates it strictly against geometer.charter/1, and scaffolds .geometer-guard/.",
].join("\n");

/**
 * Formats the concise, human-friendly help table for the unified Guard CLI.
 *
 * @param progName Display command prefix (defaults to `"guard"`).
 */
export function formatGuardHelp(progName = "guard"): string {
  const rows: [string, string][] = [
    [
      "init",
      "Import a Workflow Review bundle (--from <dir>), validate Charter, scaffold .geometer-guard/",
    ],
    ...GUARD_SUBCOMMANDS.map((cmd): [string, string] => [cmd.name, cmd.summary]),
  ];
  const padWidth = Math.max(...rows.map(([name]) => name.length)) + 2;
  const table = rows.map(([name, desc]) => `  ${name.padEnd(padWidth)}${desc}`).join("\n");

  return [
    `Geometer Enterprise Guard CLI`,
    ``,
    `Usage:`,
    `  ${progName} <command> [options]`,
    ``,
    `Commands:`,
    table,
    ``,
    `Quickstart:`,
    `  ${progName} init --from ./review-bundle`,
    `  ${progName} spec draft ./openapi.json --out .geometer-guard/draft.json`,
    `  ${progName} test --openapi ./openapi.json --out .geometer-guard/crash-test`,
    `  ${progName} audit --openapi ./openapi.json --crash-results .geometer-guard/crash-test/crash-results.json`,
    ``,
    `Run \`${progName} <command> --help\` or \`${progName} init --help\` for command-specific options.`,
  ].join("\n");
}

function writeAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, filePath);
}

/**
 * Copies regular files from `srcDir` into `dstDir` recursively while refusing
 * symlinks so untrusted handoff bundles cannot smuggle arbitrary host files.
 */
function copyDirectorySafely(srcDir: string, dstDir: string, rootSrc = srcDir): string[] {
  const copied: string[] = [];
  const entries = readdirSync(srcDir).sort();
  mkdirSync(dstDir, { recursive: true });

  for (const entry of entries) {
    const srcPath = join(srcDir, entry);
    const dstPath = join(dstDir, entry);
    const st = lstatSync(srcPath);
    // Reject symlinks to keep bundle imports strictly confined to the bundle tree.
    if (st.isSymbolicLink()) {
      throw new GuardCliError(
        `Refused to import symlink "${relative(rootSrc, srcPath)}" inside review bundle.`,
      );
    }
    if (st.isDirectory()) {
      copied.push(...copyDirectorySafely(srcPath, dstPath, rootSrc));
    } else if (st.isFile()) {
      copyFileSync(srcPath, dstPath);
      copied.push(relative(rootSrc, srcPath).split("\\").join("/"));
    }
  }
  return copied;
}

function loadCharterFromBundle(bundleDir: string): {
  charter: Charter;
  sourceFormat: "json" | "yaml";
  sourceCharterFile: string;
} {
  const candidates: { file: string; format: "json" | "yaml" }[] = [
    { file: "charter.json", format: "json" },
    { file: "charter.yaml", format: "yaml" },
    { file: "charter.yml", format: "yaml" },
  ];

  const found = candidates.find((c) => {
    const full = join(bundleDir, c.file);
    return existsSync(full) && statSync(full).isFile();
  });

  if (!found) {
    throw new GuardCliError(
      `Review bundle at "${bundleDir}" is missing charter.json or charter.yaml.`,
    );
  }

  const fullPath = join(bundleDir, found.file);
  const rawText = readFileSync(fullPath, "utf8");

  try {
    if (found.format === "json") {
      return {
        charter: parseCharter(rawText),
        sourceFormat: "json",
        sourceCharterFile: found.file,
      };
    }

    const parsedYaml = parseYaml(rawText);
    return {
      charter: validateCharter(parsedYaml),
      sourceFormat: "yaml",
      sourceCharterFile: found.file,
    };
  } catch (err) {
    if (err instanceof CharterValidationError) {
      const detail = err.errors.map((e) => `  - ${e}`).join("\n");
      throw new GuardCliError(
        `Charter validation failed for "${found.file}":\n${detail}`,
        2,
        { cause: err },
      );
    }
    if (err instanceof YamlParseError) {
      throw new GuardCliError(
        `Failed to parse YAML charter "${found.file}": ${err.message}`,
        2,
        { cause: err },
      );
    }
    throw new GuardCliError(
      `Failed to read charter "${found.file}": ${err instanceof Error ? err.message : String(err)}`,
      2,
      { cause: err },
    );
  }
}

function loadOptionalManifest(
  bundleDir: string,
  expectedDigest: string,
): Record<string, unknown> | undefined {
  const manifestPath = join(bundleDir, "manifest.json");
  if (!existsSync(manifestPath)) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new GuardCliError(
      `Invalid manifest.json in "${bundleDir}": ${err instanceof Error ? err.message : String(err)}`,
      2,
      { cause: err },
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new GuardCliError(`manifest.json in "${bundleDir}" must contain a JSON object.`);
  }

  const manifest = parsed as Record<string, unknown>;
  // Fail closed when a review manifest pins a charter_digest that does not match
  // the actual charter file, preventing silent handoff drift or tampering.
  if (typeof manifest.charter_digest === "string" && manifest.charter_digest.trim() !== "") {
    if (manifest.charter_digest.trim() !== expectedDigest) {
      throw new GuardCliError(
        `Review bundle integrity mismatch: manifest.json pins charter_digest ${manifest.charter_digest}, ` +
          `but the charter hashes to ${expectedDigest}.`,
      );
    }
  }
  return manifest;
}

function renderScaffoldReadme(params: {
  charter: Charter;
  digest: string;
  outRel: string;
  scenarios: readonly string[];
  faults: readonly string[];
  manifestPresent: boolean;
}): string {
  const { charter, digest, outRel, scenarios, faults, manifestPresent } = params;
  const allowList = charter.autonomy.allow.map((item) => `- ${item}`).join("\n");
  const humanList =
    charter.autonomy.require_human.length > 0
      ? charter.autonomy.require_human.map((item) => `- ${item}`).join("\n")
      : "- _(none declared)_";
  const forbidList = charter.autonomy.forbid.map((item) => `- ${item}`).join("\n");
  const exclusionsList = charter.coverage.exclusions.map((item) => `- ${item}`).join("\n");

  return [
    `# Geometer Guard Workspace — \`${charter.id}\``,
    ``,
    `Scaffolded from a validated \`${charter.spec}\` Workflow Review handoff.`,
    ``,
    `| Field | Value |`,
    `| --- | --- |`,
    `| Charter ID | \`${charter.id}\` |`,
    `| Version | \`${charter.version}\` |`,
    `| Canonical Digest | \`${digest}\` |`,
    `| Target Assurance Level | \`${charter.target_level}\` |`,
    `| Governed Action | \`${charter.action.name}\` -> \`${charter.action.target}\` |`,
    `| System of Record | \`${charter.action.system_of_record}\` |`,
    `| Unknown Outcome Policy | \`${charter.autonomy.on_unknown_outcome}\` (fail closed; never blind-retry) |`,
    `| Imported Manifest | ${manifestPresent ? "`review-manifest.json`" : "none"} |`,
    `| Imported Scenarios / Faults | ${scenarios.length} scenario file(s), ${faults.length} fault file(s) |`,
    ``,
    `## Authority Partition`,
    ``,
    `### Allowed`,
    allowList,
    ``,
    `### Require Human Approval`,
    humanList,
    ``,
    `### Forbidden`,
    forbidList,
    ``,
    `## Explicit Exclusions (Honesty Invariant)`,
    ``,
    exclusionsList,
    ``,
    `## Exact Next Commands`,
    ``,
    `\`\`\`sh`,
    `# 1. Draft a human-reviewed Guard limits spec from your API's OpenAPI 3.x file`,
    `node openapi-guard/cli.ts spec draft ./openapi.json --out ${outRel}/draft.json`,
    ``,
    `# 2. Review ${outRel}/accept.template.json -> ${outRel}/accept.json, then build & compile`,
    `node openapi-guard/cli.ts spec build --draft ${outRel}/draft.json --accept ${outRel}/accept.json --out ${outRel}/spec.json`,
    ``,
    `# 3. Run the 6-fault OpenAPI crash-test suite against your spec`,
    `node openapi-guard/cli.ts test --openapi ./openapi.json --spec ${outRel}/spec.json --out ${outRel}/crash-test`,
    ``,
    `# 4. Generate a client-ready audit report`,
    `node openapi-guard/cli.ts audit --openapi ./openapi.json --crash-results ${outRel}/crash-test/crash-results.json --out ${outRel}/audit`,
    ``,
    `# 5. Operate human approvals and export tamper-evident records`,
    `node openapi-guard/cli.ts approvals --guard-url http://127.0.0.1:8082`,
    `node openapi-guard/cli.ts export --admin http://127.0.0.1:8082 --token-file ./secrets/guard_admin_token --out ${outRel}/exports/latest`,
    `node openapi-guard/cli.ts report --export-dir ${outRel}/exports/latest`,
    `\`\`\``,
    ``,
  ].join("\n");
}

/**
 * Imports a portable Workflow Review handoff directory, validates its Charter
 * against `geometer.charter/1`, and scaffolds a `.geometer-guard/` directory.
 *
 * Refuses to overwrite an existing `guard-config.json` unless `force` is true.
 * Never writes partial outputs if Charter validation fails.
 */
export function runGuardInit(options: GuardInitOptions): GuardInitResult {
  const cwd = options.cwd ?? process.cwd();
  const fromDir = resolve(cwd, options.fromDir);
  if (!existsSync(fromDir) || !statSync(fromDir).isDirectory()) {
    throw new GuardCliError(`Review bundle directory not found: "${options.fromDir}".`);
  }

  const outDir = resolve(cwd, options.outDir ?? DEFAULT_GUARD_OUT_DIR);
  const configPath = join(outDir, "guard-config.json");
  if (existsSync(configPath) && !options.force) {
    throw new GuardCliError(
      `Refused to overwrite existing Guard workspace at "${outDir}" (guard-config.json already exists). Pass --force to replace it.`,
    );
  }

  // Validate everything in memory before mutating the output directory so
  // invalid bundles never leave behind partial scaffold files.
  const { charter, sourceFormat, sourceCharterFile } = loadCharterFromBundle(fromDir);
  const digest = charterDigest(charter);
  const manifest = loadOptionalManifest(fromDir, digest);

  const scenariosSrc = join(fromDir, "scenarios");
  const faultsSrc = join(fromDir, "faults");
  const hasScenarios = existsSync(scenariosSrc) && statSync(scenariosSrc).isDirectory();
  const hasFaults = existsSync(faultsSrc) && statSync(faultsSrc).isDirectory();

  mkdirSync(outDir, { recursive: true });

  const scenarios = hasScenarios
    ? copyDirectorySafely(scenariosSrc, join(outDir, "scenarios"))
    : [];
  const faults = hasFaults ? copyDirectorySafely(faultsSrc, join(outDir, "faults")) : [];

  const charterPath = join(outDir, "charter.json");
  writeAtomic(charterPath, `${JSON.stringify(charter, null, 2)}\n`);

  if (manifest !== undefined) {
    writeAtomic(join(outDir, "review-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }

  const now = (options.now ?? (() => new Date()))().toISOString();
  const guardConfig = {
    schema: "geometer.guard-workspace/1",
    imported_at: now,
    charter_file: "charter.json",
    charter_id: charter.id,
    charter_version: charter.version,
    charter_digest: digest,
    target_level: charter.target_level,
    action: charter.action,
    autonomy: {
      allow_count: charter.autonomy.allow.length,
      require_human_count: charter.autonomy.require_human.length,
      forbid_count: charter.autonomy.forbid.length,
      on_unknown_outcome: charter.autonomy.on_unknown_outcome,
    },
    required_faults: charter.tests.required_faults,
    exclusions: charter.coverage.exclusions,
    source_bundle: {
      charter_file: sourceCharterFile,
      format: sourceFormat,
      has_manifest: manifest !== undefined,
      scenarios,
      faults,
    },
    ...(manifest !== undefined ? { review_manifest: manifest } : {}),
  };
  writeAtomic(configPath, `${JSON.stringify(guardConfig, null, 2)}\n`);

  const outRel = relative(cwd, outDir) || DEFAULT_GUARD_OUT_DIR;
  const readmePath = join(outDir, "README.md");
  writeAtomic(
    readmePath,
    renderScaffoldReadme({
      charter,
      digest,
      outRel,
      scenarios,
      faults,
      manifestPresent: manifest !== undefined,
    }),
  );

  return {
    outDir,
    charter,
    charterDigest: digest,
    sourceFormat,
    sourceCharterFile,
    ...(manifest !== undefined ? { manifest } : {}),
    scenarios,
    faults,
    configPath,
    charterPath,
    readmePath,
  };
}

function handleInitSubcommand(args: string[], io: GuardCliIo): number {
  if (args.includes("--help") || args.includes("-h")) {
    io.out(INIT_USAGE);
    return 0;
  }

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      options: {
        from: { type: "string" },
        out: { type: "string" },
        force: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    io.err(INIT_USAGE);
    return 2;
  }

  const fromDir = parsed.values.from;
  if (typeof fromDir !== "string" || fromDir.trim() === "") {
    io.err("Missing required flag: --from <review-bundle-dir>");
    io.err(INIT_USAGE);
    return 2;
  }

  const outDir = typeof parsed.values.out === "string" ? parsed.values.out : undefined;
  const force = parsed.values.force === true;

  const result = runGuardInit({
    fromDir,
    ...(outDir !== undefined ? { outDir } : {}),
    force,
    ...(io.cwd !== undefined ? { cwd: io.cwd } : {}),
    ...(io.now !== undefined ? { now: io.now } : {}),
  });

  io.out(`Initialized Geometer Guard workspace at ${result.outDir}`);
  io.out(`  Charter:            ${result.charter.id} (v${result.charter.version}, ${result.sourceFormat})`);
  io.out(`  Digest:             ${result.charterDigest}`);
  io.out(`  Target level:       ${result.charter.target_level}`);
  io.out(`  Unknown outcome:    ${result.charter.autonomy.on_unknown_outcome} (fail-closed)`);
  io.out(`  Exclusions noted:   ${result.charter.coverage.exclusions.length}`);
  if (result.manifest) {
    io.out(`  Review manifest:    copied to review-manifest.json`);
  }
  if (result.scenarios.length > 0 || result.faults.length > 0) {
    io.out(
      `  Bundle artifacts:   ${result.scenarios.length} scenario(s), ${result.faults.length} fault(s)`,
    );
  }
  io.out(`  Files written:      charter.json, guard-config.json, README.md`);
  io.out(`Next: see ${result.readmePath} or run \`guard spec draft <openapi.json> --out ${join(result.outDir, "draft.json")}\``);
  return 0;
}

/**
 * Executes the unified Guard CLI for the given argument vector and returns
 * the resulting POSIX exit code (`0` on success, `2` on usage/validation errors,
 * or the delegated child script's exit code).
 */
export function runGuardCli(argv: readonly string[], io: GuardCliIo = DEFAULT_IO): number {
  const [subcommand, ...rest] = argv;

  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    if (subcommand === "help" && rest[0]) {
      if (rest[0] === "init") {
        io.out(INIT_USAGE);
        return 0;
      }
      const target = SUBCOMMAND_BY_NAME.get(rest[0]);
      if (target) {
        io.out(`${target.name}: ${target.summary}\nUsage: ${target.usage}`);
        return 0;
      }
      io.err(`Unknown Guard command: "${rest[0]}".`);
      io.err(formatGuardHelp());
      return 2;
    }
    io.out(formatGuardHelp());
    return 0;
  }

  try {
    if (subcommand === "init") {
      return handleInitSubcommand(rest, io);
    }

    const target = SUBCOMMAND_BY_NAME.get(subcommand);
    if (!target) {
      io.err(`Unknown Guard command: "${subcommand}".`);
      io.err(
        `Available commands: init, ${GUARD_SUBCOMMANDS.map((c) => c.name).join(", ")}. Run \`guard --help\` for details.`,
      );
      return 2;
    }

    const scriptPath = join(CLI_DIR, target.script);
    const cwd = io.cwd ?? process.cwd();
    const env = io.env ?? process.env;

    if (io.spawn) {
      const res = io.spawn(process.execPath, [scriptPath, ...rest], { cwd, env });
      if (res.error) {
        io.err(`Failed to run ${target.script}: ${res.error.message}`);
        return 1;
      }
      return res.status ?? 1;
    }

    const res = spawnSync(process.execPath, [scriptPath, ...rest], {
      cwd,
      env,
      stdio: "inherit",
    });
    if (res.error) {
      io.err(`Failed to run ${target.script}: ${res.error.message}`);
      return 1;
    }
    return res.status ?? 1;
  } catch (err) {
    if (err instanceof GuardCliError) {
      io.err(err.message);
      return err.exitCode;
    }
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = runGuardCli(process.argv.slice(2));
}
