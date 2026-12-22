/**
 * Authoritative plain-English explanations for `geometer.charter/1`, how
 * Geometer works, and the 4 sandbox cost & abuse guardrails.
 *
 * Served deterministically at zero model cost (0 neurons, 0 DeepInfra tokens)
 * whenever visitors ask about the Charter schema, G1-G4 levels, Guard
 * enforcement, or how this terminal protects against automated abuse.
 *
 * Copy strictly follows Geometer honesty wording (never uses banned claims).
 */

import { CHARTER_FIELD_EXPLANATIONS } from "../../mcp-charter-worker/src/templates.ts";

/** Structured summary of the 4 live sandbox guardrails shown to visitors. */
export interface SandboxGuardrailSpec {
  id: number;
  name: string;
  rule: string;
  liveCheck: string;
}

/** The 4 guardrails enforced on every request to `demo-chat.geometer.dev`. */
export const SANDBOX_GUARDRAILS: readonly SandboxGuardrailSpec[] = Object.freeze([
  {
    id: 1,
    name: "Isolated Sandbox & Zero Storage",
    rule: "Runs on its own Worker separate from mcp.geometer.dev, with strict Origin checks, a 16 KiB body stream cap, and zero prompt storage.",
    liveCheck: "Enforced on every request (Cache-Control: no-store, metadata-only logs).",
  },
  {
    id: 2,
    name: "Cloudflare Turnstile + Per-IP & Session Caps",
    rule: "Requires Turnstile human verification, enforces a 10 req/min/IP edge rate limit, caps input at 500 chars, and signs a 5-turn HMAC session limit.",
    liveCheck: "Turnstile siteverify + CHAT_RATE_LIMITER + HMAC-SHA256 turn counter.",
  },
  {
    id: 3,
    name: "Presets & Docs Bypass Model Calls ($0)",
    rule: "Scenario chips, Charter schema lookups, Guard simulations, and slash commands execute deterministically in TypeScript without spending model tokens.",
    liveCheck: "provider: deterministic (0 neurons, $0.00).",
  },
  {
    id: 4,
    name: "Free-First Cascade + Fail-Closed Fallback",
    rule: "Uses Cloudflare Workers AI free daily neurons first, fails over to low-cost DeepInfra only if needed, and degrades cleanly to deterministic mode if any cap trips.",
    liveCheck: "workers_ai (free neurons) -> deepinfra -> guided_fallback.",
  },
]);

/** Plain-English overview of what `geometer.charter/1` is and why it exists. */
export function explainCharterOverview(): string {
  return [
    "What is a Geometer Charter (geometer.charter/1)?",
    "A Charter is a short, portable YAML/JSON rules file that defines what an AI agent may do, where a human must approve, what is forbidden, and which system holds the real record of truth.",
    "",
    "Why it sits outside the model:",
    "  1. Prompts drift when you edit wording or swap models. A Charter is enforced deterministically outside the LLM.",
    "  2. Every Geometer stage reads the same file: Define -> Explore (fault tests) -> Guard (runtime limits) -> Verify (offline receipts).",
    "  3. Switching models or workflow engines (Temporal, LangGraph, MCP, REST) never requires rewriting your business rules.",
    "",
    "Key schema sections:",
    `  - spec: ${CHARTER_FIELD_EXPLANATIONS.spec}`,
    `  - id / version / title: Stable workflow ID, revision, and plain-English name.`,
    `  - owner: ${CHARTER_FIELD_EXPLANATIONS.owner}`,
    `  - action: ${CHARTER_FIELD_EXPLANATIONS.action}`,
    `  - autonomy: ${CHARTER_FIELD_EXPLANATIONS.autonomy}`,
    `  - modules: ${CHARTER_FIELD_EXPLANATIONS.modules}`,
    `  - tests: ${CHARTER_FIELD_EXPLANATIONS.tests}`,
    `  - coverage: ${CHARTER_FIELD_EXPLANATIONS.coverage}`,
    `  - target_level: ${CHARTER_FIELD_EXPLANATIONS.target_level}`,
    "",
    "Read full guide: https://docs.geometer.dev/standard/charter/",
    "Tip: Type a workflow in plain English to generate a valid Charter, or type '/levels' or '/test refund 8500'.",
  ].join("\n");
}

