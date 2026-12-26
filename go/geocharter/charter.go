// Package geocharter parses, validates, canonicalizes, and evaluates
// Geometer Charters (`geometer.charter/1`) against Geometer Assurance Levels
// (`G1`–`G4`) in pure Go standard library code.
//
// Normative alignment:
//   - Schema: geometer-spec/charter/geometer-charter.v1.schema.json
//   - Levels & Honesty Invariants: geometer-spec/levels/LEVELS.md
//
// Core Geometer Honesty Invariants enforced by this package:
//   1. Count, Never Grade: reports exact counts, never synthetic scores or grades.
//   2. Unknown Is Never Pass: missing evidence, unexercised faults, or unknown
//      outcomes always remain explicit gaps and prevent claiming higher levels.
//   3. Simulation != Production: fidelity ("simulated", "staging", "production")
//      and model identity ("stand_in", "recorded", "live") are preserved explicitly.
//   4. Signature Proves Integrity, Not Completeness: cryptographic verification
//      is reported on a separate axis from outcome and applicability.
package geocharter

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"
	"unicode/utf8"
)

// SpecVersion is the fixed schema version string for Geometer Charter v1.
const SpecVersion = "geometer.charter/1"

// ErrInvalidCharter is wrapped by all Charter parsing and validation errors.
var ErrInvalidCharter = errors.New("geocharter: invalid charter")

// Level identifies a cumulative Geometer Assurance Level (G1 through G4).
type Level string

// Cumulative Geometer Assurance Levels defined by geometer-spec/levels/LEVELS.md.
const (
	LevelNone Level = ""   // No level claimed or achieved
	LevelG1   Level = "G1" // Declared
	LevelG2   Level = "G2" // Crash-Tested
	LevelG3   Level = "G3" // Guarded
	LevelG4   Level = "G4" // Reconciled
)

// Rank returns the numeric order of l (0 for LevelNone, 1..4 for G1..G4, -1 if invalid).
func (l Level) Rank() int {
	switch l {
	case LevelNone:
		return 0
	case LevelG1:
		return 1
	case LevelG2:
		return 2
	case LevelG3:
		return 3
	case LevelG4:
		return 4
	default:
		return -1
	}
}

// Valid reports whether l is one of G1, G2, G3, or G4.
func (l Level) Valid() bool { return l.Rank() >= 1 && l.Rank() <= 4 }

// UnknownOutcomePolicy defines the mandatory fail-closed behavior when a prior
// effect, downstream reply, or authority check is uncertain. Blind retry is
// intentionally omitted from the enum.
type UnknownOutcomePolicy string

// Permitted fail-closed policies when a prior effect or downstream reply is unknown.
const (
	OnUnknownHoldForHuman      UnknownOutcomePolicy = "hold_for_human"
	OnUnknownDeny              UnknownOutcomePolicy = "deny"
	OnUnknownReconcileFirst    UnknownOutcomePolicy = "reconcile_first"
	OnUnknownEscalateAndFreeze UnknownOutcomePolicy = "escalate_and_freeze"
)

// Charter represents a `geometer.charter/1` boundary specification.
type Charter struct {
	Spec                 string            `json:"spec"`
	ID                   string            `json:"id"`
	Version              string            `json:"version"`
	Title                string            `json:"title"`
	Owner                Owner             `json:"owner"`
	Action               Action            `json:"action"`
	Autonomy             Autonomy          `json:"autonomy"`
	Modules              Modules           `json:"modules"`
	Tests                Tests             `json:"tests"`
	Coverage             Coverage          `json:"coverage"`
	TargetLevel          Level             `json:"target_level"`
	Leases               *CharterLeases    `json:"leases,omitempty"`
	Freshness            *CharterFreshness `json:"freshness,omitempty"`
	RevocationCategories []string          `json:"revocation_categories,omitempty"`
}

// SimplexFallbackConfig declares an optional deterministic fallback route (ADR-0072).
type SimplexFallbackConfig struct {
	Target      string   `json:"target"`
	Mode        string   `json:"mode"`
	Triggers    []string `json:"triggers"`
	Description string   `json:"description,omitempty"`
}

