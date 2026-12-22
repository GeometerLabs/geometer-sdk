// Verifies that committed dist/ outputs (dist/index.js, dist/index.d.ts, dist/index.js.map)
// match a fresh TypeScript compilation of index.ts. Fails loudly if dist/ is missing or stale.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "./build.ts";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DIST_DIR = join(PKG_DIR, "dist");

interface SourceMapJson {
  version?: number;
  file?: string;
  sourceRoot?: string;
  sources?: string[];
  names?: string[];
  mappings?: string;
  sourcesContent?: string[];
}

export function checkDist(options: { distDir?: string } = {}): { ok: true; checked: string[] } {
  const distDir = options.distDir ? resolve(options.distDir) : DEFAULT_DIST_DIR;
  const freshDir = mkdtempSync(join(tmpdir(), "geo-guard-client-check-dist-"));
  try {
    build({ outDir: freshDir });

    const problems: string[] = [];
    const exactFiles = ["index.js", "index.d.ts", "src/temporal.js", "src/temporal.d.ts"];
    for (const file of exactFiles) {
      const actualPath = join(distDir, file);
      const freshPath = join(freshDir, file);
      if (!existsSync(actualPath)) {
        problems.push(`dist/${file} is missing`);
        continue;
      }
      const actual = readFileSync(actualPath, "utf8");
      const expected = readFileSync(freshPath, "utf8");
      if (actual !== expected) {
        problems.push(`dist/${file} is stale (out of sync with source)`);
      }
    }

    const sourceMaps: { file: string; expectedSources: string[] }[] = [
      { file: "index.js.map", expectedSources: ["../index.ts"] },
      { file: "src/temporal.js.map", expectedSources: ["../../src/temporal.ts"] },
    ];
    for (const { file, expectedSources } of sourceMaps) {
      const actualMapPath = join(distDir, file);
      const freshMapPath = join(freshDir, file);
      if (!existsSync(actualMapPath)) {
        problems.push(`dist/${file} is missing`);
        continue;
      }
      try {
        const actualMap = JSON.parse(readFileSync(actualMapPath, "utf8")) as SourceMapJson;
        const freshMap = JSON.parse(readFileSync(freshMapPath, "utf8")) as SourceMapJson;
        const normalize = (m: SourceMapJson) => ({
          version: m.version,
          file: m.file,
          sourceRoot: m.sourceRoot,
          names: m.names,
          mappings: m.mappings,
          sourcesContent: m.sourcesContent,
        });
        if (JSON.stringify(actualMap.sources) !== JSON.stringify(expectedSources)) {
          problems.push(`dist/${file} has unexpected sources: ${JSON.stringify(actualMap.sources)}`);
        } else if (JSON.stringify(normalize(actualMap)) !== JSON.stringify(normalize(freshMap))) {
          problems.push(`dist/${file} is stale (out of sync with source)`);
        }
      } catch (e) {
        problems.push(`dist/${file} is invalid JSON: ${(e as Error).message}`);
      }
    }

    if (problems.length > 0) {
      throw new Error(
        `dist/ freshness check failed:\n  - ${problems.join("\n  - ")}\nRun \`npm run build\` to regenerate dist/.`,
      );
    }

    return {
      ok: true,
      checked: [
        "dist/index.js",
        "dist/index.d.ts",
        "dist/index.js.map",
        "dist/src/temporal.js",
        "dist/src/temporal.d.ts",
        "dist/src/temporal.js.map",
      ],
    };
  } finally {
    rmSync(freshDir, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const res = checkDist();
  console.log(`dist/ freshness check passed: ${res.checked.join(", ")}`);
}
