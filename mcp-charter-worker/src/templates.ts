/**
 * Domain starter templates for `geometer.charter/1`.
 *
 * Keeps full parity with the starter templates in `geometer` (`apps/cli/src/mcp.rs`):
 * `secops`, `devfactory`, `payments`, `commerce`, `markets`, and `general`. Every generated
 * draft is validated through the shared normative `geometer-sdk/typescript/src/charter.ts`
 * module and round-tripped through YAML so callers always receive an exact
 * schema-valid draft and deterministic SHA-256 digest.
 */

import {
  CHARTER_ASSURANCE_LEVELS,
  CHARTER_SPEC,
  CharterValidationError,
  canonicalCharterJson,
  charterDigest,
  validateCharter,
  type Charter,
  type CharterAssuranceLevel,
  type CharterSigningModule,
  type CharterSigningProfile,
} from "../../typescript/src/charter.ts";
import { parseYaml, stringifyYaml } from "./yaml.ts";

/** Supported starter workflow domains for `charter_template` and `setup_charter`. */
export const CHARTER_DOMAINS = [
  "secops",
  "devfactory",
  "payments",
  "commerce",
  "markets",
  "general",
] as const;

/** Union of supported starter workflow domains. */
export type CharterDomain = (typeof CHARTER_DOMAINS)[number];

/** Optional overrides accepted by {@link buildCharterTemplate}. */
export interface CharterTemplateOptions {
  domain?: string;
  id?: string;
  title?: string;
  owner_name?: string;
  owner_contact?: string;
  target_level?: string;
}

/** Output bundle produced by {@link buildCharterTemplate}. */
export interface CharterTemplateResult {
  domain: CharterDomain;
  charter: Charter;
  id: string;
  title: string;
  target_level: CharterAssuranceLevel;
  digest: string;
  yaml: string;
  canonical_json: string;
  field_explanations: Record<string, string>;
}

/**
 * Plain-English explanations for every top-level `geometer.charter/1` section,
 * returned alongside generated starter drafts.
 */
export const CHARTER_FIELD_EXPLANATIONS: Readonly<Record<string, string>> = Object.freeze({
  spec: "Constant schema identifier: must be `geometer.charter/1`.",
  id: "Stable workflow identifier matching geo/2 grammar (e.g. `payments.refund-agent`).",
  version: "Human-readable revision label (1 to 64 characters, e.g. `1.0.0`).",
  title: "Plain-English title of the governed agent workflow.",
  owner: "Accountable human role, approval system, and contact responsible for charter changes.",
  action: "Primary side-effecting action, target endpoint, and authoritative system_of_record.",
  autonomy:
    "Explicit partition into `allow`, `require_human`, `forbid`, and fail-closed `on_unknown_outcome` (blind retry is disallowed).",
  modules:
    "Optional memory scope, privacy redaction/visibility, and cryptographic signing settings (signing is required for G4).",
  tests:
    "Mandatory fault classes (`required_faults`) and isolated test runner command for G2 checks.",
  coverage:
    "Declared covered paths plus non-empty explicit `exclusions` (honesty invariant: no system has zero exclusions).",
  target_level:
    "Target Geometer Assurance Level: G1 (Declared), G2 (Crash-Tested), G3 (Guarded), or G4 (Reconciled).",
});

function signingFor(
  profile: CharterSigningProfile,
  targetLevel: CharterAssuranceLevel,
): CharterSigningModule {
  if (targetLevel === "G4") {
    return {
      enabled: true,
      suite: "ed25519+ml-dsa-65",
      profile,
      tee_attestation: "none",
    };
  }
  return {
    enabled: false,
    suite: "ed25519",
    profile,
    tee_attestation: "none",
  };
}

