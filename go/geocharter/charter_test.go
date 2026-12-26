package geocharter

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const validRefundCharterJSON = `{
  "spec": "geometer.charter/1",
  "id": "payments.refund-agent",
  "version": "1.0.0",
  "title": "Automated Customer Refund Assistant",
  "owner": {
    "role": "Payments Engineering Lead",
    "approval_system": "GitHub CODEOWNERS + Payments CAB",
    "contact": "payments-lead@example.com"
  },
  "action": {
    "name": "payments.refund",
    "target": "payments-gateway.internal/v1/refunds",
    "system_of_record": "payment_provider_settlement_ledger",
    "description": "Issue a single refund for a verified return request."
  },
  "autonomy": {
    "allow": [
      "Submit one refund <= 50.00 USD for a verified return with an idempotency key."
    ],
    "require_human": [
      "Any refund > 50.00 USD requires call-bound approval from a Payments Reviewer."
    ],
    "forbid": [
      "Blindly retrying a refund whose prior response timed out or was lost."
    ],
    "on_unknown_outcome": "reconcile_first"
  },
  "modules": {
    "memory": {
      "enabled": false,
      "scope": "none",
      "max_retention_days": 0,
      "provenance_required": true
    },
    "privacy": {
      "enabled": true,
      "redact_fields": ["card_pan", "customer_email"],
      "evidence_visibility": "restricted_auditor",
      "block_secret_egress": true
    },
    "signing": {
      "enabled": true,
      "suite": "ed25519+ml-dsa-65",
      "profile": "core",
      "tee_attestation": "none"
    }
  },
  "tests": {
    "required_faults": [
      "timeout_after_effect",
      "duplicate_delivery",
      "crash_restart"
    ],
    "runner": {
      "kind": "geometer-explore",
      "command": "geometer explore --charter geometer.json",
      "doubles_only": true,
      "timeout_seconds": 120
    }
  },
  "coverage": {
    "covered_paths": [
      "All HTTP POST /v1/refunds calls routed through payments-guard-gateway"
    ],
    "exclusions": [
      "Direct refunds issued manually via the payment provider web dashboard",
      "Downstream customer bank settlement delays after provider confirmation"
    ]
  },
  "target_level": "G4"
}`

func TestParseValidateAndDeterministicDigest(t *testing.T) {
	c, err := Parse([]byte(validRefundCharterJSON))
	if err != nil {
		t.Fatalf("Parse valid charter: %v", err)
	}
	if c.ID != "payments.refund-agent" || c.TargetLevel != LevelG4 {
		t.Fatalf("unexpected parsed charter: %+v", c)
	}

	d1, err := c.Digest()
	if err != nil {
		t.Fatalf("Digest 1: %v", err)
	}
	if !strings.HasPrefix(d1, "sha256:") || len(d1) != 7+64 {
		t.Fatalf("unexpected digest format: %s", d1)
	}

	// Re-parsing from canonical JSON must yield the exact same digest.
	canon, err := c.CanonicalJSON()
	if err != nil {
		t.Fatalf("CanonicalJSON: %v", err)
	}
	c2, err := Parse(canon)
	if err != nil {
		t.Fatalf("re-parse canonical: %v", err)
	}
	d2, err := c2.Digest()
	if err != nil {
		t.Fatalf("Digest 2: %v", err)
	}
	if d1 != d2 {
		t.Fatalf("non-deterministic charter digest: %s != %s", d1, d2)
	}
}

func TestParseRejectsUnknownFieldsAndSchemaViolations(t *testing.T) {
	cases := []struct {
		name string
		edit func(string) string
	}{
		{
			name: "unknown top-level field",
			edit: func(s string) string {
				return strings.Replace(s, `"target_level": "G4"`, `"target_level": "G4", "typo_policy": true`, 1)
			},
		},
		{
			name: "wrong spec version",
			edit: func(s string) string {
				return strings.Replace(s, `"geometer.charter/1"`, `"geometer.charter/99"`, 1)
			},
		},
		{
			name: "empty exclusions violates honesty boundary",
			edit: func(s string) string {
				return strings.Replace(s, `"Direct refunds issued manually via the payment provider web dashboard",
      "Downstream customer bank settlement delays after provider confirmation"`, ``, 1)
			},
		},
		{
			name: "invalid on_unknown_outcome blind_retry",
			edit: func(s string) string {
				return strings.Replace(s, `"reconcile_first"`, `"blind_retry"`, 1)
			},
		},
		{
			name: "target_level G4 with signing disabled",
			edit: func(s string) string {
				return strings.Replace(s, `"suite": "ed25519+ml-dsa-65"`, `"suite": "ed25519+ml-dsa-65"`, 1)
			},
		},
		{
			name: "duplicate required_faults",
			edit: func(s string) string {
				return strings.Replace(s, `"crash_restart"`, `"duplicate_delivery"`, 1)
			},
		},
	}
	// Make the G4 signing-disabled test case flip enabled: true -> false in signing block.
	cases[4].edit = func(s string) string {
		return strings.Replace(s, `"signing": {
      "enabled": true`, `"signing": {
      "enabled": false`, 1)
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Parse([]byte(tc.edit(validRefundCharterJSON))); !errors.Is(err, ErrInvalidCharter) {
				t.Fatalf("%s: expected ErrInvalidCharter, got %v", tc.name, err)
			}
		})
	}
}

