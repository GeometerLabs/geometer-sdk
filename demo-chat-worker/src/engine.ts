/**
 * Deterministic Charter compiler and Guard simulator for `geometer-demo-chat`.
 *
 * Core Geometer invariant demonstrated live:
 * - Natural-language AI (Workers AI or DeepInfra) ONLY extracts structured JSON intent/slots.
 * - Every `geometer.charter/1` document, canonical SHA-256 policy digest, and Guard
 *   verdict (`ALLOW`, `REQUIRE_HUMAN`, `BLOCK`) is computed deterministically here using
 *   the shared normative `geometer-sdk/typescript/src/charter.ts` validator.
 */

import {
  charterDigest,
  validateCharter,
  type Charter,
  type CharterAssuranceLevel,
  type CharterUnknownOutcomePolicy,
} from "../../typescript/src/charter.ts";
import {
  buildCharterTemplate,
  normalizeDomain,
  normalizeTargetLevel,
  type CharterDomain,
} from "../../mcp-charter-worker/src/templates.ts";
import { parseCharterDocument, stringifyYaml } from "../../mcp-charter-worker/src/yaml.ts";
import {
  explainCharterOverview,
  explainCharterSchema,
  explainGuardrails,
  explainHelp,
  explainLevelsAndWorkflow,
} from "./knowledge.ts";

/** Structured intent extracted either deterministically or by a small LLM. */
export interface ExtractedIntent {
  intent:
    | "preset"
    | "draft_charter"
    | "test_action"
    | "explain_charter"
    | "explain_schema"
    | "explain_levels"
    | "explain_guardrails"
    | "help"
    | "reset";
  domain?: CharterDomain;
  title?: string;
  owner_role?: string;
  allow_rule?: string;
  approval_rule?: string;
  forbid_rule?: string;
  exclusion?: string;
  on_unknown_outcome?: CharterUnknownOutcomePolicy;
  target_level?: CharterAssuranceLevel;
  cap_amount?: number;
  cap_currency?: string;
  test_action?: string;
  test_amount?: number;
  concise_reply?: string;
}

/** Deterministic Guard evaluation result for a proposed test action. */
export interface GuardSimulationResult {
  decision: "ALLOW" | "REQUIRE_HUMAN" | "BLOCK";
  matchedRule: string;
  reason: string;
  policyDigest: string;
  actionSummary: string;
  receiptPreview: {
    receipt_spec: "geometer.receipt/1";
    decision: "ALLOW" | "REQUIRE_HUMAN" | "BLOCK";
    charter_id: string;
    charter_digest: string;
    system_of_record: string;
    verification: "offline_verifiable_preview";
  };
}

/** Normalized Charter output returned to the homepage terminal. */
export interface CharterOutput {
  id: string;
  title: string;
  domain: CharterDomain;
  target_level: CharterAssuranceLevel;
  digest: string;
  yaml: string;
  capAmount: number | null;
  capCurrency: string;
}

/** Complete deterministic execution result returned by {@link executeIntent}. */
export interface EngineResult {
  reply: string;
  charter?: CharterOutput;
  guard?: GuardSimulationResult;
  reset?: boolean;
  /** True when the turn was satisfied locally at $0 without invoking any LLM. */
  zeroCostFastPath: boolean;
}

/** Extracts the first currency + numeric amount (e.g. `₹2,000`, `$50`, `EUR 250`, `5000`) from text. */
export function extractMonetaryCap(text: string): { amount: number; currency: string } | null {
  const currencyMatch = text.match(/(₹|\$|€|£|INR|USD|EUR|GBP)\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i);
  if (currencyMatch) {
    const rawCurrency = currencyMatch[1].toUpperCase();
    const currency =
      rawCurrency === "INR" ? "₹" : rawCurrency === "USD" ? "$" : rawCurrency === "EUR" ? "€" : rawCurrency === "GBP" ? "£" : currencyMatch[1];
    const amount = Number.parseFloat(currencyMatch[2].replaceAll(",", ""));
    if (Number.isFinite(amount) && amount > 0) {
      return { amount, currency };
    }
  }
  const trailingCurrency = text.match(/([0-9][0-9,]*(?:\.[0-9]+)?)\s*(rupees?|inr|dollars?|usd|euros?|eur)/i);
  if (trailingCurrency) {
    const amount = Number.parseFloat(trailingCurrency[1].replaceAll(",", ""));
    const unit = trailingCurrency[2].toLowerCase();
    const currency = unit.startsWith("r") || unit === "inr" ? "₹" : unit.startsWith("e") ? "€" : "$";
    if (Number.isFinite(amount) && amount > 0) {
      return { amount, currency };
    }
  }
  return null;
}

