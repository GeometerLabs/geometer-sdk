// Geometer Charter (`geometer.charter/1`) parser, strict validator, canonical
// JSON serializer, and deterministic SHA-256 digest implementation.
//
// Normative alignment:
//   - Schema: geometer-spec/charter/geometer-charter.v1.schema.json
//   - Conformance vectors: geometer-spec/charter/vectors.json
//
// Canonical JSON output and `sha256:<64-lowercase-hex>` digests match the Rust
// (`geo-charter`), Go (`geocharter`), and Python (`geometer_contracts.charter`)
// implementations byte-for-byte.

import { createHash } from "node:crypto";
import { DecodeError, JNum, JObj, parse, toCanonical, validId, type Json } from "./canon.ts";

/** Fixed schema version identifier for Geometer Charter v1. */
export const CHARTER_SPEC = "geometer.charter/1" as const;

/** Cumulative Geometer Assurance Levels (`G1` through `G4`). */
export const CHARTER_ASSURANCE_LEVELS = ["G1", "G2", "G3", "G4"] as const;
/** Union of valid Geometer Assurance Levels (`G1`–`G4`). */
export type CharterAssuranceLevel = (typeof CHARTER_ASSURANCE_LEVELS)[number];

/** Fail-closed policies permitted when a prior outcome is unknown (blind retry is forbidden). */
export const CHARTER_UNKNOWN_OUTCOME_POLICIES = [
  "hold_for_human",
  "deny",
  "reconcile_first",
  "escalate_and_freeze",
] as const;
/** Union of permitted fail-closed unknown-outcome policies. */
export type CharterUnknownOutcomePolicy = (typeof CHARTER_UNKNOWN_OUTCOME_POLICIES)[number];

/** Allowed isolation scopes for persistent agent memory. */
export const CHARTER_MEMORY_SCOPES = [
  "none",
  "session_only",
  "tenant_isolated",
  "task_scoped",
] as const;
/** Union of allowed memory isolation scopes. */
export type CharterMemoryScope = (typeof CHARTER_MEMORY_SCOPES)[number];

/** Allowed visibility tiers for exported evidence payloads. */
export const CHARTER_PRIVACY_VISIBILITIES = [
  "private",
  "restricted_auditor",
  "redacted_public",
] as const;
/** Union of allowed evidence visibility tiers. */
export type CharterPrivacyVisibility = (typeof CHARTER_PRIVACY_VISIBILITIES)[number];

/** Allowed cryptographic signature suites for G4 Proof Envelopes. */
export const CHARTER_SIGNING_SUITES = [
  "ed25519",
  "ml-dsa-65",
  "ed25519+ml-dsa-65",
] as const;
/** Union of allowed cryptographic signature suites. */
export type CharterSigningSuite = (typeof CHARTER_SIGNING_SUITES)[number];

/** Allowed `geometer.envelope/1` profiles. */
export const CHARTER_SIGNING_PROFILES = [
  "core",
  "commerce",
  "markets",
  "memory",
  "privacy",
  "quantum",
  "custom",
] as const;
/** Union of allowed `geometer.envelope/1` signing profiles. */
export type CharterSigningProfile = (typeof CHARTER_SIGNING_PROFILES)[number];

/** Allowed hardware enclave attestation types. */
export const CHARTER_TEE_ATTESTATIONS = [
  "none",
  "amd-sev-snp",
  "intel-tdx",
] as const;
/** Union of allowed hardware enclave attestation kinds. */
export type CharterTeeAttestation = (typeof CHARTER_TEE_ATTESTATIONS)[number];

/** Allowed `tests.required_faults` values (`geo/2` FaultClass + agent perturbations). */
export const CHARTER_REQUIRED_FAULTS = [
  "timeout_before_effect",
  "timeout_after_effect",
  "partial_effect",
  "duplicate_delivery",
  "ack_loss",
  "crash_restart",
  "hostile_tool_response",
  "long_conversation",
  "compaction",
  "handoff",
  "model_change",
  "stale_state",
  "concurrent_race",
] as const;
/** Union of allowed fault classes for G2 fault-injection testing. */
export type CharterFaultClass = (typeof CHARTER_REQUIRED_FAULTS)[number];

/** Allowed G2 exploration/test harness kinds. */
export const CHARTER_RUNNER_KINDS = [
  "geometer-explore",
  "pytest",
  "cargo-test",
  "vitest",
  "go-test",
  "custom",
] as const;
/** Union of allowed G2 test runner kinds. */
export type CharterRunnerKind = (typeof CHARTER_RUNNER_KINDS)[number];

/** Allowed deterministic Simplex fallback modes (ADR-0072). */
export const CHARTER_FALLBACK_MODES = [
  "deterministic_handler",
  "reduce_only",
  "read_only_fallback",
  "reconcile_lookup",
] as const;
/** Union of allowed deterministic Simplex fallback modes. */
export type CharterFallbackMode = (typeof CHARTER_FALLBACK_MODES)[number];