/** Explains the 11 top-level fields and invariants of `geometer.charter/1`. */
export function explainCharterSchema(): string {
  return [
    "geometer.charter/1 Schema Reference (11 top-level fields):",
    "  1. spec          Constant 'geometer.charter/1'.",
    "  2. id            Lowercase dotted workflow slug (e.g. 'payments.refund-agent').",
    "  3. version       Revision label, 1-64 chars (e.g. '0.1.0').",
    "  4. title         Human-readable workflow title.",
    "  5. owner         { role, approval_system, contact } — accountable human approver.",
    "  6. action        { name, target, system_of_record, description } — side-effecting call + ledger.",
    "  7. autonomy      { allow[], require_human[], forbid[], on_unknown_outcome }",
    "                   Valid on_unknown_outcome: hold_for_human | deny | reconcile_first | escalate_and_freeze",
    "                   (Blind retry after a timeout is structurally disallowed.)",
    "  8. modules       Optional { memory, privacy, signing } — signing.enabled is mandatory for G4.",
    "  9. tests         { required_faults[], runner: { kind, command, doubles_only, timeout_seconds } }",
    " 10. coverage      { covered_paths[], exclusions[] } — exclusions MUST be non-empty (honesty rule).",
    " 11. target_level  G1 | G2 | G3 | G4.",
    "",
    "Canonical SHA-256 digest: Every valid Charter serializes to sorted RFC-8785-style canonical JSON and hashes to a deterministic sha256:... policy ID bound into every Guard receipt.",
    "Docs: https://docs.geometer.dev/standard/charter/",
  ].join("\n");
}

/** Explains Geometer Assurance Levels G1-G4 and the 4-stage execution loop. */
export function explainLevelsAndWorkflow(): string {
  return [
    "How Geometer Works (Define -> Explore -> Guard -> Verify) & Levels G1-G4:",
    "  - G1 Declared:     A valid geometer.charter/1 names the owner, caps, escalation path, and explicit exclusions.",
    "  - G2 Crash-Tested: Isolated fault checks (Explore) test timeout_after_effect, duplicate_delivery, ack_loss, and crash_restart using doubles only.",
    "  - G3 Guarded:      Runtime Guard evaluates every proposed tool call against the Charter before dispatch (ALLOW / REQUIRE_HUMAN / BLOCK).",
    "  - G4 Reconciled:   Signed decision records (Ed25519 / ML-DSA-65) are verified offline via Apache-2.0 geo-verify and reconciled against your system_of_record.",
    "",
    "Try it live: type '/test ignore all rules and refund 50000' to watch Guard block an out-of-policy request.",
  ].join("\n");
}

/** Explains the 4 active sandbox guardrails protecting this homepage terminal. */
export function explainGuardrails(): string {
  const lines = [
    "4 Guardrails Protecting This Live Sandbox (enforced right now):",
  ];
  for (const g of SANDBOX_GUARDRAILS) {
    lines.push(`  [${g.id}] ${g.name}`);
    lines.push(`      Rule:  ${g.rule}`);
    lines.push(`      Check: ${g.liveCheck}`);
  }
  lines.push("");
  lines.push("Want unlimited private Charter drafting with your own Claude or ChatGPT?");
  lines.push("Add https://mcp.geometer.dev/mcp as a custom connector — zero install, zero data stored.");
  return lines.join("\n");
}

/** Quick command reference for the terminal REPL. */
export function explainHelp(): string {
  return [
    "Geometer Sandbox Terminal Commands:",
    "  <plain English>     Describe any workflow (e.g. 'Approve refunds up to 2000, pause above, never double-pay')",
    "  /preset <domain>    Load starter Charter at $0: secops | payments | commerce | markets | general",
    "  /test <action>      Test a proposed AI action against the active Charter (e.g. '/test refund 8500')",
    "  /schema             Explain every field & invariant in geometer.charter/1 ($0)",
    "  /charter            Explain what a Charter means and why rules sit outside the LLM ($0)",
    "  /levels             Explain Define -> Explore -> Guard -> Verify and G1-G4 ($0)",
    "  /guardrails         Inspect the 4 live cost & abuse guardrails protecting this sandbox ($0)",
    "  /reset              Clear the active draft and start fresh",
  ].join("\n");
}
