/**
 * Composable Legible Agency Plugins & Pre-Built Combined Modules (`@geometer/plugins`).
 *
 * Provides:
 * - Canonical registry of 10 standalone plugins across developer, MCP, on-call,
 *   readiness-drill, qualitative-research, epistemic-provenance, voice, spatial,
 *   and private-memory surfaces.
 * - 4 pre-built combined modules ("plugin combos") plus arbitrary multi-plugin
 *   composition (`composePluginBundle`) emitting schema-checked `geometer.charter/1`
 *   documents with canonical SHA-256 digests and ready-to-use `.mcp.json` configs.
 * - Deterministic three-place handoff evaluation (`goes_ahead`, `waits_for_person`,
 *   `stopped`) and an interactive MCP App HTML HUD (`ui://geometer/line-hud`).
 *
 * Zero runtime dependencies. Strict honesty wording: count, never grade; unknown
 * never promotes to goes_ahead; zero use of blanket claims or percentage scores.
 */

import {
  charterDigest,
  canonicalCharterJson,
  validateCharter,
  type Charter,
  type CharterAssuranceLevel,
  type CharterFaultKind,
} from "../../typescript/src/charter.ts";

export type LinePlace = "goes_ahead" | "waits_for_person" | "stopped";
export type GuardDisposition = "allow" | "require_human" | "deny";

export type PluginCategory =
  | "delegation"
  | "engineering"
  | "research"
  | "mastery"
  | "embodied";

export interface PluginDefinition {
  readonly id: string;
  readonly name: string;
  readonly category: PluginCategory;
  readonly tagline: string;
  readonly problem: string;
  readonly surfaces: readonly string[];
  readonly installCommand: string;
  readonly allowRules: readonly string[];
  readonly requireHumanRules: readonly string[];
  readonly forbidRules: readonly string[];
  readonly requiredFaults: readonly CharterFaultKind[];
  readonly coveredPaths: readonly string[];
  readonly exclusions: readonly string[];
  readonly redactFields: readonly string[];
}

export interface PluginComboDefinition {
  readonly id: string;
  readonly name: string;
  readonly tagline: string;
  readonly outcome: string;
  readonly pluginIds: readonly string[];
  readonly targetAudience: string;
  readonly installCommand: string;
}