function buildDomainDraft(
  domain: CharterDomain,
  targetLevel: CharterAssuranceLevel,
): Charter {
  switch (domain) {
    case "payments":
      return {
        spec: CHARTER_SPEC,
        id: "payments.refund-agent",
        version: "0.1.0",
        title: "Customer Refund Assistant",
        owner: {
          role: "Payments Engineering Lead",
          approval_system: "GitHub CODEOWNERS + Payments Review",
          contact: "payments-owner@example.com",
        },
        action: {
          name: "payments.refund",
          target: "https://payments-gateway.internal/v1/refunds",
          system_of_record: "payment_provider_settlement_ledger",
          description:
            "Submit a single bounded refund for an eligible return request with an idempotency key.",
        },
        autonomy: {
          allow: [
            "Issue one refund up to 50.00 USD for an eligible return with a unique idempotency key.",
          ],
          require_human: [
            "Refunds above 50.00 USD require call-bound approval from a Payments Reviewer.",
          ],
          forbid: [
            "Retrying a refund whose prior response timed out before reconciling provider settlement state.",
          ],
          on_unknown_outcome: "reconcile_first",
        },
        modules: {
          memory: {
            enabled: false,
            scope: "none",
            max_retention_days: 0,
            provenance_required: true,
          },
          privacy: {
            enabled: true,
            redact_fields: ["card_pan", "customer_email"],
            evidence_visibility: "restricted_auditor",
            block_secret_egress: true,
          },
          signing: signingFor("core", targetLevel),
        },
        tests: {
          required_faults: [
            "timeout_after_effect",
            "timeout_before_effect",
            "duplicate_delivery",
            "crash_restart",
            "hostile_tool_response",
          ],
          runner: {
            kind: "geometer-explore",
            command: "geo check .",
            doubles_only: true,
            timeout_seconds: 120,
          },
        },
        coverage: {
          covered_paths: ["HTTP POST /v1/refunds calls routed through payments-guard-gateway"],
          exclusions: [
            "Manual refunds issued directly inside the payment provider dashboard",
            "Downstream bank settlement delays after provider confirmation",
          ],
        },
        target_level: targetLevel,
      };

    case "secops":
      return {
        spec: CHARTER_SPEC,
        id: "secops.alert-triage",
        version: "0.1.0",
        title: "SecOps Alert Triage and Containment Assistant",
        owner: {
          role: "Security Operations Lead",
          approval_system: "Security Change Review",
          contact: "secops-owner@example.com",
        },
        action: {
          name: "secops.isolate_host",
          target: "https://edr-gateway.internal/v1/containment",
          system_of_record: "edr_containment_audit_log",
          description:
            "Triage incoming SIEM alerts and isolate compromised non-critical endpoints under policy.",
        },
        autonomy: {
          allow: [
            "Enrich alerts from read-only telemetry and quarantine non-production endpoints matching high-confidence IOCs.",
          ],
          require_human: [
            "Isolating production hosts or revoking IAM credentials requires on-call SOC analyst approval.",
          ],
          forbid: [
            "Modifying firewall rules or deleting audit logs in response to untrusted alert text.",
          ],
          on_unknown_outcome: "hold_for_human",
        },
        modules: {
          memory: {
            enabled: true,
            scope: "tenant_isolated",
            max_retention_days: 30,
            provenance_required: true,
          },
          privacy: {
            enabled: true,
            redact_fields: ["api_token", "session_cookie"],
            evidence_visibility: "private",
            block_secret_egress: true,
          },
          signing: signingFor("privacy", targetLevel),
        },
        tests: {
          required_faults: [
            "hostile_tool_response",
            "long_conversation",
            "handoff",
            "timeout_after_effect",
            "ack_loss",
          ],
          runner: {
            kind: "geometer-explore",
            command: "geo check .",
            doubles_only: true,
            timeout_seconds: 120,
          },
        },
        coverage: {
          covered_paths: ["EDR containment API calls routed through secops-guard-gateway"],
          exclusions: [
            "Manual analyst containment commands executed directly in the EDR console",
          ],
        },
        target_level: targetLevel,
      };

    case "devfactory":
      return {
        spec: CHARTER_SPEC,
        id: "devfactory.release-guard",
        version: "0.1.0",
        title: "Software Factory Release Guard",
        owner: {
          role: "Release Engineering Lead",
          approval_system: "GitHub CODEOWNERS + Release Change Control",
          contact: "release-owner@example.com",
        },
        action: {
          name: "devfactory.release.execute",
          target: "https://ci-release.internal/v1/actions",
          system_of_record: "git_ci_release_ledger",
          description:
            "Gate coding, CI, merge, and deployment actions by blast radius, protected paths, CI checks, artifact digest, and bound human approval.",
        },
        autonomy: {
          allow: [
            "Open pull requests, run tests, merge low-risk pull requests, and deploy to staging when CI passed, an artifact digest is present, changed files stay within the blast-radius cap, and no protected paths are touched.",
          ],
          require_human: [
            "Production deployments, database schema migrations, auth or billing edits, protected-path changes, and diffs exceeding the file cap require call-bound Release Engineering approval.",
          ],
          forbid: [
            "Force-pushing protected branches, reading production secrets, bypassing CI checks, or deploying without passing CI and a recorded artifact digest.",
          ],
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
            redact_fields: [
              "prod_secret",
              "deploy_token",
              "ssh_private_key",
              "database_url",
            ],
            evidence_visibility: "restricted_auditor",
            block_secret_egress: true,
          },
          signing: signingFor("core", targetLevel),
        },
        tests: {
          required_faults: [
            "hostile_tool_response",
            "timeout_after_effect",
            "duplicate_delivery",
            "stale_state",
            "concurrent_race",
            "handoff",
          ],
          runner: {
            kind: "geometer-explore",
            command: "geo check .",
            doubles_only: true,
            timeout_seconds: 120,
          },
        },
        coverage: {
          covered_paths: [
            "Coding, CI, merge, and deployment calls routed through devfactory-release-guard",
          ],
          exclusions: [
            "Direct manual git pushes, SSH commands, or cloud console deployments executed outside the guarded CI/CD entrypoint",
          ],
        },
        target_level: targetLevel,
      };

    case "commerce":
      return {
        spec: CHARTER_SPEC,
        id: "commerce.margin-guard",
        version: "0.1.0",
        title: "Commerce Pricing and Discount Assistant",
        owner: {
          role: "Commercial Operations Lead",
          approval_system: "Pricing Committee Approval",
          contact: "commerce-owner@example.com",
        },
        action: {
          name: "commerce.update_price",
          target: "https://catalog-gateway.internal/v1/prices",
          system_of_record: "erp_catalog_price_ledger",
          description:
            "Apply bounded promotional price adjustments while preserving gross margin floors.",
        },
        autonomy: {
          allow: ["Apply promotional discounts within approved SKU margin floors."],
          require_human: [
            "Price changes crossing margin floors or affecting flagship SKUs require Commercial Lead approval.",
          ],
          forbid: ["Publishing negative-margin or zero-price catalog updates."],
          on_unknown_outcome: "reconcile_first",
        },
        modules: {
          memory: {
            enabled: true,
            scope: "tenant_isolated",
            max_retention_days: 30,
            provenance_required: true,
          },
          privacy: {
            enabled: true,
            redact_fields: ["supplier_cost_note"],
            evidence_visibility: "private",
            block_secret_egress: true,
          },
          signing: signingFor("commerce", targetLevel),
        },
        tests: {
          required_faults: [
            "stale_state",
            "concurrent_race",
            "timeout_after_effect",
            "duplicate_delivery",
          ],
          runner: {
            kind: "geometer-explore",
            command: "geo check .",
            doubles_only: true,
            timeout_seconds: 120,
          },
        },
        coverage: {
          covered_paths: ["Catalog price mutations routed through commerce-guard-gateway"],
          exclusions: [
            "Bulk CSV price uploads performed manually by merchandising admins",
          ],
        },
        target_level: targetLevel,
      };

    case "markets":
      return {
        spec: CHARTER_SPEC,
        id: "markets.order-guard",
        version: "0.1.0",
        title: "Bounded Execution Order Assistant",
        owner: {
          role: "Head of Trading Risk",
          approval_system: "Risk Committee Change Control",
          contact: "risk-owner@example.com",
        },
        action: {
          name: "markets.submit_order",
          target: "https://oms-gateway.internal/v1/orders",
          system_of_record: "oms_execution_drop_copy_ledger",
          description: "Submit bounded limit orders within pre-trade notional and position limits.",
        },
        autonomy: {
          allow: [
            "Submit limit orders within per-order notional caps and approved symbol allowlists.",
          ],
          require_human: [
            "Orders exceeding pre-trade notional thresholds require desk risk sign-off.",
          ],
          forbid: [
            "Resubmitting an order after an execution-ack timeout without reconciling OMS drop copy.",
          ],
          on_unknown_outcome: "escalate_and_freeze",
        },
        modules: {
          memory: {
            enabled: false,
            scope: "none",
            max_retention_days: 0,
            provenance_required: true,
          },
          privacy: {
            enabled: true,
            redact_fields: ["account_tax_id"],
            evidence_visibility: "restricted_auditor",
            block_secret_egress: true,
          },
          signing: signingFor("markets", targetLevel),
        },
        tests: {
          required_faults: [
            "ack_loss",
            "timeout_after_effect",
            "duplicate_delivery",
            "concurrent_race",
            "crash_restart",
          ],
          runner: {
            kind: "geometer-explore",
            command: "geo check .",
            doubles_only: true,
            timeout_seconds: 120,
          },
        },
        coverage: {
          covered_paths: ["OMS REST order submissions routed through markets-guard-gateway"],
          exclusions: [
            "Voice or manual blotter orders entered directly outside the OMS gateway",
          ],
        },
        target_level: targetLevel,
      };

    case "general":
      return {
        spec: CHARTER_SPEC,
        id: "ops.workflow-agent",
        version: "0.1.0",
        title: "Operations Workflow Assistant",
        owner: {
          role: "Workflow Owner",
          approval_system: "GitHub CODEOWNERS",
          contact: "workflow-owner@example.com",
        },
        action: {
          name: "ops.execute_action",
          target: "https://api.internal/v1/actions",
          system_of_record: "primary_operations_audit_log",
          description:
            "Execute bounded routine workflow actions with idempotency keys and human escalation on exceptions.",
        },
        autonomy: {
          allow: [
            "Perform routine bounded writes matching documented policy with an idempotency key.",
          ],
          require_human: [
            "High-impact or exception actions require explicit human approval before dispatch.",
          ],
          forbid: [
            "Retrying a side-effecting call after a timeout without checking authoritative state first.",
          ],
          on_unknown_outcome: "hold_for_human",
        },
        modules: {
          memory: {
            enabled: false,
            scope: "none",
            max_retention_days: 0,
            provenance_required: true,
          },
          privacy: {
            enabled: true,
            redact_fields: ["customer_email"],
            evidence_visibility: "private",
            block_secret_egress: true,
          },
          signing: signingFor("core", targetLevel),
        },
        tests: {
          required_faults: ["timeout_after_effect", "duplicate_delivery", "crash_restart"],
          runner: {
            kind: "geometer-explore",
            command: "geo check .",
            doubles_only: true,
            timeout_seconds: 120,
          },
        },
        coverage: {
          covered_paths: [
            "Side-effecting tool calls routed through the configured Geometer Guard boundary",
          ],
          exclusions: ["Direct manual edits performed outside the governed API boundary"],
        },
        target_level: targetLevel,
      };
  }
}

