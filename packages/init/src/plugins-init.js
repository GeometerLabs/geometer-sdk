/**
 * Composable Plugin & Combined-Module CLI handler for `@geometer/init`.
 *
 * Usage:
 *   npx @geometer/init plugins list
 *   npx @geometer/init plugins combos
 *   npx @geometer/init plugins compose <id-or-combo...>
 *   npx @geometer/init plugins install <id-or-combo...> [--out <dir>]
 *
 * Works inside a `geometer-sdk` checkout via `@geometer/plugins` (`../../../plugins/src/index.ts`)
 * and includes an embedded self-contained fallback catalog so standalone npm
 * installations run offline with zero external dependencies.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_PLUGINS_ENTRY = resolve(SRC_DIR, "../../../plugins/src/index.ts");
const DEFAULT_PLUGIN_OUT = ".geometer-plugins";

const FALLBACK_PLUGINS = [
  {
    id: "pr-assumption-lens",
    name: "Assumption & Blast-Radius PR Lens",
    category: "engineering",
    tagline: "Separate routine AI code edits from unchecked assumptions, protected paths, and blast-radius shifts.",
    surfaces: ["GitHub", "GitLab", "Claude Code", "Cursor", "Antigravity"],
    allowRules: ["Proceed with low-risk pull-request checks within file cap and outside protected paths"],
    requireHumanRules: ["Hold for a code owner on protected paths, file-cap overflow, or unchecked agent assumptions"],
    forbidRules: ["Bypassing CI checks, reading production credentials, or path traversal"],
    requiredFaults: ["hostile_tool_response", "stale_state", "concurrent_race", "handoff"],
    coveredPaths: ["packs/plugins/plugins.go#NewPRAssumptionLens"],
    exclusions: ["Direct manual git pushes outside pull-request checks"],
    redactFields: ["deploy_token", "api_key", "signing_key"],
  },
  {
    id: "legible-handoff",
    name: "Legible Handoff MCP Relay",
    category: "delegation",
    tagline: "Show anchored facts, agent assumptions, blast radius, and consequence checks before an MCP tool acts.",
    surfaces: ["Claude Desktop", "Claude Code", "Cursor", "Antigravity", "VS Code MCP"],
    allowRules: ["Allow reversible MCP tool calls inside limits when inputs map to anchored facts"],
    requireHumanRules: ["Hold irreversible or assumption-carrying MCP calls and require consequence confirmation during rapid approval streaks"],
    forbidRules: ["Blindly retrying an MCP tool call after an unknown outcome"],
    requiredFaults: ["timeout_after_effect", "ack_loss", "duplicate_delivery", "handoff"],
    coveredPaths: ["packs/plugins/plugins.go#NewLegibleHandoff"],
    exclusions: ["Out-of-band API calls bypassing geo-mcp-relay"],
    redactFields: ["api_key", "session_secret", "authorization_token"],
  },
  {
    id: "calm-oncall",
    name: "Calm On-Call Supervisor",
    category: "delegation",
    tagline: "Turn noisy agent escalations into 10-second orienting cards and throttle interrupt storms.",
    surfaces: ["Slack", "Microsoft Teams", "PagerDuty", "Linear"],
    allowRules: ["Run read-only alert enrichment within the hourly interrupt budget"],
    requireHumanRules: ["Route high-severity containment as a 10-second orienting card and batch noisy pings past budget"],
    forbidRules: ["Auto-closing high-severity incidents without human responder approval"],
    requiredFaults: ["duplicate_delivery", "timeout_after_effect", "handoff"],
    coveredPaths: ["packs/plugins/plugins.go#NewCalmOnCall"],
    exclusions: ["Manual console changes outside guarded responders"],
    redactFields: ["incident_token", "webhook_secret"],
  },
  {
    id: "operator-flight-check",
    name: "Operator Flight-Check",
    category: "mastery",
    tagline: "Keep human reviewers sharp with 3-minute fault-injection drills tied to approval readiness.",
    surfaces: ["VS Code", "JetBrains", "Claude Code", "Geometer Workspace Drills"],
    allowRules: ["Clear readiness checks when required unaided fault drills are recorded"],
    requireHumanRules: ["Hold high-impact approval sign-off when required unaided drill counts are incomplete"],
    forbidRules: ["Auto-widening charter authority without human owner approval"],
    requiredFaults: ["timeout_after_effect", "stale_state", "duplicate_delivery", "crash_restart"],
    coveredPaths: ["packs/plugins/plugins.go#NewOperatorFlightCheck"],
    exclusions: ["Failure modes outside the exercised fault-drill suite"],
    redactFields: ["approver_token"],
  },
  {
    id: "bracket-research",
    name: "Bracket (Lived-Friction Extractor)",
    category: "research",
    tagline: "Preserve verbatim customer and clinical friction episodes, hesitations, and outliers without averaging them away.",
    surfaces: ["Zoom & Meet Transcripts", "Dovetail", "Linear", "Notion", "MedTech Human Factors"],
    allowRules: ["Record provenance-anchored quotes in observation and keep interpretations isolated in opinion"],
    requireHumanRules: ["Hold synthesis exports when minority friction outliers contradict majority sessions"],
    forbidRules: ["Admitting quotes without source digests or collapsing contradictory lived episodes"],
    requiredFaults: ["compaction", "long_conversation", "hostile_tool_response"],
    coveredPaths: ["geometer-memory/crates/memory-core/src/bracket.rs", "packs/plugins/plugins.go#NewBracketResearch"],
    exclusions: ["Off-transcript discussions without source provenance digests"],
    redactFields: ["patient_identifier", "participant_phone", "participant_email"],
  },
  {
    id: "reality-anchor",
    name: "Reality Anchor",
    category: "research",
    tagline: "Tag every sentence in an AI-assisted brief by provenance plane and challenge prompt-echoing agreement.",
    surfaces: ["Google Docs", "Notion", "Obsidian", "Claude & ChatGPT MCP"],
    allowRules: ["Pass briefs when every factual claim maps to a world or observation digest"],
    requireHumanRules: ["Hold unanchored claims, prompt-echoing agreement, or unknowns for human review"],
    forbidRules: ["Presenting opinion hypotheses as world records"],
    requiredFaults: ["stale_state", "compaction", "model_change"],
    coveredPaths: ["packs/plugins/plugins.go#NewRealityAnchor"],
    exclusions: ["Errors inside external primary systems of record"],
    redactFields: ["client_secret", "confidential_deal_id"],
  },
  {
    id: "intent-collision-radar",
    name: "Intent Drift & Collision Radar",
    category: "engineering",
    tagline: "Catch overlapping invariant edits when multiple teammates run background agents in parallel.",
    surfaces: ["GitHub", "Linear", "Jira", "Multi-Agent Workspaces"],
    allowRules: ["Proceed when active branches modify disjoint contracts matching pinned Charter digests"],
    requireHumanRules: ["Hold merge for joint owner sign-off when parallel branches touch overlapping invariants"],
    forbidRules: ["Silently overwriting a sibling workflow Charter digest"],
    requiredFaults: ["concurrent_race", "stale_state", "handoff"],
    coveredPaths: ["packs/plugins/plugins.go#NewIntentCollisionRadar"],
    exclusions: ["Unregistered repositories outside the workspace"],
    redactFields: ["repo_token"],
  },
  {
    id: "voice-tempo-guard",
    name: "Tempo & Relational Voice Guard",
    category: "embodied",
    tagline: "Slow down when a speaker hesitates and block manipulative nudges or unauthorized spoken commitments.",
    surfaces: ["LiveKit", "Pipecat", "Vapi", "WhatsApp Voice", "Service Kiosks"],
    allowRules: ["Stream outbound speech within tempo limits and relational rules"],
    requireHumanRules: ["Downshift speech pace and offer human handoff on repeated listener hesitations"],
    forbidRules: ["Emitting clinical dosage directives, financial upsell pressure, or human-exclusivity claims"],
    requiredFaults: ["long_conversation", "hostile_tool_response", "handoff"],
    coveredPaths: ["packs/plugins/plugins.go#NewVoiceTempoGuard"],
    exclusions: ["Microphone hardware drop-outs prior to transcription"],
    redactFields: ["caller_phone", "voice_session_key"],
  },
  {
    id: "proxemic-affordance-sim",
    name: "Proxemic & Affordance Sim",
    category: "embodied",
    tagline: "Check human comfort clearance, approach speed, and gaze ergonomics in simulation before hardware ships.",
    surfaces: ["ROS 2", "NVIDIA Isaac Sim", "Unity", "OpenXR & WebXR"],
    allowRules: ["Proceed when proximity frames are fresh and clearance stays inside the comfort envelope"],
    requireHumanRules: ["Downshift to cautious probe when trajectories enter the comfort buffer"],
    forbidRules: ["Continuing motion on stale proximity frames or inside hard peripersonal stop distance"],
    requiredFaults: ["timeout_before_effect", "stale_state", "crash_restart"],
    coveredPaths: ["packs/plugins/plugins.go#NewProxemicAffordanceSim"],
    exclusions: ["Unmodeled mechanical actuator wear"],
    redactFields: ["camera_frame_key"],
  },
  {
    id: "sovereign-second-brain",
    name: "Sovereign Second-Brain Guard",
    category: "research",
    tagline: "Keep personal and executive notes device-encrypted or PII-masked with offline-checkable erasure receipts.",
    surfaces: ["Browser Extension", "Obsidian", "Raycast", "Personal Wearables"],
    allowRules: ["Store and recall notes under Vault gtv1 encryption or Masked AI redaction"],
    requireHumanRules: ["Hold subject recall while erasure compaction zero-recall check awaits confirmation"],
    forbidRules: ["Writing plaintext notes in Vault mode or sending unmasked PII to hosted providers"],
    requiredFaults: ["hostile_tool_response", "crash_restart", "compaction"],
    coveredPaths: ["packs/plugins/plugins.go#NewSovereignSecondBrain"],
    exclusions: ["External cold backups outside the Vault key lifecycle"],
    redactFields: ["vault_key", "customer_phone", "personal_email"],
  },
];

const FALLBACK_COMBOS = [
  {
    id: "combo.active-oversight",
    name: "Active Human Oversight",
    tagline: "Keep automated tools inside explicit limits while ensuring the human approving exceptions stays sharp and unhurried.",
    pluginIds: ["legible-handoff", "calm-oncall", "operator-flight-check"],
  },
  {
    id: "combo.software-factory",
    name: "Bounded Software Factory",
    tagline: "Control AI coding agents from local MCP tool calls to cross-branch collision checks and pull-request review.",
    pluginIds: ["pr-assumption-lens", "intent-collision-radar", "legible-handoff"],
  },
  {
    id: "combo.traceable-truth",
    name: "Traceable Product & Clinical Truth",
    tagline: "Connect PII-masked interviews directly to provenance-tagged briefs without flattening lived outliers.",
    pluginIds: ["bracket-research", "reality-anchor", "sovereign-second-brain"],
  },
  {
    id: "combo.embodied-service",
    name: "Embodied & Voice Service Envelope",
    tagline: "Govern voice desks, kiosks, wearables, and service robots across speech tempo, spatial comfort, and transactions.",
    pluginIds: ["voice-tempo-guard", "proxemic-affordance-sim", "legible-handoff"],
  },
];

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function uniqueStrings(lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const item of list) {
      const t = String(item).trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
  }
  return out;
}

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, filePath);
}

async function loadCatalogApi() {
  if (existsSync(REPO_PLUGINS_ENTRY)) {
    try {
      return await import(pathToFileURL(REPO_PLUGINS_ENTRY).href);
    } catch {
      // Fall through to embedded catalog when TypeScript stripping is disabled.
    }
  }
  return {
    PLUGINS: FALLBACK_PLUGINS,
    PLUGIN_COMBOS: FALLBACK_COMBOS,
    composePluginBundle(selectionIds) {
      if (!selectionIds.length) throw new Error("Select at least one plugin ID or combo ID.");
      const wanted = new Set();
      const expandedCombos = [];
      for (const id of selectionIds) {
        const combo = FALLBACK_COMBOS.find((c) => c.id === id);
        if (combo) {
          expandedCombos.push(combo);
          for (const pid of combo.pluginIds) wanted.add(pid);
          continue;
        }
        const plugin = FALLBACK_PLUGINS.find((p) => p.id === id);
        if (plugin) {
          wanted.add(plugin.id);
          continue;
        }
        throw new Error(`Unknown plugin or combo ID "${id}".`);
      }
      const plugins = FALLBACK_PLUGINS.filter((p) => wanted.has(p.id));
      const singleCombo = expandedCombos.length === 1 && selectionIds.length === 1 ? expandedCombos[0] : undefined;
      const bundleId = singleCombo
        ? singleCombo.id.replace(/^combo\./, "plugins.")
        : plugins.length === 1
          ? `plugins.${plugins[0].id}`
          : `plugins.custom-${plugins.map((p) => p.id.split("-")[0]).join("-")}`;
      const title = singleCombo
        ? `${singleCombo.name} — Combined Geometer Plugin Module`
        : plugins.length === 1
          ? `${plugins[0].name} — Geometer Plugin Charter`
          : `Custom Combined Module (${plugins.map((p) => p.name).join(" + ")})`;

      const charter = {
        spec: "geometer.charter/1",
        id: bundleId,
        version: "1.0.0",
        title,
        owner: {
          role: "Platform Assurance & Operations Owner",
          approval_system: "Geometer Workspace Action-Bound Approvals Inbox",
          contact: "assurance-owner@example.com",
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
          memory: { enabled: true, scope: "task_scoped", max_retention_days: 30, provenance_required: true },
          privacy: {
            enabled: true,
            redact_fields: uniqueStrings(plugins.map((p) => p.redactFields)),
            evidence_visibility: "restricted_auditor",
            block_secret_egress: true,
          },
          signing: { enabled: true, suite: "ed25519", profile: "core", tee_attestation: "none" },
        },
        tests: {
          required_faults: uniqueStrings(plugins.map((p) => p.requiredFaults)),
          runner: { kind: "go-test", command: "cd packs/plugins && GOWORK=off go test -count=1 ./...", doubles_only: true, timeout_seconds: 60 },
        },
        coverage: {
          covered_paths: uniqueStrings(plugins.map((p) => p.coveredPaths)),
          exclusions: uniqueStrings(plugins.map((p) => p.exclusions)),
        },
        target_level: "G3",
      };
      const charterCanonicalJson = canonicalJson(charter);
      const charterDigest = `sha256:${createHash("sha256").update(Buffer.from(charterCanonicalJson, "utf8")).digest("hex")}`;
      const mcpConfig = {
        mcpServers: {
          "geometer-charter": { url: "https://mcp.geometer.dev/mcp" },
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
        charter_digest: charterDigest,
        target_level: "G3",
        expanded_combos: expandedCombos.map((c) => c.id),
        plugins: plugins.map((p) => ({ id: p.id, name: p.name, category: p.category, surfaces: p.surfaces })),
      };
      return { bundleId, title, plugins, expandedCombos, charter, charterCanonicalJson, charterDigest, mcpConfig, manifest };
    },
  };
}

export function formatPluginsHelp() {
  return [
    "Geometer Plugins & Combined Modules (`npx @geometer/init plugins`)",
    "",
    "Usage:",
    "  npx @geometer/init plugins list                              List all 10 standalone plugins",
    "  npx @geometer/init plugins combos                            List the 4 pre-built combined modules",
    "  npx @geometer/init plugins compose <id-or-combo...>          Preview composed Charter & digest",
    "  npx @geometer/init plugins install <id-or-combo...> [--out]  Write Charter, bundle manifest & MCP config",
  ].join("\n");
}

export async function runPluginsCommand(argv, io = {}) {
  const cwd = io.cwd ?? process.cwd();
  const out = io.out ?? ((s) => process.stdout.write(`${s}\n`));
  const err = io.err ?? ((s) => process.stderr.write(`${s}\n`));
  const [sub, ...rest] = argv;

  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    out(formatPluginsHelp());
    return 0;
  }

  const api = await loadCatalogApi();

  if (sub === "list") {
    out(`Geometer Standalone Plugins (${api.PLUGINS.length}):`);
    for (const p of api.PLUGINS) {
      out(`  - ${p.id} (${p.name}) [${p.surfaces.join(", ")}]`);
      out(`    ${p.tagline}`);
    }
    return 0;
  }

  if (sub === "combos") {
    out(`Geometer Pre-Built Combined Modules (${api.PLUGIN_COMBOS.length}):`);
    for (const c of api.PLUGIN_COMBOS) {
      out(`  - ${c.id} (${c.name}): ${c.pluginIds.join(" + ")}`);
      out(`    ${c.tagline}`);
    }
    return 0;
  }

  if (sub === "compose" || sub === "install") {
    let outDir = DEFAULT_PLUGIN_OUT;
    const ids = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--out") {
        if (!rest[i + 1]) {
          err("Missing directory path after --out.");
          return 2;
        }
        outDir = rest[++i];
      } else if (rest[i].startsWith("--out=")) {
        outDir = rest[i].slice("--out=".length);
      } else {
        ids.push(rest[i]);
      }
    }

    let bundle;
    try {
      bundle = api.composePluginBundle(ids);
    } catch (e) {
      err(e instanceof Error ? e.message : String(e));
      return 2;
    }

    if (sub === "compose") {
      out(`Composed Module: ${bundle.title} (${bundle.bundleId})`);
      out(`Active Plugins (${bundle.plugins.length}): ${bundle.plugins.map((p) => p.id).join(", ")}`);
      out(`Charter Digest: ${bundle.charterDigest}`);
      out(JSON.stringify(bundle.charter, null, 2));
      return 0;
    }

    const targetDir = resolve(cwd, outDir);
    writeAtomic(join(targetDir, "geometer.charter.json"), `${JSON.stringify(bundle.charter, null, 2)}\n`);
    writeAtomic(join(targetDir, "plugin-bundle.json"), `${JSON.stringify(bundle.manifest, null, 2)}\n`);
    writeAtomic(join(targetDir, "mcp.config.json"), `${JSON.stringify(bundle.mcpConfig, null, 2)}\n`);

    out(`Installed ${bundle.title} into ${outDir}/`);
    out(`  Active Plugins (${bundle.plugins.length}): ${bundle.plugins.map((p) => p.id).join(", ")}`);
    out(`  Charter Digest: ${bundle.charterDigest}`);
    out(`  Files written: geometer.charter.json, plugin-bundle.json, mcp.config.json`);
    out("Next: confirm limits and owner details in geometer.charter.json before rollout.");
    return 0;
  }

  err(`Unknown plugins subcommand "${sub}". Run "npx @geometer/init plugins --help".`);
  return 2;
}