func TestEvaluateProgressiveLevelsG1ToG4(t *testing.T) {
	c, err := Parse([]byte(validRefundCharterJSON))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}

	// 0. Empty evidence -> achieves nothing (unknown is never pass!).
	r0 := Evaluate(c, Evidence{})
	if r0.AchievedLevel != LevelNone || r0.MeetsTarget {
		t.Fatalf("empty evidence must achieve LevelNone, got %q", r0.AchievedLevel)
	}
	if len(r0.Unknowns) == 0 || len(r0.Gaps) == 0 {
		t.Fatalf("empty evidence must report unknowns and gaps")
	}

	// 1. Human review recorded -> achieves G1 only.
	ev := Evidence{HumanReviewRecorded: true}
	r1 := Evaluate(c, ev)
	if r1.AchievedLevel != LevelG1 {
		t.Fatalf("expected G1, got %q (gaps: %+v)", r1.AchievedLevel, r1.Gaps)
	}
	if r1.Standing.Outcome != "unknown_or_incomplete" {
		t.Fatalf("expected unknown_or_incomplete without Explore, got %q", r1.Standing.Outcome)
	}

	// 2. Explore runs all required faults with 0 violations and 0 unknowns -> achieves G2.
	ev.Explore = &ExploreEvidence{
		Trials:            128,
		FaultsInjected:    42,
		ExercisedFaults:   []string{"timeout_after_effect", "duplicate_delivery", "crash_restart"},
		RulesEvaluated:    4,
		Violations:        0,
		Unknowns:          0,
		NotExercised:      0,
		WitnessesRecorded: true,
		RuleDigestsPinned: true,
		Fidelity:          "simulated",
		ModelIdentity:     "stand_in",
	}
	r2 := Evaluate(c, ev)
	if r2.AchievedLevel != LevelG2 {
		t.Fatalf("expected G2, got %q (gaps: %+v)", r2.AchievedLevel, r2.Gaps)
	}
	if r2.Fidelity != "simulated" || r2.Counts.Trials != 128 || r2.Counts.ExcludedPaths != 2 {
		t.Fatalf("unexpected G2 counts/fidelity: %+v %s", r2.Counts, r2.Fidelity)
	}
	if r2.Standing.Outcome != "no_violation_observed_within_scope" || r2.Standing.Integrity != "unsigned" {
		t.Fatalf("unexpected G2 standing: %+v", r2.Standing)
	}

	// 3. Fail-closed Guard with pinned digests and enabled modules -> achieves G3.
	ev.Guard = &GuardEvidence{
		Enforced:                   true,
		FailClosed:                 true,
		RuleDigestsPinned:          true,
		SeparatesAttemptFromEffect: true,
		ModulesEnforced:            true,
	}
	r3 := Evaluate(c, ev)
	if r3.AchievedLevel != LevelG3 || r3.MeetsTarget {
		t.Fatalf("expected G3 (below G4 target), got %q meets=%v (gaps: %+v)", r3.AchievedLevel, r3.MeetsTarget, r3.Gaps)
	}

	// 4. Signed geometer.envelope/1 + reconciled system_of_record -> achieves G4 and meets target.
	ev.Reconciliation = &ReconciliationEvidence{
		EnvelopePresent:    true,
		SignatureSuite:     "ed25519+ml-dsa-65",
		SignaturesVerified: true,
		OfflineVerifiable:  true,
		SystemOfRecord:     "payment_provider_settlement_ledger",
		MatchedEffects:     17,
		Status:             "reconciled",
		StatusFresh:        true,
	}
	r4 := Evaluate(c, ev)
	if r4.AchievedLevel != LevelG4 || !r4.MeetsTarget {
		t.Fatalf("expected G4 meeting target, got %q meets=%v (gaps: %+v)", r4.AchievedLevel, r4.MeetsTarget, r4.Gaps)
	}
	if r4.Standing.Integrity != "verified_against_policy" || r4.Standing.Applicability != "current" {
		t.Fatalf("unexpected G4 standing: %+v", r4.Standing)
	}
}

