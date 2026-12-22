import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractTgz, parseTarBuffer } from "../scripts/tgz.ts";
import { verifyPack } from "../scripts/verify-pack.ts";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("package.json has publish-ready metadata pointing to compiled dist/ outputs", () => {
  const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as Record<string, any>;
  assert.equal(pkg.name, "@geometer/guard-client");
  assert.equal(pkg.license, "Apache-2.0");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.main, "./dist/index.js");
  assert.equal(pkg.types, "./dist/index.d.ts");
  assert.deepEqual(pkg.files, ["dist", "README.md", "LICENSE"]);
  assert.equal(pkg.exports["."].types, "./dist/index.d.ts");
  assert.equal(pkg.exports["."].import, "./dist/index.js");
  assert.equal(pkg.repository.type, "git");
  assert.match(pkg.repository.url, /github\.com\/GeometerLabs\/geometer-sdk\.git/u);
  assert.equal(pkg.repository.directory, "agent-sdk/guard-client");
  assert.ok(typeof pkg.scripts.build === "string" && pkg.scripts.build.length > 0);
  assert.ok(typeof pkg.scripts.prepack === "string" && pkg.scripts.prepack.length > 0);
  assert.ok(typeof pkg.scripts.pack === "string" && pkg.scripts.pack.length > 0);
  assert.equal(existsSync(join(PKG_DIR, "LICENSE")), true);
  assert.equal(existsSync(join(PKG_DIR, "tsconfig.json")), true);
  assert.equal(existsSync(join(PKG_DIR, "dist", "index.js")), true);
  assert.equal(existsSync(join(PKG_DIR, "dist", "index.js.map")), true);
  assert.equal(existsSync(join(PKG_DIR, "dist", "index.d.ts")), true);
});

test("verifyPack produces a clean .tgz with only compiled dist/ files and zero .ts runtime entrypoints", async () => {
  const res = await verifyPack({ log: () => {} });
  assert.match(res.filename, /^geometer-guard-client-\d+\.\d+\.\d+\.tgz$/u);
  assert.match(res.sha256, /^[0-9a-f]{64}$/u);
  assert.ok(res.sizeBytes > 1000);
  assert.deepEqual(res.files, [
    "package/LICENSE",
    "package/README.md",
    "package/dist/index.d.ts",
    "package/dist/index.js",
    "package/dist/index.js.map",
    "package/dist/src/temporal.d.ts",
    "package/dist/src/temporal.js",
    "package/dist/src/temporal.js.map",
    "package/package.json",
  ]);
  const runtimeTs = res.files.filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"));
  assert.deepEqual(runtimeTs, [], "packed tarball must contain zero .ts runtime entrypoints");
  assert.equal(res.nodeModulesImportVerified, true);
  assert.ok(res.exportsChecked.includes("createGuardClient"));
  assert.ok(res.exportsChecked.includes("GuardDeniedError"));
  assert.ok(res.exportsChecked.includes("GuardOutcomeUnknownError"));
});

test("unpacked tarball imports directly from node_modules/@geometer/guard-client in plain Node ESM", async () => {
  const work = mkdtempSync(join(tmpdir(), "geo-guard-client-nm-"));
  try {
    const outDir = join(work, "tarball");
    const res = await verifyPack({ outDir, log: () => {} });
    assert.ok(res.tarballPath && existsSync(res.tarballPath));

    const consumerDir = join(work, "app");
    const pkgInstallDir = join(consumerDir, "node_modules", "@geometer", "guard-client");
    mkdirSync(pkgInstallDir, { recursive: true });
    extractTgz(res.tarballPath, pkgInstallDir, { stripComponents: 1 });

    // Verify zero .ts runtime files in installed dist/
    const distDts = readFileSync(join(pkgInstallDir, "dist", "index.d.ts"), "utf8");
    assert.match(distDts, /export declare function createGuardClient/u);
    assert.match(distDts, /export declare class GuardDeniedError/u);
    assert.match(distDts, /export declare class GuardOutcomeUnknownError/u);
    assert.equal(existsSync(join(pkgInstallDir, "index.ts")), false);

    // Spawn plain `node --input-type=module -e` without --experimental-strip-types
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_OPTIONS;
    const stdout = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          'import { createGuardClient, GuardDeniedError, GuardOutcomeUnknownError } from "@geometer/guard-client";',
          'const client = createGuardClient({ serverBaseUrl: "https://guard.test", agent: "demo", tokens: { razorpay: "gg_1" } });',
          'const url = client.resolveBaseUrl("razorpay");',
          'const d = new GuardDeniedError("denied", { status: 403, service: "razorpay", path: "/x", code: "refused", reason: "no", deniedByApprover: true });',
          'const u = new GuardOutcomeUnknownError("unknown", { status: 504, service: "razorpay", path: "/x", code: "outcome_unknown", reason: "lost" });',
          'console.log(JSON.stringify({ url, denied: d instanceof GuardDeniedError && d.deniedByApprover, unknown: u instanceof GuardOutcomeUnknownError && u.retryable === false }));',
        ].join(" "),
      ],
      { cwd: consumerDir, encoding: "utf8", env: cleanEnv },
    );
    const parsed = JSON.parse(stdout.trim()) as { url: string; denied: boolean; unknown: boolean };
    assert.equal(parsed.url, "https://guard.test/g/demo/razorpay");
    assert.equal(parsed.denied, true);
    assert.equal(parsed.unknown, true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

function makeSyntheticTarEntry(name: string, content = "ok", typeFlag = "0"): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, Math.min(name.length, 100), "utf8");
  const data = Buffer.from(content, "utf8");
  const sizeOctal = `${data.length.toString(8).padStart(11, "0")}\0`;
  header.write(sizeOctal, 124, 12, "ascii");
  header.write(typeFlag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  const pad = (512 - (data.length % 512)) % 512;
  return Buffer.concat([header, data, Buffer.alloc(pad), Buffer.alloc(1024)]);
}

test("tarball extraction is pure Node.js (Windows-safe, zero external tar binary) and blocks path traversal", () => {
  const packTestSrc = readFileSync(join(PKG_DIR, "test", "pack.test.ts"), "utf8");
  const verifyPackSrc = readFileSync(join(PKG_DIR, "scripts", "verify-pack.ts"), "utf8");
  assert.equal(/execFileSync\(\s*["']tar["']/.test(packTestSrc), false, "pack.test.ts must not invoke external tar binary");
  assert.equal(/execFileSync\(\s*["']tar["']/.test(verifyPackSrc), false, "verify-pack.ts must not invoke external tar binary");

  // Path-traversal, absolute path, Windows backslash, drive letter, and symlink attacks must all be rejected
  for (const unsafePath of [
    "../escape.js",
    "package/../../evil.js",
    "/etc/passwd",
    "C:/Windows/evil.js",
    "package\\nested\\evil.js",
  ]) {
    assert.throws(
      () => parseTarBuffer(makeSyntheticTarEntry(unsafePath)),
      /path traversal|absolute path|backslash|Windows drive/u,
      `unsafe tar entry "${unsafePath}" must be rejected`,
    );
  }
  assert.throws(
    () => parseTarBuffer(makeSyntheticTarEntry("package/link", "", "2")),
    /unsafe link/u,
    "symlink entries in tarballs must be rejected",
  );
});
