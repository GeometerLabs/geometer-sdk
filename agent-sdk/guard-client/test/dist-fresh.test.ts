import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../scripts/build.ts";
import { checkDist } from "../scripts/check-dist.ts";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("build.ts has zero stripTypeScriptTypes fallback and fails cleanly if tsc is unavailable", () => {
  const buildSrc = readFileSync(join(PKG_DIR, "scripts", "build.ts"), "utf8");
  assert.equal(buildSrc.includes("stripTypeScriptTypes"), false, "build.ts must not fall back to stripTypeScriptTypes");
  assert.equal(buildSrc.includes("node-strip"), false, "build.ts must not contain stale .d.ts node-strip fallback");
  assert.throws(
    () => build({ tscBin: "/nonexistent/path/to/tsc" }),
    /TypeScript compiler \(`tsc`\) was not found/u,
    "missing tsc must fail with a clear error instead of leaving stale .d.ts",
  );
});

test("checkDist passes on fresh dist/ and fails loudly when dist/index.js, dist/index.d.ts, or dist/index.js.map is stale or missing", () => {
  // 1. Committed dist/ must match a fresh tsc compilation of index.ts and src/temporal.ts
  const ok = checkDist();
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.checked, [
    "dist/index.js",
    "dist/index.d.ts",
    "dist/index.js.map",
    "dist/src/temporal.js",
    "dist/src/temporal.d.ts",
    "dist/src/temporal.js.map",
  ]);

  // 2. Stale dist/index.d.ts must fail loudly
  const work = mkdtempSync(join(tmpdir(), "geo-guard-client-stale-"));
  try {
    const staleDtsDir = join(work, "stale-dts");
    cpSync(join(PKG_DIR, "dist"), staleDtsDir, { recursive: true });
    writeFileSync(join(staleDtsDir, "index.d.ts"), "// stale declaration\nexport {};\n", "utf8");
    assert.throws(
      () => checkDist({ distDir: staleDtsDir }),
      /dist\/index\.d\.ts is stale/u,
    );

    // 3. Stale dist/index.js must fail loudly
    const staleJsDir = join(work, "stale-js");
    cpSync(join(PKG_DIR, "dist"), staleJsDir, { recursive: true });
    writeFileSync(join(staleJsDir, "index.js"), "// stale js\n", "utf8");
    assert.throws(
      () => checkDist({ distDir: staleJsDir }),
      /dist\/index\.js is stale/u,
    );

    // 4. Missing dist/index.d.ts must fail loudly
    const missingDir = join(work, "missing-dts");
    cpSync(join(PKG_DIR, "dist"), missingDir, { recursive: true });
    rmSync(join(missingDir, "index.d.ts"));
    assert.throws(
      () => checkDist({ distDir: missingDir }),
      /dist\/index\.d\.ts is missing/u,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