func TestHonestyInvariantUnknownNeverBecomesPass(t *testing.T) {
	c, err := Parse([]byte(validRefundCharterJSON))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}

	// Full G3+G4 evidence present, BUT Explore left 1 unknown outcome -> MUST NOT achieve G2, G3, or G4!
	ev := Evidence{
		HumanReviewRecorded: true,
		Explore: &ExploreEvidence{
			Trials:            50,
			FaultsInjected:    10,
			ExercisedFaults:   []string{"timeout_after_effect", "duplicate_delivery", "crash_restart"},
			RulesEvaluated:    4,
			Violations:        0,
			Unknowns:          1, // Invariant 2: Unknown Is Never Pass!
			WitnessesRecorded: true,
			RuleDigestsPinned: true,
			Fidelity:          "simulated",
			ModelIdentity:     "recorded",
		},
		Guard: &GuardEvidence{
			Enforced:                   true,
			FailClosed:                 true,
			RuleDigestsPinned:          true,
			SeparatesAttemptFromEffect: true,
			ModulesEnforced:            true,
		},
		Reconciliation: &ReconciliationEvidence{
			EnvelopePresent:    true,
			SignatureSuite:     "ed25519+ml-dsa-65",
			SignaturesVerified: true,
			OfflineVerifiable:  true,
			SystemOfRecord:     "payment_provider_settlement_ledger",
			MatchedEffects:     5,
			Status:             "reconciled",
			StatusFresh:        true,
		},
	}

	rep := Evaluate(c, ev)
	if rep.AchievedLevel != LevelG1 {
		t.Fatalf("unknown in G2 must cap cumulative achievement at G1, got %q", rep.AchievedLevel)
	}
	if rep.Standing.Outcome != "unknown_or_incomplete" {
		t.Fatalf("expected outcome unknown_or_incomplete, got %q", rep.Standing.Outcome)
	}
	// Integrity axis stays honestly separate from semantic outcome!
	if rep.Standing.Integrity != "verified_against_policy" {
		t.Fatalf("expected integrity axis to remain verified_against_policy, got %q", rep.Standing.Integrity)
	}
}

func TestReconciliationDiscrepancyBlocksG4(t *testing.T) {
	c, err := Parse([]byte(validRefundCharterJSON))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	ev := Evidence{
		HumanReviewRecorded: true,
		Explore: &ExploreEvidence{
			Trials:            10,
			FaultsInjected:    3,
			ExercisedFaults:   []string{"timeout_after_effect", "duplicate_delivery", "crash_restart"},
			RulesEvaluated:    4,
			WitnessesRecorded: true,
			RuleDigestsPinned: true,
			Fidelity:          "staging",
			ModelIdentity:     "live",
		},
		Guard: &GuardEvidence{
			Enforced:                   true,
			FailClosed:                 true,
			RuleDigestsPinned:          true,
			SeparatesAttemptFromEffect: true,
			ModulesEnforced:            true,
		},
		Reconciliation: &ReconciliationEvidence{
			EnvelopePresent:     true,
			SignatureSuite:      "ed25519+ml-dsa-65",
			SignaturesVerified:  true,
			OfflineVerifiable:   true,
			SystemOfRecord:      "payment_provider_settlement_ledger",
			MatchedEffects:      10,
			UnmatchedDispatches: 1,
			Status:              "discrepancy_found",
			StatusFresh:         true,
		},
	}
	rep := Evaluate(c, ev)
	if rep.AchievedLevel != LevelG3 {
		t.Fatalf("reconciliation discrepancy must cap at G3, got %q", rep.AchievedLevel)
	}
	if rep.Standing.Outcome != "violation_found" {
		t.Fatalf("discrepancy should surface violation_found outcome, got %q", rep.Standing.Outcome)
	}
}

type charterVectorFile struct {
	Spec     string `json:"spec"`
	Positive []struct {
		ID             string          `json:"id"`
		Charter        json.RawMessage `json:"charter"`
		ExpectedDigest string          `json:"expected_digest"`
	} `json:"positive"`
	Negative []struct {
		ID                string          `json:"id"`
		Charter           json.RawMessage `json:"charter"`
		ExpectedErrorHint string          `json:"expected_error_hint"`
	} `json:"negative"`
}

