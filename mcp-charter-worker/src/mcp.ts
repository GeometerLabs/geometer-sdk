/**
 * Stateless Model Context Protocol (MCP) Streamable HTTP JSON-RPC 2.0 handler
 * for authoring, validating, and explaining `geometer.charter/1` documents.
 *
 * Design principles:
 * - Zero persistent state and zero side effects (every tool is read-only).
 * - Strict adherence to the Geometer Charter v1 schema via the shared normative
 *   `geometer-sdk/typescript/src/charter.ts` module.
 * - Strict honesty wording: never uses `safe`, `guarantee`, `verified`, `fixed`,
 *   or `%` in server instructions, prompts, or tool prose.
 */

import {
  CharterValidationError,
  charterDigest,
  type Charter,
  type CharterAssuranceLevel,
  type CharterUnknownOutcomePolicy,
} from "../../typescript/src/charter.ts";
import {
  CHARTER_DOMAINS,
  buildCharterTemplate,
  normalizeDomain,
  type CharterDomain,
} from "./templates.ts";
import { parseCharterDocument, stringifyYaml } from "./yaml.ts";
import {
  PLUGINS,
  PLUGIN_COMBOS,
  composePluginBundle,
  previewHandoffDecision,
  renderLineHudHtml,
} from "../../plugins/src/index.ts";

/** MCP protocol versions accepted by this server, newest first. */
export const MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;

/** Union of supported MCP protocol versions. */
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];

/** Default MCP protocol version advertised when negotiation falls back. */
export const DEFAULT_PROTOCOL_VERSION: McpProtocolVersion = MCP_PROTOCOL_VERSIONS[0];

/** Server identity returned by MCP `initialize` and HTTP discovery routes. */
export const SERVER_INFO = Object.freeze({
  name: "geometer-charter-mcp",
  version: "0.2.0",
});

/**
 * Charter-first guidance delivered to MCP clients on `initialize`.
 * Keeps human-owner sign-off mandatory and adheres strictly to Geometer honesty rules.
 */
export const MCP_INSTRUCTIONS =
  "Geometer Charter MCP is a stateless, zero-retention assistant for drafting, checking, and explaining " +
  "geometer.charter/1 specifications. Start by using the `setup_charter` prompt and ask the person 4 plain-English " +
  "questions (consequential action and system of record, autonomy and uncertain-outcome boundary, accountable human owner " +
  "and target level G1-G4, and required faults plus explicit exclusions). Call `charter_template` to generate a valid " +
  "starter draft, customize it from their answers, and confirm explicit limits, exclusions, and the accountable owner " +
  "directly with the person before finalizing — never fabricate or assume human owner sign-off. Call `charter_validate` " +
  "until `structuredContent.valid` is true, then call `charter_explain` to present an executive review summary for human " +
  "approval. Validation checks schema and boundary declarations only; never claim an agent has no problems or cannot fail.";

/** JSON-RPC 2.0 request identifier type. */
export type JsonRpcId = string | number | null;

/** Standardized HTTP-level outcome returned by {@link handleMcpRequest}. */
export interface McpHttpOutcome {
  /** HTTP status code (`200` for JSON-RPC response, `202` for notification, `400` for malformed JSON-RPC). */
  status: number;
  /** JSON-RPC payload to serialize, or `null` for `202 Accepted` empty-body notifications. */
  body: Record<string, unknown> | null;
  /** Negotiated or echoed MCP protocol version for the `MCP-Protocol-Version` response header. */
  protocolVersion: McpProtocolVersion;
  /** JSON-RPC method name (for structured observability logs without logging payloads). */
  rpcMethod: string;
}

class RpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

interface ToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
  isError: boolean;
}

const UNKNOWN_OUTCOME_EXPLANATIONS: Readonly<Record<CharterUnknownOutcomePolicy, string>> =
  Object.freeze({
    hold_for_human:
      "Pause and hold the action for explicit human review before any follow-up; blind retry is disallowed.",
    deny:
      "Block the action and refuse automatic continuation when a prior outcome is unknown; blind retry is disallowed.",
    reconcile_first:
      "Query the authoritative source of truth to determine whether the prior attempt took effect before acting again; blind retry is disallowed.",
    escalate_and_freeze:
      "Escalate immediately to the accountable human owner and freeze automated execution until cleared; blind retry is disallowed.",
  });

const ASSURANCE_LEVEL_DETAILS: Readonly<
  Record<CharterAssuranceLevel, { label: string; description: string }>
> = Object.freeze({
  G1: {
    label: "Declared",
    description:
      "Boundary, accountable owner, explicit limits, and exclusions are declared in geometer.charter/1.",
  },
  G2: {
    label: "Crash-Tested",
    description:
      "Includes G1 plus isolated fault-injection checks across declared required_faults.",
  },
  G3: {
    label: "Guarded",
    description:
      "Includes G2 plus runtime Guard enforcement on covered paths before side-effecting calls dispatch.",
  },
  G4: {
    label: "Reconciled",
    description:
      "Includes G3 plus signed evidence envelopes and reconciliation against the authoritative source of truth.",
  },
});

// ---------------------------------------------------------------------------
// Public MCP catalog definitions (`prompts/list` and `tools/list`)
// ---------------------------------------------------------------------------