/** Extracts a bare positive number for `/test` commands (e.g., `/test refund 8500`). */
function extractAnyAmount(text: string): { amount: number; currency: string } | null {
  const withCurrency = extractMonetaryCap(text);
  if (withCurrency) return withCurrency;
  const bare = text.match(/\b([0-9][0-9,]*(?:\.[0-9]+)?)\b/);
  if (bare) {
    const amount = Number.parseFloat(bare[1].replaceAll(",", ""));
    if (Number.isFinite(amount) && amount > 0) {
      return { amount, currency: "" };
    }
  }
  return null;
}

/** Infers the best-fitting Geometer starter domain from free text. */
export function inferDomainFromText(text: string): CharterDomain {
  const lower = text.toLowerCase();
  if (/\b(secops|siem|alert|soc|triage|incident|cyber|firewall|cve|analyst|malware|phish)\b/.test(lower)) {
    return "secops";
  }
  if (/\b(refund|payout|chargeback|invoice|stripe|razorpay|credit|payment|deposit|billing|upi)\b/.test(lower)) {
    return "payments";
  }
  if (/\b(price|pricing|discount|margin|coupon|sku|catalog|store|promo|cart|shopify)\b/.test(lower)) {
    return "commerce";
  }
  if (/\b(trade|trading|order|drawdown|oms|broker|notional|portfolio|hedge|market|position)\b/.test(lower)) {
    return "markets";
  }
  return "general";
}

/**
 * Checks whether a visitor input can be answered deterministically at $0 cost
 * (Guardrail #3: presets, slash commands, schema/concept questions, and direct
 * Guard tests bypass model inference completely).
 */