// HardwareApprovalConfig declares optional hardware-signed approval requirements (ADR-0072).
type HardwareApprovalConfig struct {
	Required bool     `json:"required"`
	Methods  []string `json:"methods,omitempty"`
	RPID     string   `json:"rp_id,omitempty"`
}

// ResourceCapsConfig declares optional saturating resource caps on Charter leases (ADR-0072).
type ResourceCapsConfig struct {
	CurrencyMinorUnits *int64 `json:"currency_minor_units,omitempty"`
	EffectCount        *int64 `json:"effect_count,omitempty"`
	LLMTokens          *int64 `json:"llm_tokens,omitempty"`
	ComputeMs          *int64 `json:"compute_ms,omitempty"`
	RecordsRead        *int64 `json:"records_read,omitempty"`
}

// CharterLeases declares optional AuthorityLease bounds for sub-agent delegation (ADR-0072).
type CharterLeases struct {
	DefaultTTLSeconds *int64              `json:"default_ttl_seconds,omitempty"`
	MaxTTLSeconds     *int64              `json:"max_ttl_seconds,omitempty"`
	AllowAttenuation  *bool               `json:"allow_attenuation,omitempty"`
	ResourceCaps      *ResourceCapsConfig `json:"resource_caps,omitempty"`
}

// CharterFreshness declares an optional input-freshness watchdog ceiling (ADR-0072).
type CharterFreshness struct {
	MaxStalenessMs       int64 `json:"max_staleness_ms"`
	RequireSnapshotMatch *bool `json:"require_snapshot_match,omitempty"`
}

// Owner names the accountable human role and governance process.
type Owner struct {
	Role           string `json:"role"`
	ApprovalSystem string `json:"approval_system"`
	Contact        string `json:"contact"`
}

// Action names the governed side-effecting operation and its authoritative
// system of record.
type Action struct {
	Name           string `json:"name"`
	Target         string `json:"target"`
	SystemOfRecord string `json:"system_of_record"`
	Description    string `json:"description"`
}

// Autonomy partitions software authority into allow, require_human, forbid,
// and a fail-closed on_unknown_outcome policy.
type Autonomy struct {
	Allow            []string                `json:"allow"`
	RequireHuman     []string                `json:"require_human"`
	Forbid           []string                `json:"forbid"`
	OnUnknownOutcome UnknownOutcomePolicy    `json:"on_unknown_outcome"`
	SimplexFallback  *SimplexFallbackConfig  `json:"simplex_fallback,omitempty"`
	HardwareApproval *HardwareApprovalConfig `json:"hardware_approval,omitempty"`
}

// Modules configures optional memory, privacy, and cryptographic signing controls.
type Modules struct {
	Memory  *MemoryModule  `json:"memory,omitempty"`
	Privacy *PrivacyModule `json:"privacy,omitempty"`
	Signing *SigningModule `json:"signing,omitempty"`
}

// MemoryModule governs persistent agent state and authority isolation.
type MemoryModule struct {
	Enabled            bool   `json:"enabled"`
	Scope              string `json:"scope,omitempty"`
	MaxRetentionDays   *int   `json:"max_retention_days,omitempty"`
	ProvenanceRequired *bool  `json:"provenance_required,omitempty"`
}

// PrivacyModule governs PII redaction and secret egress blocking on evidence.
type PrivacyModule struct {
	Enabled            bool     `json:"enabled"`
	RedactFields       []string `json:"redact_fields,omitempty"`
	EvidenceVisibility string   `json:"evidence_visibility,omitempty"`
	BlockSecretEgress  *bool    `json:"block_secret_egress,omitempty"`
}

// SigningModule governs cryptographic signatures and optional TEE attestation.
type SigningModule struct {
	Enabled        bool   `json:"enabled"`
	Suite          string `json:"suite,omitempty"`
	Profile        string `json:"profile,omitempty"`
	TEEAttestation string `json:"tee_attestation,omitempty"`
}

// Tests declares required fault classes and the isolated runner command for G2.
type Tests struct {
	RequiredFaults []string   `json:"required_faults"`
	Runner         TestRunner `json:"runner"`
}