/** Returns the MCP prompt catalog advertised by `prompts/list`. */
export function listPrompts(): Array<Record<string, unknown>> {
  return [
    {
      name: "setup_charter",
      title: "Charter Setup Wizard",
      description:
        "Guided setup to ask the accountable human owner 4 plain-English questions, draft a valid geometer.charter/1 specification, confirm explicit limits and exclusions with the person, check it, and render an executive summary for human sign-off.",
      arguments: [
        {
          name: "domain",
          description:
            "Optional workflow domain starter: secops, devfactory, payments, commerce, markets, or general.",
          required: false,
        },
      ],
    },
  ];
}

/** Returns the MCP read-only tool catalog advertised by `tools/list`. */
export function listTools(): Array<Record<string, unknown>> {
  return [
    {
      name: "charter_template",
      title: "Draft a Geometer Charter",
      description:
        "Draft a valid, ready-to-customize geometer.charter/1 YAML template, canonical JSON, SHA-256 digest, and field guide for a workflow domain (secops, devfactory, payments, commerce, markets, or general). Stateless and read-only.",
      inputSchema: {
        type: "object",
        properties: {
          domain: {
            type: "string",
            enum: [...CHARTER_DOMAINS],
            description: "Workflow domain starter template (default: general).",
          },
          id: {
            type: "string",
            description:
              "Optional stable charter id matching geo/2 id grammar (e.g. payments.refund-agent).",
          },
          title: {
            type: "string",
            description: "Optional plain-English workflow title (3 to 200 characters).",
          },
          owner_name: {
            type: "string",
            description: "Optional accountable human owner role or name.",
          },
          owner_contact: {
            type: "string",
            description: "Optional contact email or handle for the accountable owner.",
          },
          target_level: {
            type: "string",
            enum: ["G1", "G2", "G3", "G4"],
            description:
              "Target Geometer Assurance Level (default: G2). Selecting G4 automatically enables cryptographic signing.",
          },
        },
        required: [],
        additionalProperties: false,
      },
      annotations: {
        title: "Draft a Geometer Charter",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "charter_validate",
      title: "Validate a Geometer Charter",
      description:
        "Parse and check inline YAML or JSON geometer.charter/1 content against the normative schema, returning its canonical SHA-256 digest, target level, required faults, explicit exclusions, or exact validation errors. Stateless and read-only.",
      inputSchema: {
        type: "object",
        properties: {
          content: {
            type: "string",
            description: "Inline YAML or JSON geometer.charter/1 text to check.",
          },
        },
        required: ["content"],
        additionalProperties: false,
      },
      annotations: {
        title: "Validate a Geometer Charter",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "charter_explain",
      title: "Explain a Geometer Charter",
      description:
        "Check inline YAML or JSON geometer.charter/1 content and render a concise, plain-English executive summary (Owner, Allowed Action, Needs Approval, On Unknown Outcome, Explicit Exclusions, Source of Truth, Target Level, Canonical Digest) for human review and sign-off. Stateless and read-only.",
      inputSchema: {
        type: "object",
        properties: {
          content: {
            type: "string",
            description: "Inline YAML or JSON geometer.charter/1 text to explain.",
          },
        },
        required: ["content"],
        additionalProperties: false,
      },
      annotations: {
        title: "Explain a Geometer Charter",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "plugin_catalog",
      title: "List Geometer Plugins & Combined Modules",
      description:
        "List all 10 standalone Legible Agency plugins and 4 pre-built combined modules (plugin combos), including supported ecosystems and install commands. Stateless and read-only.",
      inputSchema: {
        type: "object",
        properties: {
          category: {
            type: "string",
            enum: ["delegation", "engineering", "research", "mastery", "embodied"],
            description: "Optional category filter for standalone plugins.",
          },
        },
        required: [],
        additionalProperties: false,
      },
      annotations: {
        title: "List Geometer Plugins & Combined Modules",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "plugin_compose",
      title: "Compose Plugins into a Charter Bundle",
      description:
        "Combine one or more standalone plugin IDs or pre-built combo IDs (such as combo.active-oversight or combo.software-factory) into a schema-checked geometer.charter/1 YAML, canonical JSON, SHA-256 digest, and MCP client config. Stateless and read-only.",
      inputSchema: {
        type: "object",
        properties: {
          selection: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            description:
              "List of plugin IDs or pre-built combo IDs to combine into one module.",
          },
          owner_role: {
            type: "string",
            description: "Optional accountable human owner role.",
          },
          owner_contact: {
            type: "string",
            description: "Optional accountable human owner contact email or handle.",
          },
          target_level: {
            type: "string",
            enum: ["G1", "G2", "G3", "G4"],
            description: "Optional target Geometer Assurance Level (default: G3).",
          },
        },
        required: ["selection"],
        additionalProperties: false,
      },
      annotations: {
        title: "Compose Plugins into a Charter Bundle",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: "ui://geometer/line-hud",
        },
      },
    },
    {
      name: "handoff_preview",
      title: "Preview Action Place on the Line",
      description:
        "Evaluate where a proposed action lands on Geometer's three-place line: it goes ahead (goes_ahead), needs approval (waits_for_person) or is blocked (stopped), across selected plugins, separating anchored facts from agent assumptions and open unknowns. Stateless and read-only.",
      inputSchema: {
        type: "object",
        properties: {
          action_summary: {
            type: "string",
            description: "Short plain-English description of the proposed action.",
          },
          selection: {
            type: "array",
            items: { type: "string" },
            description: "Optional plugin or combo IDs to apply (default: legible-handoff).",
          },
          anchored_facts: {
            type: "array",
            items: { type: "string" },
            description: "Checked facts backed by world or observation digests.",
          },
          assumptions: {
            type: "array",
            items: { type: "string" },
            description: "Unchecked agent assumptions or defaults.",
          },
          unknowns: {
            type: "array",
            items: { type: "string" },
            description: "Missing prior outcomes or preconditions.",
          },
          irreversible: {
            type: "boolean",
            description: "Whether the action produces an external effect that cannot be undone automatically.",
          },
          rapid_streak_count: {
            type: "number",
            description: "Count of consecutive rapid approvals by the reviewer.",
          },
          unaided_drills_completed: {
            type: "number",
            description: "Count of unaided fault drills completed by the reviewer.",
          },
        },
        required: ["action_summary"],
        additionalProperties: false,
      },
      annotations: {
        title: "Preview Action Place on the Line",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: "ui://geometer/line-hud",
        },
      },
    },
  ];
}

/** Returns the read-only MCP App UI resource catalog advertised by `resources/list`. */
export function listResources(): Array<Record<string, unknown>> {
  return [
    {
      uri: "ui://geometer/line-hud",
      name: "Geometer Draw-the-Line HUD",
      description:
        "Interactive three-place boundary HUD showing pre-built combined plugin modules, anchored facts, and agent assumptions.",
      mimeType: "text/html;profile=mcp-app",
    },
  ];
}

// ---------------------------------------------------------------------------
// Main Streamable HTTP JSON-RPC 2.0 dispatcher
// ---------------------------------------------------------------------------

/** Resolves a client-requested MCP protocol version to a supported version. */
export function resolveProtocolVersion(requested?: string | null): McpProtocolVersion {
  if (typeof requested === "string") {
    const trimmed = requested.trim();
    if ((MCP_PROTOCOL_VERSIONS as readonly string[]).includes(trimmed)) {
      return trimmed as McpProtocolVersion;
    }
  }
  return DEFAULT_PROTOCOL_VERSION;
}

/**
 * Processes a single UTF-8 JSON-RPC 2.0 request body for `POST /mcp`.
 *
 * Returns:
 * - HTTP `202` with `body: null` for notifications (no `id` or `notifications/*` without a non-null `id`),
 * - HTTP `400` with JSON-RPC `-32700` / `-32600` for malformed JSON or invalid JSON-RPC envelopes,
 * - HTTP `200` with JSON-RPC `result` or `error` (`-32601`, `-32602`, `-32603`) for well-formed requests.
 */
export function handleMcpRequest(
  rawBody: string,
  headerProtocolVersion?: string | null,
): McpHttpOutcome {
  const defaultVersion = resolveProtocolVersion(headerProtocolVersion);

  let msg: unknown;
  try {
    msg = JSON.parse(rawBody);
  } catch {
    return {
      status: 400,
      body: rpcErrorResponse(null, -32700, "Parse error: request body is not valid JSON"),
      protocolVersion: defaultVersion,
      rpcMethod: "parse_error",
    };
  }

  if (!isPlainRecord(msg)) {
    return {
      status: 400,
      body: rpcErrorResponse(null, -32600, "Invalid Request: expected a single JSON-RPC 2.0 object"),
      protocolVersion: defaultVersion,
      rpcMethod: "invalid_request",
    };
  }

  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string" || msg.method.trim().length === 0) {
    const id = isValidRpcId(msg.id) ? msg.id : null;
    return {
      status: 400,
      body: rpcErrorResponse(
        id,
        -32600,
        "Invalid Request: jsonrpc must be '2.0' and method must be a non-empty string",
      ),
      protocolVersion: defaultVersion,
      rpcMethod: "invalid_request",
    };
  }

  const method = msg.method;
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;

  // JSON-RPC notifications omit `id`. Also accept `notifications/*` with `id: null`.
  if (!hasId || (method.startsWith("notifications/") && msg.id === null)) {
    return {
      status: 202,
      body: null,
      protocolVersion: defaultVersion,
      rpcMethod: method,
    };
  }

  if (!isValidRpcId(msg.id)) {
    return {
      status: 400,
      body: rpcErrorResponse(null, -32600, "Invalid Request: id must be a string, number, or null"),
      protocolVersion: defaultVersion,
      rpcMethod: method,
    };
  }

  const id: JsonRpcId = msg.id;
  const params = msg.params === undefined ? {} : msg.params;

  try {
    switch (method) {
      case "initialize": {
        const p = requireRecordParams(params, "initialize");
        const requestedVersion = typeof p.protocolVersion === "string" ? p.protocolVersion : null;
        const negotiated = resolveProtocolVersion(requestedVersion);
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: negotiated,
              capabilities: {
                tools: {},
                prompts: { listChanged: false },
                resources: { listChanged: false },
              },
              serverInfo: { ...SERVER_INFO },
              instructions: MCP_INSTRUCTIONS,
            },
          },
          protocolVersion: negotiated,
          rpcMethod: method,
        };
      }

      case "ping":
        return {
          status: 200,
          body: { jsonrpc: "2.0", id, result: {} },
          protocolVersion: defaultVersion,
          rpcMethod: method,
        };

      case "prompts/list":
        return {
          status: 200,
          body: { jsonrpc: "2.0", id, result: { prompts: listPrompts() } },
          protocolVersion: defaultVersion,
          rpcMethod: method,
        };

      case "prompts/get": {
        const p = requireRecordParams(params, "prompts/get");
        const promptResult = getPrompt(p);
        return {
          status: 200,
          body: { jsonrpc: "2.0", id, result: promptResult },
          protocolVersion: defaultVersion,
          rpcMethod: method,
        };
      }

      case "tools/list":
        return {
          status: 200,
          body: { jsonrpc: "2.0", id, result: { tools: listTools() } },
          protocolVersion: defaultVersion,
          rpcMethod: method,
        };

      case "tools/call": {
        const p = requireRecordParams(params, "tools/call");
        const callResult = callTool(p);
        return {
          status: 200,
          body: { jsonrpc: "2.0", id, result: callResult },
          protocolVersion: defaultVersion,
          rpcMethod: method,
        };
      }

      case "resources/list":
        return {
          status: 200,
          body: { jsonrpc: "2.0", id, result: { resources: listResources() } },
          protocolVersion: defaultVersion,
          rpcMethod: method,
        };

      case "resources/read": {
        const p = requireRecordParams(params, "resources/read");
        const uri = typeof p.uri === "string" ? p.uri.trim() : "";
        if (uri !== "ui://geometer/line-hud") {
          throw new RpcError(-32602, `Unknown resource URI: ${uri || "(empty)"}`);
        }
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [
                {
                  uri: "ui://geometer/line-hud",
                  mimeType: "text/html;profile=mcp-app",
                  text: renderLineHudHtml(),
                },
              ],
            },
          },
          protocolVersion: defaultVersion,
          rpcMethod: method,
        };
      }

      default:
        return {
          status: 200,
          body: rpcErrorResponse(id, -32601, `Method not found: ${method}`),
          protocolVersion: defaultVersion,
          rpcMethod: method,
        };
    }
  } catch (err) {
    if (err instanceof RpcError) {
      return {
        status: 200,
        body: rpcErrorResponse(id, err.code, err.message),
        protocolVersion: defaultVersion,
        rpcMethod: method,
      };
    }
    return {
      status: 200,
      body: rpcErrorResponse(id, -32603, "Internal error processing MCP request"),
      protocolVersion: defaultVersion,
      rpcMethod: method,
    };
  }
}