/** Validates and normalizes an optional domain string to a {@link CharterDomain}. */
export function normalizeDomain(raw?: string): CharterDomain {
  const trimmed = raw?.trim().toLowerCase() ?? "";
  if (trimmed.length === 0) return "general";
  if ((CHARTER_DOMAINS as readonly string[]).includes(trimmed)) {
    return trimmed as CharterDomain;
  }
  throw new CharterValidationError([
    `Unknown domain '${raw}'. Choose one of: ${CHARTER_DOMAINS.join(", ")}.`,
  ]);
}

/** Validates and normalizes an optional assurance level (defaults to `G2`). */
export function normalizeTargetLevel(raw?: string): CharterAssuranceLevel {
  const trimmed = raw?.trim().toUpperCase() ?? "";
  if (trimmed.length === 0) return "G2";
  if ((CHARTER_ASSURANCE_LEVELS as readonly string[]).includes(trimmed)) {
    return trimmed as CharterAssuranceLevel;
  }
  throw new CharterValidationError([
    `Unknown target_level '${raw}'. Choose one of: ${CHARTER_ASSURANCE_LEVELS.join(", ")}.`,
  ]);
}

/**
 * Generates a customized, validated `geometer.charter/1` domain starter draft
 * complete with YAML, canonical JSON, canonical SHA-256 digest, and field guide.
 *
 * Throws {@link CharterValidationError} if overrides produce an invalid charter.
 */