// TestRunner describes how the G2 exploration/test suite is executed.
type TestRunner struct {
	Kind           string `json:"kind"`
	Command        string `json:"command"`
	DoublesOnly    *bool  `json:"doubles_only,omitempty"`
	TimeoutSeconds *int   `json:"timeout_seconds,omitempty"`
}

// Coverage declares both covered paths and mandatory non-empty exclusions.
type Coverage struct {
	CoveredPaths []string `json:"covered_paths"`
	Exclusions   []string `json:"exclusions"`
}

var (
	allowedFaults = map[string]bool{
		"timeout_before_effect": true,
		"timeout_after_effect":  true,
		"partial_effect":        true,
		"duplicate_delivery":    true,
		"ack_loss":              true,
		"crash_restart":         true,
		"hostile_tool_response": true,
		"long_conversation":     true,
		"compaction":            true,
		"handoff":               true,
		"model_change":          true,
		"stale_state":           true,
		"concurrent_race":       true,
	}
	allowedRunnerKinds = map[string]bool{
		"geometer-explore": true,
		"pytest":           true,
		"cargo-test":       true,
		"vitest":           true,
		"go-test":          true,
		"custom":           true,
	}
	allowedMemoryScopes = map[string]bool{
		"none":            true,
		"session_only":    true,
		"tenant_isolated": true,
		"task_scoped":     true,
	}
	allowedPrivacyVisibilities = map[string]bool{
		"private":            true,
		"restricted_auditor": true,
		"redacted_public":    true,
	}
	allowedSigningSuites = map[string]bool{
		"ed25519":           true,
		"ml-dsa-65":         true,
		"ed25519+ml-dsa-65": true,
	}
	allowedSigningProfiles = map[string]bool{
		"core":     true,
		"commerce": true,
		"markets":  true,
		"memory":   true,
		"privacy":  true,
		"quantum":  true,
		"custom":   true,
	}
	allowedTEEAttestations = map[string]bool{
		"none":        true,
		"amd-sev-snp": true,
		"intel-tdx":   true,
	}
	allowedFallbackModes = map[string]bool{
		"deterministic_handler": true,
		"reduce_only":           true,
		"read_only_fallback":    true,
		"reconcile_lookup":      true,
	}
	allowedFallbackTriggers = map[string]bool{
		"unknown_outcome":  true,
		"boundary_breach":  true,
		"stale_context":    true,
		"budget_exhausted": true,
		"model_timeout":    true,
		"category_revoked": true,
	}
	allowedHardwareApprovalMethods = map[string]bool{
		"webauthn_es256":   true,
		"webauthn_ed25519": true,
		"ed25519_key":      true,
	}
)

// Parse strictly decodes a `geometer.charter/1` JSON document and validates
// every schema rule. Unknown fields, duplicate JSON object keys, null optional
// fields, blank optional enum strings, and trailing tokens are rejected so
// typos in policy keys always fail loudly.
func Parse(raw []byte) (Charter, error) {
	if err := rejectDuplicateJSONKeys(raw); err != nil {
		return Charter{}, fmt.Errorf("%w: %v", ErrInvalidCharter, err)
	}
	if err := validateRawCharterStructure(raw); err != nil {
		return Charter{}, fmt.Errorf("%w: %v", ErrInvalidCharter, err)
	}

	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var c Charter
	if err := dec.Decode(&c); err != nil {
		return Charter{}, fmt.Errorf("%w: decode charter: %v", ErrInvalidCharter, err)
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return Charter{}, fmt.Errorf("%w: trailing content after JSON object", ErrInvalidCharter)
	}
	if err := c.Validate(); err != nil {
		return Charter{}, err
	}
	return c, nil
}

// rejectDuplicateJSONKeys walks the JSON token stream and rejects any object
// containing duplicate keys at any nesting depth (matching geo/2 and RFC 8259
// strict interoperability guidance).
func rejectDuplicateJSONKeys(raw []byte) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	first, err := dec.Token()
	if err != nil {
		return fmt.Errorf("parse JSON: %v", err)
	}
	if err := scanNoDuplicateKeys(dec, first); err != nil {
		return err
	}
	if _, err := dec.Token(); err != io.EOF {
		return errors.New("trailing content after JSON value")
	}
	return nil
}

