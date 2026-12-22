// Build/pack verification script for @geometer/guard-client.
// Produces a verified .tgz tarball via `npm pack` (running `prepack` -> `npm run build`),
// checks its exact file list (ensuring compiled dist/*.js + dist/*.d.ts with zero .ts runtime
// entrypoints and zero tests, scripts, or secrets), unpacks it into a fresh temp directory's
// `node_modules/@geometer/guard-client/`, spawns plain `node --input-type=module -e '...'`
// (without --experimental-strip-types) to prove real node_modules import & execution, and prints
// its SHA-256.
//
// Usage:
//   node scripts/verify-pack.ts                (verifies in a temp folder and cleans up)
//   node scripts/verify-pack.ts --out <dir>    (keeps the verified .tgz tarball in <dir>)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractTgz, listTgzEntries } from "./tgz.ts";

const NPM_BIN = process.platform === "win32" ? "npm.cmd" : "npm";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXPECTED_FILES = [
  "package/LICENSE",
  "package/README.md",
  "package/dist/index.d.ts",
  "package/dist/index.js",
  "package/dist/index.js.map",
  "package/dist/src/temporal.d.ts",
  "package/dist/src/temporal.js",
  "package/dist/src/temporal.js.map",
  "package/package.json",
];

const REQUIRED_EXPORTS = [
  "GuardClient",
  "createGuardClient",
  "parseCredentialsEnv",
  "loadCredentialsEnv",
  "guardServiceUrl",
  "GuardError",
  "GuardDeniedError",
  "GuardOutcomeUnknownError",
  "GuardApprovalExpiredError",
  "GuardAuthError",
  "GuardConflictError",
  "createTemporalGuardInterceptor",
  "awaitApprovalSignal",
  "computeActionPayloadHash",
  "approvalSignalName",
  "createMemorySignalChannel",
  "GuardBlockedError",
  "GuardHeldError",
  "GuardUnknownError",
];

export interface PackVerification {
  filename: string;
  tarballPath?: string;
  sha256: string;
  sizeBytes: number;
  files: string[];
  exportsChecked: string[];
  nodeModulesImportVerified: boolean;
}

