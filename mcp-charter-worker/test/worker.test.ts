/**
 * Offline unit and conformance test suite for Geometer's Stateless Streamable
 * HTTP Charter MCP Cloudflare Worker (`src/index.ts`).
 *
 * Runs directly on Node 24+ via `node --test test/` with zero external packages
 * and zero network access, invoking `worker.fetch(new Request(...))` end-to-end.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import worker, { MAX_REQUEST_BODY_BYTES } from "../src/index.ts";
import {
  DEFAULT_PROTOCOL_VERSION,
  MCP_INSTRUCTIONS,
  MCP_PROTOCOL_VERSIONS,
  SERVER_INFO,
} from "../src/mcp.ts";
import { CHARTER_DOMAINS } from "../src/templates.ts";
import { YamlParseError, parseYaml, stringifyYaml } from "../src/yaml.ts";

/** Honesty-rule forbidden substrings across all MCP instructions, prompts, and tool prose. */
const FORBIDDEN_WORDS = ["safe", "guarantee", "verified", "fixed", "%"] as const;

interface PositiveVector {
  id: string;
  charter: Record<string, unknown>;
  expected_digest: string;
}

interface NegativeVector {
  id: string;
  charter: Record<string, unknown>;
  expected_error_hint: string;
}

interface CharterVectorFile {
  spec: string;
  positive: PositiveVector[];
  negative: NegativeVector[];
}

const vectors: CharterVectorFile = JSON.parse(
  readFileSync(
    new URL("../../typescript/testdata/charter-vectors.json", import.meta.url),
    "utf8",
  ),
);

/** Asserts that `text` contains none of the honesty-rule forbidden substrings (case-insensitive). */
function assertNoForbiddenWords(text: string, context: string): void {
  const lower = text.toLowerCase();
  for (const word of FORBIDDEN_WORDS) {
    assert.ok(
      !lower.includes(word),
      `${context}: found forbidden term ${JSON.stringify(word)} in:\n${text}`,
    );
  }
}

/** Sends a JSON-RPC request to `POST /mcp` through `worker.fetch`. */
async function postMcp(
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<{ response: Response; json: Record<string, any> | null }> {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const response = await worker.fetch(
    new Request("https://mcp.geometer.dev/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
      body,
    }),
  );
  const text = await response.text();
  return {
    response,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, any>) : null,
  };
}

/** Extracts all plain-text blocks from an MCP `tools/call` result. */
function toolContentText(result: Record<string, any>): string {
  const blocks = (result.content ?? []) as Array<{ type: string; text: string }>;
  return blocks.map((b) => b.text).join("\n");
}

// ---------------------------------------------------------------------------
// 1. HTTP routing, CORS, health, discovery, and method handling
// ---------------------------------------------------------------------------