// ---------------------------------------------------------------------------
// Prompt rendering (`prompts/get`)
// ---------------------------------------------------------------------------

function getPrompt(params: Record<string, unknown>): Record<string, unknown> {
  const name = typeof params.name === "string" ? params.name.trim() : "";
  if (name !== "setup_charter") {
    throw new RpcError(-32602, `Unknown prompt: ${name || "(empty)"}`);
  }

  let domain: CharterDomain | undefined;
  if (params.arguments !== undefined) {
    if (!isPlainRecord(params.arguments)) {
      throw new RpcError(-32602, "prompts/get arguments must be an object");
    }
    const rawDomain = params.arguments.domain;
    if (rawDomain !== undefined && rawDomain !== null) {
      if (typeof rawDomain !== "string") {
        throw new RpcError(-32602, "setup_charter argument 'domain' must be a string");
      }
      if (rawDomain.trim().length > 0) {
        try {
          domain = normalizeDomain(rawDomain);
        } catch (err) {
          const message =
            err instanceof CharterValidationError
              ? err.errors.join("; ")
              : err instanceof Error
                ? err.message
                : String(err);
          throw new RpcError(-32602, message);
        }
      }
    }
  }

  return renderSetupCharterPrompt(domain);
}

/** Renders the plain-English `setup_charter` prompt payload for an optional domain starter. */
export function renderSetupCharterPrompt(domain?: CharterDomain): Record<string, unknown> {
  const domainHint = domain
    ? `Selected domain starter: \`${domain}\`.`
    : "Select the closest domain starter (`secops`, `devfactory`, `payments`, `commerce`, `markets`, or `general`) based on the person's workflow.";

  const text = [
    "# Geometer Charter Setup Wizard (`geometer.charter/1`)",
    domainHint,
    "",
    "This server is stateless and retains zero data; keep the finalized YAML in your own repository under human change control.",
    "",
    "## What a `geometer.charter/1` specification declares",
    "A Charter states an AI agent's operational boundary in plain, inspectable terms before fault checks or production rollout:",
    "- `spec`: constant `geometer.charter/1`.",
    "- `id`, `version`, `title`: stable geo/2 workflow id (e.g. `payments.refund-agent`), version label, and plain title.",
    "- `owner`: accountable human `role`, `approval_system`, and `contact` responsible for approving charter changes.",
    "- `action`: governed side-effecting `name`, `target` endpoint, authoritative `system_of_record`, and `description`.",
    "- `autonomy`: explicit `allow`, `require_human`, `forbid` lists, plus fail-closed `on_unknown_outcome` (`hold_for_human`, `deny`, `reconcile_first`, or `escalate_and_freeze`; blind retry is never allowed).",
    "- `modules`: optional `memory` scope, `privacy` redaction and visibility, and cryptographic `signing` (signing enabled with a suite is mandatory when `target_level` is `G4`).",
    "- `tests`: non-empty `required_faults` (from: `timeout_before_effect`, `timeout_after_effect`, `partial_effect`, `duplicate_delivery`, `ack_loss`, `crash_restart`, `hostile_tool_response`, `long_conversation`, `compaction`, `handoff`, `model_change`, `stale_state`, `concurrent_race`) and `runner` (`kind`, `command`, `doubles_only`).",
    "- `coverage`: declared `covered_paths` and at least one explicit non-empty `exclusions` entry (honesty invariant: every system has exclusions).",
    "- `target_level`: `G1` (Declared), `G2` (Crash-Tested), `G3` (Guarded), or `G4` (Reconciled).",
    "",
    "## Step 1 — Ask the person these 4 plain-English questions",
    "1. **Action & System of Record:** What consequential action does this agent perform, which API or tool does it call, and what is the authoritative system of record for confirming what actually happened?",
    "2. **Autonomy & Uncertain-Outcome Boundary:** What may the agent do autonomously (`allow`), what must pause for human approval (`require_human`), what is strictly disallowed (`forbid`), and how must it fail closed when a prior reply is lost or uncertain (`hold_for_human`, `deny`, `reconcile_first`, or `escalate_and_freeze`)?",
    "3. **Accountable Owner & Target Level:** Who is the accountable human owner (role, approval workflow, contact), and which target assurance level applies (`G1`, `G2`, `G3`, or `G4`)?",
    "4. **Required Faults & Explicit Exclusions:** Which failure modes must be checked before rollout, and what paths or manual actions sit explicitly outside this charter's boundary (at least one honest exclusion is required)?",
    "",
    "## Step 2 — Draft, confirm with the human, check, and explain",
    "1. Call `charter_template` with the chosen `domain`, `id`, `title`, `owner_name`, `owner_contact`, and `target_level`.",
    "2. Tailor the YAML draft to the person's answers and present the proposed explicit limits, required faults, exclusions, and accountable owner directly to the person.",
    "3. **Human sign-off guardrail:** Wait for explicit confirmation from the person before finalizing. Never fabricate or assume human owner sign-off.",
    "4. Call `charter_validate` with the finalized YAML or JSON `content` until `structuredContent.valid` is `true`.",
    "5. Call `charter_explain` with the same `content` to produce a plain-English executive summary (including the canonical SHA-256 digest) for the accountable owner to review and approve.",
    "6. Share the next local workflow steps: save the charter as `geometer.charter.yaml`, commit under CODEOWNERS or change control, and run `geo charter validate geometer.charter.yaml`, `geo check-level geometer.charter.yaml`, and `geo report geometer.charter.yaml --out executive-review.html`.",
  ].join("\n");

  return {
    description: "Guided Geometer Charter Setup Wizard (geometer.charter/1)",
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text,
        },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Tool handlers (`tools/call`)
// ---------------------------------------------------------------------------

function callTool(params: Record<string, unknown>): ToolCallResult {
  const name = typeof params.name === "string" ? params.name.trim() : "";
  const rawArgs = params.arguments === undefined ? {} : params.arguments;
  if (!isPlainRecord(rawArgs)) {
    throw new RpcError(-32602, "tools/call arguments must be an object");
  }

  switch (name) {
    case "charter_template":
      return handleCharterTemplate(rawArgs);
    case "charter_validate":
      return handleCharterValidate(rawArgs);
    case "charter_explain":
      return handleCharterExplain(rawArgs);
    case "plugin_catalog":
      return handlePluginCatalog(rawArgs);
    case "plugin_compose":
      return handlePluginCompose(rawArgs);
    case "handoff_preview":
      return handleHandoffPreview(rawArgs);
    default:
      throw new RpcError(-32602, `Unknown tool: ${name || "(empty)"}`);
  }
}

function handlePluginCatalog(args: Record<string, unknown>): ToolCallResult {
  for (const key of Object.keys(args)) {
    if (key !== "category") {
      throw new RpcError(-32602, `Unknown argument '${key}' for plugin_catalog`);
    }
  }
  const category = args.category;
  if (category !== undefined && typeof category !== "string") {
    throw new RpcError(-32602, "Argument 'category' for plugin_catalog must be a string");
  }
  const filtered =
    typeof category === "string" && category.trim().length > 0
      ? PLUGINS.filter((p) => p.category === category.trim())
      : [...PLUGINS];

  const lines = [
    `Geometer Plugin Catalog: ${filtered.length} standalone plugin(s), ${PLUGIN_COMBOS.length} pre-built combined module(s).`,
    "Pre-built combined modules:",
    ...PLUGIN_COMBOS.map((c) => `- ${c.id} (${c.name}): ${c.pluginIds.join(" + ")}`),
    "Standalone plugins:",
    ...filtered.map((p) => `- ${p.id} (${p.name}) [${p.surfaces.join(", ")}]: ${p.tagline}`),
    "Next: call plugin_compose with any combo ID or list of plugin IDs to generate a composed geometer.charter/1 bundle.",
  ];
  const summary = lines.join("\n");

  return {
    content: [{ type: "text", text: summary }],
    structuredContent: {
      summary,
      plugin_count: filtered.length,
      combo_count: PLUGIN_COMBOS.length,
      combos: PLUGIN_COMBOS.map((c) => ({
        id: c.id,
        name: c.name,
        tagline: c.tagline,
        plugin_ids: [...c.pluginIds],
        install_command: c.installCommand,
      })),
      plugins: filtered.map((p) => ({
        id: p.id,
        name: p.name,
        category: p.category,
        tagline: p.tagline,
        surfaces: [...p.surfaces],
        install_command: p.installCommand,
      })),
    },
    isError: false,
  };
}

function handlePluginCompose(args: Record<string, unknown>): ToolCallResult {
  const allowed = new Set(["selection", "owner_role", "owner_contact", "target_level"]);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw new RpcError(-32602, `Unknown argument '${key}' for plugin_compose`);
    }
  }
  if (!Array.isArray(args.selection) || args.selection.length === 0 || !args.selection.every((x) => typeof x === "string")) {
    throw new RpcError(-32602, "plugin_compose requires a non-empty string array 'selection'");
  }
  try {
    const bundle = composePluginBundle(args.selection as string[], {
      ownerRole: typeof args.owner_role === "string" ? args.owner_role : undefined,
      ownerContact: typeof args.owner_contact === "string" ? args.owner_contact : undefined,
      targetLevel:
        typeof args.target_level === "string"
          ? (args.target_level as CharterAssuranceLevel)
          : undefined,
    });
    const yaml = stringifyYaml(bundle.charter as unknown as Record<string, unknown>);
    const lines = [
      `Composed '${bundle.title}' (${bundle.bundleId}) uniting ${bundle.plugins.length} plugin(s): ${bundle.plugins.map((p) => p.id).join(", ")}.`,
      `Canonical SHA-256 Digest: ${bundle.charterDigest}.`,
      "Next: confirm explicit limits, exclusions, and owner details with the accountable person before saving geometer.charter.yaml.",
    ];
    const summary = lines.join("\n");
    return {
      content: [
        { type: "text", text: summary },
        { type: "text", text: `\`\`\`yaml\n${yaml}\`\`\`` },
      ],
      structuredContent: {
        summary,
        bundle_id: bundle.bundleId,
        title: bundle.title,
        digest: bundle.charterDigest,
        active_plugins: bundle.plugins.map((p) => p.id),
        expanded_combos: bundle.expandedCombos.map((c) => c.id),
        yaml,
        canonical_json: bundle.charterCanonicalJson,
        mcp_config: bundle.mcpConfig,
      },
      isError: false,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text", text: msg }],
      structuredContent: { valid: false, error: msg },
      isError: true,
    };
  }
}