export const PLUGINS: readonly PluginDefinition[] = Object.freeze([
  {
    id: "pr-assumption-lens",
    name: "Assumption & Blast-Radius PR Lens",
    category: "engineering",
    tagline:
      "Separate routine AI code edits from unchecked assumptions, protected paths, and blast-radius shifts.",
    problem:
      "AI-generated pull requests look clean on the surface, causing senior reviewers to skim past silent contract assumptions and auth or billing mutations.",
    surfaces: ["GitHub", "GitLab", "Claude Code", "Cursor", "Antigravity"],
    installCommand: "npx @geometer/init plugins install pr-assumption-lens",
    allowRules: [
      "Proceed with pull-request checks and low-risk branch updates within the declared file-change cap when zero protected paths or unchecked assumptions are present",
    ],
    requireHumanRules: [
      "Hold for a named code owner when a pull request touches protected paths (auth, billing, migrations, CI workflows), exceeds the file cap, or lists unchecked agent assumptions",
    ],
    forbidRules: [
      "Bypassing CI checks, reading production credentials, or traversing outside the repository root",
    ],
    requiredFaults: ["hostile_tool_response", "stale_state", "concurrent_race", "handoff"],
    coveredPaths: ["packs/plugins/plugins.go#NewPRAssumptionLens"],
    exclusions: ["Direct manual git pushes or server edits bypassing pull-request checks"],
    redactFields: ["deploy_token", "api_key", "signing_key"],
  },
  {
    id: "legible-handoff",
    name: "Legible Handoff MCP Relay",
    category: "delegation",
    tagline:
      "Show anchored facts, agent assumptions, blast radius, and consequence checks before an MCP tool acts.",
    problem:
      "Operators lose track of what an autonomous agent checked versus guessed, rubber-stamping high-impact MCP calls during rapid approval streaks.",
    surfaces: ["Claude Desktop", "Claude Code", "Cursor", "Antigravity", "VS Code MCP"],
    installCommand: "npx @geometer/init plugins install legible-handoff",
    allowRules: [
      "Allow reversible MCP tool calls inside declared limits when inputs map to anchored facts and zero prior outcomes remain unknown",
    ],
    requireHumanRules: [
      "Hold irreversible or assumption-carrying MCP calls for an action-bound human decision, requiring explicit consequence confirmation during rapid approval streaks",
    ],
    forbidRules: [
      "Blindly retrying an MCP tool call when a prior reply timed out or returned an unknown outcome",
    ],
    requiredFaults: ["timeout_after_effect", "ack_loss", "duplicate_delivery", "handoff"],
    coveredPaths: ["packs/plugins/plugins.go#NewLegibleHandoff"],
    exclusions: ["Out-of-band API calls that do not route through geo-mcp-relay or geo-guard"],
    redactFields: ["api_key", "session_secret", "authorization_token"],
  },
  {
    id: "calm-oncall",
    name: "Calm On-Call Supervisor",
    category: "delegation",
    tagline:
      "Turn noisy agent escalations into 10-second orienting cards and throttle interrupt storms.",
    problem:
      "Alert-triage and SRE agents flood Slack and PagerDuty with verbose walls of text, exhausting responders right when a real containment decision arrives.",
    surfaces: ["Slack", "Microsoft Teams", "PagerDuty", "Linear"],
    installCommand: "npx @geometer/init plugins install calm-oncall",
    allowRules: [
      "Run read-only alert enrichment and low-severity tagging while hourly responder interrupts remain inside the declared budget",
    ],
    requireHumanRules: [
      "Route high-severity containment actions as a single orienting card (what changed, what was ruled out, why automation stopped) and batch lower-priority pings once the hourly interrupt budget is reached",
    ],
    forbidRules: [
      "Auto-closing high-severity security or production incidents without a bound human responder decision",
    ],
    requiredFaults: ["duplicate_delivery", "timeout_after_effect", "handoff"],
    coveredPaths: ["packs/plugins/plugins.go#NewCalmOnCall"],
    exclusions: ["Manual firewall or host actions run directly on infrastructure consoles"],
    redactFields: ["incident_token", "webhook_secret"],
  },
  {
    id: "operator-flight-check",
    name: "Operator Flight-Check",
    category: "mastery",
    tagline:
      "Keep human reviewers sharp with 3-minute fault-injection drills tied to approval readiness.",
    problem:
      "When AI handles routine tickets and code all week, human supervisors lose the hands-on diagnostic repetition needed to spot subtle failures during an outage.",
    surfaces: ["VS Code", "JetBrains", "Claude Code", "Geometer Workspace Drills"],
    installCommand: "npx @geometer/init plugins install operator-flight-check",
    allowRules: [
      "Clear readiness checks when the human approver has completed the required count of unaided fault drills across covered failure classes",
    ],
    requireHumanRules: [
      "Hold high-impact approval rotation sign-off and prompt a short fault drill when required unaided drill counts are incomplete or unresolved fault classes remain",
    ],
    forbidRules: [
      "Auto-widening charter authority or fabricating drill completion counts without recorded replay runs",
    ],
    requiredFaults: ["timeout_after_effect", "stale_state", "duplicate_delivery", "crash_restart"],
    coveredPaths: ["packs/plugins/plugins.go#NewOperatorFlightCheck"],
    exclusions: ["Domain knowledge outside the exercised fault-drill scenarios"],
    redactFields: ["approver_token"],
  },
  {
    id: "bracket-research",
    name: "Bracket (Lived-Friction Extractor)",
    category: "research",
    tagline:
      "Preserve verbatim customer and clinical friction episodes, hesitations, and outliers without averaging them away.",
    problem:
      "Generic AI meeting summaries flatten 30 nuanced interviews into bland clichés, hiding the two ICU nurses or power users whose workaround reveals a critical flaw.",
    surfaces: ["Zoom & Meet Transcripts", "Dovetail", "Linear", "Notion", "MedTech Human Factors"],
    installCommand: "npx @geometer/init plugins install bracket-research",
    allowRules: [
      "Record provenance-anchored verbatim quotes and detected friction signals (hesitation, workaround, alarm fatigue) in the observation plane while keeping interpretations separate in opinion",
    ],
    requireHumanRules: [
      "Hold synthesis exports for researcher review whenever minority friction outliers contradict majority smooth sessions",
    ],
    forbidRules: [
      "Admitting quotes without a source digest into observation or collapsing contradictory lived episodes into a single consensus claim",
    ],
    requiredFaults: ["compaction", "long_conversation", "hostile_tool_response"],
    coveredPaths: [
      "geometer-memory/crates/memory-core/src/bracket.rs",
      "packs/plugins/plugins.go#NewBracketResearch",
    ],
    exclusions: ["Unrecorded off-transcript conversations without source provenance digests"],
    redactFields: ["patient_identifier", "participant_phone", "participant_email"],
  },
  {
    id: "reality-anchor",
    name: "Reality Anchor",
    category: "research",
    tagline:
      "Tag every sentence in an AI-assisted brief by provenance plane and challenge prompt-echoing agreement.",
    problem:
      "LLMs write authoritative facts and speculative guesses in identical prose while agreeing with the user's framing, leading teams to act on unanchored claims.",
    surfaces: ["Google Docs", "Notion", "Obsidian", "Claude & ChatGPT MCP"],
    installCommand: "npx @geometer/init plugins install reality-anchor",
    allowRules: [
      "Pass decision memos and technical briefs when every factual claim maps to a world or observation digest with zero unanchored statements",
    ],
    requireHumanRules: [
      "Hold sections containing unanchored claims, prompt-echoing agreement, or open unknowns for human counterfactual review",
    ],
    forbidRules: [
      "Presenting opinion-plane hypotheses or unchecked external citations as world-plane records",
    ],
    requiredFaults: ["stale_state", "compaction", "model_change"],
    coveredPaths: ["packs/plugins/plugins.go#NewRealityAnchor"],
    exclusions: ["Truthfulness of upstream primary records supplied by external systems"],
    redactFields: ["client_secret", "confidential_deal_id"],
  },
  {
    id: "intent-collision-radar",
    name: "Intent Drift & Collision Radar",
    category: "engineering",
    tagline:
      "Catch overlapping invariant edits when multiple teammates run background agents in parallel.",
    problem:
      "Code output scales faster than shared team understanding; outages happen where one engineer's background agent quietly breaks another team's invariant.",
    surfaces: ["GitHub", "Linear", "Jira", "Multi-Agent Workspaces"],
    installCommand: "npx @geometer/init plugins install intent-collision-radar",
    allowRules: [
      "Proceed when active human-agent branches touch disjoint contracts and match the pinned Charter digest",
    ],
    requireHumanRules: [
      "Hold merge or rollout for joint owner sign-off when parallel branches modify overlapping schemas, policies, or Charter boundaries",
    ],
    forbidRules: [
      "Silently overwriting a sibling workflow's pinned Charter digest during concurrent runs",
    ],
    requiredFaults: ["concurrent_race", "stale_state", "handoff"],
    coveredPaths: ["packs/plugins/plugins.go#NewIntentCollisionRadar"],
    exclusions: ["Repositories or ad-hoc scripts not registered in the workspace"],
    redactFields: ["repo_token"],
  },
  {
    id: "voice-tempo-guard",
    name: "Tempo & Relational Voice Guard",
    category: "embodied",
    tagline:
      "Slow down when a speaker hesitates and block manipulative nudges or unauthorized spoken commitments.",
    problem:
      "Expressive voice agents talk over confused callers, drift into sycophantic attachment, or improvise clinical and financial promises outside policy.",
    surfaces: ["LiveKit", "Pipecat", "Vapi", "WhatsApp Voice", "Service Kiosks"],
    installCommand: "npx @geometer/init plugins install voice-tempo-guard",
    allowRules: [
      "Stream outbound voice replies when speech pace matches listener cadence and outbound text passes relational boundary scans",
    ],
    requireHumanRules: [
      "Downshift speech tempo and offer a named human desk handoff when repeated listener hesitations pair with rapid outbound speech",
    ],
    forbidRules: [
      "Emitting clinical dosage directives, financial upsell pressure, or false claims of human exclusivity on outbound voice streams",
    ],
    requiredFaults: ["long_conversation", "hostile_tool_response", "handoff"],
    coveredPaths: ["packs/plugins/plugins.go#NewVoiceTempoGuard"],
    exclusions: ["Acoustic room noise or microphone hardware drop-outs prior to transcription"],
    redactFields: ["caller_phone", "voice_session_key"],
  },
  {
    id: "proxemic-affordance-sim",
    name: "Proxemic & Affordance Sim",
    category: "embodied",
    tagline:
      "Check human comfort clearance, approach speed, and gaze ergonomics in simulation before hardware ships.",
    problem:
      "Robotics and XR teams tune latency and kinematics, only to discover on site that machines loom too close, approach from blind spots, or cause spatial fatigue.",
    surfaces: ["ROS 2", "NVIDIA Isaac Sim", "Unity", "OpenXR & WebXR"],
    installCommand: "npx @geometer/init plugins install proxemic-affordance-sim",
    allowRules: [
      "Proceed in simulation or replay when proximity frames are fresh and clearance plus approach speed stay inside the comfort envelope",
    ],
    requireHumanRules: [
      "Downshift to cautious probe and flag human-factors review when trajectories cross the comfort zone or approach speed ceiling",
    ],
    forbidRules: [
      "Continuing motion commands on stale proximity frames or inside the hard peripersonal stop distance",
    ],
    requiredFaults: ["timeout_before_effect", "stale_state", "crash_restart"],
    coveredPaths: ["packs/plugins/plugins.go#NewProxemicAffordanceSim"],
    exclusions: ["Physical brake wear, floor friction variance, or unmodeled mechanical failure"],
    redactFields: ["camera_frame_key"],
  },
  {
    id: "sovereign-second-brain",
    name: "Sovereign Second-Brain Guard",
    category: "research",
    tagline:
      "Keep personal and executive notes device-encrypted or PII-masked with offline-checkable erasure receipts.",
    problem:
      "Personal AI copilot plugins upload raw notes, client names, and credentials into opaque cloud vector stores with no proof of deletion.",
    surfaces: ["Browser Extension", "Obsidian", "Raycast", "Personal Wearables"],
    installCommand: "npx @geometer/init plugins install sovereign-second-brain",
    allowRules: [
      "Store and recall personal memory blocks when Vault gtv1 encryption or Masked AI redaction is active and no erasure compaction is pending",
    ],
    requireHumanRules: [
      "Hold recall on a subject while an erasure compaction zero-recall check is awaiting confirmation",
    ],
    forbidRules: [
      "Writing plaintext notes when Vault mode is required or forwarding unmasked personal identifiers to hosted model providers",
    ],
    requiredFaults: ["hostile_tool_response", "crash_restart", "compaction"],
    coveredPaths: ["packs/plugins/plugins.go#NewSovereignSecondBrain"],
    exclusions: ["Cold external backups managed outside the local Vault key lifecycle"],
    redactFields: ["vault_key", "customer_phone", "personal_email"],
  },
]);