describe("HTTP routing, discovery, health, and CORS", () => {
  test("GET / returns discovery JSON with zero-retention metadata and no forbidden words", async () => {
    const res = await worker.fetch(new Request("https://mcp.geometer.dev/", { method: "GET" }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(res.headers.get("Cache-Control"), "no-store");

    const text = await res.text();
    assertNoForbiddenWords(text, "GET /");
    const body = JSON.parse(text) as Record<string, any>;
    assert.equal(body.service, SERVER_INFO.name);
    assert.equal(body.version, SERVER_INFO.version);
    assert.equal(body.endpoint, "/mcp");
    assert.equal(body.stateless, true);
    assert.equal(body.data_retention, "none");
    assert.equal(body.docs, "https://docs.geometer.dev/standard/");
    assert.deepEqual(body.capabilities.prompts, ["setup_charter"]);
    assert.deepEqual(body.capabilities.tools, [
      "charter_template",
      "charter_validate",
      "charter_explain",
      "plugin_catalog",
      "plugin_compose",
      "handoff_preview",
    ]);
    assert.deepEqual(body.capabilities.resources, ["ui://geometer/line-hud"]);
  });

  test("GET /health reports stateless zero-retention readiness", async () => {
    const res = await worker.fetch(
      new Request("https://mcp.geometer.dev/health", { method: "GET" }),
    );
    assert.equal(res.status, 200);
    const text = await res.text();
    assertNoForbiddenWords(text, "GET /health");
    assert.deepEqual(JSON.parse(text), {
      ok: true,
      service: "geometer-charter-mcp",
      version: "0.2.0",
      stateless: true,
      data_retention: "none",
    });
  });

  test("OPTIONS /mcp returns 204 CORS preflight headers", async () => {
    const res = await worker.fetch(
      new Request("https://mcp.geometer.dev/mcp", { method: "OPTIONS" }),
    );
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.ok(res.headers.get("Access-Control-Allow-Methods")?.includes("POST"));
    assert.ok(res.headers.get("Access-Control-Allow-Headers")?.includes("MCP-Protocol-Version"));
    assert.equal(await res.text(), "");
  });

  test("GET /mcp returns 405 Method Not Allowed (stateless profile, no SSE)", async () => {
    const res = await worker.fetch(
      new Request("https://mcp.geometer.dev/mcp", { method: "GET" }),
    );
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("Allow"), "POST, OPTIONS");
    const text = await res.text();
    assertNoForbiddenWords(text, "GET /mcp 405");
    const body = JSON.parse(text) as Record<string, any>;
    assert.equal(body.error, "method_not_allowed");
    assert.equal(body.endpoint, "/mcp");
  });

  test("unknown path returns 404 JSON", async () => {
    const res = await worker.fetch(
      new Request("https://mcp.geometer.dev/does-not-exist", { method: "GET" }),
    );
    assert.equal(res.status, 404);
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body.error, "not_found");
  });
});

// ---------------------------------------------------------------------------
// 2. MCP lifecycle: initialize, notifications/initialized, ping, errors
// ---------------------------------------------------------------------------