function handleHandoffPreview(args: Record<string, unknown>): ToolCallResult {
  const allowed = new Set([
    "action_summary",
    "selection",
    "anchored_facts",
    "assumptions",
    "unknowns",
    "irreversible",
    "rapid_streak_count",
    "unaided_drills_completed",
  ]);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw new RpcError(-32602, `Unknown argument '${key}' for handoff_preview`);
    }
  }
  if (typeof args.action_summary !== "string" || args.action_summary.trim().length === 0) {
    throw new RpcError(-32602, "handoff_preview requires a non-empty string 'action_summary'");
  }

  try {
    const preview = previewHandoffDecision({
      actionSummary: args.action_summary,
      pluginIds: Array.isArray(args.selection) ? (args.selection as string[]) : undefined,
      anchoredFacts: Array.isArray(args.anchored_facts) ? (args.anchored_facts as string[]) : undefined,
      assumptions: Array.isArray(args.assumptions) ? (args.assumptions as string[]) : undefined,
      unknowns: Array.isArray(args.unknowns) ? (args.unknowns as string[]) : undefined,
      irreversible: typeof args.irreversible === "boolean" ? args.irreversible : undefined,
      rapidStreakCount: typeof args.rapid_streak_count === "number" ? args.rapid_streak_count : undefined,
      unaidedDrillsCompleted:
        typeof args.unaided_drills_completed === "number" ? args.unaided_drills_completed : undefined,
    });
    const summary = [
      `Action: ${clip(args.action_summary, 120)}`,
      // The name people read first, then the protocol values.
      `Place on the line: ${preview.headline} (${preview.place}, ${preview.disposition})`,
      `Reason: ${preview.reason}`,
      `Counts: anchored_facts=${preview.counts.anchored_facts}, assumptions=${preview.counts.assumptions}, unknowns=${preview.counts.unknowns}, rapid_streak=${preview.counts.rapid_streak_count}.`,
    ].join("\n");
    return {
      content: [{ type: "text", text: summary }],
      structuredContent: {
        summary,
        place: preview.place,
        disposition: preview.disposition,
        headline: preview.headline,
        reason: preview.reason,
        consequence_prompt_required: preview.consequencePromptRequired,
        active_plugins: [...preview.activePlugins],
        anchored_facts: [...preview.anchoredFacts],
        assumptions: [...preview.assumptions],
        unknowns: [...preview.unknowns],
        counts: { ...preview.counts },
      },
      isError: false,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text", text: msg }],
      structuredContent: { valid: false, error: msg },
      isError: true,
    };
  }
}