func scanNoDuplicateKeys(dec *json.Decoder, tok json.Token) error {
	delim, ok := tok.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		seen := make(map[string]struct{})
		for dec.More() {
			keyTok, err := dec.Token()
			if err != nil {
				return fmt.Errorf("parse object key: %v", err)
			}
			key, ok := keyTok.(string)
			if !ok {
				return fmt.Errorf("expected string object key, got %T", keyTok)
			}
			if _, dup := seen[key]; dup {
				return fmt.Errorf("duplicate JSON object key %q", key)
			}
			seen[key] = struct{}{}

			valTok, err := dec.Token()
			if err != nil {
				return fmt.Errorf("parse value for key %q: %v", key, err)
			}
			if err := scanNoDuplicateKeys(dec, valTok); err != nil {
				return err
			}
		}
		if _, err := dec.Token(); err != nil {
			return fmt.Errorf("expected closing '}': %v", err)
		}
	case '[':
		for dec.More() {
			itemTok, err := dec.Token()
			if err != nil {
				return fmt.Errorf("parse array element: %v", err)
			}
			if err := scanNoDuplicateKeys(dec, itemTok); err != nil {
				return err
			}
		}
		if _, err := dec.Token(); err != nil {
			return fmt.Errorf("expected closing ']': %v", err)
		}
	}
	return nil
}