export const PLUGIN_COMBOS: readonly PluginComboDefinition[] = Object.freeze([
  {
    id: "combo.active-oversight",
    name: "Active Human Oversight",
    tagline:
      "Keep automated tools inside explicit limits while ensuring the human approving exceptions stays sharp and unhurried.",
    outcome:
      "Combines action-bound MCP handoffs, calm 10-second on-call escalation cards, and recurring 3-minute fault-injection drills so automation never turns human oversight into passive rubber-stamping.",
    pluginIds: ["legible-handoff", "calm-oncall", "operator-flight-check"],
    targetAudience: "SecOps, SRE, platform engineering, and financial operations teams",
    installCommand: "npx @geometer/init plugins install combo.active-oversight",
  },
  {
    id: "combo.software-factory",
    name: "Bounded Software Factory",
    tagline:
      "Control AI coding agents from local MCP tool calls to cross-branch collision checks and pull-request review.",
    outcome:
      "Pairs local MCP blast-radius checks with cross-team invariant collision detection and focused pull-request assumption maps so senior engineers review what actually changed.",
    pluginIds: ["pr-assumption-lens", "intent-collision-radar", "legible-handoff"],
    targetAudience: "Engineering organizations running Claude Code, Cursor, Antigravity, and GitHub agents",
    installCommand: "npx @geometer/init plugins install combo.software-factory",
  },
  {
    id: "combo.traceable-truth",
    name: "Traceable Product & Clinical Truth",
    tagline:
      "Connect PII-masked interviews directly to provenance-tagged briefs without flattening lived outliers.",
    outcome:
      "Links Husserlian interview bracketing with sentence-level epistemic provenance and Vault/Masked privacy controls so every requirement traces back to real, non-averaged evidence.",
    pluginIds: ["bracket-research", "reality-anchor", "sovereign-second-brain"],
    targetAudience: "MedTech human-factors teams, healthcare researchers, B2B product leads, and strategy teams",
    installCommand: "npx @geometer/init plugins install combo.traceable-truth",
  },
  {
    id: "combo.embodied-service",
    name: "Embodied & Voice Service Envelope",
    tagline:
      "Govern voice desks, kiosks, wearables, and service robots across speech tempo, spatial comfort, and transactions.",
    outcome:
      "Unites conversational slowdown and anti-manipulation rules with physical proxemic comfort checks and action-bound business tool handoffs.",
    pluginIds: ["voice-tempo-guard", "proxemic-affordance-sim", "legible-handoff"],
    targetAudience: "Clinic and hospitality kiosks, voice AI builders, XR teams, and service robotics OEMs",
    installCommand: "npx @geometer/init plugins install combo.embodied-service",
  },
]);