function handleCharterTemplate(args: Record<string, unknown>): ToolCallResult {
  const allowedKeys = new Set([
    "domain",
    "id",
    "title",
    "owner_name",
    "owner_contact",
    "target_level",
  ]);
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new RpcError(-32602, `Unknown argument '${key}' for charter_template`);
    }
    const val = args[key];
    if (val !== undefined && typeof val !== "string") {
      throw new RpcError(-32602, `Argument '${key}' for charter_template must be a string`);
    }
  }

  try {
    const tpl = buildCharterTemplate({
      domain: args.domain as string | undefined,
      id: args.id as string | undefined,
      title: args.title as string | undefined,
      owner_name: args.owner_name as string | undefined,
      owner_contact: args.owner_contact as string | undefined,
      target_level: args.target_level as string | undefined,
    });

    const lines = [
      `Drafted valid geometer.charter/1 template '${tpl.id}' for domain '${tpl.domain}' (target ${tpl.target_level}).`,
      `Digest: ${tpl.digest}. Customize owner, explicit limits, required faults, and exclusions.`,
      "Next: confirm boundaries with the accountable human owner, then call charter_validate and charter_explain.",
    ];
    const summary = lines.join("\n");

    return {
      content: [
        { type: "text", text: summary },
        { type: "text", text: `\`\`\`yaml\n${tpl.yaml}\`\`\`` },
      ],
      structuredContent: {
        summary,
        next: lines[2],
        domain: tpl.domain,
        id: tpl.id,
        title: tpl.title,
        target_level: tpl.target_level,
        digest: tpl.digest,
        yaml: tpl.yaml,
        canonical_json: tpl.canonical_json,
        field_explanations: tpl.field_explanations,
      },
      isError: false,
    };
  } catch (err) {
    const errors = extractValidationErrors(err);
    const lines = [
      `Draft parameters failed geometer.charter/1 checks (${errors.length} error(s)).`,
      clip(errors[0] ?? "invalid field", 240),
      "Adjust domain, id, title, owner_name, owner_contact, or target_level and call charter_template again.",
    ];
    const summary = lines.join("\n");
    return {
      content: [{ type: "text", text: summary }],
      structuredContent: {
        summary,
        next: lines[2],
        valid: false,
        errors,
      },
      isError: true,
    };
  }
}

