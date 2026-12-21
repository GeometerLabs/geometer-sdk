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
    const exactFiles = ["index.js", "index.d.ts"];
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
        problems.push(`dist/${file} is stale (out of sync with index.ts)`);
      }
    }

    const actualMapPath = join(distDir, "index.js.map");
    const freshMapPath = join(freshDir, "index.js.map");
    if (!existsSync(actualMapPath)) {
      problems.push("dist/index.js.map is missing");
    } else {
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
        if (JSON.stringify(actualMap.sources) !== JSON.stringify(["../index.ts"])) {
          problems.push(`dist/index.js.map has unexpected sources: ${JSON.stringify(actualMap.sources)}`);
        } else if (JSON.stringify(normalize(actualMap)) !== JSON.stringify(normalize(freshMap))) {
          problems.push("dist/index.js.map is stale (out of sync with index.ts)");
        }
      } catch (e) {
        problems.push(`dist/index.js.map is invalid JSON: ${(e as Error).message}`);
      }
    }

    if (problems.length > 0) {
      throw new Error(
        `dist/ freshness check failed:\n  - ${problems.join("\n  - ")}\nRun \`npm run build\` to regenerate dist/.`,
      );
    }

    return { ok: true, checked: ["dist/index.js", "dist/index.d.ts", "dist/index.js.map"] };
  } finally {
    rmSync(freshDir, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const res = checkDist();
  console.log(`dist/ freshness check passed: ${res.checked.join(", ")}`);
}