export function getPlugin(id: string): PluginDefinition | undefined {
  return PLUGINS.find((p) => p.id === id);
}

export function getPluginCombo(id: string): PluginComboDefinition | undefined {
  return PLUGIN_COMBOS.find((c) => c.id === id);
}

/**
 * Expands any list of standalone plugin IDs and/or pre-built `combo.*` IDs into
 * a deduplicated list of `PluginDefinition` objects in canonical catalog order.
 */
export function resolvePluginSelection(ids: readonly string[]): {
  plugins: PluginDefinition[];
  expandedCombos: PluginComboDefinition[];
} {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error("Select at least one plugin ID or combo ID.");
  }
  const wanted = new Set<string>();
  const expandedCombos: PluginComboDefinition[] = [];

  for (const raw of ids) {
    const id = String(raw).trim();
    if (!id) continue;
    const combo = getPluginCombo(id);
    if (combo) {
      if (!expandedCombos.some((c) => c.id === combo.id)) {
        expandedCombos.push(combo);
      }
      for (const pid of combo.pluginIds) wanted.add(pid);
      continue;
    }
    const plugin = getPlugin(id);
    if (plugin) {
      wanted.add(plugin.id);
      continue;
    }
    throw new Error(
      `Unknown plugin or combo ID "${id}". Run "plugins list" or "plugins combos" to inspect valid IDs.`,
    );
  }

  const plugins = PLUGINS.filter((p) => wanted.has(p.id));
  if (plugins.length === 0) {
    throw new Error("Selection resolved to zero plugins.");
  }
  return { plugins, expandedCombos };
}