function handleCharterValidate(args: Record<string, unknown>): ToolCallResult {
  for (const key of Object.keys(args)) {
    if (key !== "content") {
      throw new RpcError(-32602, `Unknown argument '${key}' for charter_validate`);
    }
  }
  if (typeof args.content !== "string") {
    throw new RpcError(-32602, "charter_validate requires a string 'content' argument");
  }

  try {
    const charter = parseCharterDocument(args.content);
    const digest = charterDigest(charter);
    const lines = [
      `Valid: charter '${charter.id}' ('${clip(charter.title, 80)}', target ${charter.target_level}) matches geometer.charter/1.`,
      `Digest: ${digest}. Required faults: ${charter.tests.required_faults.length}; explicit exclusions: ${charter.coverage.exclusions.length}.`,
      "Next: call charter_explain for a plain-English summary before human owner sign-off.",
    ];
    const summary = lines.join("\n");

    return {
      content: [{ type: "text", text: summary }],
      structuredContent: {
        summary,
        next: lines[2],
        valid: true,
        digest,
        id: charter.id,
        title: charter.title,
        target_level: charter.target_level,
        required_faults: [...charter.tests.required_faults],
        exclusions: [...charter.coverage.exclusions],
        errors: [],
      },
      isError: false,
    };
  } catch (err) {
    const errors = extractValidationErrors(err);
    const lines = [
      `Invalid charter: failed geometer.charter/1 checks with ${errors.length} error(s).`,
      clip(errors[0] ?? "schema error", 240),
      "Resolve every error listed in structuredContent.errors and call charter_validate again.",
    ];
    const summary = lines.join("\n");

    return {
      content: [{ type: "text", text: summary }],
      structuredContent: {
        summary,
        next: lines[2],
        valid: false,
        digest: null,
        id: null,
        title: null,
        target_level: null,
        required_faults: [],
        exclusions: [],
        errors,
      },
      isError: false,
    };
  }
}

