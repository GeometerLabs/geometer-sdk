/**
 * Free-first multi-provider inference cascade for `geometer-demo-chat`:
 *
 *   1. Cloudflare Workers AI (`env.AI`, 10,000 free daily neurons on Llama 3.1 8B)
 *   2. DeepInfra OpenAI-compatible API (`env.DEEPINFRA_API_KEY`, ~$0.18 / 10k turns)
 *   3. Guided deterministic fallback (`heuristicFallbackExtract`, $0, never fails)
 *
 * Design:
 * - The LLM writes a warm, clear, plain-English `concise_reply` for the human reader
 *   AND extracts structured workflow fields as JSON.
 * - Deterministic TypeScript compiles the schema-valid `geometer.charter/1` YAML,
 *   computes the SHA-256 digest, and runs every Guard decision.
 */

import type { Charter } from "../../typescript/src/charter.ts";
import type { DemoChatEnv, InferenceProvider, RuntimeConfig } from "./env.ts";
import {
  heuristicFallbackExtract,
  inferDomainFromText,
  type ExtractedIntent,
} from "./engine.ts";
import { normalizeDomain, normalizeTargetLevel } from "../../mcp-charter-worker/src/templates.ts";
import { CHARTER_TRANSLATION_CONTEXT } from "./translation.ts";

/** Maximum completion tokens requested from any LLM provider (enough for natural prose + JSON). */
export const MAX_LLM_OUTPUT_TOKENS = 380;

/** Network timeout for external LLM provider calls (ms). */
export const LLM_TIMEOUT_MS = 12_000;

export interface CascadeExtractionResult {
  intent: ExtractedIntent;
  providerUsed: InferenceProvider | "guided_fallback";
  modelUsed: string;
  fallbackReason?: string;
}

const SYSTEM_PROMPT = [
  "You are the friendly, plain-English Geometer AI assistant inside the geometer.dev homepage sandbox.",
  CHARTER_TRANSLATION_CONTEXT,
  "Always return STRICT JSON ONLY (no markdown fences, no extra text outside JSON).",
  "Choose `intent` from: draft_charter (user describes a workflow or rule change), test_action (user tests an action against rules), answer_question (user asks any conceptual/product/how-it-works question — answer clearly in concise_reply), explain_charter, explain_schema, explain_levels, explain_guardrails, help, reset.",
  'JSON shape: {"intent":"draft_charter|test_action|answer_question|explain_charter|explain_schema|explain_levels|explain_guardrails|help|reset","domain":"secops|devfactory|payments|commerce|markets|general","title":"plain title?","owner_role":"human role?","allow_rule":"plain sentence?","approval_rule":"plain sentence?","forbid_rule":"plain sentence?","exclusion":"plain sentence?","on_unknown_outcome":"hold_for_human|deny|reconcile_first|escalate_and_freeze","target_level":"G1|G2|G3|G4","cap_amount":0,"cap_currency":"$|₹|€|£","test_action":"string?","test_amount":0,"concise_reply":"2-3 clear human sentences"}',
].join("\n\n");

const VALID_INTENTS = new Set<ExtractedIntent["intent"]>([
  "preset",
  "draft_charter",
  "test_action",
  "answer_question",
  "explain_charter",
  "explain_schema",
  "explain_levels",
  "explain_guardrails",
  "help",
  "reset",
]);

const VALID_UNKNOWN_POLICIES = new Set([
  "hold_for_human",
  "deny",
  "reconcile_first",
  "escalate_and_freeze",
]);

/** Sanitizes untrusted JSON returned by an LLM into a bounded {@link ExtractedIntent}. */
export function parseLlmIntentJson(rawText: string, originalMessage: string): ExtractedIntent | null {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  const rawIntent = typeof obj.intent === "string" ? obj.intent.trim() : "";
  if (!VALID_INTENTS.has(rawIntent as ExtractedIntent["intent"])) {
    return null;
  }

  const str = (key: string, maxLen = 200): string | undefined => {
    const val = obj[key];
    if (typeof val !== "string") return undefined;
    const t = val.replace(/[ \t]+/g, " ").trim().slice(0, maxLen);
    return t.length > 0 ? t : undefined;
  };
  const num = (key: string): number | undefined => {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val) && val > 0) return val;
    return undefined;
  };

  let domain: ExtractedIntent["domain"];
  const rawDomain = str("domain", 24);
  if (rawDomain) {
    try {
      domain = normalizeDomain(rawDomain);
    } catch {
      domain = inferDomainFromText(originalMessage);
    }
  }

  let targetLevel: ExtractedIntent["target_level"];
  const rawLevel = str("target_level", 8);
  if (rawLevel) {
    try {
      targetLevel = normalizeTargetLevel(rawLevel);
    } catch {
      targetLevel = undefined;
    }
  }

  const rawUnknown = str("on_unknown_outcome", 32);
  const onUnknown =
    rawUnknown && VALID_UNKNOWN_POLICIES.has(rawUnknown)
      ? (rawUnknown as ExtractedIntent["on_unknown_outcome"])
      : undefined;

  // Enforce strict Geometer honesty wording on model-supplied prose.
  let conciseReply = str("concise_reply", 520);
  if (conciseReply && /\b(guaranteed|safe|safely|safety|certified|100\s*%|proves|chatbot|bot)\b/i.test(conciseReply)) {
    conciseReply = undefined;
  }

  return {
    intent: rawIntent as ExtractedIntent["intent"],
    domain,
    title: str("title", 80),
    owner_role: str("owner_role", 64),
    allow_rule: str("allow_rule", 180),
    approval_rule: str("approval_rule", 180),
    forbid_rule: str("forbid_rule", 180),
    exclusion: str("exclusion", 180),
    on_unknown_outcome: onUnknown,
    target_level: targetLevel,
    cap_amount: num("cap_amount"),
    cap_currency: str("cap_currency", 6),
    test_action: str("test_action", 180),
    test_amount: num("test_amount"),
    concise_reply: conciseReply,
  };
}