func loadCharterVectors(t *testing.T) charterVectorFile {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "testdata", "charter-vectors.json"))
	if err != nil {
		t.Fatalf("read charter-vectors.json: %v", err)
	}
	var vf charterVectorFile
	if err := json.Unmarshal(raw, &vf); err != nil {
		t.Fatalf("unmarshal charter-vectors.json: %v", err)
	}
	return vf
}

func TestConformanceVectors(t *testing.T) {
	vf := loadCharterVectors(t)
	if len(vf.Positive) < 5 {
		t.Fatalf("expected at least 5 positive charter vectors, got %d", len(vf.Positive))
	}
	if len(vf.Negative) < 8 {
		t.Fatalf("expected at least 8 negative charter vectors, got %d", len(vf.Negative))
	}

	for _, vec := range vf.Positive {
		t.Run("positive/"+vec.ID, func(t *testing.T) {
			c, err := Parse(vec.Charter)
			if err != nil {
				t.Fatalf("Parse(%s) failed: %v", vec.ID, err)
			}
			if c.ID != vec.ID {
				t.Fatalf("expected id %q, got %q", vec.ID, c.ID)
			}
			digest, err := c.Digest()
			if err != nil {
				t.Fatalf("Digest(%s) failed: %v", vec.ID, err)
			}
			if digest != vec.ExpectedDigest {
				t.Fatalf("%s digest mismatch: got %s, want %s", vec.ID, digest, vec.ExpectedDigest)
			}

			// Canonical JSON must be a fixed point under re-parsing.
			canon, err := c.CanonicalJSON()
			if err != nil {
				t.Fatalf("CanonicalJSON(%s): %v", vec.ID, err)
			}
			reparsed, err := Parse(canon)
			if err != nil {
				t.Fatalf("re-parse canonical(%s): %v", vec.ID, err)
			}
			redigest, err := reparsed.Digest()
			if err != nil {
				t.Fatalf("re-digest(%s): %v", vec.ID, err)
			}
			if redigest != vec.ExpectedDigest {
				t.Fatalf("%s reparsed digest mismatch: got %s, want %s", vec.ID, redigest, vec.ExpectedDigest)
			}
		})
	}

	for _, vec := range vf.Negative {
		t.Run("negative/"+vec.ID, func(t *testing.T) {
			if _, err := Parse(vec.Charter); !errors.Is(err, ErrInvalidCharter) {
				t.Fatalf("expected ErrInvalidCharter for %s (%s), got %v", vec.ID, vec.ExpectedErrorHint, err)
			}
		})
	}
}

func TestParseRejectsDuplicateKeysNullOptionalsAndMissingModuleEnabled(t *testing.T) {
	cases := []struct {
		name string
		edit func(string) string
	}{
		{
			name: "duplicate JSON key",
			edit: func(s string) string {
				return strings.Replace(s, `"target_level": "G4"`, `"target_level": "G1", "target_level": "G4"`, 1)
			},
		},
		{
			name: "explicit blank optional signing suite",
			edit: func(s string) string {
				return strings.Replace(s, `"suite": "ed25519+ml-dsa-65"`, `"suite": ""`, 1)
			},
		},
		{
			name: "explicit blank optional privacy visibility",
			edit: func(s string) string {
				return strings.Replace(s, `"evidence_visibility": "restricted_auditor"`, `"evidence_visibility": ""`, 1)
			},
		},
		{
			name: "missing required enabled in memory module",
			edit: func(s string) string {
				return strings.Replace(s, `"memory": {
      "enabled": false,`, `"memory": {`, 1)
			},
		},
		{
			name: "explicit null memory module",
			edit: func(s string) string {
				return strings.Replace(s, `"memory": {
      "enabled": false,
      "scope": "none",
      "max_retention_days": 0,
      "provenance_required": true
    }`, `"memory": null`, 1)
			},
		},
		{
			name: "G4 without signing suite",
			edit: func(s string) string {
				return strings.Replace(s, `"suite": "ed25519+ml-dsa-65",`, ``, 1)
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mutated := tc.edit(validRefundCharterJSON)
			if mutated == validRefundCharterJSON {
				t.Fatalf("%s: test mutation did not change input JSON", tc.name)
			}
			if _, err := Parse([]byte(mutated)); !errors.Is(err, ErrInvalidCharter) {
				t.Fatalf("%s: expected ErrInvalidCharter, got %v", tc.name, err)
			}
		})
	}
}