function handleCharterExplain(args: Record<string, unknown>): ToolCallResult {
  for (const key of Object.keys(args)) {
    if (key !== "content") {
      throw new RpcError(-32602, `Unknown argument '${key}' for charter_explain`);
    }
  }
  if (typeof args.content !== "string") {
    throw new RpcError(-32602, "charter_explain requires a string 'content' argument");
  }

  let charter: Charter;
  try {
    charter = parseCharterDocument(args.content);
  } catch (err) {
    const errors = extractValidationErrors(err);
    const lines = [
      `Refused to explain: charter failed geometer.charter/1 checks (${errors.length} error(s)).`,
      clip(errors[0] ?? "schema error", 240),
      "Resolve every error with charter_validate, then call charter_explain again.",
    ];
    const summary = lines.join("\n");
    return {
      content: [{ type: "text", text: summary }],
      structuredContent: {
        summary,
        next: lines[2],
        valid: false,
        errors,
      },
      isError: true,
    };
  }

  const digest = charterDigest(charter);
  const unknownPlain = UNKNOWN_OUTCOME_EXPLANATIONS[charter.autonomy.on_unknown_outcome];
  const levelDetail = ASSURANCE_LEVEL_DETAILS[charter.target_level];
  const modulesSummary = summarizeModules(charter);

  const needsPersonLines =
    charter.autonomy.require_human.length > 0
      ? charter.autonomy.require_human.map((item) => `- ${item}`)
      : [
          "- None declared in `require_human`. Confirm with the accountable owner whether any high-impact cases should require human approval.",
        ];

  const markdown = [
    `# Charter Executive Summary: ${charter.title} (\`${charter.id}\`, v${charter.version})`,
    "",
    `## Owner`,
    `- **Accountable Role:** ${charter.owner.role}`,
    `- **Approval Process:** ${charter.owner.approval_system}`,
    `- **Contact:** ${charter.owner.contact}`,
    "",
    `## Allowed Action`,
    `- **Action:** \`${charter.action.name}\` -> \`${charter.action.target}\``,
    `- **Purpose:** ${charter.action.description}`,
    "- **Autonomous Scope (`allow`):**",
    ...charter.autonomy.allow.map((item) => `  - ${item}`),
    "",
    `## Needs Approval`,
    ...needsPersonLines,
    "",
    `## On Unknown Outcome`,
    `- **Policy:** \`${charter.autonomy.on_unknown_outcome}\` — ${unknownPlain}`,
    "- **Disallowed Actions (`forbid`):**",
    ...charter.autonomy.forbid.map((item) => `  - ${item}`),
    "",
    `## Explicit Exclusions`,
    "- **Outside This Charter's Boundary (`exclusions`):**",
    ...charter.coverage.exclusions.map((item) => `  - ${item}`),
    "- **Covered Paths (`covered_paths`):**",
    ...charter.coverage.covered_paths.map((item) => `  - ${item}`),
    "",
    `## Source of Truth`,
    `- **Authoritative System of Record:** \`${charter.action.system_of_record}\``,
    "",
    `## Target Level`,
    `- **Level:** \`${charter.target_level}\` (${levelDetail.label}) — ${levelDetail.description}`,
    `- **Required Fault Checks (${charter.tests.required_faults.length}):** ${charter.tests.required_faults.join(", ")}`,
    `- **Test Runner:** \`${charter.tests.runner.kind}\` (\`${charter.tests.runner.command}\`)`,
    `- **Modules:** memory: ${modulesSummary.memory}; privacy: ${modulesSummary.privacy}; signing: ${modulesSummary.signing}.`,
    "",
    `## Canonical Digest`,
    `- \`${digest}\``,
    "- Any edit to this charter produces a different digest. Confirm these explicit limits, exclusions, and owner details with the accountable person before rollout. This summary reflects only what the charter declares.",
  ].join("\n");

  const next =
    "Review and confirm these explicit limits, exclusions, and owner details with the accountable person before saving geometer.charter.yaml.";

  return {
    content: [{ type: "text", text: markdown }],
    structuredContent: {
      valid: true,
      id: charter.id,
      version: charter.version,
      title: charter.title,
      owner: { ...charter.owner },
      allowed_action: {
        name: charter.action.name,
        target: charter.action.target,
        description: charter.action.description,
        allow: [...charter.autonomy.allow],
      },
      needs_a_person: [...charter.autonomy.require_human],
      forbid: [...charter.autonomy.forbid],
      on_unknown_outcome: {
        policy: charter.autonomy.on_unknown_outcome,
        plain_english: unknownPlain,
      },
      explicit_exclusions: [...charter.coverage.exclusions],
      covered_paths: [...charter.coverage.covered_paths],
      source_of_truth: charter.action.system_of_record,
      target_level: {
        code: charter.target_level,
        label: levelDetail.label,
        description: levelDetail.description,
      },
      required_faults: [...charter.tests.required_faults],
      modules_summary: modulesSummary,
      canonical_digest: digest,
      digest,
      owner_review_required: true,
      summary: markdown,
      next,
    },
    isError: false,
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function summarizeModules(charter: Charter): {
  memory: string;
  privacy: string;
  signing: string;
} {
  const mem = charter.modules.memory;
  const memory =
    mem === undefined
      ? "not configured"
      : mem.enabled
        ? `enabled (scope: ${mem.scope ?? "unspecified"}${mem.max_retention_days !== undefined ? `, max ${mem.max_retention_days} days` : ""})`
        : "disabled";

  const priv = charter.modules.privacy;
  const privacy =
    priv === undefined
      ? "not configured"
      : priv.enabled
        ? `enabled (visibility: ${priv.evidence_visibility ?? "unspecified"}, redact ${priv.redact_fields?.length ?? 0} field(s))`
        : "disabled";

  const sig = charter.modules.signing;
  const signing =
    sig === undefined
      ? "not configured"
      : sig.enabled
        ? `enabled (suite: ${sig.suite ?? "unspecified"}, profile: ${sig.profile ?? "unspecified"})`
        : "disabled";

  return { memory, privacy, signing };
}

function extractValidationErrors(err: unknown): string[] {
  if (err instanceof CharterValidationError) {
    return [...err.errors];
  }
  return [err instanceof Error ? err.message : String(err)];
}

function clip(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  const chars = [...singleLine];
  if (chars.length <= maxChars) return singleLine;
  return `${chars.slice(0, maxChars).join("").trimEnd()}...`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function requireRecordParams(
  params: unknown,
  method: string,
): Record<string, unknown> {
  if (!isPlainRecord(params)) {
    throw new RpcError(-32602, `${method} params must be a JSON object`);
  }
  return params;
}

function rpcErrorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
}