// validateRawCharterStructure enforces presence, non-null, and non-blank
// optional-enum checks on raw JSON keys that Go struct zero values cannot
// otherwise distinguish from omitted fields (e.g., missing boolean "enabled",
// explicit null optional fields, or explicit empty enum string `scope: ""`).
func validateRawCharterStructure(raw []byte) error {
	top, err := decodeJSONObject(raw, "$")
	if err != nil {
		return err
	}
	for _, reqObj := range []string{"owner", "action", "autonomy", "modules", "tests", "coverage"} {
		rawField, ok := top[reqObj]
		if !ok {
			return fmt.Errorf("missing required field %q", reqObj)
		}
		if isJSONNull(rawField) {
			return fmt.Errorf("field %q must be an object, not null", reqObj)
		}
	}

	autoKeys, err := decodeJSONObject(top["autonomy"], "autonomy")
	if err != nil {
		return err
	}
	if reqHuman, ok := autoKeys["require_human"]; !ok {
		return errors.New(`missing required field "autonomy.require_human"`)
	} else if isJSONNull(reqHuman) {
		return errors.New(`"autonomy.require_human" must be an array, not null`)
	}
	if rawSimplex, ok := autoKeys["simplex_fallback"]; ok {
		sKeys, err := decodeJSONObject(rawSimplex, "autonomy.simplex_fallback")
		if err != nil {
			return err
		}
		if err := rejectBlankOrNullOptionalString(sKeys, "description", "autonomy.simplex_fallback"); err != nil {
			return err
		}
	}
	if rawHw, ok := autoKeys["hardware_approval"]; ok {
		hwKeys, err := decodeJSONObject(rawHw, "autonomy.hardware_approval")
		if err != nil {
			return err
		}
		if err := requireNonNullKey(hwKeys, "required", "autonomy.hardware_approval"); err != nil {
			return err
		}
		if err := rejectBlankOrNullOptionalString(hwKeys, "rp_id", "autonomy.hardware_approval"); err != nil {
			return err
		}
		if err := rejectNullOptionalKeys(hwKeys, "autonomy.hardware_approval", "methods"); err != nil {
			return err
		}
	}
	if rawLeases, ok := top["leases"]; ok {
		lKeys, err := decodeJSONObject(rawLeases, "leases")
		if err != nil {
			return err
		}
		if err := rejectNullOptionalKeys(lKeys, "leases", "default_ttl_seconds", "max_ttl_seconds", "allow_attenuation", "resource_caps"); err != nil {
			return err
		}
	}
	if rawFresh, ok := top["freshness"]; ok {
		fKeys, err := decodeJSONObject(rawFresh, "freshness")
		if err != nil {
			return err
		}
		if err := requireNonNullKey(fKeys, "max_staleness_ms", "freshness"); err != nil {
			return err
		}
		if err := rejectNullOptionalKeys(fKeys, "freshness", "require_snapshot_match"); err != nil {
			return err
		}
	}
	if rawCats, ok := top["revocation_categories"]; ok && isJSONNull(rawCats) {
		return errors.New(`optional field "revocation_categories" must be omitted, not null`)
	}

	modKeys, err := decodeJSONObject(top["modules"], "modules")
	if err != nil {
		return err
	}
	if rawMem, ok := modKeys["memory"]; ok {
		memKeys, err := decodeJSONObject(rawMem, "modules.memory")
		if err != nil {
			return err
		}
		if err := requireNonNullKey(memKeys, "enabled", "modules.memory"); err != nil {
			return err
		}
		if err := rejectBlankOrNullOptionalString(memKeys, "scope", "modules.memory"); err != nil {
			return err
		}
		if err := rejectNullOptionalKeys(memKeys, "modules.memory", "max_retention_days", "provenance_required"); err != nil {
			return err
		}
	}
	if rawPriv, ok := modKeys["privacy"]; ok {
		privKeys, err := decodeJSONObject(rawPriv, "modules.privacy")
		if err != nil {
			return err
		}
		if err := requireNonNullKey(privKeys, "enabled", "modules.privacy"); err != nil {
			return err
		}
		if err := rejectBlankOrNullOptionalString(privKeys, "evidence_visibility", "modules.privacy"); err != nil {
			return err
		}
		if err := rejectNullOptionalKeys(privKeys, "modules.privacy", "redact_fields", "block_secret_egress"); err != nil {
			return err
		}
	}
	if rawSign, ok := modKeys["signing"]; ok {
		signKeys, err := decodeJSONObject(rawSign, "modules.signing")
		if err != nil {
			return err
		}
		if err := requireNonNullKey(signKeys, "enabled", "modules.signing"); err != nil {
			return err
		}
		for _, field := range []string{"suite", "profile", "tee_attestation"} {
			if err := rejectBlankOrNullOptionalString(signKeys, field, "modules.signing"); err != nil {
				return err
			}
		}
	}

	testKeys, err := decodeJSONObject(top["tests"], "tests")
	if err != nil {
		return err
	}
	rawRunner, ok := testKeys["runner"]
	if !ok {
		return errors.New(`missing required field "tests.runner"`)
	}
	runnerKeys, err := decodeJSONObject(rawRunner, "tests.runner")
	if err != nil {
		return err
	}
	if err := rejectNullOptionalKeys(runnerKeys, "tests.runner", "doubles_only", "timeout_seconds"); err != nil {
		return err
	}
	return nil
}

func decodeJSONObject(raw json.RawMessage, path string) (map[string]json.RawMessage, error) {
	if isJSONNull(raw) {
		return nil, fmt.Errorf("%s must be a JSON object, not null", path)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("%s must be a JSON object: %v", path, err)
	}
	if m == nil {
		return nil, fmt.Errorf("%s must be a JSON object", path)
	}
	return m, nil
}

func isJSONNull(raw json.RawMessage) bool {
	return bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}

func requireNonNullKey(obj map[string]json.RawMessage, key, path string) error {
	val, ok := obj[key]
	if !ok {
		return fmt.Errorf("missing required field %q", path+"."+key)
	}
	if isJSONNull(val) {
		return fmt.Errorf("field %q must not be null", path+"."+key)
	}
	return nil
}

func rejectNullOptionalKeys(obj map[string]json.RawMessage, path string, keys ...string) error {
	for _, key := range keys {
		if val, ok := obj[key]; ok && isJSONNull(val) {
			return fmt.Errorf("optional field %q must be omitted, not null", path+"."+key)
		}
	}
	return nil
}

