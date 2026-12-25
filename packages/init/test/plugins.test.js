import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/init.js";

test("plugins list and combos print all 10 plugins and 4 pre-built combined modules", async () => {
  const lines = [];
  const code1 = await run({ argv: ["plugins", "list"], out: (s) => lines.push(s), err: (s) => lines.push(s) });
  assert.equal(code1, 0);
  assert.ok(lines.join("\n").includes("Geometer Standalone Plugins (10):"));
  assert.ok(lines.join("\n").includes("pr-assumption-lens"));

  const comboLines = [];
  const code2 = await run({ argv: ["plugins", "combos"], out: (s) => comboLines.push(s), err: (s) => comboLines.push(s) });
  assert.equal(code2, 0);
  assert.ok(comboLines.join("\n").includes("combo.active-oversight"));
  assert.ok(comboLines.join("\n").includes("combo.embodied-service"));
});

test("plugins install writes geometer.charter.json, plugin-bundle.json, and mcp.config.json for combos and custom sets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "geo-plugins-init-"));
  try {
    const outLines = [];
    const code = await run({
      cwd: dir,
      argv: ["plugins", "install", "combo.active-oversight", "reality-anchor", "--out", "out-bundle"],
      out: (s) => outLines.push(s),
      err: (s) => outLines.push(s),
    });
    assert.equal(code, 0);
    assert.ok(existsSync(join(dir, "out-bundle", "geometer.charter.json")));
    assert.ok(existsSync(join(dir, "out-bundle", "plugin-bundle.json")));
    assert.ok(existsSync(join(dir, "out-bundle", "mcp.config.json")));

    const charter = JSON.parse(readFileSync(join(dir, "out-bundle", "geometer.charter.json"), "utf8"));
    const manifest = JSON.parse(readFileSync(join(dir, "out-bundle", "plugin-bundle.json"), "utf8"));
    assert.equal(charter.spec, "geometer.charter/1");
    assert.equal(manifest.plugins.length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