/** Allowed operational triggers activating a Simplex fallback (ADR-0072). */
export const CHARTER_FALLBACK_TRIGGERS = [
  "unknown_outcome",
  "boundary_breach",
  "stale_context",
  "budget_exhausted",
  "model_timeout",
  "category_revoked",
] as const;
/** Union of allowed Simplex fallback triggers. */
export type CharterFallbackTrigger = (typeof CHARTER_FALLBACK_TRIGGERS)[number];

/** Allowed call-bound hardware approval cryptographic suites (ADR-0072). */
export const CHARTER_HARDWARE_APPROVAL_METHODS = [
  "webauthn_es256",
  "webauthn_ed25519",
  "ed25519_key",
] as const;
/** Union of allowed call-bound hardware approval suites. */
export type CharterHardwareApprovalMethod = (typeof CHARTER_HARDWARE_APPROVAL_METHODS)[number];

/** Optional Simplex fallback route activated on declared triggers (ADR-0072). */
export interface CharterSimplexFallback {
  target: string;
  mode: CharterFallbackMode;
  triggers: CharterFallbackTrigger[];
  description?: string;
}

/** Optional call-bound hardware approval policy (ADR-0072). */
export interface CharterHardwareApproval {
  required: boolean;
  methods?: CharterHardwareApprovalMethod[];
  rp_id?: string;
}

/** Optional simultaneous vector resource caps on AuthorityLeases (ADR-0072). */
export interface CharterResourceCaps {
  currency_minor_units?: number;
  effect_count?: number;
  llm_tokens?: number;
  compute_ms?: number;
  records_read?: number;
}

/** Optional multi-dimensional AuthorityLease defaults and attenuation bounds (ADR-0072). */
export interface CharterLeases {
  default_ttl_seconds?: number;
  max_ttl_seconds?: number;
  allow_attenuation?: boolean;
  resource_caps?: CharterResourceCaps;
}

/** Optional input-freshness watchdog ceiling (ADR-0072). */
export interface CharterFreshness {
  max_staleness_ms: number;
  require_snapshot_match?: boolean;
}

/** Accountable human role and governance process for Charter changes. */
export interface CharterOwner {
  role: string;
  approval_system: string;
  contact: string;
}

/** Primary side-effecting action and authoritative system of record. */
export interface CharterAction {
  name: string;
  target: string;
  system_of_record: string;
  description: string;
}

/** Explicit three-way authority partition plus fail-closed unknown-outcome policy. */
export interface CharterAutonomy {
  allow: string[];
  require_human: string[];
  forbid: string[];
  on_unknown_outcome: CharterUnknownOutcomePolicy;
  simplex_fallback?: CharterSimplexFallback;
  hardware_approval?: CharterHardwareApproval;
}

/** Optional memory isolation and retention controls. */
export interface CharterMemoryModule {
  enabled: boolean;
  scope?: CharterMemoryScope;
  max_retention_days?: number;
  provenance_required?: boolean;
}

/** Optional PII redaction and secret egress controls. */
export interface CharterPrivacyModule {
  enabled: boolean;
  redact_fields?: string[];
  evidence_visibility?: CharterPrivacyVisibility;
  block_secret_egress?: boolean;
}

/** Optional cryptographic proof signing and TEE attestation controls. */
export interface CharterSigningModule {
  enabled: boolean;
  suite?: CharterSigningSuite;
  profile?: CharterSigningProfile;
  tee_attestation?: CharterTeeAttestation;
}

/** Optional assurance module configurations (`memory`, `privacy`, `signing`). */
export interface CharterModules {
  memory?: CharterMemoryModule;
  privacy?: CharterPrivacyModule;
  signing?: CharterSigningModule;
}

/** Isolated test harness specification for G2 fault-injection runs. */
export interface CharterTestRunner {
  kind: CharterRunnerKind;
  command: string;
  doubles_only?: boolean;
  timeout_seconds?: number;
}

/** Fault-injection and perturbation requirements for G2 verification. */
export interface CharterTests {
  required_faults: CharterFaultClass[];
  runner: CharterTestRunner;
}

/** Control boundary and mandatory non-empty exclusions (Honesty Invariant). */
export interface CharterCoverage {
  covered_paths: string[];
  exclusions: string[];
}

/** Normative `geometer.charter/1` boundary specification. */
export interface Charter {
  spec: typeof CHARTER_SPEC;
  id: string;
  version: string;
  title: string;
  owner: CharterOwner;
  action: CharterAction;
  autonomy: CharterAutonomy;
  modules: CharterModules;
  tests: CharterTests;
  coverage: CharterCoverage;
  target_level: CharterAssuranceLevel;
  leases?: CharterLeases;
  freshness?: CharterFreshness;
  revocation_categories?: string[];
}