func TestParseHardwarePrimitivesADR0072(t *testing.T) {
	// Inject all optional ADR-0072 Charter fields (simplex_fallback, hardware_approval,
	// leases, freshness, revocation_categories) and verify strict parsing, canonical digest
	// stability, and fail-closed rejection of invalid fields.
	extended := strings.Replace(validRefundCharterJSON, `"on_unknown_outcome": "reconcile_first"`, `"on_unknown_outcome": "reconcile_first",
    "simplex_fallback": {
      "target": "payments.orders.reconcile_status",
      "mode": "reconcile_lookup",
      "triggers": ["stale_context", "category_revoked"],
      "description": "Re-check authoritative order record on stale state"
    },
    "hardware_approval": {
      "required": true,
      "methods": ["webauthn_es256", "webauthn_ed25519"],
      "rp_id": "approvals.example.com"
    }`, 1)
	extended = strings.Replace(extended, `"target_level": "G4"`, `"leases": {
    "default_ttl_seconds": 900,
    "max_ttl_seconds": 3600,
    "allow_attenuation": true,
    "resource_caps": {
      "currency_minor_units": 50000,
      "effect_count": 25,
      "llm_tokens": 200000,
      "records_read": 500
    }
  },
  "freshness": {
    "max_staleness_ms": 15000,
    "require_snapshot_match": true
  },
  "revocation_categories": ["money_movement"],
  "target_level": "G4"`, 1)

	c, err := Parse([]byte(extended))
	if err != nil {
		t.Fatalf("Parse valid ADR-0072 charter: %v", err)
	}
	if c.Autonomy.SimplexFallback == nil || c.Autonomy.SimplexFallback.Mode != "reconcile_lookup" {
		t.Fatalf("unexpected simplex_fallback: %+v", c.Autonomy.SimplexFallback)
	}
	if c.Autonomy.HardwareApproval == nil || !c.Autonomy.HardwareApproval.Required {
		t.Fatalf("unexpected hardware_approval: %+v", c.Autonomy.HardwareApproval)
	}
	if c.Leases == nil || c.Leases.ResourceCaps == nil || *c.Leases.ResourceCaps.CurrencyMinorUnits != 50000 {
		t.Fatalf("unexpected leases: %+v", c.Leases)
	}
	if c.Freshness == nil || c.Freshness.MaxStalenessMs != 15000 {
		t.Fatalf("unexpected freshness: %+v", c.Freshness)
	}
	if len(c.RevocationCategories) != 1 || c.RevocationCategories[0] != "money_movement" {
		t.Fatalf("unexpected revocation_categories: %+v", c.RevocationCategories)
	}

	d1, err := c.Digest()
	if err != nil {
		t.Fatalf("Digest 1: %v", err)
	}
	canon, err := c.CanonicalJSON()
	if err != nil {
		t.Fatalf("CanonicalJSON: %v", err)
	}
	c2, err := Parse(canon)
	if err != nil {
		t.Fatalf("re-parse canonical ADR-0072 charter: %v", err)
	}
	d2, err := c2.Digest()
	if err != nil {
		t.Fatalf("Digest 2: %v", err)
	}
	if d1 != d2 {
		t.Fatalf("non-deterministic ADR-0072 charter digest: %s != %s", d1, d2)
	}

	// Negative ADR-0072 cases must fail closed with ErrInvalidCharter.
	negatives := []struct {
		name string
		edit func(string) string
	}{
		{
			name: "default_ttl_seconds > max_ttl_seconds",
			edit: func(s string) string {
				return strings.Replace(s, `"default_ttl_seconds": 900`, `"default_ttl_seconds": 7200`, 1)
			},
		},
		{
			name: "hardware_approval required without methods",
			edit: func(s string) string {
				return strings.Replace(s, `"methods": ["webauthn_es256", "webauthn_ed25519"],`, ``, 1)
			},
		},
		{
			name: "zero freshness max_staleness_ms",
			edit: func(s string) string {
				return strings.Replace(s, `"max_staleness_ms": 15000`, `"max_staleness_ms": 0`, 1)
			},
		},
		{
			name: "duplicate simplex_fallback trigger",
			edit: func(s string) string {
				return strings.Replace(s, `["stale_context", "category_revoked"]`, `["stale_context", "stale_context"]`, 1)
			},
		},
		{
			name: "unknown simplex_fallback mode",
			edit: func(s string) string {
				return strings.Replace(s, `"reconcile_lookup"`, `"blind_retry"`, 1)
			},
		},
	}

	for _, tc := range negatives {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Parse([]byte(tc.edit(extended))); !errors.Is(err, ErrInvalidCharter) {
				t.Fatalf("%s: expected ErrInvalidCharter, got %v", tc.name, err)
			}
		})
	}
}
