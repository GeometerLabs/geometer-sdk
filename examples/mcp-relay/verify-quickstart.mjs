#!/usr/bin/env node
/**
 * Offline smoke verification script for `geometer-sdk/examples/mcp-relay/`.
 *
 * Validates:
 *   1. `charter.json` strictly parses against `geometer.charter/1` using
 *      `geometer-sdk/typescript` (`parseCharter` + `charterDigest`), asserts
 *      `id === "ops.mcp-tool-guard"`, fail-closed `on_unknown_outcome`, and
 *      non-empty exclusions.
 *   2. `mcp-relay.example.json` is valid JSON defining `mcpServers`, with
 *      valid `geo-mcp-relay` wrapper entries (`--charter` + `-- <upstream>`).
 *
 * Zero network access and zero third-party dependencies. Licensed under Apache-2.0.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { charterDigest, parseCharter } from "../../typescript/src/index.ts";

const DIR = dirname(fileURLToPath(import.meta.url));
const charterPath = join(DIR, "charter.json");
const configPath = join(DIR, "mcp-relay.example.json");

// 1. Strictly parse and hash charter.json
const rawCharter = readFileSync(charterPath, "utf8");
const charter = parseCharter(rawCharter);
const digest = charterDigest(charter);

assert.equal(charter.spec, "geometer.charter/1");
assert.equal(charter.id, "ops.mcp-tool-guard");
assert.equal(charter.autonomy.on_unknown_outcome, "hold_for_human");
assert.ok(charter.autonomy.allow.length > 0, "charter must define allowed read tools");
assert.ok(charter.autonomy.require_human.length > 0, "charter must define approval-gated write tools");
assert.ok(charter.autonomy.forbid.length > 0, "charter must define forbidden operations");
assert.ok(charter.coverage.exclusions.length > 0, "charter must declare non-empty exclusions");
assert.match(digest, /^sha256:[0-9a-f]{64}$/u);

// 2. Validate mcp-relay.example.json structure
const config = JSON.parse(readFileSync(configPath, "utf8"));
assert.ok(
  config && typeof config === "object" && !Array.isArray(config),
  "mcp-relay.example.json must be a JSON object",
);
assert.ok(
  config.mcpServers && typeof config.mcpServers === "object" && !Array.isArray(config.mcpServers),
  "mcp-relay.example.json must contain an mcpServers object",
);

const serverEntries = Object.entries(config.mcpServers);
assert.ok(serverEntries.length >= 2, "expected at least 2 MCP server entries");

let relayCount = 0;
let charterServeFound = false;

for (const [name, entry] of serverEntries) {
  assert.ok(entry && typeof entry === "object", `mcpServers.${name} must be an object`);
  assert.equal(typeof entry.command, "string", `mcpServers.${name}.command must be a string`);
  assert.ok(Array.isArray(entry.args), `mcpServers.${name}.args must be an array`);

  const isDirectGeoServe =
    entry.command === "geo" && entry.args[0] === "mcp" && entry.args[1] === "serve";
  const isNpxGeoServe =
    entry.command === "npx" &&
    entry.args.includes("@geometer/cli") &&
    entry.args.slice(-2).join(" ") === "mcp serve";

  if (isDirectGeoServe || isNpxGeoServe) {
    charterServeFound = true;
    continue;
  }

  if (entry.command === "geo-mcp-relay") {
    relayCount++;
    const charterFlagIdx = entry.args.indexOf("--charter");
    assert.ok(
      charterFlagIdx >= 0 && typeof entry.args[charterFlagIdx + 1] === "string",
      `mcpServers.${name} must pass --charter <path>`,
    );
    const referencedCharter = resolve(DIR, entry.args[charterFlagIdx + 1]);
    assert.equal(
      existsSync(referencedCharter),
      true,
      `mcpServers.${name} references missing charter file: ${referencedCharter}`,
    );

    const sepIdx = entry.args.indexOf("--");
    assert.ok(
      sepIdx >= 0 && sepIdx < entry.args.length - 1,
      `mcpServers.${name} must include "-- <upstream-mcp-command>"`,
    );
  }
}

assert.ok(relayCount >= 1, "expected at least one geo-mcp-relay server entry");
assert.equal(charterServeFound, true, "expected geometer (`geo mcp serve`) charter authoring entry");

console.log(`MCP Relay Quickstart verified cleanly:`);
console.log(`  Charter:      ${charter.id} (v${charter.version}, target=${charter.target_level})`);
console.log(`  Digest:       ${digest}`);
console.log(`  Unknown:      ${charter.autonomy.on_unknown_outcome} (fail-closed)`);
console.log(`  Exclusions:   ${charter.coverage.exclusions.length} explicit exclusion(s)`);
console.log(`  MCP Servers:  ${relayCount} relayed server(s) + geo mcp serve`);