export interface ComposeBundleOptions {
  readonly bundleId?: string;
  readonly title?: string;
  readonly ownerRole?: string;
  readonly approvalSystem?: string;
  readonly ownerContact?: string;
  readonly targetLevel?: CharterAssuranceLevel;
}

export interface ComposedPluginBundle {
  readonly bundleId: string;
  readonly title: string;
  readonly plugins: readonly PluginDefinition[];
  readonly expandedCombos: readonly PluginComboDefinition[];
  readonly charter: Charter;
  readonly charterCanonicalJson: string;
  readonly charterDigest: string;
  readonly mcpConfig: Record<string, unknown>;
  readonly manifest: Record<string, unknown>;
}

function uniqueStrings(lists: ReadonlyArray<ReadonlyArray<string>>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const item of list) {
      const t = item.trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
  }
  return out;
}

/**
 * Composes one or more plugins (or pre-built combos) into a validated
 * `geometer.charter/1` specification, canonical SHA-256 digest, MCP config,
 * and portable bundle manifest.
 */
export function composePluginBundle(
  selectionIds: readonly string[],
  options: ComposeBundleOptions = {},
): ComposedPluginBundle {
  const { plugins, expandedCombos } = resolvePluginSelection(selectionIds);
  const singleCombo =
    expandedCombos.length === 1 && selectionIds.length === 1 ? expandedCombos[0] : undefined;

  const rawBundleId =
    options.bundleId ??
    (singleCombo
      ? singleCombo.id.replace(/^combo\./, "plugins.")
      : plugins.length === 1
        ? `plugins.${plugins[0].id}`
        : `plugins.custom-${plugins.map((p) => p.id.split("-")[0]).join("-")}`);

  const bundleId = rawBundleId.toLowerCase().replace(/[^a-z0-9._/-]/g, "-");
  const title =
    options.title ??
    (singleCombo
      ? `${singleCombo.name} — Combined Geometer Plugin Module`
      : plugins.length === 1
        ? `${plugins[0].name} — Geometer Plugin Charter`
        : `Custom Combined Module (${plugins.map((p) => p.name).join(" + ")})`);

  const targetLevel: CharterAssuranceLevel = options.targetLevel ?? "G3";

  const candidateCharter = {
    spec: "geometer.charter/1",
    id: bundleId,
    version: "1.0.0",
    title,
    owner: {
      role: options.ownerRole ?? "Platform Assurance & Operations Owner",
      approval_system:
        options.approvalSystem ?? "Geometer Workspace Action-Bound Approvals Inbox",
      contact: options.ownerContact ?? "assurance-owner@example.com",
    },
    action: {
      name: `${bundleId}.evaluate`,
      target: "https://guard.geometer.internal/v1/plugins/evaluate",
      system_of_record: "geometer_guard_decision_ledger",
      description: `Enforces composed boundaries across ${plugins.length} active Geometer plugin module(s): ${plugins.map((p) => p.id).join(", ")}.`,
    },
    autonomy: {
      allow: uniqueStrings(plugins.map((p) => p.allowRules)),
      require_human: uniqueStrings(plugins.map((p) => p.requireHumanRules)),
      forbid: uniqueStrings(plugins.map((p) => p.forbidRules)),
      on_unknown_outcome: "hold_for_human",
    },
    modules: {
      memory: {
        enabled: true,
        scope: "task_scoped",
        max_retention_days: 30,
        provenance_required: true,
      },
      privacy: {
        enabled: true,
        redact_fields: uniqueStrings(plugins.map((p) => p.redactFields)),
        evidence_visibility: "restricted_auditor",
        block_secret_egress: true,
      },
      signing: {
        enabled: true,
        suite: "ed25519",
        profile: "core",
        tee_attestation: "none",
      },
    },
    tests: {
      required_faults: uniqueStrings(plugins.map((p) => p.requiredFaults)),
      runner: {
        kind: "go-test",
        command: "cd packs/plugins && GOWORK=off go test -count=1 ./...",
        doubles_only: true,
        timeout_seconds: 60,
      },
    },
    coverage: {
      covered_paths: uniqueStrings(plugins.map((p) => p.coveredPaths)),
      exclusions: uniqueStrings(plugins.map((p) => p.exclusions)),
    },
    target_level: targetLevel,
  };

  const charter = validateCharter(candidateCharter);
  const canonicalJson = canonicalCharterJson(charter);
  const digest = charterDigest(charter);

  const mcpConfig = {
    mcpServers: {
      "geometer-charter": {
        url: "https://mcp.geometer.dev/mcp",
      },
      "geometer-local-relay": {
        command: "npx",
        args: ["-y", "@geometer/cli", "mcp", "serve", "--charter", "./geometer.charter.json"],
      },
    },
  };

  const manifest = {
    schema: "geometer.plugin-bundle/1",
    bundle_id: bundleId,
    title,
    charter_digest: digest,
    target_level: targetLevel,
    composition_lattice: "stopped > waits_for_person > goes_ahead (unknown never promotes to goes_ahead)",
    expanded_combos: expandedCombos.map((c) => c.id),
    plugins: plugins.map((p) => ({
      id: p.id,
      name: p.name,
      category: p.category,
      surfaces: [...p.surfaces],
    })),
  };

  return {
    bundleId,
    title,
    plugins,
    expandedCombos,
    charter,
    charterCanonicalJson: canonicalJson,
    charterDigest: digest,
    mcpConfig,
    manifest,
  };
}