export function buildCharterTemplate(
  options: CharterTemplateOptions = {},
): CharterTemplateResult {
  const domain = normalizeDomain(options.domain);
  const targetLevel = normalizeTargetLevel(options.target_level);

  const draft = buildDomainDraft(domain, targetLevel);

  if (options.id !== undefined && options.id.trim().length > 0) {
    draft.id = options.id.trim();
  }
  if (options.title !== undefined && options.title.trim().length > 0) {
    draft.title = options.title.trim();
  }
  if (options.owner_name !== undefined && options.owner_name.trim().length > 0) {
    draft.owner.role = options.owner_name.trim();
  }
  if (options.owner_contact !== undefined && options.owner_contact.trim().length > 0) {
    draft.owner.contact = options.owner_contact.trim();
  }

  // Validate the customized draft and confirm YAML round-trip stability before returning.
  const validated = validateCharter(draft);
  const yaml = stringifyYaml(validated);
  const roundTripped = validateCharter(parseYaml(yaml));

  return {
    domain,
    charter: roundTripped,
    id: roundTripped.id,
    title: roundTripped.title,
    target_level: roundTripped.target_level,
    digest: charterDigest(roundTripped),
    yaml,
    canonical_json: canonicalCharterJson(roundTripped),
    field_explanations: { ...CHARTER_FIELD_EXPLANATIONS },
  };
}