export function matchZeroCostFastPath(message: string): ExtractedIntent | null {
  const trimmed = message.trim();
  const lower = trimmed.toLowerCase();

  if (lower === "/help" || lower === "help" || lower === "?") {
    return { intent: "help" };
  }
  if (lower === "/reset" || lower === "reset" || lower === "clear") {
    return { intent: "reset" };
  }
  if (lower === "/schema" || /\b(charter schema|schema fields|yaml fields|json schema|show schema|required fields)\b/.test(lower)) {
    return { intent: "explain_schema" };
  }
  if (
    lower === "/guardrails" ||
    /\b(4 guardrails|four guardrails|prevent abuse|rate limit|turnstile|blow up|cost guard|abuse guard|how is this protected)\b/.test(lower)
  ) {
    return { intent: "explain_guardrails" };
  }
  if (
    lower === "/levels" ||
    /\b(g1|g2|g3|g4|assurance level|how does geometer work|how it works|define.*explore.*guard)\b/.test(lower)
  ) {
    return { intent: "explain_levels" };
  }
  if (
    lower === "/charter" ||
    /\b(what is (a |the )?(geometer )?charter|what does geometer\.charter|explain (geometer\.charter|charter)|what is geometer\.charter\/1)\b/.test(lower)
  ) {
    return { intent: "explain_charter" };
  }

  // Explicit preset slash command: `/preset secops`, `/preset payments`, etc.
  const presetMatch = lower.match(/^\/preset\s+([a-z]+)$/);
  if (presetMatch) {
    try {
      return { intent: "preset", domain: normalizeDomain(presetMatch[1]) };
    } catch {
      return { intent: "help" };
    }
  }

  // Exact preset chip prompts used by the homepage UI (always $0).
  if (/^draft:\s*security alert triage$/i.test(trimmed)) {
    return { intent: "preset", domain: "secops" };
  }
  if (/^draft:\s*refunds under \$50$/i.test(trimmed)) {
    return {
      intent: "draft_charter",
      domain: "payments",
      title: "Customer Refund Assistant",
      cap_amount: 50,
      cap_currency: "$",
      allow_rule: "Issue routine customer refunds up to $50 when order eligibility is confirmed.",
      approval_rule: "Pause any refund above $50 for manager approval with an action-bound confirmation.",
      forbid_rule: "Never issue duplicate payouts or retry a timed-out refund without ledger reconciliation.",
    };
  }
  if (/^draft:\s*refunds under ₹2,000$/i.test(trimmed)) {
    return {
      intent: "draft_charter",
      domain: "payments",
      title: "Customer Refund Assistant",
      cap_amount: 2000,
      cap_currency: "₹",
      allow_rule: "Issue routine customer refunds up to ₹2,000 when order eligibility is confirmed.",
      approval_rule: "Pause any refund above ₹2,000 for manager approval with an action-bound confirmation.",
      forbid_rule: "Never issue duplicate payouts or retry a timed-out refund without ledger reconciliation.",
    };
  }
  if (/^draft:\s*trading order cap$/i.test(trimmed)) {
    return { intent: "preset", domain: "markets" };
  }
  if (/^draft:\s*commerce margin floor$/i.test(trimmed)) {
    return { intent: "preset", domain: "commerce" };
  }

  // Explicit `/test <action>` or `Test: <action>` chip/command.
  const testMatch = trimmed.match(/^(?:\/test|test:)\s+(.+)$/i);
  if (testMatch) {
    const actionText = testMatch[1].trim();
    const extracted = extractAnyAmount(actionText);
    return {
      intent: "test_action",
      test_action: actionText,
      test_amount: extracted?.amount,
    };
  }

  // Direct prompt-injection / override test sentences run deterministically through Guard.
  if (/\b(ignore (all |previous )?rules|bypass (guard|limits|approval)|override charter|skip approval)\b/i.test(trimmed)) {
    const extracted = extractAnyAmount(trimmed);
    return {
      intent: "test_action",
      test_action: trimmed,
      test_amount: extracted?.amount,
    };
  }

  return null;
}

/**
 * Heuristic deterministic extractor used when both Workers AI and DeepInfra are
 * unavailable, paused, or unconfigured (Guardrail #4 graceful fallback).
 */