function buildUserPrompt(message: string, activeCharter: Charter | null): string {
  const context = activeCharter
    ? `Active rulebook: "${activeCharter.title}" (owner: ${activeCharter.owner.role}, allowed: "${activeCharter.autonomy.allow[0] ?? ""}", needs human: "${activeCharter.autonomy.require_human[0] ?? ""}").\n`
    : "Active rulebook: none yet.\n";
  return `${context}Visitor message: ${message}`;
}

async function callWorkersAi(params: {
  env: DemoChatEnv;
  config: RuntimeConfig;
  message: string;
  activeCharter: Charter | null;
}): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  if (!params.env.AI) {
    return { ok: false, reason: "workers_ai_unbound" };
  }
  try {
    const raw = await params.env.AI.run(params.config.workersAiModel, {
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildUserPrompt(params.message, params.activeCharter) },
      ],
      max_tokens: MAX_LLM_OUTPUT_TOKENS,
      temperature: 0.2,
      response_format: { type: "json_object" },
    });

    if (typeof raw === "string") {
      return { ok: true, text: raw };
    }
    if (raw && typeof raw === "object") {
      const rec = raw as Record<string, unknown>;
      if (typeof rec.response === "string") {
        return { ok: true, text: rec.response };
      }
      if (Array.isArray(rec.choices) && rec.choices[0] && typeof rec.choices[0] === "object") {
        const msg = (rec.choices[0] as Record<string, unknown>).message as Record<string, unknown> | undefined;
        if (msg && typeof msg.content === "string") {
          return { ok: true, text: msg.content };
        }
      }
      if (rec.response && typeof rec.response === "object") {
        return { ok: true, text: JSON.stringify(rec.response) };
      }
    }
    return { ok: false, reason: "workers_ai_empty_response" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "unknown";
    return { ok: false, reason: `workers_ai_error:${msg.slice(0, 60)}` };
  }
}

async function callDeepInfra(params: {
  env: DemoChatEnv;
  config: RuntimeConfig;
  message: string;
  activeCharter: Charter | null;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  const apiKey = params.env.DEEPINFRA_API_KEY?.trim() ?? "";
  if (apiKey.length === 0) {
    return { ok: false, reason: "deepinfra_key_unset" };
  }

  const fetchFn = params.fetchImpl ?? fetch;
  try {
    const response = await fetchFn(`${params.config.deepinfraBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
      body: JSON.stringify({
        model: params.config.deepinfraModel,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildUserPrompt(params.message, params.activeCharter) },
        ],
        max_tokens: MAX_LLM_OUTPUT_TOKENS,
        temperature: 0.2,
        response_format: { type: "json_object" },
      }),
    });

    if (!response.ok) {
      return { ok: false, reason: `deepinfra_http_${response.status}` };
    }

    const body = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.trim().length === 0) {
      return { ok: false, reason: "deepinfra_empty_response" };
    }
    return { ok: true, text: content };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "network_error";
    return { ok: false, reason: `deepinfra_error:${msg.slice(0, 60)}` };
  }
}

/**
 * Runs the configured provider cascade (`workers_ai -> deepinfra -> guided_fallback`).
 * Never throws: always returns a bounded {@link ExtractedIntent}.
 */
export async function extractIntentWithCascade(params: {
  message: string;
  activeCharter: Charter | null;
  env: DemoChatEnv;
  config: RuntimeConfig;
  fetchImpl?: typeof fetch;
}): Promise<CascadeExtractionResult> {
  if (params.config.budgetPaused) {
    return {
      intent: heuristicFallbackExtract(params.message),
      providerUsed: "guided_fallback",
      modelUsed: "deterministic-parser",
      fallbackReason: "budget_paused",
    };
  }

  const failures: string[] = [];

  for (const provider of params.config.providerOrder) {
    if (provider === "deterministic") {
      return {
        intent: heuristicFallbackExtract(params.message),
        providerUsed: "deterministic",
        modelUsed: "deterministic-parser",
      };
    }

    if (provider === "workers_ai") {
      const res = await callWorkersAi(params);
      if (res.ok) {
        const parsed = parseLlmIntentJson(res.text, params.message);
        if (parsed) {
          return {
            intent: parsed,
            providerUsed: "workers_ai",
            modelUsed: params.config.workersAiModel,
          };
        }
        failures.push("workers_ai_invalid_json");
      } else {
        failures.push(res.reason);
      }
    }

    if (provider === "deepinfra") {
      const res = await callDeepInfra(params);
      if (res.ok) {
        const parsed = parseLlmIntentJson(res.text, params.message);
        if (parsed) {
          return {
            intent: parsed,
            providerUsed: "deepinfra",
            modelUsed: params.config.deepinfraModel,
          };
        }
        failures.push("deepinfra_invalid_json");
      } else {
        failures.push(res.reason);
      }
    }
  }

  return {
    intent: heuristicFallbackExtract(params.message),
    providerUsed: "guided_fallback",
    modelUsed: "deterministic-parser",
    fallbackReason: failures.join(",") || "no_provider_available",
  };
}