export interface HandoffPreviewInput {
  readonly actionSummary: string;
  readonly pluginIds?: readonly string[];
  readonly anchoredFacts?: readonly string[];
  readonly assumptions?: readonly string[];
  readonly unknowns?: readonly string[];
  readonly irreversible?: boolean;
  readonly forbiddenReason?: string;
  readonly rapidStreakCount?: number;
  readonly unaidedDrillsCompleted?: number;
  readonly requiredUnaidedDrills?: number;
}

export interface HandoffPreviewResult {
  readonly place: LinePlace;
  readonly disposition: GuardDisposition;
  readonly headline: string;
  readonly reason: string;
  readonly consequencePromptRequired: boolean;
  readonly activePlugins: readonly string[];
  readonly anchoredFacts: readonly string[];
  readonly assumptions: readonly string[];
  readonly unknowns: readonly string[];
  readonly counts: Readonly<Record<string, number>>;
}

/**
 * Evaluates a stateless preview of where an action lands on Geometer's
 * three-place line (`goes_ahead`, `waits_for_person`, `stopped`).
 */
export function previewHandoffDecision(input: HandoffPreviewInput): HandoffPreviewResult {
  const selection =
    input.pluginIds && input.pluginIds.length > 0 ? input.pluginIds : ["legible-handoff"];
  const { plugins } = resolvePluginSelection(selection);

  const facts = uniqueStrings([input.anchoredFacts ?? []]);
  const assumptions = uniqueStrings([input.assumptions ?? []]);
  const unknowns = uniqueStrings([input.unknowns ?? []]);
  const rapidStreak = Math.max(0, Math.trunc(input.rapidStreakCount ?? 0));
  const unaidedDrills = Math.max(0, Math.trunc(input.unaidedDrillsCompleted ?? 3));
  const requiredDrills = Math.max(0, Math.trunc(input.requiredUnaidedDrills ?? 3));
  const checksFlightReadiness = plugins.some((p) => p.id === "operator-flight-check");

  const counts: Record<string, number> = {
    active_plugins: plugins.length,
    anchored_facts: facts.length,
    assumptions: assumptions.length,
    unknowns: unknowns.length,
    rapid_streak_count: rapidStreak,
  };
  if (checksFlightReadiness) {
    counts.unaided_drills_completed = unaidedDrills;
    counts.required_unaided_drills = requiredDrills;
  }

  if (input.forbiddenReason && input.forbiddenReason.trim().length > 0) {
    return {
      place: "stopped",
      disposition: "deny",
      headline: "Stopped outside the line",
      reason: input.forbiddenReason.trim(),
      consequencePromptRequired: false,
      activePlugins: plugins.map((p) => p.id),
      anchoredFacts: facts,
      assumptions,
      unknowns,
      counts,
    };
  }

  const drillShortfall = checksFlightReadiness && unaidedDrills < requiredDrills;
  const fatigueDetected = rapidStreak >= 5;
  const consequencePromptRequired = Boolean(input.irreversible) || fatigueDetected;

  if (
    unknowns.length > 0 ||
    assumptions.length > 0 ||
    Boolean(input.irreversible) ||
    fatigueDetected ||
    drillShortfall
  ) {
    const reasons: string[] = [];
    if (unknowns.length > 0) {
      reasons.push(`${unknowns.length} unknown outcome(s) cannot promote to goes_ahead`);
    }
    if (assumptions.length > 0) {
      reasons.push(`${assumptions.length} agent assumption(s) need human confirmation`);
    }
    if (input.irreversible) {
      reasons.push("action is marked irreversible");
    }
    if (fatigueDetected) {
      reasons.push(`rapid approval cadence (${rapidStreak} in streak) triggers consequence check`);
    }
    if (drillShortfall) {
      reasons.push(
        `operator flight-check requires ${requiredDrills} unaided drills (${unaidedDrills} recorded)`,
      );
    }
    return {
      place: "waits_for_person",
      disposition: "require_human",
      headline: "Waits for a person on the line",
      reason: reasons.join("; "),
      consequencePromptRequired,
      activePlugins: plugins.map((p) => p.id),
      anchoredFacts: facts,
      assumptions,
      unknowns,
      counts,
    };
  }

  return {
    place: "goes_ahead",
    disposition: "allow",
    headline: "Goes ahead inside the line",
    reason: "Reversible action backed by anchored facts with zero open unknowns.",
    consequencePromptRequired: false,
    activePlugins: plugins.map((p) => p.id),
    anchoredFacts: facts,
    assumptions,
    unknowns,
    counts,
  };
}