export async function verifyPack(options: { outDir?: string; log?: (line: string) => void } = {}): Promise<PackVerification> {
  const log = options.log ?? ((line: string) => console.log(line));
  const work = mkdtempSync(join(tmpdir(), "geo-guard-client-pack-"));
  try {
    const packDir = join(work, "pack");
    const consumerDir = join(work, "consumer");
    const installedDir = join(consumerDir, "node_modules", "@geometer", "guard-client");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(installedDir, { recursive: true });

    const cacheDir = join(work, "npm-cache");
    mkdirSync(cacheDir, { recursive: true });
    const out = execFileSync(NPM_BIN, ["pack", "--silent", "--pack-destination", packDir, "--json"], {
      cwd: PKG_DIR,
      encoding: "utf8",
      shell: process.platform === "win32",
      env: { ...process.env, npm_config_cache: cacheDir, npm_config_logs_dir: join(work, "npm-logs") },
    });
    const parsed = JSON.parse(out) as [{ filename: string; size: number; files: { path: string }[] }];
    const filename = parsed[0]?.filename;
    if (!filename || !filename.endsWith(".tgz")) {
      throw new Error(`npm pack did not produce a .tgz filename: ${out}`);
    }
    const tgzPath = join(packDir, filename);
    if (!existsSync(tgzPath)) {
      throw new Error(`Expected packed tarball at ${tgzPath}`);
    }

    const tarList = listTgzEntries(tgzPath);

    // Ensure zero .ts runtime entrypoints remain anywhere in the tarball (only .d.ts type declarations allowed)
    const runtimeTsFiles = tarList.filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"));
    if (runtimeTsFiles.length > 0) {
      throw new Error(`Packed tarball must not contain .ts runtime files, found: ${runtimeTsFiles.join(", ")}`);
    }
    const distFiles = tarList.filter((f) => f.startsWith("package/dist/"));
    if (distFiles.length === 0) {
      throw new Error("Packed tarball is missing compiled package/dist/ files.");
    }
    const invalidDistFiles = distFiles.filter((f) => !(f.endsWith(".js") || f.endsWith(".js.map") || f.endsWith(".d.ts")));
    if (invalidDistFiles.length > 0) {
      throw new Error(`Unexpected files in package/dist/: ${invalidDistFiles.join(", ")}`);
    }

    if (JSON.stringify(tarList) !== JSON.stringify(EXPECTED_FILES)) {
      throw new Error(`Packed tarball file list mismatch.\nExpected: ${JSON.stringify(EXPECTED_FILES)}\nActual:   ${JSON.stringify(tarList)}`);
    }

    // Unpack directly into <consumerDir>/node_modules/@geometer/guard-client/ (pure-JS ustar reader, safe on Windows)
    extractTgz(tgzPath, installedDir, { stripComponents: 1 });

    const packedPkg = JSON.parse(readFileSync(join(installedDir, "package.json"), "utf8")) as Record<string, any>;
    if (packedPkg.license !== "Apache-2.0") {
      throw new Error(`Expected license Apache-2.0, got ${String(packedPkg.license)}`);
    }
    if (packedPkg.main !== "./dist/index.js") {
      throw new Error(`Expected main ./dist/index.js, got ${String(packedPkg.main)}`);
    }
    if (packedPkg.types !== "./dist/index.d.ts") {
      throw new Error(`Expected types ./dist/index.d.ts, got ${String(packedPkg.types)}`);
    }
    if (packedPkg.exports?.["."]?.import !== "./dist/index.js" || packedPkg.exports?.["."]?.types !== "./dist/index.d.ts") {
      throw new Error(`Expected exports["."] to point to ./dist/index.js and ./dist/index.d.ts, got ${JSON.stringify(packedPkg.exports)}`);
    }

    // Spawn plain `node --input-type=module -e ...` WITHOUT --experimental-strip-types
    // from the clean consumer dir to prove Node executes @geometer/guard-client from node_modules.
    const smokeScript = `
      import * as mod from "@geometer/guard-client";
      import { createGuardClient, GuardDeniedError, GuardOutcomeUnknownError, parseCredentialsEnv, guardServiceUrl } from "@geometer/guard-client";

      const required = ${JSON.stringify(REQUIRED_EXPORTS)};
      for (const name of required) {
        if (typeof mod[name] !== "function") {
          throw new Error("Missing export: " + name);
        }
      }

      const parsed = parseCredentialsEnv("GEOMETER_RAZORPAY_URL=https://guard.example/g/bot/razorpay\\nGEOMETER_RAZORPAY_CREDENTIAL=gg_tok_1");
      if (parsed.urls.razorpay !== "https://guard.example/g/bot/razorpay" || parsed.tokens.razorpay !== "gg_tok_1") {
        throw new Error("parseCredentialsEnv returned unexpected output");
      }
      if (guardServiceUrl("https://guard.example", "bot", "whatsapp") !== "https://guard.example/g/bot/whatsapp") {
        throw new Error("guardServiceUrl returned unexpected output");
      }

      const okClient = createGuardClient({
        baseUrls: { razorpay: "https://guard.example/g/bot/razorpay" },
        tokens: { razorpay: "gg_tok_1" },
        fetchImpl: async () => new Response(JSON.stringify({ id: "pay_1" }), { status: 200, headers: { "content-type": "application/json" } }),
      });
      const okRes = await okClient.razorpay("/v1/payments", { method: "POST", body: { amount: 100 } });
      if (!okRes.ok || okRes.data.id !== "pay_1") throw new Error("200 call failed");

      const deniedClient = createGuardClient({
        baseUrls: { razorpay: "https://guard.example/g/bot/razorpay" },
        tokens: { razorpay: "gg_tok_1" },
        fetchImpl: async () => new Response(JSON.stringify({ guard: { reason_code: "denied_by_approver", reason: "nope" } }), { status: 403 }),
      });
      let sawDenied = false;
      try {
        await deniedClient.razorpay("/v1/refunds", { method: "POST", body: {} });
      } catch (err) {
        sawDenied = err instanceof GuardDeniedError && err.deniedByApprover === true;
      }
      if (!sawDenied) throw new Error("Expected GuardDeniedError");

      const unknownClient = createGuardClient({
        baseUrls: { razorpay: "https://guard.example/g/bot/razorpay" },
        tokens: { razorpay: "gg_tok_1" },
        fetchImpl: async () => new Response(JSON.stringify({ guard: { code: "outcome_unknown" } }), { status: 504, headers: { "guard-outcome": "unknown" } }),
      });
      let sawUnknown = false;
      try {
        await unknownClient.razorpay("/v1/refunds", { method: "POST", body: {} });
      } catch (err) {
        sawUnknown = err instanceof GuardOutcomeUnknownError && err.retryable === false;
      }
      if (!sawUnknown) throw new Error("Expected GuardOutcomeUnknownError");

      console.log(JSON.stringify({ ok: true, exports: required }));
    `;

    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_OPTIONS;

    const childOut = execFileSync(process.execPath, ["--input-type=module", "-e", smokeScript], {
      cwd: consumerDir,
      encoding: "utf8",
      env: cleanEnv,
    });
    const childResult = JSON.parse(childOut.trim()) as { ok: boolean; exports: string[] };
    if (!childResult.ok) {
      throw new Error(`node_modules import smoke test failed: ${childOut}`);
    }

    const bytes = readFileSync(tgzPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    let savedPath: string | undefined;
    if (options.outDir) {
      const destDir = resolve(options.outDir);
      mkdirSync(destDir, { recursive: true });
      savedPath = join(destDir, filename);
      copyFileSync(tgzPath, savedPath);
    }

    log(`Verified ${filename} (${bytes.length} bytes, sha256:${sha256})`);
    log(`Files (${tarList.length}): ${tarList.join(", ")}`);
    log(`Verified plain node --input-type=module import from node_modules/@geometer/guard-client`);
    if (savedPath) log(`Saved verified tarball to ${savedPath}`);

    return {
      filename,
      ...(savedPath ? { tarballPath: savedPath } : {}),
      sha256,
      sizeBytes: bytes.length,
      files: tarList,
      exportsChecked: REQUIRED_EXPORTS,
      nodeModulesImportVerified: true,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const outIdx = process.argv.indexOf("--out");
  const outDir = outIdx >= 0 ? process.argv[outIdx + 1] : undefined;
  await verifyPack({ ...(outDir ? { outDir } : {}) });
}
