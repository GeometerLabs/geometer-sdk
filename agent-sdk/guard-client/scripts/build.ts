// Zero-dependency ESM build script for @geometer/guard-client.
// Cleans dist/ completely and compiles index.ts -> dist/index.js, dist/index.js.map,
// and dist/index.d.ts via `tsc -p tsconfig.json`.
//
// Fails loudly with a non-zero exit code if `tsc` is unavailable or fails — there is
// intentionally NO fallback that could emit or preserve a stale dist/index.d.ts.
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = join(PKG_DIR, "dist");
const TSCONFIG_PATH = join(PKG_DIR, "tsconfig.json");
const TSC_NAMES = process.platform === "win32" ? ["tsc.cmd", "tsc.exe", "tsc"] : ["tsc"];

function isExecutableTsc(bin: string): boolean {
  const res = spawnSync(bin, ["--version"], {
    encoding: "utf8",
    shell: process.platform === "win32" && bin.toLowerCase().endsWith(".cmd"),
  });
  return res.status === 0 && /^Version \d+\.\d+/u.test(res.stdout.trim());
}

export function findTsc(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidates: string[] = [];
  if (env.TSC_BIN) candidates.push(env.TSC_BIN);

  // Walk up ancestor directories for node_modules/.bin/tsc
  let dir = PKG_DIR;
  for (;;) {
    for (const name of TSC_NAMES) {
      candidates.push(join(dir, "node_modules", ".bin", name));
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // Workspace sibling fallbacks (e.g. monorepo/workspace checkout alongside public-web or trust/sdk)
  for (const name of TSC_NAMES) {
    candidates.push(resolve(PKG_DIR, "../../../public-web/node_modules/.bin", name));
    candidates.push(resolve(PKG_DIR, "../../../trust/sdk/node_modules/.bin", name));
  }

  for (const candidate of candidates) {
    if (existsSync(candidate) && isExecutableTsc(candidate)) {
      return candidate;
    }
  }

  // Global / PATH lookup
  for (const name of TSC_NAMES) {
    if (isExecutableTsc(name)) return name;
  }
  return undefined;
}

export function build(options: { outDir?: string; tscBin?: string } = {}): { compiler: "tsc"; files: string[] } {
  const tscBin = options.tscBin ?? findTsc();
  if (!tscBin || !isExecutableTsc(tscBin)) {
    throw new Error(
      "TypeScript compiler (`tsc`) was not found. Refusing to build without `tsc` (no stale .d.ts fallback). " +
        "Install TypeScript or set TSC_BIN=/path/to/tsc and re-run `npm run build`.",
    );
  }

  const outDir = options.outDir ? resolve(options.outDir) : DIST_DIR;
  rmSync(outDir, { recursive: true, force: true });

  const tscArgs = ["-p", TSCONFIG_PATH];
  if (options.outDir) {
    tscArgs.push("--outDir", outDir);
  }
  const res = spawnSync(tscBin, tscArgs, {
    cwd: PKG_DIR,
    encoding: "utf8",
    shell: process.platform === "win32" && tscBin.toLowerCase().endsWith(".cmd"),
  });
  if (res.status !== 0) {
    const detail = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`TypeScript compilation failed (${tscBin} ${tscArgs.join(" ")}):\n${detail}`);
  }

  const expected = [
    "index.js",
    "index.js.map",
    "index.d.ts",
    "src/temporal.js",
    "src/temporal.js.map",
    "src/temporal.d.ts",
  ];
  for (const f of expected) {
    if (!existsSync(join(outDir, f))) {
      throw new Error(`Expected compiled output ${join(outDir, f)} was not emitted by tsc.`);
    }
  }
  return { compiler: "tsc", files: expected.map((f) => `dist/${f}`) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const result = build();
  const quiet = process.argv.includes("--quiet") || process.env.npm_config_loglevel === "silent";
  if (!quiet) {
    console.error(`Built @geometer/guard-client (${result.compiler}): ${result.files.join(", ")}`);
  }
}