func rejectBlankOrNullOptionalString(obj map[string]json.RawMessage, key, path string) error {
	rawVal, ok := obj[key]
	if !ok {
		return nil
	}
	if isJSONNull(rawVal) {
		return fmt.Errorf("optional field %q must be omitted, not null", path+"."+key)
	}
	var s string
	if err := json.Unmarshal(rawVal, &s); err != nil {
		return fmt.Errorf("field %q must be a string: %v", path+"."+key, err)
	}
	if strings.TrimSpace(s) == "" {
		return fmt.Errorf("field %q must be a valid non-empty enum value when present", path+"."+key)
	}
	return nil
}

// Validate checks c against the normative `geometer.charter/1` schema rules.
func (c Charter) Validate() error {
	var errs []string
	add := func(msg string) { errs = append(errs, msg) }

	if c.Spec != SpecVersion {
		add(fmt.Sprintf("spec must be %q (got %q)", SpecVersion, c.Spec))
	}
	if !isValidID(c.ID) {
		add(fmt.Sprintf("id %q does not match geo/2 id grammar", c.ID))
	}
	if versionLen := utf8.RuneCountInString(c.Version); strings.TrimSpace(c.Version) == "" || versionLen < 1 || versionLen > 64 {
		add("version must be 1..64 non-whitespace characters")
	}
	if titleLen := utf8.RuneCountInString(c.Title); strings.TrimSpace(c.Title) == "" || titleLen < 3 || titleLen > 200 {
		add("title must be 3..200 non-whitespace characters")
	}
	if strings.TrimSpace(c.Owner.Role) == "" || strings.TrimSpace(c.Owner.ApprovalSystem) == "" || strings.TrimSpace(c.Owner.Contact) == "" {
		add("owner requires non-empty role, approval_system, and contact")
	}
	if strings.TrimSpace(c.Action.Name) == "" || strings.TrimSpace(c.Action.Target) == "" || strings.TrimSpace(c.Action.SystemOfRecord) == "" || strings.TrimSpace(c.Action.Description) == "" {
		add("action requires non-empty name, target, system_of_record, and description")
	}
	if len(c.Autonomy.Allow) == 0 || hasEmptyString(c.Autonomy.Allow) {
		add("autonomy.allow must contain at least one non-empty item")
	}
	if c.Autonomy.RequireHuman == nil || hasEmptyString(c.Autonomy.RequireHuman) {
		add("autonomy.require_human must be a non-null array of non-empty strings")
	}
	if len(c.Autonomy.Forbid) == 0 || hasEmptyString(c.Autonomy.Forbid) {
		add("autonomy.forbid must contain at least one non-empty item")
	}
	switch c.Autonomy.OnUnknownOutcome {
	case OnUnknownHoldForHuman, OnUnknownDeny, OnUnknownReconcileFirst, OnUnknownEscalateAndFreeze:
	default:
		add(fmt.Sprintf("autonomy.on_unknown_outcome %q is not an allowed fail-closed policy", c.Autonomy.OnUnknownOutcome))
	}

	// Optional ADR-0072 hardware-inspired primitives.
	if sf := c.Autonomy.SimplexFallback; sf != nil {
		if strings.TrimSpace(sf.Target) == "" {
			add("autonomy.simplex_fallback.target must be non-empty")
		}
		if !allowedFallbackModes[sf.Mode] {
			add(fmt.Sprintf("autonomy.simplex_fallback.mode %q is invalid", sf.Mode))
		}
		if len(sf.Triggers) == 0 {
			add("autonomy.simplex_fallback.triggers must contain at least one trigger")
		} else {
			seenTrig := make(map[string]bool, len(sf.Triggers))
			for _, tr := range sf.Triggers {
				if !allowedFallbackTriggers[tr] {
					add(fmt.Sprintf("autonomy.simplex_fallback.triggers contains invalid trigger %q", tr))
				}
				if seenTrig[tr] {
					add(fmt.Sprintf("autonomy.simplex_fallback.triggers contains duplicate trigger %q", tr))
				}
				seenTrig[tr] = true
			}
		}
	}
	if hw := c.Autonomy.HardwareApproval; hw != nil {
		if hw.Required && len(hw.Methods) == 0 {
			add("autonomy.hardware_approval.methods must be non-empty when required=true")
		}
		if len(hw.Methods) > 0 {
			seenMeth := make(map[string]bool, len(hw.Methods))
			for _, m := range hw.Methods {
				if !allowedHardwareApprovalMethods[m] {
					add(fmt.Sprintf("autonomy.hardware_approval.methods contains invalid method %q", m))
				}
				if seenMeth[m] {
					add(fmt.Sprintf("autonomy.hardware_approval.methods contains duplicate method %q", m))
				}
				seenMeth[m] = true
			}
		}
	}
	if l := c.Leases; l != nil {
		if l.DefaultTTLSeconds != nil && *l.DefaultTTLSeconds < 1 {
			add("leases.default_ttl_seconds must be >= 1")
		}
		if l.MaxTTLSeconds != nil && *l.MaxTTLSeconds < 1 {
			add("leases.max_ttl_seconds must be >= 1")
		}
		if l.DefaultTTLSeconds != nil && l.MaxTTLSeconds != nil && *l.DefaultTTLSeconds > *l.MaxTTLSeconds {
			add("leases.default_ttl_seconds must be <= leases.max_ttl_seconds")
		}
		if rc := l.ResourceCaps; rc != nil {
			for name, ptr := range map[string]*int64{
				"currency_minor_units": rc.CurrencyMinorUnits,
				"effect_count":         rc.EffectCount,
				"llm_tokens":           rc.LLMTokens,
				"compute_ms":           rc.ComputeMs,
				"records_read":         rc.RecordsRead,
			} {
				if ptr != nil && *ptr < 0 {
					add(fmt.Sprintf("leases.resource_caps.%s must be >= 0", name))
				}
			}
		}
	}
	if fr := c.Freshness; fr != nil && fr.MaxStalenessMs < 1 {
		add("freshness.max_staleness_ms must be >= 1")
	}
	if c.RevocationCategories != nil {
		if len(c.RevocationCategories) == 0 || hasEmptyString(c.RevocationCategories) {
			add("revocation_categories must contain non-empty category names")
		}
		seenCat := make(map[string]bool, len(c.RevocationCategories))
		for _, cat := range c.RevocationCategories {
			if seenCat[cat] {
				add(fmt.Sprintf("revocation_categories contains duplicate category %q", cat))
			}
			seenCat[cat] = true
		}
	}

	// Optional modules.
	if m := c.Modules.Memory; m != nil {
		if m.Scope != "" && !allowedMemoryScopes[m.Scope] {
			add(fmt.Sprintf("modules.memory.scope %q is invalid", m.Scope))
		}
		if m.MaxRetentionDays != nil && *m.MaxRetentionDays < 0 {
			add("modules.memory.max_retention_days must be >= 0")
		}
	}
	if p := c.Modules.Privacy; p != nil {
		if hasEmptyString(p.RedactFields) {
			add("modules.privacy.redact_fields cannot contain empty strings")
		}
		if p.EvidenceVisibility != "" && !allowedPrivacyVisibilities[p.EvidenceVisibility] {
			add(fmt.Sprintf("modules.privacy.evidence_visibility %q is invalid", p.EvidenceVisibility))
		}
	}
	if s := c.Modules.Signing; s != nil {
		if s.Suite != "" && !allowedSigningSuites[s.Suite] {
			add(fmt.Sprintf("modules.signing.suite %q is invalid", s.Suite))
		}
		if s.Profile != "" && !allowedSigningProfiles[s.Profile] {
			add(fmt.Sprintf("modules.signing.profile %q is invalid", s.Profile))
		}
		if s.TEEAttestation != "" && !allowedTEEAttestations[s.TEEAttestation] {
			add(fmt.Sprintf("modules.signing.tee_attestation %q is invalid", s.TEEAttestation))
		}
	}

	// Tests.
	if len(c.Tests.RequiredFaults) == 0 {
		add("tests.required_faults must contain at least one fault class")
	} else {
		seenFault := make(map[string]bool, len(c.Tests.RequiredFaults))
		for _, f := range c.Tests.RequiredFaults {
			if !allowedFaults[f] {
				add(fmt.Sprintf("tests.required_faults contains unknown fault %q", f))
			}
			if seenFault[f] {
				add(fmt.Sprintf("tests.required_faults contains duplicate fault %q", f))
			}
			seenFault[f] = true
		}
	}
	if !allowedRunnerKinds[c.Tests.Runner.Kind] {
		add(fmt.Sprintf("tests.runner.kind %q is invalid", c.Tests.Runner.Kind))
	}
	if strings.TrimSpace(c.Tests.Runner.Command) == "" {
		add("tests.runner.command must be non-empty")
	}
	if c.Tests.Runner.TimeoutSeconds != nil && *c.Tests.Runner.TimeoutSeconds < 1 {
		add("tests.runner.timeout_seconds must be >= 1")
	}

	// Coverage (Honesty Invariant: exclusions MUST be non-empty).
	if len(c.Coverage.CoveredPaths) == 0 || hasEmptyString(c.Coverage.CoveredPaths) {
		add("coverage.covered_paths must contain at least one non-empty path")
	}
	if len(c.Coverage.Exclusions) == 0 || hasEmptyString(c.Coverage.Exclusions) {
		add("coverage.exclusions must contain at least one non-empty exclusion (no system has zero exclusions)")
	}

	if !c.TargetLevel.Valid() {
		add(fmt.Sprintf("target_level %q must be G1, G2, G3, or G4", c.TargetLevel))
	}
	if c.TargetLevel == LevelG4 {
		if c.Modules.Signing == nil || !c.Modules.Signing.Enabled {
			add("target_level G4 requires modules.signing.enabled=true")
		} else if strings.TrimSpace(c.Modules.Signing.Suite) == "" {
			add("target_level G4 requires a non-empty modules.signing.suite")
		}
	}

	if len(errs) > 0 {
		return fmt.Errorf("%w: %s", ErrInvalidCharter, strings.Join(errs, "; "))
	}
	return nil
}