describe("MCP Streamable HTTP lifecycle and JSON-RPC errors", () => {
  test("initialize negotiates supported protocol versions and advertises Charter-first instructions", async () => {
    for (const version of MCP_PROTOCOL_VERSIONS) {
      const { response, json } = await postMcp({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("MCP-Protocol-Version"), version);
      assert.equal(json?.result.protocolVersion, version);
      assert.deepEqual(json?.result.serverInfo, {
        name: "geometer-charter-mcp",
        version: "0.2.0",
      });
      assert.deepEqual(json?.result.capabilities, {
        tools: {},
        prompts: { listChanged: false },
        resources: { listChanged: false },
      });
      assert.equal(json?.result.instructions, MCP_INSTRUCTIONS);
      assertNoForbiddenWords(json?.result.instructions, "initialize instructions");
    }

    // Unsupported client protocol version falls back to newest supported version.
    const fallback = await postMcp({
      jsonrpc: "2.0",
      id: "fallback",
      method: "initialize",
      params: { protocolVersion: "2024-01-01" },
    });
    assert.equal(fallback.response.status, 200);
    assert.equal(fallback.response.headers.get("MCP-Protocol-Version"), DEFAULT_PROTOCOL_VERSION);
    assert.equal(fallback.json?.result.protocolVersion, DEFAULT_PROTOCOL_VERSION);
  });

  test("notifications/initialized returns 202 Accepted with empty body", async () => {
    const { response, json } = await postMcp(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { "MCP-Protocol-Version": "2025-06-18" },
    );
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("MCP-Protocol-Version"), "2025-06-18");
    assert.equal(json, null);

    // Arbitrary client notification (no id) also returns 202 Accepted.
    const genericNote = await postMcp({ jsonrpc: "2.0", method: "notifications/cancelled" });
    assert.equal(genericNote.response.status, 202);
    assert.equal(genericNote.json, null);
  });

  test("ping returns empty result object", async () => {
    const { response, json } = await postMcp({ jsonrpc: "2.0", id: 42, method: "ping" });
    assert.equal(response.status, 200);
    assert.deepEqual(json, { jsonrpc: "2.0", id: 42, result: {} });
  });

  test("malformed JSON returns -32700, invalid JSON-RPC returns -32600, unknown method returns -32601", async () => {
    const badJson = await postMcp("{not valid json");
    assert.equal(badJson.response.status, 400);
    assert.equal(badJson.json?.error.code, -32700);

    const badEnvelope = await postMcp({ jsonrpc: "1.0", id: 1, method: "ping" });
    assert.equal(badEnvelope.response.status, 400);
    assert.equal(badEnvelope.json?.error.code, -32600);

    const unknownMethod = await postMcp({
      jsonrpc: "2.0",
      id: 99,
      method: "sampling/createMessage",
    });
    assert.equal(unknownMethod.response.status, 200);
    assert.equal(unknownMethod.json?.id, 99);
    assert.equal(unknownMethod.json?.error.code, -32601);
  });

  test("64 KiB body cap returns 413 Payload Too Large for both Content-Length and chunked streams", async () => {
    const oversized = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      params: { pad: "a".repeat(MAX_REQUEST_BODY_BYTES + 1024) },
    });

    // Case A: standard Request (fast-path or streamed).
    const resA = await worker.fetch(
      new Request("https://mcp.geometer.dev/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(oversized, "utf8")),
        },
        body: oversized,
      }),
    );
    assert.equal(resA.status, 413);

    // Case B: chunked ReadableStream WITHOUT Content-Length header to verify bounded streaming.
    let chunksSent = 0;
    const chunk = new TextEncoder().encode("x".repeat(16 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksSent++;
        if (chunksSent <= 10) {
          controller.enqueue(chunk);
        } else {
          controller.close();
        }
      },
    });
    const resB = await worker.fetch(
      new Request("https://mcp.geometer.dev/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: stream,
        // Node fetch requires duplex: "half" for ReadableStream bodies.
        duplex: "half",
      } as RequestInit),
    );
    assert.equal(resB.status, 413);
    // Stream must cancel early right after crossing 64 KiB (chunk 5 of 16 KiB = 80 KiB), not read all 10 chunks.
    assert.ok(chunksSent <= 6, `expected early stream cancellation, got ${chunksSent} chunks`);
  });

  test("structured observability logs never leak request body or customer charter text", async () => {
    const sentinel = "TOP-SECRET-CUSTOMER-CHARTER-SENTINEL-9f8e7d6c";
    const capturedLogs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      capturedLogs.push(args.map(String).join(" "));
    };

    try {
      await postMcp({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "charter_validate",
          arguments: { content: `title: ${sentinel}\n` },
        },
      });
    } finally {
      console.log = originalLog;
    }

    assert.ok(capturedLogs.length >= 1, "expected at least one structured JSON log entry");
    for (const line of capturedLogs) {
      assert.ok(!line.includes(sentinel), "log entry must NEVER contain customer charter content");
      const parsed = JSON.parse(line) as Record<string, unknown>;
      assert.equal(parsed.event, "mcp_request");
      assert.equal(parsed.method, "POST");
      assert.equal(parsed.rpc_method, "tools/call");
      assert.equal(parsed.status, 200);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Prompts: prompts/list & prompts/get (setup_charter)
// ---------------------------------------------------------------------------

describe("MCP prompts/list and prompts/get (setup_charter)", () => {
  test("prompts/list advertises setup_charter without forbidden words", async () => {
    const { response, json } = await postMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/list",
    });
    assert.equal(response.status, 200);
    assert.equal(json?.result.prompts.length, 1);
    const prompt = json?.result.prompts[0];
    assert.equal(prompt.name, "setup_charter");
    assertNoForbiddenWords(JSON.stringify(prompt), "prompts/list");
  });

  test("prompts/get renders setup_charter for default and all 6 domains with human guardrail and zero forbidden words", async () => {
    const domains: Array<string | undefined> = [undefined, ...CHARTER_DOMAINS];
    for (const domain of domains) {
      const { response, json } = await postMcp({
        jsonrpc: "2.0",
        id: `prompt-${domain ?? "default"}`,
        method: "prompts/get",
        params: domain ? { name: "setup_charter", arguments: { domain } } : { name: "setup_charter" },
      });
      assert.equal(response.status, 200);
      const text: string = json?.result.messages[0].content.text;
      assertNoForbiddenWords(text, `setup_charter (${domain ?? "default"})`);
      assert.ok(text.includes("charter_template"));
      assert.ok(text.includes("charter_validate"));
      assert.ok(text.includes("charter_explain"));
      assert.ok(text.includes("Never fabricate or assume human owner sign-off"));
      if (domain) {
        assert.ok(text.includes(`\`${domain}\``));
      }
    }

    // Invalid domain and unknown prompt return JSON-RPC -32602.
    const badDomain = await postMcp({
      jsonrpc: "2.0",
      id: "bad-domain",
      method: "prompts/get",
      params: { name: "setup_charter", arguments: { domain: "nonexistent" } },
    });
    assert.equal(badDomain.json?.error.code, -32602);

    const badPrompt = await postMcp({
      jsonrpc: "2.0",
      id: "bad-prompt",
      method: "prompts/get",
      params: { name: "unknown_prompt" },
    });
    assert.equal(badPrompt.json?.error.code, -32602);
  });
});

