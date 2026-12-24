/**
 * Plain-English explanations for Geometer Charters (`geometer.charter/1`),
 * how Geometer works (Define -> Explore -> Guard -> Verify), and the 4 live
 * sandbox guardrails.
 *
 * Written in clear, approachable prose for business leaders and engineers alike —
 * technical YAML/digests live in the right-hand inspector, never dumped as raw
 * code into the conversation stream.
 *
 * Strictly follows Geometer honesty wording (zero banned words).
 */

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
    rule: "Runs on its own Worker separate from mcp.geometer.dev, with strict Origin checks, a 16 KiB body cap, and zero prompt storage.",
    liveCheck: "Enforced on every request (Cache-Control: no-store, metadata-only logs).",
  },
  {
    id: 2,
    name: "Cloudflare Turnstile + Per-IP & Session Caps",
    rule: "Uses Cloudflare Turnstile verification, enforces 10 req/min/IP at the edge, caps prompts at 500 characters, and signs a 5-turn session limit.",
    liveCheck: "Turnstile siteverify + per-IP rate limiter + signed turn counter.",
  },
  {
    id: 3,
    name: "Quick Examples & Guides Run at $0",
    rule: "Preset buttons, Charter guides, and rule checks execute directly in code without spending model tokens.",
    liveCheck: "Instant deterministic response (0 neurons, $0.00).",
  },
  {
    id: 4,
    name: "Free-First AI Cascade + Smooth Fallback",
    rule: "Uses Cloudflare's free daily AI allowance first, fails over to low-cost DeepInfra if needed, and falls back smoothly to built-in rules if capped.",
    liveCheck: "Cloudflare Workers AI (free) -> DeepInfra -> built-in fallback.",
  },
]);

/** Warm, plain-English overview of what a Geometer Charter is and why it matters. */
export function explainCharterOverview(): string {
  return [
    "A Geometer Charter is a plain-text rulebook for your AI — kept outside the AI model itself.",
    "It puts four decisions in one place: who is accountable for the workflow, what the AI may handle on its own, when it must pause for a person, and what is strictly off-limits.",
    "Because those rules live outside your prompts, you can test candidates before launch, enforce hard limits at runtime, and switch AI models later without rewriting your controls.",
    "Try describing a workflow in your own words — like \"Approve customer refunds up to $100, pause larger ones for a manager, and never refund twice\" — to see one built live on the right.",
  ].join("\n\n");
}

/** Plain-English guide to the structure of `geometer.charter/1` (no raw code wall). */
export function explainCharterSchema(): string {
  return [
    "A Geometer Charter (geometer.charter/1) organizes your rules into five clear parts that both business owners and engineers can review:",
    "• Accountable owner — names the person or team who approves rule changes and handles escalations.",
    "• Governed action & source of truth — names the real-world action the AI takes and the ledger or database that confirms what actually happened.",
    "• Clear boundaries — splits actions into what is allowed automatically, what pauses for human approval, what is forbidden, and how to handle timeouts (blind retries are disallowed).",
    "• Pre-launch tests & honest exclusions — lists the failure cases to test before launch and explicitly states what sits outside this guard's coverage.",
    "• Target assurance level (G1–G4) — sets how much verifiable evidence you want, from a written Charter (G1) up to offline-verified, reconciled receipts (G4).",
    "You can inspect the live checked Charter file on the right, or read the full guide at https://docs.geometer.dev/standard/charter/.",
  ].join("\n\n");
}

/** Plain-English explanation of Geometer's 4 stages and G1–G4 levels. */
export function explainLevelsAndWorkflow(): string {
  return [
    "Geometer helps you move an AI workflow into production in four stages, each adding stronger evidence:",
    "• G1 · Declared — You define a Charter naming the owner, limits, escalation rules, and exclusions.",
    "• G2 · Crash-tested — You test candidate agents against real failures like lost replies, duplicates, and restarts on sample data.",
    "• G3 · Guarded — External rules check every proposed action before it runs, allowing routine work, pausing exceptions for a person, and blocking forbidden moves.",
    "• G4 · Reconciled — Signed decision records can be checked offline and matched against your actual payment, ticket, or incident ledger.",
    "Try clicking \"Try breaking a rule ($50k)\" above to see G3 Guard enforcement live.",
  ].join("\n\n");
}

/** Plain-English explanation of the 4 live cost & abuse guardrails. */
export function explainGuardrails(): string {
  return [
    "Four guardrails keep this public sandbox fast, private, and near-zero cost:",
    "1. Isolated & private — Runs separately from our main Charter connector and stores nothing you type.",
    "2. Fair-use limits — Uses Cloudflare Turnstile, per-IP rate limits, a 500-character prompt cap, and a signed 5-turn live AI cap per session.",
    "3. Zero-cost shortcuts — Quick example buttons, Charter guides, and rule tests run directly in code without spending model tokens.",
    "4. Free-first AI cascade — Uses Cloudflare's free daily AI neurons first, fails over to low-cost DeepInfra if needed, and falls back smoothly to built-in rules if any cap trips.",
    "Want unlimited private Charter drafting inside your own Claude or ChatGPT? Connect https://mcp.geometer.dev/mcp with zero install.",
  ].join("\n\n");
}

/** Friendly guide to what visitors can try in the sandbox. */
export function explainHelp(): string {
  return [
    "Here is what you can try in this sandbox:",
    "• Describe any workflow in plain English (for example: \"Let AI triage support tickets, issue refunds up to $75, pause larger refunds for a manager, and never close VIP complaints\" or \"Draft: Software Factory\").",
    "• Test an action against your active rules (for example: \"Test refunding $250\", \"/test deploy staging\", \"/test run prod migration\", or \"/test force push main\").",
    "• Ask any question — such as \"What is a Charter?\", \"How does the Charter schema work?\", \"What do G1–G4 mean?\", or \"How do the 4 guardrails work?\".",
  ].join("\n\n");
}
