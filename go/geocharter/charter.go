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
)

// SpecVersion is the fixed schema version string for Geometer Charter v1.
const SpecVersion = "geometer.charter/1"

// ErrInvalidCharter is wrapped by all Charter parsing and validation errors.
var ErrInvalidCharter = errors.New("geocharter: invalid charter")

// Level identifies a cumulative Geometer Assurance Level (G1 through G4).
type Level string

const (
	LevelNone Level = ""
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

const (
	OnUnknownHoldForHuman      UnknownOutcomePolicy = "hold_for_human"
	OnUnknownDeny              UnknownOutcomePolicy = "deny"
	OnUnknownReconcileFirst    UnknownOutcomePolicy = "reconcile_first"
	OnUnknownEscalateAndFreeze UnknownOutcomePolicy = "escalate_and_freeze"
)

// Charter represents a `geometer.charter/1` boundary specification.
type Charter struct {
	Spec        string   `json:"spec"`
	ID          string   `json:"id"`
	Version     string   `json:"version"`
	Title       string   `json:"title"`
	Owner       Owner    `json:"owner"`
	Action      Action   `json:"action"`
	Autonomy    Autonomy `json:"autonomy"`
	Modules     Modules  `json:"modules"`
	Tests       Tests    `json:"tests"`
	Coverage    Coverage `json:"coverage"`
	TargetLevel Level    `json:"target_level"`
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
	Allow            []string             `json:"allow"`
	RequireHuman     []string             `json:"require_human"`
	Forbid           []string             `json:"forbid"`
	OnUnknownOutcome UnknownOutcomePolicy `json:"on_unknown_outcome"`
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
)

// Parse strictly decodes a `geometer.charter/1` JSON document and validates
// every schema rule. Unknown fields and trailing tokens are rejected so typos
// in policy keys always fail loudly.
func Parse(raw []byte) (Charter, error) {
	// Ensure required top-level object keys that could be omitted as zero structs
	// (specifically "modules") are explicitly present in the JSON document.
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return Charter{}, fmt.Errorf("%w: parse JSON object: %v", ErrInvalidCharter, err)
	}
	if _, ok := top["modules"]; !ok {
		return Charter{}, fmt.Errorf("%w: missing required field \"modules\"", ErrInvalidCharter)
	}
	if _, ok := top["autonomy"]; !ok {
		return Charter{}, fmt.Errorf("%w: missing required field \"autonomy\"", ErrInvalidCharter)
	}
	var autoKeys map[string]json.RawMessage
	if err := json.Unmarshal(top["autonomy"], &autoKeys); err != nil {
		return Charter{}, fmt.Errorf("%w: autonomy must be an object: %v", ErrInvalidCharter, err)
	}
	if _, ok := autoKeys["require_human"]; !ok {
		return Charter{}, fmt.Errorf("%w: missing required field \"autonomy.require_human\"", ErrInvalidCharter)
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
	if len(c.Version) < 1 || len(c.Version) > 64 {
		add("version must be 1..64 characters")
	}
	if len(c.Title) < 3 || len(c.Title) > 200 {
		add("title must be 3..200 characters")
	}
	if c.Owner.Role == "" || c.Owner.ApprovalSystem == "" || c.Owner.Contact == "" {
		add("owner requires non-empty role, approval_system, and contact")
	}
	if c.Action.Name == "" || c.Action.Target == "" || c.Action.SystemOfRecord == "" || c.Action.Description == "" {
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
	if c.Tests.Runner.Command == "" {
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
	if c.TargetLevel == LevelG4 && (c.Modules.Signing == nil || !c.Modules.Signing.Enabled) {
		add("target_level G4 requires modules.signing.enabled=true")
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