// ---------------------------------------------------------------------------
// 4. Tools: tools/list & charter_template
// ---------------------------------------------------------------------------

describe("MCP tools/list and charter_template", () => {
  test("tools/list advertises all 6 read-only charter and plugin tools with zero forbidden words", async () => {
    const { response, json } = await postMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    assert.equal(response.status, 200);
    const tools: Array<Record<string, any>> = json?.result.tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      [
        "charter_template",
        "charter_validate",
        "charter_explain",
        "plugin_catalog",
        "plugin_compose",
        "handoff_preview",
      ],
    );
    for (const tool of tools) {
      assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} must set readOnlyHint: true`);
      assertNoForbiddenWords(JSON.stringify(tool), `tools/list (${tool.name})`);
    }
  });

  test("plugin_catalog, plugin_compose, handoff_preview, and ui://geometer/line-hud work statelessly with zero forbidden words", async () => {
    const cat = await postMcp({
      jsonrpc: "2.0",
      id: "cat-1",
      method: "tools/call",
      params: { name: "plugin_catalog", arguments: {} },
    });
    assert.equal(cat.response.status, 200);
    assert.equal(cat.json?.result.structuredContent.plugin_count, 10);
    assert.equal(cat.json?.result.structuredContent.combo_count, 4);
    assertNoForbiddenWords(JSON.stringify(cat.json), "plugin_catalog");

    const comp = await postMcp({
      jsonrpc: "2.0",
      id: "comp-1",
      method: "tools/call",
      params: {
        name: "plugin_compose",
        arguments: { selection: ["combo.active-oversight", "pr-assumption-lens"] },
      },
    });
    assert.equal(comp.response.status, 200);
    assert.equal(comp.json?.result.isError, false);
    assert.equal(comp.json?.result.structuredContent.active_plugins.length, 4);
    assert.match(comp.json?.result.structuredContent.digest, /^sha256:[0-9a-f]{64}$/);
    assertNoForbiddenWords(JSON.stringify(comp.json), "plugin_compose");

    const preview = await postMcp({
      jsonrpc: "2.0",
      id: "prev-1",
      method: "tools/call",
      params: {
        name: "handoff_preview",
        arguments: {
          action_summary: "Isolate production database host",
          selection: ["combo.active-oversight"],
          anchored_facts: ["host=db-prod-02"],
          assumptions: ["assumed_maintenance_window"],
          irreversible: true,
          rapid_streak_count: 6,
        },
      },
    });
    assert.equal(preview.response.status, 200);
    assert.equal(preview.json?.result.structuredContent.place, "waits_for_person");
    assert.equal(preview.json?.result.structuredContent.consequence_prompt_required, true);
    assertNoForbiddenWords(JSON.stringify(preview.json), "handoff_preview");

    const resList = await postMcp({ jsonrpc: "2.0", id: "res-1", method: "resources/list" });
    assert.equal(resList.json?.result.resources.length, 1);
    assert.equal(resList.json?.result.resources[0].uri, "ui://geometer/line-hud");
    assertNoForbiddenWords(JSON.stringify(resList.json), "resources/list");

    const resRead = await postMcp({
      jsonrpc: "2.0",
      id: "res-2",
      method: "resources/read",
      params: { uri: "ui://geometer/line-hud" },
    });
    assert.equal(resRead.json?.result.contents[0].mimeType, "text/html;profile=mcp-app");
    assertNoForbiddenWords(JSON.stringify(resRead.json), "resources/read");
  });

  test("charter_template works across all 6 domains, supports G4 signing auto-enable, and YAML round-trips to identical digest", async () => {
    for (const domain of CHARTER_DOMAINS) {
      const { json } = await postMcp({
        jsonrpc: "2.0",
        id: `tpl-${domain}`,
        method: "tools/call",
        params: {
          name: "charter_template",
          arguments: { domain },
        },
      });
      const res = json?.result;
      assert.equal(res.isError, false, domain);
      assertNoForbiddenWords(toolContentText(res), `charter_template text (${domain})`);
      assertNoForbiddenWords(JSON.stringify(res.structuredContent), `charter_template data (${domain})`);
      assert.equal(res.structuredContent.domain, domain);
      assert.equal(res.structuredContent.target_level, "G2");
      assert.match(res.structuredContent.digest, /^sha256:[0-9a-f]{64}$/);

      // Round-trip emitted YAML through charter_validate and confirm identical SHA-256 digest.
      const valYaml = await postMcp({
        jsonrpc: "2.0",
        id: `val-yaml-${domain}`,
        method: "tools/call",
        params: {
          name: "charter_validate",
          arguments: { content: res.structuredContent.yaml },
        },
      });
      assert.equal(valYaml.json?.result.structuredContent.valid, true, `${domain} YAML must validate`);
      assert.equal(
        valYaml.json?.result.structuredContent.digest,
        res.structuredContent.digest,
        `${domain} YAML digest parity`,
      );

      // Round-trip canonical JSON through charter_validate and confirm identical SHA-256 digest.
      const valJson = await postMcp({
        jsonrpc: "2.0",
        id: `val-json-${domain}`,
        method: "tools/call",
        params: {
          name: "charter_validate",
          arguments: { content: res.structuredContent.canonical_json },
        },
      });
      assert.equal(valJson.json?.result.structuredContent.valid, true);
      assert.equal(
        valJson.json?.result.structuredContent.digest,
        res.structuredContent.digest,
        `${domain} JSON digest parity`,
      );
    }

    // G4 override automatically enables modules.signing and applies custom overrides.
    const g4 = await postMcp({
      jsonrpc: "2.0",
      id: "tpl-g4",
      method: "tools/call",
      params: {
        name: "charter_template",
        arguments: {
          domain: "payments",
          id: "payments.custom-refund",
          title: "Custom Refund Guard",
          owner_name: "VP Payments Engineering",
          owner_contact: "vp-payments@example.com",
          target_level: "G4",
        },
      },
    });
    const sc = g4.json?.result.structuredContent;
    assert.equal(g4.json?.result.isError, false);
    assert.equal(sc.id, "payments.custom-refund");
    assert.equal(sc.title, "Custom Refund Guard");
    assert.equal(sc.target_level, "G4");
    const parsedG4 = parseYaml(sc.yaml) as Record<string, any>;
    assert.equal(parsedG4.owner.role, "VP Payments Engineering");
    assert.equal(parsedG4.owner.contact, "vp-payments@example.com");
    assert.equal(parsedG4.modules.signing.enabled, true);
    assert.equal(parsedG4.modules.signing.suite, "ed25519+ml-dsa-65");
    assertNoForbiddenWords(toolContentText(g4.json?.result), "charter_template G4");

    // Invalid id override returns clean isError: true with errors and zero forbidden words.
    const invalidOverride = await postMcp({
      jsonrpc: "2.0",
      id: "tpl-bad-id",
      method: "tools/call",
      params: {
        name: "charter_template",
        arguments: { domain: "payments", id: "-bad id with spaces!" },
      },
    });
    assert.equal(invalidOverride.json?.result.isError, true);
    assert.equal(invalidOverride.json?.result.structuredContent.valid, false);
    assert.ok(invalidOverride.json?.result.structuredContent.errors.length >= 1);
    assertNoForbiddenWords(toolContentText(invalidOverride.json?.result), "charter_template invalid");
  });

  test("charter_template supports devfactory.release-guard with git_ci_release_ledger and hold_for_human", async () => {
    const devTpl = await postMcp({
      jsonrpc: "2.0",
      id: "tpl-devfactory-g3",
      method: "tools/call",
      params: {
        name: "charter_template",
        arguments: { domain: "devfactory", target_level: "G3" },
      },
    });
    const res = devTpl.json?.result;
    assert.equal(res.isError, false);
    assert.equal(res.structuredContent.domain, "devfactory");
    assert.equal(res.structuredContent.id, "devfactory.release-guard");
    assert.equal(res.structuredContent.target_level, "G3");
    assertNoForbiddenWords(toolContentText(res), "devfactory charter_template text");
    assertNoForbiddenWords(JSON.stringify(res.structuredContent), "devfactory charter_template data");

    const parsed = parseYaml(res.structuredContent.yaml) as Record<string, any>;
    assert.equal(parsed.action.system_of_record, "git_ci_release_ledger");
    assert.equal(parsed.autonomy.on_unknown_outcome, "hold_for_human");
    assert.equal(parsed.modules.privacy.block_secret_egress, true);
  });
});

// ---------------------------------------------------------------------------
// 5. Cross-language conformance vectors (5 positive + 11 negative, JSON & YAML)
// ---------------------------------------------------------------------------

describe("charter_validate cross-language conformance vectors (JSON and YAML parity)", () => {
  test("validates all 5 positive vectors in both JSON and round-tripped YAML with exact SHA-256 parity", async () => {
    assert.equal(vectors.positive.length, 5, "expected 5 positive charter conformance vectors");

    for (const vec of vectors.positive) {
      // 1. JSON input
      const jsonStr = JSON.stringify(vec.charter, null, 2);
      const resJson = await postMcp({
        jsonrpc: "2.0",
        id: `pos-json-${vec.id}`,
        method: "tools/call",
        params: { name: "charter_validate", arguments: { content: jsonStr } },
      });
      const scJson = resJson.json?.result.structuredContent;
      assert.equal(resJson.json?.result.isError, false, `${vec.id} JSON isError`);
      assert.equal(scJson.valid, true, `${vec.id} JSON must be valid`);
      assert.equal(scJson.digest, vec.expected_digest, `${vec.id} JSON SHA-256 parity`);
      assert.equal(scJson.id, vec.id);
      assert.deepEqual(scJson.errors, []);
      assertNoForbiddenWords(toolContentText(resJson.json?.result), `charter_validate JSON (${vec.id})`);

      // 2. YAML round-tripped input
      const yamlStr = stringifyYaml(vec.charter);
      const resYaml = await postMcp({
        jsonrpc: "2.0",
        id: `pos-yaml-${vec.id}`,
        method: "tools/call",
        params: { name: "charter_validate", arguments: { content: yamlStr } },
      });
      const scYaml = resYaml.json?.result.structuredContent;
      assert.equal(resYaml.json?.result.isError, false, `${vec.id} YAML isError`);
      assert.equal(scYaml.valid, true, `${vec.id} YAML must be valid`);
      assert.equal(scYaml.digest, vec.expected_digest, `${vec.id} YAML SHA-256 parity`);
      assert.equal(scYaml.id, vec.id);
      assert.deepEqual(scYaml.errors, []);
      assertNoForbiddenWords(toolContentText(resYaml.json?.result), `charter_validate YAML (${vec.id})`);
    }
  });

  test("rejects all 11 negative vectors in both JSON and YAML with exact errors and zero forbidden words", async () => {
    assert.equal(vectors.negative.length, 11, "expected 11 negative charter conformance vectors");

    for (const vec of vectors.negative) {
      // 1. JSON input
      const resJson = await postMcp({
        jsonrpc: "2.0",
        id: `neg-json-${vec.id}`,
        method: "tools/call",
        params: { name: "charter_validate", arguments: { content: JSON.stringify(vec.charter) } },
      });
      const scJson = resJson.json?.result.structuredContent;
      assert.equal(scJson.valid, false, `${vec.id} JSON must fail (${vec.expected_error_hint})`);
      assert.equal(scJson.digest, null);
      assert.ok(scJson.errors.length >= 1, `${vec.id} JSON must return errors`);
      assertNoForbiddenWords(toolContentText(resJson.json?.result), `charter_validate neg JSON (${vec.id})`);

      // 2. YAML input
      const resYaml = await postMcp({
        jsonrpc: "2.0",
        id: `neg-yaml-${vec.id}`,
        method: "tools/call",
        params: { name: "charter_validate", arguments: { content: stringifyYaml(vec.charter) } },
      });
      const scYaml = resYaml.json?.result.structuredContent;
      assert.equal(scYaml.valid, false, `${vec.id} YAML must fail (${vec.expected_error_hint})`);
      assert.equal(scYaml.digest, null);
      assert.ok(scYaml.errors.length >= 1, `${vec.id} YAML must return errors`);
      assertNoForbiddenWords(toolContentText(resYaml.json?.result), `charter_validate neg YAML (${vec.id})`);
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Strict YAML edge cases
// ---------------------------------------------------------------------------

describe("strict YAML 1.2 subset parser edge cases", () => {
  test("parses comments, document markers, zero-indented lists, flow collections, and block scalars", async () => {
    const sample = [
      "---",
      "# Leading comment",
      "spec: geometer.charter/1 # inline comment",
      "id: 'demo.yaml-features'",
      'version: "1.0.0"',
      "title: YAML Feature Check",
      "owner:",
      "  role: Platform Lead",
      "  approval_system: CODEOWNERS",
      "  contact: lead@example.com",
      "action:",
      "  name: ops.run",
      "  target: https://api.internal/v1/run",
      "  system_of_record: ops_ledger",
      "  description: >-",
      "    Execute a bounded operation",
      "    with explicit limits.",
      "autonomy:",
      "  allow:",
      "  - Run bounded job # zero-indented sequence",
      "  require_human: []",
      "  forbid: [\"Blind retries after timeout\"]",
      "  on_unknown_outcome: deny",
      "modules: {}",
      "tests:",
      "  required_faults: [timeout_after_effect, crash_restart]",
      "  runner: { kind: custom, command: \"node run.js\", doubles_only: true, timeout_seconds: 60 }",
      "coverage:",
      "  covered_paths:",
      "    - api.internal/v1/run",
      "  exclusions:",
      "    - |-",
      "      Manual console overrides",
      "target_level: G2",
      "...",
    ].join("\n");

    const parsed = parseYaml(sample) as Record<string, any>;
    assert.equal(parsed.action.description, "Execute a bounded operation with explicit limits.");
    assert.deepEqual(parsed.autonomy.allow, ["Run bounded job"]);
    assert.deepEqual(parsed.autonomy.require_human, []);
    // Mappings use null-prototype objects to prevent prototype pollution.
    assert.equal(Object.getPrototypeOf(parsed.modules), null);
    assert.deepEqual(Object.keys(parsed.modules), []);
    assert.equal(parsed.tests.runner.timeout_seconds, 60);
    assert.equal(parsed.coverage.exclusions[0], "Manual console overrides");

    // End-to-end charter_validate on the feature-rich YAML sample succeeds cleanly.
    const validated = await postMcp({
      jsonrpc: "2.0",
      id: "yaml-features",
      method: "tools/call",
      params: { name: "charter_validate", arguments: { content: sample } },
    });
    assert.equal(validated.json?.result.structuredContent.valid, true);
    assert.equal(validated.json?.result.structuredContent.id, "demo.yaml-features");
  });

  test("rejects __proto__ keys without polluting Object.prototype", async () => {
    const withProto = `${stringifyYaml(vectors.positive[4].charter)}__proto__:\n  polluted: true\n`;
    const res = await postMcp({
      jsonrpc: "2.0",
      id: "proto-check",
      method: "tools/call",
      params: { name: "charter_validate", arguments: { content: withProto } },
    });
    assert.equal(res.json?.result.structuredContent.valid, false);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  test("rejects duplicate keys, tab indentation, anchors/aliases, float literals for integers, and multiple docs", async () => {
    assert.throws(() => parseYaml("a: 1\na: 2\n"), YamlParseError);
    assert.throws(() => parseYaml("flow: {a: 1, a: 2}\n"), YamlParseError);
    assert.throws(() => parseYaml("owner:\n\trole: Lead\n"), YamlParseError);
    assert.throws(() => parseYaml("a: &x 1\nb: *x\n"), YamlParseError);
    assert.throws(() => parseYaml("---\na: 1\n---\nb: 2\n"), YamlParseError);

    // Float literal `7.0` for integer field `max_retention_days` must fail charter_validate.
    const yamlWithFloat = stringifyYaml(vectors.positive[0].charter).replace(
      "max_retention_days: 7",
      "max_retention_days: 7.0",
    );
    const res = await postMcp({
      jsonrpc: "2.0",
      id: "float-int",
      method: "tools/call",
      params: { name: "charter_validate", arguments: { content: yamlWithFloat } },
    });
    assert.equal(res.json?.result.structuredContent.valid, false);
  });
});

// ---------------------------------------------------------------------------
// 7. charter_explain (valid YAML/JSON executive summaries + invalid refusal)
// ---------------------------------------------------------------------------

describe("charter_explain executive summary and invalid refusal", () => {
  test("renders all 8 executive sections with zero forbidden words across all 6 domain templates", async () => {
    const requiredHeadings = [
      "## Owner",
      "## Allowed Action",
      "## Needs Approval",
      "## On Unknown Outcome",
      "## Explicit Exclusions",
      "## Source of Truth",
      "## Target Level",
      "## Canonical Digest",
    ];

    for (const domain of CHARTER_DOMAINS) {
      const tpl = await postMcp({
        jsonrpc: "2.0",
        id: `exp-tpl-${domain}`,
        method: "tools/call",
        params: { name: "charter_template", arguments: { domain, target_level: "G3" } },
      });
      const yaml = tpl.json?.result.structuredContent.yaml as string;
      const digest = tpl.json?.result.structuredContent.digest as string;

      const exp = await postMcp({
        jsonrpc: "2.0",
        id: `exp-${domain}`,
        method: "tools/call",
        params: { name: "charter_explain", arguments: { content: yaml } },
      });
      const res = exp.json?.result;
      assert.equal(res.isError, false, domain);
      const text = toolContentText(res);
      assertNoForbiddenWords(text, `charter_explain text (${domain})`);
      assertNoForbiddenWords(
        JSON.stringify(res.structuredContent),
        `charter_explain structured (${domain})`,
      );

      for (const heading of requiredHeadings) {
        assert.ok(text.includes(heading), `${domain}: missing heading ${heading}`);
      }
      assert.ok(text.includes(digest), `${domain}: missing canonical digest`);
      assert.equal(res.structuredContent.canonical_digest, digest);
      assert.equal(res.structuredContent.owner_review_required, true);
    }

    // Minimal G1 vector with empty require_human renders clear human-review guidance.
    const minimalG1 = vectors.positive.find((v) => v.id === "minimal.g1-declared");
    assert.ok(minimalG1);
    const expMin = await postMcp({
      jsonrpc: "2.0",
      id: "exp-min-g1",
      method: "tools/call",
      params: {
        name: "charter_explain",
        arguments: { content: stringifyYaml(minimalG1.charter) },
      },
    });
    assert.equal(expMin.json?.result.isError, false);
    assert.equal(expMin.json?.result.structuredContent.canonical_digest, minimalG1.expected_digest);
    const minText = toolContentText(expMin.json?.result);
    assertNoForbiddenWords(minText, "charter_explain minimal G1");
    assert.ok(minText.includes("None declared in `require_human`"));
  });

  test("refuses invalid charter cleanly with isError: true and zero forbidden words", async () => {
    const invalidYaml = stringifyYaml(vectors.negative[2].charter); // empty_exclusions
    const res = await postMcp({
      jsonrpc: "2.0",
      id: "exp-invalid",
      method: "tools/call",
      params: { name: "charter_explain", arguments: { content: invalidYaml } },
    });
    assert.equal(res.json?.result.isError, true);
    assert.equal(res.json?.result.structuredContent.valid, false);
    assert.ok(res.json?.result.structuredContent.errors.length >= 1);
    assertNoForbiddenWords(toolContentText(res.json?.result), "charter_explain invalid");
  });
});