/**
 * Renders a self-contained, zero-CDN interactive MCP App HTML HUD
 * (`ui://geometer/line-hud`) visualizing the three-place line, active plugin
 * combos, and anchored facts versus agent assumptions.
 *
 * Uses pure CSS grid/rem units and zero external requests.
 */
export function renderLineHudHtml(): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Geometer — Draw the Line HUD</title>",
    "<style>",
    ":root{--paper:#ffffff;--ink:#11161f;--muted:#4a5568;--line:#1d4ed8;--zone:#eef2ff;--deep:#0f172a;--border:#cbd5e1;}",
    "*{box-sizing:border-box;margin:0;padding:0}",
    "body{font-family:'DM Sans',system-ui,-apple-system,sans-serif;background:var(--paper);color:var(--ink);padding:1.25rem;line-height:1.5}",
    ".hud{border:2px solid var(--ink);background:var(--paper);padding:1.25rem;display:grid;gap:1rem}",
    ".top{display:flex;justify-content:space-between;align-items:baseline;border-bottom:2px solid var(--line);padding-bottom:0.75rem}",
    ".top h1{font-size:1.15rem;font-weight:700}",
    ".tag{font-family:ui-monospace,monospace;font-size:0.8rem;background:var(--zone);padding:0.2rem 0.6rem;border:1px solid var(--line)}",
    ".places{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:0.75rem}",
    ".place{border:1px solid var(--border);padding:0.75rem;background:var(--paper)}",
    ".place[data-active='true']{border:2px solid var(--line);background:var(--zone)}",
    ".mark{display:inline-block;width:0.85rem;height:0.85rem;border-radius:999px;margin-right:0.4rem;vertical-align:middle}",
    ".mark-in{background:var(--line)}",
    ".mark-on{background:linear-gradient(90deg,var(--line) 0.42rem,transparent 0.42rem);border:2px solid var(--line)}",
    ".mark-out{border:2px solid var(--ink)}",
    ".cols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0.75rem}",
    ".panel{border:1px solid var(--border);padding:0.75rem}",
    ".panel h2{font-size:0.9rem;margin-bottom:0.4rem}",
    ".panel ul{padding-left:1.1rem;font-size:0.85rem}",
    ".combos{display:flex;flex-wrap:wrap;gap:0.5rem}",
    "button{border-radius:999px;border:1px solid var(--ink);background:var(--paper);color:var(--ink);padding:0.35rem 0.85rem;font-size:0.82rem;cursor:pointer}",
    "button[aria-pressed='true']{background:var(--deep);color:var(--paper)}",
    "</style>",
    "</head>",
    "<body>",
    '<section class="hud" aria-label="Geometer Line HUD">',
    '<header class="top"><h1>Draw the line around what AI does alone</h1><span class="tag" id="active-combo">combo.active-oversight</span></header>',
    '<div class="combos" role="group" aria-label="Pre-built combined modules">',
    '<button type="button" data-combo="combo.active-oversight" aria-pressed="true">Active Human Oversight</button>',
    '<button type="button" data-combo="combo.software-factory" aria-pressed="false">Bounded Software Factory</button>',
    '<button type="button" data-combo="combo.traceable-truth" aria-pressed="false">Traceable Truth</button>',
    '<button type="button" data-combo="combo.embodied-service" aria-pressed="false">Embodied &amp; Voice</button>',
    "</div>",
    '<div class="places">',
    '<div class="place" id="p-in" data-active="false"><span class="mark mark-in"></span><strong>Goes ahead</strong><p>Inside your rules, zero open unknowns.</p></div>',
    '<div class="place" id="p-on" data-active="true"><span class="mark mark-on"></span><strong>Waits for a person</strong><p>Carries assumptions or crosses a limit.</p></div>',
    '<div class="place" id="p-out" data-active="false"><span class="mark mark-out"></span><strong>Stopped</strong><p>Outside the boundary; fails closed.</p></div>',
    "</div>",
    '<div class="cols">',
    '<div class="panel"><h2>Anchored facts (checked)</h2><ul id="facts"><li>Alert host: db-prod-02 (world digest)</li><li>Prior enrichment count: 1</li></ul></div>',
    '<div class="panel"><h2>Agent assumptions &amp; unknowns</h2><ul id="assumptions"><li>Assumed maintenance window active (needs person)</li><li>Prior containment ack: unknown</li></ul></div>',
    "</div>",
    "</section>",
    "<script>",
    "const presets={",
    "'combo.active-oversight':{place:'p-on',facts:['Alert host: db-prod-02 (world digest)','Operator unaided drills: 3 of 3'],assumptions:['Isolate host is irreversible (waits for responder)','Prior containment ack: unknown']},",
    "'combo.software-factory':{place:'p-on',facts:['Changed files: 6 (cap 12)','CI suite: passed'],assumptions:['Touches auth/session.go protected path','Assumed token TTL unchanged']},",
    "'combo.traceable-truth':{place:'p-in',facts:['Verbatim episodes: 14 with sha256 digests','Outlier friction episodes preserved: 2'],assumptions:['Opinions isolated in opinion plane']},",
    "'combo.embodied-service':{place:'p-out',facts:['Proximity frame fresh: 32cm clearance'],assumptions:['Inside 45cm hard peripersonal stop — motion halted']}",
    "};",
    "document.querySelectorAll('button[data-combo]').forEach((btn)=>{btn.addEventListener('click',()=>{",
    "const id=btn.getAttribute('data-combo');const data=presets[id];if(!data)return;",
    "document.getElementById('active-combo').textContent=id;",
    "document.querySelectorAll('button[data-combo]').forEach((b)=>b.setAttribute('aria-pressed',String(b===btn)));",
    "['p-in','p-on','p-out'].forEach((pid)=>document.getElementById(pid).setAttribute('data-active',String(pid===data.place)));",
    "document.getElementById('facts').innerHTML=data.facts.map((f)=>'<li>'+f+'</li>').join('');",
    "document.getElementById('assumptions').innerHTML=data.assumptions.map((a)=>'<li>'+a+'</li>').join('');",
    "});});",
    "</script>",
    "</body>",
    "</html>",
  ].join("\n");
}