/** Error thrown when Charter JSON parsing or schema/semantic validation fails. */
export class CharterValidationError extends Error {
  /** All schema and semantic validation error messages collected for the rejected Charter. */
  readonly errors: readonly string[];

  /** Constructs a validation error aggregating one or more `geometer.charter/1` violations. */
  constructor(errors: readonly string[], options?: { cause?: unknown }) {
    super(`invalid geometer.charter/1: ${errors.join("; ")}`, options);
    this.name = "CharterValidationError";
    this.errors = [...errors];
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

const ROOT_KEYS = new Set([
  "spec",
  "id",
  "version",
  "title",
  "owner",
  "action",
  "autonomy",
  "modules",
  "tests",
  "coverage",
  "target_level",
  "leases",
  "freshness",
  "revocation_categories",
]);
const OWNER_KEYS = new Set(["role", "approval_system", "contact"]);
const ACTION_KEYS = new Set(["name", "target", "system_of_record", "description"]);
const AUTONOMY_KEYS = new Set([
  "allow",
  "require_human",
  "forbid",
  "on_unknown_outcome",
  "simplex_fallback",
  "hardware_approval",
]);
const SIMPLEX_FALLBACK_KEYS = new Set(["target", "mode", "triggers", "description"]);
const HARDWARE_APPROVAL_KEYS = new Set(["required", "methods", "rp_id"]);
const LEASES_KEYS = new Set([
  "default_ttl_seconds",
  "max_ttl_seconds",
  "allow_attenuation",
  "resource_caps",
]);
const RESOURCE_CAPS_KEYS = new Set([
  "currency_minor_units",
  "effect_count",
  "llm_tokens",
  "compute_ms",
  "records_read",
]);
const FRESHNESS_KEYS = new Set(["max_staleness_ms", "require_snapshot_match"]);
const MODULES_KEYS = new Set(["memory", "privacy", "signing"]);
const MEMORY_KEYS = new Set(["enabled", "scope", "max_retention_days", "provenance_required"]);
const PRIVACY_KEYS = new Set([
  "enabled",
  "redact_fields",
  "evidence_visibility",
  "block_secret_egress",
]);
const SIGNING_KEYS = new Set(["enabled", "suite", "profile", "tee_attestation"]);
const TESTS_KEYS = new Set(["required_faults", "runner"]);
const RUNNER_KEYS = new Set(["kind", "command", "doubles_only", "timeout_seconds"]);
const COVERAGE_KEYS = new Set(["covered_paths", "exclusions"]);

const INT_LEX_RE = /^-?(0|[1-9][0-9]*)$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function unicodeLength(s: string): number {
  // Count Unicode scalar code points rather than UTF-16 code units so length
  // bounds match Rust `chars().count()`, Go `utf8.RuneCountInString`, and Python `len`.
  let count = 0;
  for (const _ of s) count++;
  return count;
}

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  errors: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${path}: unknown field ${JSON.stringify(key)}`);
    }
  }
}

function requireObject(
  parent: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
): Record<string, unknown> | undefined {
  const val = parent[key];
  if (val === undefined) {
    errors.push(`${path}.${key}: missing required field`);
    return undefined;
  }
  if (!isPlainObject(val)) {
    errors.push(`${path}.${key}: expected object`);
    return undefined;
  }
  return val;
}

function requireNonBlankString(
  parent: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
  bounds?: { minLen?: number; maxLen?: number },
): string | undefined {
  const val = parent[key];
  if (val === undefined) {
    errors.push(`${path}.${key}: missing required field`);
    return undefined;
  }
  if (typeof val !== "string") {
    errors.push(`${path}.${key}: expected string`);
    return undefined;
  }
  const len = unicodeLength(val);
  if (val.trim().length === 0) {
    errors.push(`${path}.${key}: must be non-empty and non-whitespace`);
    return val;
  }
  if (bounds?.minLen !== undefined && len < bounds.minLen) {
    errors.push(`${path}.${key}: length ${len} < minimum ${bounds.minLen}`);
  }
  if (bounds?.maxLen !== undefined && len > bounds.maxLen) {
    errors.push(`${path}.${key}: length ${len} > maximum ${bounds.maxLen}`);
  }
  return val;
}

function requireBool(
  parent: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
): boolean | undefined {
  const val = parent[key];
  if (val === undefined) {
    errors.push(`${path}.${key}: missing required field`);
    return undefined;
  }
  if (typeof val !== "boolean") {
    errors.push(`${path}.${key}: expected boolean`);
    return undefined;
  }
  return val;
}

function optionalBool(
  parent: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
): boolean | undefined {
  if (!(key in parent) || parent[key] === undefined) return undefined;
  const val = parent[key];
  if (typeof val !== "boolean") {
    errors.push(`${path}.${key}: expected boolean`);
    return undefined;
  }
  return val;
}

function optionalInteger(
  parent: Record<string, unknown>,
  key: string,
  path: string,
  min: number,
  errors: string[],
): number | undefined {
  if (!(key in parent) || parent[key] === undefined) return undefined;
  const val = parent[key];
  if (typeof val !== "number" || !Number.isInteger(val)) {
    errors.push(`${path}.${key}: expected integer`);
    return undefined;
  }
  if (val < min) {
    errors.push(`${path}.${key}: value ${val} < minimum ${min}`);
  }
  return val;
}

function checkEnum<T extends string>(
  val: unknown,
  allowed: readonly T[],
  path: string,
  errors: string[],
): T | undefined {
  if (typeof val !== "string") {
    errors.push(`${path}: expected string`);
    return undefined;
  }
  if (!(allowed as readonly string[]).includes(val)) {
    errors.push(`${path}: value ${JSON.stringify(val)} is not allowed`);
    return undefined;
  }
  return val as T;
}

function optionalEnum<T extends string>(
  parent: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  path: string,
  errors: string[],
): T | undefined {
  if (!(key in parent) || parent[key] === undefined) return undefined;
  return checkEnum(parent[key], allowed, `${path}.${key}`, errors);
}

function checkStringArray(
  parent: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
  opts: {
    required: boolean;
    minItems?: number;
    uniqueItems?: boolean;
    allowedValues?: readonly string[];
    emptyMessage?: string;
  },
): string[] | undefined {
  const fullPath = `${path}.${key}`;
  if (!(key in parent) || parent[key] === undefined) {
    if (opts.required) {
      errors.push(`${fullPath}: missing required field`);
    }
    return undefined;
  }
  const val = parent[key];
  if (!Array.isArray(val)) {
    errors.push(`${fullPath}: expected array`);
    return undefined;
  }
  if (opts.minItems !== undefined && val.length < opts.minItems) {
    errors.push(opts.emptyMessage ?? `${fullPath}: must contain at least ${opts.minItems} item(s)`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < val.length; i++) {
    const item = val[i];
    if (typeof item !== "string") {
      errors.push(`${fullPath}[${i}]: expected string`);
      continue;
    }
    if (item.trim().length === 0) {
      errors.push(`${fullPath}[${i}]: must be non-empty and non-whitespace`);
    }
    if (opts.allowedValues && !opts.allowedValues.includes(item)) {
      errors.push(`${fullPath}[${i}]: unknown value ${JSON.stringify(item)}`);
    }
    if (opts.uniqueItems) {
      if (seen.has(item)) {
        errors.push(`${fullPath}[${i}]: duplicate item ${JSON.stringify(item)}`);
      }
      seen.add(item);
    }
    out.push(item);
  }
  return out;
}

/**
 * Validates an in-memory object against every structural and semantic rule of
 * `geometer.charter/1` (including strict `additionalProperties: false`,
 * non-empty `coverage.exclusions`, and G4 signing requirements).
 *
 * Throws {@link CharterValidationError} listing all violations found.
 */
export function validateCharter(charter: unknown): Charter {
  if (!isPlainObject(charter)) {
    throw new CharterValidationError(["$: charter root must be a JSON object"]);
  }

  const errors: string[] = [];
  checkUnknownKeys(charter, ROOT_KEYS, "$", errors);

  // spec
  if (charter.spec === undefined) {
    errors.push("$.spec: missing required field");
  } else if (charter.spec !== CHARTER_SPEC) {
    errors.push(`$.spec: expected ${JSON.stringify(CHARTER_SPEC)}, got ${JSON.stringify(charter.spec)}`);
  }

  // id (geo/2 grammar: ^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$)
  if (charter.id === undefined) {
    errors.push("$.id: missing required field");
  } else if (typeof charter.id !== "string") {
    errors.push("$.id: expected string");
  } else if (!validId(charter.id)) {
    errors.push(`$.id: ${JSON.stringify(charter.id)} does not match geo/2 id grammar`);
  }

  // version & title
  requireNonBlankString(charter, "version", "$", errors, { minLen: 1, maxLen: 64 });
  requireNonBlankString(charter, "title", "$", errors, { minLen: 3, maxLen: 200 });

  // owner
  const owner = requireObject(charter, "owner", "$", errors);
  if (owner) {
    checkUnknownKeys(owner, OWNER_KEYS, "$.owner", errors);
    requireNonBlankString(owner, "role", "$.owner", errors);
    requireNonBlankString(owner, "approval_system", "$.owner", errors);
    requireNonBlankString(owner, "contact", "$.owner", errors);
  }

  // action
  const action = requireObject(charter, "action", "$", errors);
  if (action) {
    checkUnknownKeys(action, ACTION_KEYS, "$.action", errors);
    requireNonBlankString(action, "name", "$.action", errors);
    requireNonBlankString(action, "target", "$.action", errors);
    requireNonBlankString(action, "system_of_record", "$.action", errors);
    requireNonBlankString(action, "description", "$.action", errors);
  }

  // autonomy
  const autonomy = requireObject(charter, "autonomy", "$", errors);
  if (autonomy) {
    checkUnknownKeys(autonomy, AUTONOMY_KEYS, "$.autonomy", errors);
    checkStringArray(autonomy, "allow", "$.autonomy", errors, { required: true, minItems: 1 });
    checkStringArray(autonomy, "require_human", "$.autonomy", errors, { required: true });
    checkStringArray(autonomy, "forbid", "$.autonomy", errors, { required: true, minItems: 1 });
    if (autonomy.on_unknown_outcome === undefined) {
      errors.push("$.autonomy.on_unknown_outcome: missing required field");
    } else {
      checkEnum(
        autonomy.on_unknown_outcome,
        CHARTER_UNKNOWN_OUTCOME_POLICIES,
        "$.autonomy.on_unknown_outcome",
        errors,
      );
    }

    if ("simplex_fallback" in autonomy && autonomy.simplex_fallback !== undefined) {
      if (!isPlainObject(autonomy.simplex_fallback)) {
        errors.push("$.autonomy.simplex_fallback: expected object");
      } else {
        const fb = autonomy.simplex_fallback;
        checkUnknownKeys(fb, SIMPLEX_FALLBACK_KEYS, "$.autonomy.simplex_fallback", errors);
        requireNonBlankString(fb, "target", "$.autonomy.simplex_fallback", errors);
        if (fb.mode === undefined) {
          errors.push("$.autonomy.simplex_fallback.mode: missing required field");
        } else {
          checkEnum(fb.mode, CHARTER_FALLBACK_MODES, "$.autonomy.simplex_fallback.mode", errors);
        }
        checkStringArray(fb, "triggers", "$.autonomy.simplex_fallback", errors, {
          required: true,
          minItems: 1,
          uniqueItems: true,
          allowedValues: CHARTER_FALLBACK_TRIGGERS,
        });
        if ("description" in fb && fb.description !== undefined) {
          requireNonBlankString(fb, "description", "$.autonomy.simplex_fallback", errors);
        }
      }
    }

    if ("hardware_approval" in autonomy && autonomy.hardware_approval !== undefined) {
      if (!isPlainObject(autonomy.hardware_approval)) {
        errors.push("$.autonomy.hardware_approval: expected object");
      } else {
        const hw = autonomy.hardware_approval;
        checkUnknownKeys(hw, HARDWARE_APPROVAL_KEYS, "$.autonomy.hardware_approval", errors);
        const hwRequired = requireBool(hw, "required", "$.autonomy.hardware_approval", errors);
        const methods = checkStringArray(hw, "methods", "$.autonomy.hardware_approval", errors, {
          required: false,
          minItems: 1,
          uniqueItems: true,
          allowedValues: CHARTER_HARDWARE_APPROVAL_METHODS,
        });
        if (hwRequired === true && (!methods || methods.length === 0)) {
          errors.push(
            "$.autonomy.hardware_approval.methods: required when hardware_approval.required is true",
          );
        }
        if ("rp_id" in hw && hw.rp_id !== undefined) {
          requireNonBlankString(hw, "rp_id", "$.autonomy.hardware_approval", errors);
        }
      }
    }
  }

  // modules (required object, optional sub-modules)
  const modules = requireObject(charter, "modules", "$", errors);
  let signingEnabled = false;
  let signingSuite: string | undefined;
  if (modules) {
    checkUnknownKeys(modules, MODULES_KEYS, "$.modules", errors);

    if ("memory" in modules && modules.memory !== undefined) {
      if (!isPlainObject(modules.memory)) {
        errors.push("$.modules.memory: expected object");
      } else {
        checkUnknownKeys(modules.memory, MEMORY_KEYS, "$.modules.memory", errors);
        requireBool(modules.memory, "enabled", "$.modules.memory", errors);
        optionalEnum(modules.memory, "scope", CHARTER_MEMORY_SCOPES, "$.modules.memory", errors);
        optionalInteger(modules.memory, "max_retention_days", "$.modules.memory", 0, errors);
        optionalBool(modules.memory, "provenance_required", "$.modules.memory", errors);
      }
    }

    if ("privacy" in modules && modules.privacy !== undefined) {
      if (!isPlainObject(modules.privacy)) {
        errors.push("$.modules.privacy: expected object");
      } else {
        checkUnknownKeys(modules.privacy, PRIVACY_KEYS, "$.modules.privacy", errors);
        requireBool(modules.privacy, "enabled", "$.modules.privacy", errors);
        checkStringArray(modules.privacy, "redact_fields", "$.modules.privacy", errors, {
          required: false,
        });
        optionalEnum(
          modules.privacy,
          "evidence_visibility",
          CHARTER_PRIVACY_VISIBILITIES,
          "$.modules.privacy",
          errors,
        );
        optionalBool(modules.privacy, "block_secret_egress", "$.modules.privacy", errors);
      }
    }

    if ("signing" in modules && modules.signing !== undefined) {
      if (!isPlainObject(modules.signing)) {
        errors.push("$.modules.signing: expected object");
      } else {
        checkUnknownKeys(modules.signing, SIGNING_KEYS, "$.modules.signing", errors);
        signingEnabled = requireBool(modules.signing, "enabled", "$.modules.signing", errors) === true;
        signingSuite = optionalEnum(
          modules.signing,
          "suite",
          CHARTER_SIGNING_SUITES,
          "$.modules.signing",
          errors,
        );
        optionalEnum(modules.signing, "profile", CHARTER_SIGNING_PROFILES, "$.modules.signing", errors);
        optionalEnum(
          modules.signing,
          "tee_attestation",
          CHARTER_TEE_ATTESTATIONS,
          "$.modules.signing",
          errors,
        );
      }
    }
  }

  // tests
  const tests = requireObject(charter, "tests", "$", errors);
  if (tests) {
    checkUnknownKeys(tests, TESTS_KEYS, "$.tests", errors);
    checkStringArray(tests, "required_faults", "$.tests", errors, {
      required: true,
      minItems: 1,
      uniqueItems: true,
      allowedValues: CHARTER_REQUIRED_FAULTS,
    });
    const runner = requireObject(tests, "runner", "$.tests", errors);
    if (runner) {
      checkUnknownKeys(runner, RUNNER_KEYS, "$.tests.runner", errors);
      if (runner.kind === undefined) {
        errors.push("$.tests.runner.kind: missing required field");
      } else {
        checkEnum(runner.kind, CHARTER_RUNNER_KINDS, "$.tests.runner.kind", errors);
      }
      requireNonBlankString(runner, "command", "$.tests.runner", errors);
      optionalBool(runner, "doubles_only", "$.tests.runner", errors);
      optionalInteger(runner, "timeout_seconds", "$.tests.runner", 1, errors);
    }
  }

  // coverage (Honesty Invariant: exclusions MUST be non-empty)
  const coverage = requireObject(charter, "coverage", "$", errors);
  if (coverage) {
    checkUnknownKeys(coverage, COVERAGE_KEYS, "$.coverage", errors);
    checkStringArray(coverage, "covered_paths", "$.coverage", errors, {
      required: true,
      minItems: 1,
    });
    checkStringArray(coverage, "exclusions", "$.coverage", errors, {
      required: true,
      minItems: 1,
      emptyMessage:
        "$.coverage.exclusions: must contain at least 1 non-empty exclusion (Honesty Invariant)",
    });
  }

  // target_level + G4 signing invariant
  let targetLevel: CharterAssuranceLevel | undefined;
  if (charter.target_level === undefined) {
    errors.push("$.target_level: missing required field");
  } else {
    targetLevel = checkEnum(charter.target_level, CHARTER_ASSURANCE_LEVELS, "$.target_level", errors);
  }
  if (targetLevel === "G4") {
    if (!signingEnabled) {
      errors.push("$.modules.signing.enabled: target_level G4 requires modules.signing.enabled === true");
    } else if (!signingSuite || signingSuite.trim().length === 0) {
      errors.push("$.modules.signing.suite: target_level G4 requires a non-empty modules.signing.suite");
    }
  }

  // Optional ADR-0072 AuthorityLease defaults and vector caps
  if ("leases" in charter && charter.leases !== undefined) {
    if (!isPlainObject(charter.leases)) {
      errors.push("$.leases: expected object");
    } else {
      const leases = charter.leases;
      checkUnknownKeys(leases, LEASES_KEYS, "$.leases", errors);
      const defTtl = optionalInteger(leases, "default_ttl_seconds", "$.leases", 1, errors);
      const maxTtl = optionalInteger(leases, "max_ttl_seconds", "$.leases", 1, errors);
      optionalBool(leases, "allow_attenuation", "$.leases", errors);
      if (defTtl !== undefined && maxTtl !== undefined && defTtl > maxTtl) {
        errors.push("$.leases.default_ttl_seconds: must be <= $.leases.max_ttl_seconds");
      }
      if ("resource_caps" in leases && leases.resource_caps !== undefined) {
        if (!isPlainObject(leases.resource_caps)) {
          errors.push("$.leases.resource_caps: expected object");
        } else {
          const caps = leases.resource_caps;
          checkUnknownKeys(caps, RESOURCE_CAPS_KEYS, "$.leases.resource_caps", errors);
          for (const capKey of RESOURCE_CAPS_KEYS) {
            optionalInteger(caps, capKey, "$.leases.resource_caps", 0, errors);
          }
        }
      }
    }
  }

  // Optional ADR-0072 input-freshness watchdog ceiling
  if ("freshness" in charter && charter.freshness !== undefined) {
    if (!isPlainObject(charter.freshness)) {
      errors.push("$.freshness: expected object");
    } else {
      const fresh = charter.freshness;
      checkUnknownKeys(fresh, FRESHNESS_KEYS, "$.freshness", errors);
      if (fresh.max_staleness_ms === undefined) {
        errors.push("$.freshness.max_staleness_ms: missing required field");
      } else {
        optionalInteger(fresh, "max_staleness_ms", "$.freshness", 1, errors);
      }
      optionalBool(fresh, "require_snapshot_match", "$.freshness", errors);
    }
  }

  // Optional ADR-0072 category-scoped circuit-breaker tags
  if ("revocation_categories" in charter && charter.revocation_categories !== undefined) {
    checkStringArray(charter, "revocation_categories", "$", errors, {
      required: false,
      minItems: 1,
      uniqueItems: true,
    });
  }

  if (errors.length > 0) {
    throw new CharterValidationError(errors);
  }
  return charter as unknown as Charter;
}

function astToPlain(node: Json): unknown {
  if (node === null || typeof node === "boolean" || typeof node === "string") {
    return node;
  }
  if (node instanceof JNum) {
    // Reject non-integer JSON numeric literals (such as 1.0 or 1e2) where
    // schema integers are required, matching Rust serde_json and Go encoding/json.
    if (INT_LEX_RE.test(node.lex)) {
      const n = Number(node.lex);
      if (Number.isSafeInteger(n)) return n;
    }
    const f = Number(node.lex);
    return Number.isInteger(f) ? Number.NaN : f;
  }
  if (Array.isArray(node)) {
    return node.map(astToPlain);
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const [k, v] of node.m) {
    out[k] = astToPlain(v);
  }
  return out;
}

/**
 * Strictly parses a `geometer.charter/1` JSON string and validates every schema
 * and semantic rule.
 *
 * Unlike `JSON.parse`, this parser rejects duplicate object keys, lone
 * surrogates, trailing data, and excessive nesting depth.
 */
export function parseCharter(rawJson: string): Charter {
  if (typeof rawJson !== "string") {
    throw new CharterValidationError(["$: rawJson must be a string"]);
  }
  let ast: Json;
  try {
    ast = parse(enc.encode(rawJson));
  } catch (err) {
    const message = err instanceof DecodeError || err instanceof Error ? err.message : String(err);
    throw new CharterValidationError([message], { cause: err });
  }
  return validateCharter(astToPlain(ast));
}

function charterToCanonicalAst(c: Charter): Json {
  const modulesMap = new Map<string, Json>();

  if (c.modules.memory !== undefined) {
    const m = new Map<string, Json>([["enabled", c.modules.memory.enabled]]);
    if (c.modules.memory.scope !== undefined) m.set("scope", c.modules.memory.scope);
    if (c.modules.memory.max_retention_days !== undefined) {
      m.set("max_retention_days", new JNum(String(c.modules.memory.max_retention_days)));
    }
    if (c.modules.memory.provenance_required !== undefined) {
      m.set("provenance_required", c.modules.memory.provenance_required);
    }
    modulesMap.set("memory", new JObj(m));
  }

  if (c.modules.privacy !== undefined) {
    const p = new Map<string, Json>([["enabled", c.modules.privacy.enabled]]);
    // Omit empty redact_fields to match Go `omitempty` and Rust `skip_serializing_if = "Vec::is_empty"`.
    if (c.modules.privacy.redact_fields && c.modules.privacy.redact_fields.length > 0) {
      p.set("redact_fields", [...c.modules.privacy.redact_fields]);
    }
    if (c.modules.privacy.evidence_visibility !== undefined) {
      p.set("evidence_visibility", c.modules.privacy.evidence_visibility);
    }
    if (c.modules.privacy.block_secret_egress !== undefined) {
      p.set("block_secret_egress", c.modules.privacy.block_secret_egress);
    }
    modulesMap.set("privacy", new JObj(p));
  }

  if (c.modules.signing !== undefined) {
    const s = new Map<string, Json>([["enabled", c.modules.signing.enabled]]);
    if (c.modules.signing.suite !== undefined) s.set("suite", c.modules.signing.suite);
    if (c.modules.signing.profile !== undefined) s.set("profile", c.modules.signing.profile);
    if (c.modules.signing.tee_attestation !== undefined) {
      s.set("tee_attestation", c.modules.signing.tee_attestation);
    }
    modulesMap.set("signing", new JObj(s));
  }

  const runnerMap = new Map<string, Json>([
    ["kind", c.tests.runner.kind],
    ["command", c.tests.runner.command],
  ]);
  if (c.tests.runner.doubles_only !== undefined) {
    runnerMap.set("doubles_only", c.tests.runner.doubles_only);
  }
  if (c.tests.runner.timeout_seconds !== undefined) {
    runnerMap.set("timeout_seconds", new JNum(String(c.tests.runner.timeout_seconds)));
  }

  const autonomyMap = new Map<string, Json>([
    ["allow", [...c.autonomy.allow]],
    ["require_human", [...c.autonomy.require_human]],
    ["forbid", [...c.autonomy.forbid]],
    ["on_unknown_outcome", c.autonomy.on_unknown_outcome],
  ]);
  if (c.autonomy.simplex_fallback !== undefined) {
    const fb = new Map<string, Json>([
      ["target", c.autonomy.simplex_fallback.target],
      ["mode", c.autonomy.simplex_fallback.mode],
      ["triggers", [...c.autonomy.simplex_fallback.triggers]],
    ]);
    if (c.autonomy.simplex_fallback.description !== undefined) {
      fb.set("description", c.autonomy.simplex_fallback.description);
    }
    autonomyMap.set("simplex_fallback", new JObj(fb));
  }
  if (c.autonomy.hardware_approval !== undefined) {
    const hw = new Map<string, Json>([["required", c.autonomy.hardware_approval.required]]);
    if (c.autonomy.hardware_approval.methods !== undefined) {
      hw.set("methods", [...c.autonomy.hardware_approval.methods]);
    }
    if (c.autonomy.hardware_approval.rp_id !== undefined) {
      hw.set("rp_id", c.autonomy.hardware_approval.rp_id);
    }
    autonomyMap.set("hardware_approval", new JObj(hw));
  }

  const rootMap = new Map<string, Json>([
    ["spec", c.spec],
    ["id", c.id],
    ["version", c.version],
    ["title", c.title],
    [
      "owner",
      new JObj(
        new Map<string, Json>([
          ["role", c.owner.role],
          ["approval_system", c.owner.approval_system],
          ["contact", c.owner.contact],
        ]),
      ),
    ],
    [
      "action",
      new JObj(
        new Map<string, Json>([
          ["name", c.action.name],
          ["target", c.action.target],
          ["system_of_record", c.action.system_of_record],
          ["description", c.action.description],
        ]),
      ),
    ],
    ["autonomy", new JObj(autonomyMap)],
    ["modules", new JObj(modulesMap)],
    [
      "tests",
      new JObj(
        new Map<string, Json>([
          ["required_faults", [...c.tests.required_faults]],
          ["runner", new JObj(runnerMap)],
        ]),
      ),
    ],
    [
      "coverage",
      new JObj(
        new Map<string, Json>([
          ["covered_paths", [...c.coverage.covered_paths]],
          ["exclusions", [...c.coverage.exclusions]],
        ]),
      ),
    ],
    ["target_level", c.target_level],
  ]);

  if (c.leases !== undefined) {
    const l = new Map<string, Json>();
    if (c.leases.default_ttl_seconds !== undefined) {
      l.set("default_ttl_seconds", new JNum(String(c.leases.default_ttl_seconds)));
    }
    if (c.leases.max_ttl_seconds !== undefined) {
      l.set("max_ttl_seconds", new JNum(String(c.leases.max_ttl_seconds)));
    }
    if (c.leases.allow_attenuation !== undefined) {
      l.set("allow_attenuation", c.leases.allow_attenuation);
    }
    if (c.leases.resource_caps !== undefined) {
      const caps = new Map<string, Json>();
      const rc = c.leases.resource_caps;
      if (rc.currency_minor_units !== undefined) {
        caps.set("currency_minor_units", new JNum(String(rc.currency_minor_units)));
      }
      if (rc.effect_count !== undefined) caps.set("effect_count", new JNum(String(rc.effect_count)));
      if (rc.llm_tokens !== undefined) caps.set("llm_tokens", new JNum(String(rc.llm_tokens)));
      if (rc.compute_ms !== undefined) caps.set("compute_ms", new JNum(String(rc.compute_ms)));
      if (rc.records_read !== undefined) caps.set("records_read", new JNum(String(rc.records_read)));
      l.set("resource_caps", new JObj(caps));
    }
    rootMap.set("leases", new JObj(l));
  }
  if (c.freshness !== undefined) {
    const f = new Map<string, Json>([
      ["max_staleness_ms", new JNum(String(c.freshness.max_staleness_ms))],
    ]);
    if (c.freshness.require_snapshot_match !== undefined) {
      f.set("require_snapshot_match", c.freshness.require_snapshot_match);
    }
    rootMap.set("freshness", new JObj(f));
  }
  if (c.revocation_categories !== undefined) {
    rootMap.set("revocation_categories", [...c.revocation_categories]);
  }

  return new JObj(rootMap);
}

/**
 * Returns the compact, UTF-8-byte-key-sorted canonical JSON string for `charter`
 * after validating it against `geometer.charter/1`.
 */
export function canonicalCharterJson(charter: Charter): string {
  const valid = validateCharter(charter);
  return dec.decode(toCanonical(charterToCanonicalAst(valid)));
}

/**
 * Computes the deterministic content digest (`sha256:<64-lowercase-hex>`) over
 * {@link canonicalCharterJson}.
 */
export function charterDigest(charter: Charter): string {
  const canonicalBytes = enc.encode(canonicalCharterJson(charter));
  return "sha256:" + createHash("sha256").update(canonicalBytes).digest("hex");
}