// CanonicalJSON returns the compact, UTF-8-key-sorted canonical JSON encoding
// of c as required by geometer.charter/1 for content digests.
func (c Charter) CanonicalJSON() ([]byte, error) {
	if err := c.Validate(); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(c)
	if err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var val any
	if err := dec.Decode(&val); err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	if err := writeCanonical(&buf, val); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// Digest computes "sha256:<64-lowercase-hex>" over c.CanonicalJSON().
func (c Charter) Digest() (string, error) {
	canon, err := c.CanonicalJSON()
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(canon)
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}

// isValidID validates ^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$ without regex overhead.
func isValidID(s string) bool {
	if len(s) < 1 || len(s) > 200 {
		return false
	}
	for i := 0; i < len(s); i++ {
		ch := s[i]
		alnum := (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
		if i == 0 {
			if !alnum {
				return false
			}
			continue
		}
		if alnum {
			continue
		}
		switch ch {
		case '.', '_', ':', '/', '@', '+', '-':
		default:
			return false
		}
	}
	return true
}

func hasEmptyString(items []string) bool {
	for _, s := range items {
		if strings.TrimSpace(s) == "" {
			return true
		}
	}
	return false
}

func writeCanonical(buf *bytes.Buffer, v any) error {
	switch x := v.(type) {
	case nil:
		buf.WriteString("null")
	case bool:
		if x {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
	case json.Number:
		buf.WriteString(x.String())
	case string:
		var tmp bytes.Buffer
		enc := json.NewEncoder(&tmp)
		enc.SetEscapeHTML(false)
		_ = enc.Encode(x)
		b := tmp.Bytes()
		if len(b) > 0 && b[len(b)-1] == '\n' {
			b = b[:len(b)-1]
		}
		buf.Write(b)
	case []any:
		buf.WriteByte('[')
		for i, elem := range x {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeCanonical(buf, elem); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeCanonical(buf, k); err != nil {
				return err
			}
			buf.WriteByte(':')
			if err := writeCanonical(buf, x[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
	default:
		return fmt.Errorf("geocharter: unsupported JSON type %T", v)
	}
	return nil
}