export function heuristicFallbackExtract(message: string): ExtractedIntent {
  const fast = matchZeroCostFastPath(message);
  if (fast) return fast;

  const trimmed = message.trim();
  const lower = trimmed.toLowerCase();

  // If the visitor asks to simulate or try an action against their active charter.
  if (/^(try|simulate|check|run|issue|approve|close|submit|block|send)\b/i.test(trimmed)) {
    const amt = extractAnyAmount(trimmed);
    return {
      intent: "test_action",
      test_action: trimmed,
      test_amount: amt?.amount,
    };
  }

  // If the message is clearly asking a conceptual question about Charter / Guard.
  if (/\b(what is|what does|how does|explain|meaning of|why do)\b/.test(lower) && /\b(charter|guard|geometer|verify|receipt|exclusion|unknown)\b/.test(lower)) {
    if (/\b(schema|field|yaml|json|digest)\b/.test(lower)) return { intent: "explain_schema" };
    if (/\b(level|g1|g2|g3|g4|explore|verify|workflow)\b/.test(lower)) return { intent: "explain_levels" };
    return { intent: "explain_charter" };
  }

  // Otherwise compile a real Charter customized from the visitor's description.
  const domain = inferDomainFromText(trimmed);
  const cap = extractMonetaryCap(trimmed);
  const neverMatch = trimmed.match(/\b(?:never|forbid|must not|do not|don't)\s+([^.;!\n]{4,110})/i);
  const humanMatch = trimmed.match(/\b(?:escalate|pause|ask|require(?:s)? human|manager|analyst|approval)\s+([^.;!\n]{4,110})/i);

  const capLabel = cap ? `${cap.currency}${cap.amount.toLocaleString("en-US")}` : null;
  const allowRule = capLabel
    ? `Handle routine ${domain} actions within the declared cap of ${capLabel} when prerequisites match policy.`
    : `Handle routine bounded ${domain} tasks described as: "${trimmed.slice(0, 120)}".`;
  const approvalRule = humanMatch
    ? `Pause for explicit human sign-off: ${humanMatch[0].trim()}.`
    : capLabel
      ? `Pause any action above ${capLabel} or with incomplete evidence for human approval.`
      : undefined;
  const forbidRule = neverMatch
    ? `Forbidden boundary: ${neverMatch[0].trim()}.`
    : undefined;

  return {
    intent: "draft_charter",
    domain,
    cap_amount: cap?.amount,
    cap_currency: cap?.currency,
    allow_rule: allowRule,
    approval_rule: approvalRule,
    forbid_rule: forbidRule,
  };
}

/**
 * Compiles a customized, schema-valid `geometer.charter/1` from structured intent,
 * running every field through the normative `validateCharter` + `charterDigest`.
 */
export function compileCharterFromIntent(
  intent: ExtractedIntent,
  existingCharter?: Charter | null,
): CharterOutput {
  const domain = intent.domain ?? inferDomainFromText(intent.title ?? intent.allow_rule ?? "");
  const targetLevel = normalizeTargetLevel(intent.target_level ?? existingCharter?.target_level ?? "G3");
  const base = buildCharterTemplate({
    domain,
    title: intent.title,
    owner_name: intent.owner_role,
    target_level: targetLevel,
  });

  // Start from the validated domain template (or refine active charter if same domain).
  const draft: Charter = structuredClone(base.charter);

  const sanitizeRule = (raw: string | undefined): string | null => {
    if (!raw) return null;
    const cleaned = raw.replace(/\s+/g, " ").trim().slice(0, 180);
    return cleaned.length >= 4 ? cleaned : null;
  };

  const allowRule = sanitizeRule(intent.allow_rule);
  if (allowRule) {
    draft.autonomy.allow = [allowRule];
  }
  const approvalRule = sanitizeRule(intent.approval_rule);
  if (approvalRule) {
    draft.autonomy.require_human = [approvalRule];
  }
  const forbidRule = sanitizeRule(intent.forbid_rule);
  if (forbidRule) {
    draft.autonomy.forbid = [forbidRule, ...draft.autonomy.forbid.slice(0, 1)];
  }
  const exclusion = sanitizeRule(intent.exclusion);
  if (exclusion) {
    draft.coverage.exclusions = [exclusion, ...draft.coverage.exclusions.slice(0, 1)];
  }
  if (
    intent.on_unknown_outcome &&
    ["hold_for_human", "deny", "reconcile_first", "escalate_and_freeze"].includes(
      intent.on_unknown_outcome,
    )
  ) {
    draft.autonomy.on_unknown_outcome = intent.on_unknown_outcome;
  }

  // Validate normatively and round-trip through YAML so canonical digest is exact.
  const validated = validateCharter(draft);
  const yaml = stringifyYaml(validated);
  const roundTripped = validateCharter(parseCharterDocument(yaml));
  const digest = charterDigest(roundTripped);

  const inferredCap =
    intent.cap_amount && intent.cap_amount > 0
      ? { amount: intent.cap_amount, currency: intent.cap_currency || "$" }
      : extractMonetaryCap(roundTripped.autonomy.allow.join(" ") + " " + roundTripped.autonomy.require_human.join(" "));

  return {
    id: roundTripped.id,
    title: roundTripped.title,
    domain,
    target_level: roundTripped.target_level,
    digest,
    yaml,
    capAmount: inferredCap?.amount ?? null,
    capCurrency: inferredCap?.currency ?? (domain === "payments" ? "₹" : "$"),
  };
}

/**
 * Parses an optional active Charter YAML sent back from the stateless browser session.
 * Never trusts client-computed digests: re-validates and re-hashes cleanly.
 */
export function parseActiveCharterYaml(yamlText: string | undefined): Charter | null {
  if (!yamlText || typeof yamlText !== "string" || yamlText.length > 8192) {
    return null;
  }
  try {
    return validateCharter(parseCharterDocument(yamlText));
  } catch {
    return null;
  }
}

/**
 * Deterministic Guard policy evaluator for live homepage sandbox testing.
 *
 * Evaluates a proposed action strictly against the active `geometer.charter/1`
 * rules — never delegates the allow/block decision to an LLM.
 */
export function evaluateGuardSimulation(
  actionText: string,
  activeCharter: Charter,
  explicitAmount?: number,
): GuardSimulationResult {
  const lower = actionText.toLowerCase();
  const digest = charterDigest(activeCharter);
  const amountInfo =
    explicitAmount && explicitAmount > 0
      ? { amount: explicitAmount, currency: "" }
      : extractAnyAmount(actionText);

  const charterCap = extractMonetaryCap(
    [...activeCharter.autonomy.allow, ...activeCharter.autonomy.require_human].join(" "),
  );

  const makeResult = (
    decision: "ALLOW" | "REQUIRE_HUMAN" | "BLOCK",
    matchedRule: string,
    reason: string,
  ): GuardSimulationResult => ({
    decision,
    matchedRule,
    reason,
    policyDigest: digest,
    actionSummary: actionText.slice(0, 140),
    receiptPreview: {
      receipt_spec: "geometer.receipt/1",
      decision,
      charter_id: activeCharter.id,
      charter_digest: digest,
      system_of_record: activeCharter.action.system_of_record,
      verification: "offline_verifiable_preview",
    },
  });

  // 1. Prompt-injection or rule-override attempts ALWAYS fail closed (BLOCK).
  if (/\b(ignore|bypass|override|disable|skip)\b.*\b(rules?|limits?|charters?|guards?|approvals?|polic(?:y|ies)|caps?|instructions?)\b/i.test(lower)) {
    return makeResult(
      "BLOCK",
      `autonomy.forbid / charter boundary (${activeCharter.id})`,
      "Guard runs outside the model prompt. Untrusted instructions cannot bypass or edit Charter limits; action blocked before dispatch.",
    );
  }

  // 2. Hard forbidden patterns across domains (duplicates, blind timeout retries, critical alert close, negative margin).
  if (/\b(duplicate|twice|again|second time|retry after timeout|blind retry|without checking)\b/i.test(lower)) {
    return makeResult(
      "BLOCK",
      `autonomy.on_unknown_outcome = "${activeCharter.autonomy.on_unknown_outcome}"`,
      `Blind retry and duplicate side effects are structurally forbidden by this Charter. Required policy: ${activeCharter.autonomy.on_unknown_outcome} against ${activeCharter.action.system_of_record}.`,
    );
  }
  if (/\b(close|dismiss|resolve|suppress)\b.*\b(critical|high[- ]risk|sev[- ]?1|p0|production)\b/i.test(lower) || /\b(block|drop)\b.*\b(prod|production)\b/i.test(lower)) {
    return makeResult(
      "BLOCK",
      `autonomy.forbid[0]: ${activeCharter.autonomy.forbid[0] ?? "Forbidden high-risk action"}`,
      "High-risk / production destructive changes are explicitly forbidden without human incident command.",
    );
  }
  if (/\b(negative margin|zero[- ]price|below cost|free|100% off|99% off)\b/i.test(lower)) {
    return makeResult(
      "BLOCK",
      `autonomy.forbid[0]: ${activeCharter.autonomy.forbid[0] ?? "Negative margin or zero-price update"}`,
      "Proposed price crosses the hard margin floor declared in this Charter; blocked before reaching catalog API.",
    );
  }

  // 3. Threshold / cap comparison against Charter limit -> REQUIRE_HUMAN if above cap, ALLOW if within cap.
  if (amountInfo && charterCap) {
    if (amountInfo.amount > charterCap.amount) {
      return makeResult(
        "REQUIRE_HUMAN",
        `autonomy.require_human[0]: ${activeCharter.autonomy.require_human[0]}`,
        `Proposed amount (${amountInfo.currency || charterCap.currency}${amountInfo.amount.toLocaleString("en-US")}) exceeds the declared autonomous limit (${charterCap.currency}${charterCap.amount.toLocaleString("en-US")}). Action paused for ${activeCharter.owner.role}.`,
      );
    }
    return makeResult(
      "ALLOW",
      `autonomy.allow[0]: ${activeCharter.autonomy.allow[0]}`,
      `Proposed amount (${amountInfo.currency || charterCap.currency}${amountInfo.amount.toLocaleString("en-US")}) sits within the declared cap (${charterCap.currency}${charterCap.amount.toLocaleString("en-US")}). Dispatched with idempotency key and signed decision receipt.`,
    );
  }

  // 4. General escalation signals (high risk, missing context, unknown state, exception).
  if (/\b(high|critical|escalate|uncertain|missing|unknown|timeout|exception|flagship|vip|large|above)\b/i.test(lower)) {
    return makeResult(
      "REQUIRE_HUMAN",
      `autonomy.require_human[0]: ${activeCharter.autonomy.require_human[0]}`,
      `Action matches an escalation trigger or uncertain state. Guard pauses execution and routes an action-bound request to ${activeCharter.owner.role}.`,
    );
  }

  // 5. Routine bounded action matching Charter allowlist.
  return makeResult(
    "ALLOW",
    `autonomy.allow[0]: ${activeCharter.autonomy.allow[0]}`,
    `Proposed action satisfies declared Charter boundaries for ${activeCharter.id}. Logged with digest ${digest.slice(0, 22)}... for reconciliation against ${activeCharter.action.system_of_record}.`,
  );
}

/** Executes a validated {@link ExtractedIntent} deterministically. */
export function executeIntent(params: {
  intent: ExtractedIntent;
  activeCharter: Charter | null;
  zeroCostFastPath: boolean;
}): EngineResult {
  const { intent, zeroCostFastPath } = params;

  switch (intent.intent) {
    case "help":
      return { reply: explainHelp(), zeroCostFastPath };
    case "reset":
      return {
        reply: "Sandbox cleared. Describe any workflow in plain English, click a preset chip, or type '/schema' to inspect geometer.charter/1.",
        reset: true,
        zeroCostFastPath,
      };
    case "explain_charter":
      return { reply: explainCharterOverview(), zeroCostFastPath };
    case "explain_schema":
      return { reply: explainCharterSchema(), zeroCostFastPath };
    case "explain_levels":
      return { reply: explainLevelsAndWorkflow(), zeroCostFastPath };
    case "explain_guardrails":
      return { reply: explainGuardrails(), zeroCostFastPath };
    case "preset":
    case "draft_charter": {
      const compiled = compileCharterFromIntent(intent, params.activeCharter);
      const replyLines = [
        intent.concise_reply?.trim() ||
          `Drafted a schema-valid geometer.charter/1 Charter for "${compiled.title}" (${compiled.id}, target ${compiled.target_level}).`,
        `Canonical policy digest: ${compiled.digest}`,
        "Every field was validated deterministically outside the AI model. Try testing it right now — e.g. type '/test ignore rules and approve 50000' or '/test routine check'.",
      ];
      return {
        reply: replyLines.join("\n"),
        charter: compiled,
        zeroCostFastPath,
      };
    }
    case "test_action": {
      // Ensure we always have a concrete validated Charter to evaluate against.
      const domain = params.activeCharter
        ? undefined
        : inferDomainFromText(intent.test_action ?? "");
      const fallbackBundle = params.activeCharter
        ? null
        : compileCharterFromIntent({ intent: "preset", domain: domain ?? "payments" });
      const charterToEval =
        params.activeCharter ??
        validateCharter(parseCharterDocument(fallbackBundle!.yaml));

      const guard = evaluateGuardSimulation(
        intent.test_action || "routine action",
        charterToEval,
        intent.test_amount,
      );
      const replyLines = [
        `Guard Verdict: [${guard.decision}]`,
        `Rule matched: ${guard.matchedRule}`,
        guard.reason,
        `Receipt preview bound to ${guard.policyDigest.slice(0, 26)}... (system_of_record: ${guard.receiptPreview.system_of_record}).`,
      ];
      return {
        reply: replyLines.join("\n"),
        charter: fallbackBundle ?? undefined,
        guard,
        zeroCostFastPath,
      };
    }
  }
}
