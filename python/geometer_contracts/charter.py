"""Geometer Charter (``geometer.charter/1``) parser, validator, and canonicalizer.

Pure Python standard-library implementation conforming to:
  - Schema: ``geometer-spec/charter/geometer-charter.v1.schema.json``
  - Conformance vectors: ``geometer-spec/charter/vectors.json``

Canonical JSON serialization and ``sha256:<64-lowercase-hex>`` Charter digests
match the Rust (``geo-charter``), Go (``geocharter``), and TypeScript
(``@geometer/contracts``) implementations byte-for-byte.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Mapping
from typing import Any

# Fixed schema version identifier for Geometer Charter v1.
CHARTER_SPEC = "geometer.charter/1"

# Cumulative Geometer Assurance Levels (G1 Declared through G4 Reconciled).
CHARTER_ASSURANCE_LEVELS: tuple[str, ...] = ("G1", "G2", "G3", "G4")

# Fail-closed policies permitted on uncertain outcomes (blind retry is deliberately omitted).
CHARTER_UNKNOWN_OUTCOME_POLICIES: tuple[str, ...] = (
    "hold_for_human",
    "deny",
    "reconcile_first",
    "escalate_and_freeze",
)

# Allowed isolation scopes for persistent agent memory.
CHARTER_MEMORY_SCOPES: tuple[str, ...] = (
    "none",
    "session_only",
    "tenant_isolated",
    "task_scoped",
)

# Allowed visibility tiers for exported evidence payloads.
CHARTER_PRIVACY_VISIBILITIES: tuple[str, ...] = (
    "private",
    "restricted_auditor",
    "redacted_public",
)

# Allowed cryptographic signature suites for G4 Proof Envelopes.
CHARTER_SIGNING_SUITES: tuple[str, ...] = (
    "ed25519",
    "ml-dsa-65",
    "ed25519+ml-dsa-65",
)

# Allowed geometer.envelope/1 domain signing profiles.
CHARTER_SIGNING_PROFILES: tuple[str, ...] = (
    "core",
    "commerce",
    "markets",
    "memory",
    "privacy",
    "quantum",
    "custom",
)

# Allowed hardware enclave attestation types.
CHARTER_TEE_ATTESTATIONS: tuple[str, ...] = (
    "none",
    "amd-sev-snp",
    "intel-tdx",
)

# Allowed fault classes and agent perturbations for G2 crash-testing.
CHARTER_REQUIRED_FAULTS: tuple[str, ...] = (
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
)

# Allowed G2 test/exploration harness runner kinds.
CHARTER_RUNNER_KINDS: tuple[str, ...] = (
    "geometer-explore",
    "pytest",
    "cargo-test",
    "vitest",
    "go-test",
    "custom",
)

# Allowed deterministic Simplex fallback modes (ADR-0072).
CHARTER_FALLBACK_MODES: tuple[str, ...] = (
    "deterministic_handler",
    "reduce_only",
    "read_only_fallback",
    "reconcile_lookup",
)

# Allowed operational triggers activating a Simplex fallback (ADR-0072).
CHARTER_FALLBACK_TRIGGERS: tuple[str, ...] = (
    "unknown_outcome",
    "boundary_breach",
    "stale_context",
    "budget_exhausted",
    "model_timeout",
    "category_revoked",
)

# Allowed call-bound hardware approval cryptographic suites (ADR-0072).
CHARTER_HARDWARE_APPROVAL_METHODS: tuple[str, ...] = (
    "webauthn_es256",
    "webauthn_ed25519",
    "ed25519_key",
)

_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}", re.ASCII)

_ROOT_KEYS = frozenset(
    {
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
    }
)
_OWNER_KEYS = frozenset({"role", "approval_system", "contact"})
_ACTION_KEYS = frozenset({"name", "target", "system_of_record", "description"})
_AUTONOMY_KEYS = frozenset(
    {
        "allow",
        "require_human",
        "forbid",
        "on_unknown_outcome",
        "simplex_fallback",
        "hardware_approval",
    }
)
_SIMPLEX_FALLBACK_KEYS = frozenset({"target", "mode", "triggers", "description"})
_HARDWARE_APPROVAL_KEYS = frozenset({"required", "methods", "rp_id"})
_LEASES_KEYS = frozenset(
    {"default_ttl_seconds", "max_ttl_seconds", "allow_attenuation", "resource_caps"}
)
_RESOURCE_CAPS_KEYS = frozenset(
    {"currency_minor_units", "effect_count", "llm_tokens", "compute_ms", "records_read"}
)
_FRESHNESS_KEYS = frozenset({"max_staleness_ms", "require_snapshot_match"})
_MODULES_KEYS = frozenset({"memory", "privacy", "signing"})
_MEMORY_KEYS = frozenset({"enabled", "scope", "max_retention_days", "provenance_required"})
_PRIVACY_KEYS = frozenset(
    {"enabled", "redact_fields", "evidence_visibility", "block_secret_egress"}
)
_SIGNING_KEYS = frozenset({"enabled", "suite", "profile", "tee_attestation"})
_TESTS_KEYS = frozenset({"required_faults", "runner"})
_RUNNER_KEYS = frozenset({"kind", "command", "doubles_only", "timeout_seconds"})
_COVERAGE_KEYS = frozenset({"covered_paths", "exclusions"})


class CharterValidationError(ValueError):
    """Raised when Charter JSON parsing or schema/semantic validation fails.

    Attributes:
        errors: Tuple of all schema and semantic violation strings found.
    """

    def __init__(self, errors: list[str] | tuple[str, ...]) -> None:
        self.errors: tuple[str, ...] = tuple(errors)
        super().__init__(f"invalid {CHARTER_SPEC}: {'; '.join(self.errors)}")


def _is_strict_int(val: Any) -> bool:
    # In Python bool is a subclass of int, so exclude booleans explicitly.
    return isinstance(val, int) and not isinstance(val, bool)


def _no_duplicate_keys_hook(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError(f"duplicate JSON object key {key!r}")
        obj[key] = value
    return obj


def _reject_nonstandard_constant(token: str) -> Any:
    raise ValueError(f"non-standard JSON numeric constant {token!r} is not allowed")


def _check_unknown_keys(
    obj: Mapping[str, Any],
    allowed: frozenset[str],
    path: str,
    errors: list[str],
) -> None:
    for key in obj:
        if not isinstance(key, str):
            errors.append(f"{path}: object keys must be strings")
        elif key not in allowed:
            errors.append(f"{path}: unknown field {key!r}")


def _require_object(
    parent: Mapping[str, Any],
    key: str,
    path: str,
    errors: list[str],
) -> Mapping[str, Any] | None:
    if key not in parent:
        errors.append(f"{path}.{key}: missing required field")
        return None
    val = parent[key]
    if not isinstance(val, dict):
        errors.append(f"{path}.{key}: expected object")
        return None
    return val


def _require_non_blank_str(
    parent: Mapping[str, Any],
    key: str,
    path: str,
    errors: list[str],
    *,
    min_len: int | None = None,
    max_len: int | None = None,
) -> str | None:
    if key not in parent:
        errors.append(f"{path}.{key}: missing required field")
        return None
    val = parent[key]
    if not isinstance(val, str):
        errors.append(f"{path}.{key}: expected string")
        return None
    if not val.strip():
        errors.append(f"{path}.{key}: must be non-empty and non-whitespace")
        return val
    if min_len is not None and len(val) < min_len:
        errors.append(f"{path}.{key}: length {len(val)} < minimum {min_len}")
    if max_len is not None and len(val) > max_len:
        errors.append(f"{path}.{key}: length {len(val)} > maximum {max_len}")
    return val


def _require_bool(
    parent: Mapping[str, Any],
    key: str,
    path: str,
    errors: list[str],
) -> bool | None:
    if key not in parent:
        errors.append(f"{path}.{key}: missing required field")
        return None
    val = parent[key]
    if not isinstance(val, bool):
        errors.append(f"{path}.{key}: expected boolean")
        return None
    return val


def _optional_bool(
    parent: Mapping[str, Any],
    key: str,
    path: str,
    errors: list[str],
) -> None:
    if key not in parent:
        return
    if not isinstance(parent[key], bool):
        errors.append(f"{path}.{key}: expected boolean")


def _optional_int(
    parent: Mapping[str, Any],
    key: str,
    path: str,
    minimum: int,
    errors: list[str],
) -> None:
    if key not in parent:
        return
    val = parent[key]
    if not _is_strict_int(val):
        errors.append(f"{path}.{key}: expected integer")
        return
    if val < minimum:
        errors.append(f"{path}.{key}: value {val} < minimum {minimum}")


def _check_enum(
    val: Any,
    allowed: tuple[str, ...],
    path: str,
    errors: list[str],
) -> str | None:
    if not isinstance(val, str):
        errors.append(f"{path}: expected string")
        return None
    if val not in allowed:
        errors.append(f"{path}: value {val!r} is not allowed")
        return None
    return val


def _optional_enum(
    parent: Mapping[str, Any],
    key: str,
    allowed: tuple[str, ...],
    path: str,
    errors: list[str],
) -> str | None:
    if key not in parent:
        return None
    return _check_enum(parent[key], allowed, f"{path}.{key}", errors)


def _check_string_array(
    parent: Mapping[str, Any],
    key: str,
    path: str,
    errors: list[str],
    *,
    required: bool,
    min_items: int | None = None,
    unique_items: bool = False,
    allowed_values: tuple[str, ...] | None = None,
    empty_message: str | None = None,
) -> None:
    full_path = f"{path}.{key}"
    if key not in parent:
        if required:
            errors.append(f"{full_path}: missing required field")
        return
    val = parent[key]
    if not isinstance(val, list):
        errors.append(f"{full_path}: expected array")
        return
    if min_items is not None and len(val) < min_items:
        errors.append(
            empty_message or f"{full_path}: must contain at least {min_items} item(s)"
        )
    seen: set[str] = set()
    for idx, item in enumerate(val):
        if not isinstance(item, str):
            errors.append(f"{full_path}[{idx}]: expected string")
            continue
        if not item.strip():
            errors.append(f"{full_path}[{idx}]: must be non-empty and non-whitespace")
        if allowed_values is not None and item not in allowed_values:
            errors.append(f"{full_path}[{idx}]: unknown value {item!r}")
        if unique_items:
            if item in seen:
                errors.append(f"{full_path}[{idx}]: duplicate item {item!r}")
            seen.add(item)


def validate_charter(charter: Any) -> dict[str, Any]:
    """Validate an in-memory Charter mapping against ``geometer.charter/1``.

    Enforces strict ``additionalProperties: false`` at every nesting level,
    all enum and type constraints, the ``geo/2`` identifier grammar, non-empty
    ``coverage.exclusions`` (Honesty Invariant), and G4 cryptographic signing
    requirements (``modules.signing.enabled == True`` and non-empty ``suite``).

    Raises :class:`CharterValidationError` with all discovered issues on failure.
    Returns ``charter`` when valid.
    """
    if not isinstance(charter, dict):
        raise CharterValidationError(["$: charter root must be a JSON object"])

    errors: list[str] = []
    _check_unknown_keys(charter, _ROOT_KEYS, "$", errors)

    # spec
    if "spec" not in charter:
        errors.append("$.spec: missing required field")
    elif charter["spec"] != CHARTER_SPEC:
        errors.append(f"$.spec: expected {CHARTER_SPEC!r}, got {charter['spec']!r}")

    # id (geo/2 grammar)
    if "id" not in charter:
        errors.append("$.id: missing required field")
    elif not isinstance(charter["id"], str):
        errors.append("$.id: expected string")
    elif not (charter["id"].isascii() and _ID_RE.fullmatch(charter["id"]) is not None):
        errors.append(f"$.id: {charter['id']!r} does not match geo/2 id grammar")

    # version & title
    _require_non_blank_str(charter, "version", "$", errors, min_len=1, max_len=64)
    _require_non_blank_str(charter, "title", "$", errors, min_len=3, max_len=200)

    # owner
    owner = _require_object(charter, "owner", "$", errors)
    if owner is not None:
        _check_unknown_keys(owner, _OWNER_KEYS, "$.owner", errors)
        _require_non_blank_str(owner, "role", "$.owner", errors)
        _require_non_blank_str(owner, "approval_system", "$.owner", errors)
        _require_non_blank_str(owner, "contact", "$.owner", errors)

    # action
    action = _require_object(charter, "action", "$", errors)
    if action is not None:
        _check_unknown_keys(action, _ACTION_KEYS, "$.action", errors)
        _require_non_blank_str(action, "name", "$.action", errors)
        _require_non_blank_str(action, "target", "$.action", errors)
        _require_non_blank_str(action, "system_of_record", "$.action", errors)
        _require_non_blank_str(action, "description", "$.action", errors)

    # autonomy
    autonomy = _require_object(charter, "autonomy", "$", errors)
    if autonomy is not None:
        _check_unknown_keys(autonomy, _AUTONOMY_KEYS, "$.autonomy", errors)
        _check_string_array(autonomy, "allow", "$.autonomy", errors, required=True, min_items=1)
        _check_string_array(autonomy, "require_human", "$.autonomy", errors, required=True)
        _check_string_array(autonomy, "forbid", "$.autonomy", errors, required=True, min_items=1)
        if "on_unknown_outcome" not in autonomy:
            errors.append("$.autonomy.on_unknown_outcome: missing required field")
        else:
            _check_enum(
                autonomy["on_unknown_outcome"],
                CHARTER_UNKNOWN_OUTCOME_POLICIES,
                "$.autonomy.on_unknown_outcome",
                errors,
            )

        # Optional ADR-0072 Simplex fallback configuration
        if "simplex_fallback" in autonomy:
            fb = autonomy["simplex_fallback"]
            if not isinstance(fb, dict):
                errors.append("$.autonomy.simplex_fallback: expected object")
            else:
                _check_unknown_keys(
                    fb, _SIMPLEX_FALLBACK_KEYS, "$.autonomy.simplex_fallback", errors
                )
                _require_non_blank_str(fb, "target", "$.autonomy.simplex_fallback", errors)
                if "mode" not in fb:
                    errors.append("$.autonomy.simplex_fallback.mode: missing required field")
                else:
                    _check_enum(
                        fb["mode"],
                        CHARTER_FALLBACK_MODES,
                        "$.autonomy.simplex_fallback.mode",
                        errors,
                    )
                _check_string_array(
                    fb,
                    "triggers",
                    "$.autonomy.simplex_fallback",
                    errors,
                    required=True,
                    min_items=1,
                    unique_items=True,
                    allowed_values=CHARTER_FALLBACK_TRIGGERS,
                )
                if "description" in fb:
                    _require_non_blank_str(
                        fb, "description", "$.autonomy.simplex_fallback", errors
                    )

        # Optional ADR-0072 call-bound hardware approval configuration
        if "hardware_approval" in autonomy:
            hw = autonomy["hardware_approval"]
            if not isinstance(hw, dict):
                errors.append("$.autonomy.hardware_approval: expected object")
            else:
                _check_unknown_keys(
                    hw, _HARDWARE_APPROVAL_KEYS, "$.autonomy.hardware_approval", errors
                )
                hw_required = _require_bool(
                    hw, "required", "$.autonomy.hardware_approval", errors
                )
                _check_string_array(
                    hw,
                    "methods",
                    "$.autonomy.hardware_approval",
                    errors,
                    required=False,
                    min_items=1,
                    unique_items=True,
                    allowed_values=CHARTER_HARDWARE_APPROVAL_METHODS,
                )
                if hw_required is True and (
                    "methods" not in hw
                    or not isinstance(hw["methods"], list)
                    or len(hw["methods"]) == 0
                ):
                    errors.append(
                        "$.autonomy.hardware_approval.methods: required when hardware_approval.required is true"
                    )
                if "rp_id" in hw:
                    _require_non_blank_str(hw, "rp_id", "$.autonomy.hardware_approval", errors)

    # modules
    modules = _require_object(charter, "modules", "$", errors)
    signing_enabled = False
    signing_suite: str | None = None
    if modules is not None:
        _check_unknown_keys(modules, _MODULES_KEYS, "$.modules", errors)

        if "memory" in modules:
            mem = modules["memory"]
            if not isinstance(mem, dict):
                errors.append("$.modules.memory: expected object")
            else:
                _check_unknown_keys(mem, _MEMORY_KEYS, "$.modules.memory", errors)
                _require_bool(mem, "enabled", "$.modules.memory", errors)
                _optional_enum(mem, "scope", CHARTER_MEMORY_SCOPES, "$.modules.memory", errors)
                _optional_int(mem, "max_retention_days", "$.modules.memory", 0, errors)
                _optional_bool(mem, "provenance_required", "$.modules.memory", errors)

        if "privacy" in modules:
            priv = modules["privacy"]
            if not isinstance(priv, dict):
                errors.append("$.modules.privacy: expected object")
            else:
                _check_unknown_keys(priv, _PRIVACY_KEYS, "$.modules.privacy", errors)
                _require_bool(priv, "enabled", "$.modules.privacy", errors)
                _check_string_array(
                    priv, "redact_fields", "$.modules.privacy", errors, required=False
                )
                _optional_enum(
                    priv,
                    "evidence_visibility",
                    CHARTER_PRIVACY_VISIBILITIES,
                    "$.modules.privacy",
                    errors,
                )
                _optional_bool(priv, "block_secret_egress", "$.modules.privacy", errors)

        if "signing" in modules:
            sign = modules["signing"]
            if not isinstance(sign, dict):
                errors.append("$.modules.signing: expected object")
            else:
                _check_unknown_keys(sign, _SIGNING_KEYS, "$.modules.signing", errors)
                signing_enabled = _require_bool(sign, "enabled", "$.modules.signing", errors) is True
                signing_suite = _optional_enum(
                    sign, "suite", CHARTER_SIGNING_SUITES, "$.modules.signing", errors
                )
                _optional_enum(
                    sign, "profile", CHARTER_SIGNING_PROFILES, "$.modules.signing", errors
                )
                _optional_enum(
                    sign,
                    "tee_attestation",
                    CHARTER_TEE_ATTESTATIONS,
                    "$.modules.signing",
                    errors,
                )

    # tests
    tests = _require_object(charter, "tests", "$", errors)
    if tests is not None:
        _check_unknown_keys(tests, _TESTS_KEYS, "$.tests", errors)
        _check_string_array(
            tests,
            "required_faults",
            "$.tests",
            errors,
            required=True,
            min_items=1,
            unique_items=True,
            allowed_values=CHARTER_REQUIRED_FAULTS,
        )
        runner = _require_object(tests, "runner", "$.tests", errors)
        if runner is not None:
            _check_unknown_keys(runner, _RUNNER_KEYS, "$.tests.runner", errors)
            if "kind" not in runner:
                errors.append("$.tests.runner.kind: missing required field")
            else:
                _check_enum(runner["kind"], CHARTER_RUNNER_KINDS, "$.tests.runner.kind", errors)
            _require_non_blank_str(runner, "command", "$.tests.runner", errors)
            _optional_bool(runner, "doubles_only", "$.tests.runner", errors)
            _optional_int(runner, "timeout_seconds", "$.tests.runner", 1, errors)

    # coverage (Honesty Invariant: exclusions MUST be non-empty)
    coverage = _require_object(charter, "coverage", "$", errors)
    if coverage is not None:
        _check_unknown_keys(coverage, _COVERAGE_KEYS, "$.coverage", errors)
        _check_string_array(
            coverage, "covered_paths", "$.coverage", errors, required=True, min_items=1
        )
        _check_string_array(
            coverage,
            "exclusions",
            "$.coverage",
            errors,
            required=True,
            min_items=1,
            empty_message=(
                "$.coverage.exclusions: must contain at least 1 non-empty exclusion "
                "(Honesty Invariant)"
            ),
        )

    # target_level + G4 signing invariant
    target_level: str | None = None
    if "target_level" not in charter:
        errors.append("$.target_level: missing required field")
    else:
        target_level = _check_enum(
            charter["target_level"], CHARTER_ASSURANCE_LEVELS, "$.target_level", errors
        )

    if target_level == "G4":
        if not signing_enabled:
            errors.append(
                "$.modules.signing.enabled: target_level G4 requires modules.signing.enabled == true"
            )
        elif not signing_suite or not signing_suite.strip():
            errors.append(
                "$.modules.signing.suite: target_level G4 requires a non-empty modules.signing.suite"
            )

    # Optional ADR-0072 AuthorityLease bounds & vector resource caps
    if "leases" in charter:
        leases = charter["leases"]
        if not isinstance(leases, dict):
            errors.append("$.leases: expected object")
        else:
            _check_unknown_keys(leases, _LEASES_KEYS, "$.leases", errors)
            _optional_int(leases, "default_ttl_seconds", "$.leases", 1, errors)
            _optional_int(leases, "max_ttl_seconds", "$.leases", 1, errors)
            _optional_bool(leases, "allow_attenuation", "$.leases", errors)
            default_ttl = leases.get("default_ttl_seconds")
            max_ttl = leases.get("max_ttl_seconds")
            if (
                _is_strict_int(default_ttl)
                and _is_strict_int(max_ttl)
                and default_ttl > max_ttl
            ):
                errors.append(
                    "$.leases.default_ttl_seconds: must be <= $.leases.max_ttl_seconds"
                )
            if "resource_caps" in leases:
                caps = leases["resource_caps"]
                if not isinstance(caps, dict):
                    errors.append("$.leases.resource_caps: expected object")
                else:
                    _check_unknown_keys(
                        caps, _RESOURCE_CAPS_KEYS, "$.leases.resource_caps", errors
                    )
                    for cap_key in _RESOURCE_CAPS_KEYS:
                        _optional_int(caps, cap_key, "$.leases.resource_caps", 0, errors)

    # Optional ADR-0072 input-freshness watchdog ceiling
    if "freshness" in charter:
        fresh = charter["freshness"]
        if not isinstance(fresh, dict):
            errors.append("$.freshness: expected object")
        else:
            _check_unknown_keys(fresh, _FRESHNESS_KEYS, "$.freshness", errors)
            if "max_staleness_ms" not in fresh:
                errors.append("$.freshness.max_staleness_ms: missing required field")
            else:
                _optional_int(fresh, "max_staleness_ms", "$.freshness", 1, errors)
            _optional_bool(fresh, "require_snapshot_match", "$.freshness", errors)

    # Optional ADR-0072 category-scoped circuit-breaker tags
    if "revocation_categories" in charter:
        _check_string_array(
            charter,
            "revocation_categories",
            "$",
            errors,
            required=False,
            min_items=1,
            unique_items=True,
        )

    if errors:
        raise CharterValidationError(errors)
    return charter


def parse_charter(raw_json: str | bytes) -> dict[str, Any]:
    """Strictly parse and validate a ``geometer.charter/1`` JSON document.

    Rejects malformed JSON, duplicate object keys at any nesting depth,
    non-standard JSON constants (``NaN``/``Infinity``), unknown fields, and
    any schema or semantic violation.
    """
    if isinstance(raw_json, bytes):
        try:
            text = raw_json.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise CharterValidationError([f"$: invalid UTF-8: {exc}"]) from exc
    elif isinstance(raw_json, str):
        text = raw_json
    else:
        raise CharterValidationError(["$: raw_json must be str or bytes"])

    try:
        parsed = json.loads(
            text,
            object_pairs_hook=_no_duplicate_keys_hook,
            parse_constant=_reject_nonstandard_constant,
        )
    except (json.JSONDecodeError, ValueError) as exc:
        raise CharterValidationError([f"$: JSON parse error: {exc}"]) from exc

    return validate_charter(parsed)


def _normalize_for_canonical(charter: Mapping[str, Any]) -> dict[str, Any]:
    """Build a normalized dict matching Go ``omitempty`` and Rust ``skip_serializing_if``."""
    modules_in = charter["modules"]
    modules_out: dict[str, Any] = {}
    if "memory" in modules_in:
        modules_out["memory"] = dict(modules_in["memory"])
    if "privacy" in modules_in:
        priv = dict(modules_in["privacy"])
        # Omit empty redact_fields to match Go `omitempty` and Rust `skip_serializing_if = "Vec::is_empty"`.
        if "redact_fields" in priv and len(priv["redact_fields"]) == 0:
            del priv["redact_fields"]
        modules_out["privacy"] = priv
    if "signing" in modules_in:
        modules_out["signing"] = dict(modules_in["signing"])

    autonomy_out: dict[str, Any] = {
        "allow": list(charter["autonomy"]["allow"]),
        "require_human": list(charter["autonomy"]["require_human"]),
        "forbid": list(charter["autonomy"]["forbid"]),
        "on_unknown_outcome": charter["autonomy"]["on_unknown_outcome"],
    }
    if "simplex_fallback" in charter["autonomy"]:
        fb = dict(charter["autonomy"]["simplex_fallback"])
        fb["triggers"] = list(fb["triggers"])
        autonomy_out["simplex_fallback"] = fb
    if "hardware_approval" in charter["autonomy"]:
        hw = dict(charter["autonomy"]["hardware_approval"])
        if "methods" in hw:
            hw["methods"] = list(hw["methods"])
        autonomy_out["hardware_approval"] = hw

    out: dict[str, Any] = {
        "spec": charter["spec"],
        "id": charter["id"],
        "version": charter["version"],
        "title": charter["title"],
        "owner": dict(charter["owner"]),
        "action": dict(charter["action"]),
        "autonomy": autonomy_out,
        "modules": modules_out,
        "tests": {
            "required_faults": list(charter["tests"]["required_faults"]),
            "runner": dict(charter["tests"]["runner"]),
        },
        "coverage": {
            "covered_paths": list(charter["coverage"]["covered_paths"]),
            "exclusions": list(charter["coverage"]["exclusions"]),
        },
        "target_level": charter["target_level"],
    }
    if "leases" in charter:
        leases_out = dict(charter["leases"])
        if "resource_caps" in leases_out:
            leases_out["resource_caps"] = dict(leases_out["resource_caps"])
        out["leases"] = leases_out
    if "freshness" in charter:
        out["freshness"] = dict(charter["freshness"])
    if "revocation_categories" in charter:
        out["revocation_categories"] = list(charter["revocation_categories"])
    return out


def canonical_charter_json(charter: Mapping[str, Any]) -> str:
    """Return compact, UTF-8-key-sorted canonical JSON for a validated Charter."""
    valid = validate_charter(charter)
    normalized = _normalize_for_canonical(valid)
    # Python str sorting orders by Unicode code point, identical to UTF-8 byte order.
    return json.dumps(normalized, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def charter_digest(charter: Mapping[str, Any]) -> str:
    """Compute ``sha256:<64-lowercase-hex>`` over :func:`canonical_charter_json`."""
    canonical_bytes = canonical_charter_json(charter).encode("utf-8")
    return "sha256:" + hashlib.sha256(canonical_bytes).hexdigest()


__all__ = [
    "CHARTER_SPEC",
    "CHARTER_ASSURANCE_LEVELS",
    "CHARTER_UNKNOWN_OUTCOME_POLICIES",
    "CHARTER_MEMORY_SCOPES",
    "CHARTER_PRIVACY_VISIBILITIES",
    "CHARTER_SIGNING_SUITES",
    "CHARTER_SIGNING_PROFILES",
    "CHARTER_TEE_ATTESTATIONS",
    "CHARTER_REQUIRED_FAULTS",
    "CHARTER_RUNNER_KINDS",
    "CHARTER_FALLBACK_MODES",
    "CHARTER_FALLBACK_TRIGGERS",
    "CHARTER_HARDWARE_APPROVAL_METHODS",
    "CharterValidationError",
    "parse_charter",
    "validate_charter",
    "canonical_charter_json",
    "charter_digest",
]
