package geocharter

import (
	"fmt"
	"sort"
)

// Standing separates semantic outcome, cryptographic integrity, and current
// applicability into three distinct axes that are never merged into one badge.
type Standing struct {
	Outcome       string `json:"outcome"`
	Integrity     string `json:"integrity"`
	Applicability string `json:"applicability"`
}

// Counts records exact observed numbers (Honesty Invariant 1: Count, Never Grade).
type Counts struct {
	Trials         int `json:"trials"`
	FaultsInjected int `json:"faults_injected"`
	RulesEvaluated int `json:"rules_evaluated"`
	Violations     int `json:"violations"`
	Unknowns       int `json:"unknowns"`
	NotExercised   int `json:"not_exercised"`
	ExcludedPaths  int `json:"excluded_paths"`
}

// Gap explains one specific requirement preventing a level from being claimed.
type Gap struct {
	Level   Level  `json:"level"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

// LevelStatus reports whether a single assurance level's own requirements were
// satisfied, failed, or left unknown.
type LevelStatus struct {
	Level     Level  `json:"level"`
	Satisfied bool   `json:"satisfied"`
	State     string `json:"state"` // "satisfied" | "failed" | "unknown"
	Gaps      []Gap  `json:"gaps,omitempty"`
}

// ExploreEvidence supplies observed G2 fault-injection and exploration results.
type ExploreEvidence struct {
	Trials            int
	FaultsInjected    int
	ExercisedFaults   []string
	RulesEvaluated    int
	Violations        int
	Unknowns          int
	NotExercised      int
	WitnessesRecorded bool
	RuleDigestsPinned bool
	// Fidelity must be "simulated", "staging", or "production" (Invariant 3).
	Fidelity string
	// ModelIdentity must be "stand_in", "recorded", or "live" (Invariant 3).
	ModelIdentity string
}

// GuardEvidence supplies observed G3 runtime Guard enforcement evidence.
type GuardEvidence struct {
	Enforced                   bool
	FailClosed                 bool
	RuleDigestsPinned          bool
	SeparatesAttemptFromEffect bool
	ModulesEnforced            bool
	UnsupportedRules           []string
}

// ReconciliationEvidence supplies observed G4 signed proof & ledger reconciliation evidence.
type ReconciliationEvidence struct {
	EnvelopePresent     bool
	SignatureSuite      string
	SignaturesVerified  bool
	OfflineVerifiable   bool
	SystemOfRecord      string
	MatchedEffects      int
	UnmatchedDispatches int
	ExternalMutations   int
	// Status must be "reconciled", "discrepancy_found", or "incomplete".
	Status string
	// StatusFresh reports whether key/applicability status was checked against a fresh snapshot.
	StatusFresh bool
}

// Evidence collects all available evidence used to evaluate a Charter against G1..G4.
// Any nil sub-evidence is treated strictly as unknown (never as pass).
type Evidence struct {
	HumanReviewRecorded bool
	Explore             *ExploreEvidence
	Guard               *GuardEvidence
	Reconciliation      *ReconciliationEvidence
}

// Report is the honest, count-based evaluation of a Charter against G1..G4.
type Report struct {
	CharterID     string        `json:"charter_id"`
	CharterDigest string        `json:"charter_digest,omitempty"`
	TargetLevel   Level         `json:"target_level"`
	AchievedLevel Level         `json:"achieved_level"`
	MeetsTarget   bool          `json:"meets_target"`
	Fidelity      string        `json:"fidelity"`
	Standing      Standing      `json:"standing"`
	Counts        Counts        `json:"counts"`
	Levels        []LevelStatus `json:"levels"`
	Gaps          []Gap         `json:"gaps,omitempty"`
	Unknowns      []string      `json:"unknowns,omitempty"`
	Exclusions    []string      `json:"exclusions,omitempty"`
}

// Evaluate checks c and ev against Geometer Assurance Levels G1 through G4.
//
// Levels are strictly cumulative: claiming G3 requires satisfying G1, G2, and
// G3; claiming G4 requires satisfying G1, G2, G3, and G4. Missing evidence or
// open unknowns ALWAYS keep the relevant level unsatisfied and are surfaced in
// Report.Gaps and Report.Unknowns.
func Evaluate(c Charter, ev Evidence) Report {
	rep := Report{
		CharterID:   c.ID,
		TargetLevel: c.TargetLevel,
		Fidelity:    "unknown",
		Standing: Standing{
			Outcome:       "unknown_or_incomplete",
			Integrity:     "unsigned",
			Applicability: "stale_or_unverified_status",
		},
		Counts: Counts{
			ExcludedPaths: len(c.Coverage.Exclusions),
		},
		Exclusions: append([]string(nil), c.Coverage.Exclusions...),
	}

	// --- G1: Declared ---
	g1 := LevelStatus{Level: LevelG1, State: "satisfied", Satisfied: true}
	if err := c.Validate(); err != nil {
		g1.Satisfied = false
		g1.State = "failed"
		g1.Gaps = append(g1.Gaps, Gap{
			Level:   LevelG1,
			Code:    "g1_charter_invalid",
			Message: err.Error(),
		})
	} else {
		if digest, err := c.Digest(); err == nil {
			rep.CharterDigest = digest
		}
	}
	if !ev.HumanReviewRecorded {
		g1.Satisfied = false
		if g1.State == "satisfied" {
			g1.State = "unknown"
		}
		g1.Gaps = append(g1.Gaps, Gap{
			Level:   LevelG1,
			Code:    "g1_human_review_missing",
			Message: fmt.Sprintf("no human decision review recorded in approval_system %q", c.Owner.ApprovalSystem),
		})
		rep.Unknowns = append(rep.Unknowns, "human decision review status is unrecorded")
	}

	// --- G2: Crash-Tested ---
	g2 := LevelStatus{Level: LevelG2, State: "satisfied", Satisfied: true}
	if ev.Explore == nil {
		g2.Satisfied = false
		g2.State = "unknown"
		g2.Gaps = append(g2.Gaps, Gap{
			Level:   LevelG2,
			Code:    "g2_explore_missing",
			Message: "no G2 fault-injection / Explore evidence provided (unknown is never pass)",
		})
		rep.Unknowns = append(rep.Unknowns, "G2 fault-injection exploration has not been run or supplied")
	} else {
		ex := ev.Explore
		rep.Counts.Trials = ex.Trials
		rep.Counts.FaultsInjected = ex.FaultsInjected
		rep.Counts.RulesEvaluated = ex.RulesEvaluated
		rep.Counts.Violations = ex.Violations
		rep.Counts.Unknowns = ex.Unknowns
		rep.Counts.NotExercised = ex.NotExercised

		if ex.Trials <= 0 {
			g2.Satisfied = false
			g2.State = "unknown"
			g2.Gaps = append(g2.Gaps, Gap{
				Level:   LevelG2,
				Code:    "g2_zero_trials",
				Message: "Explore recorded 0 trials",
			})
			rep.Unknowns = append(rep.Unknowns, "Explore executed 0 trials")
		}
		exercised := make(map[string]bool, len(ex.ExercisedFaults))
		for _, f := range ex.ExercisedFaults {
			exercised[f] = true
		}
		var missingFaults []string
		for _, req := range c.Tests.RequiredFaults {
			if !exercised[req] {
				missingFaults = append(missingFaults, req)
			}
		}
		sort.Strings(missingFaults)
		if len(missingFaults) > 0 {
			g2.Satisfied = false
			g2.State = "unknown"
			g2.Gaps = append(g2.Gaps, Gap{
				Level:   LevelG2,
				Code:    "g2_required_faults_unexercised",
				Message: fmt.Sprintf("required fault(s) not exercised: %v", missingFaults),
			})
			rep.Unknowns = append(rep.Unknowns, fmt.Sprintf("unexercised required faults: %v", missingFaults))
		}
		if ex.Violations > 0 {
			g2.Satisfied = false
			g2.State = "failed"
			g2.Gaps = append(g2.Gaps, Gap{
				Level:   LevelG2,
				Code:    "g2_violations_found",
				Message: fmt.Sprintf("Explore found %d rule violation(s)", ex.Violations),
			})
		}
		if ex.Unknowns > 0 || ex.NotExercised > 0 {
			g2.Satisfied = false
			if g2.State == "satisfied" {
				g2.State = "unknown"
			}
			g2.Gaps = append(g2.Gaps, Gap{
				Level:   LevelG2,
				Code:    "g2_unknown_or_unexercised",
				Message: fmt.Sprintf("Explore left %d unknown(s) and %d unexercised rule(s) (unknown is never pass)", ex.Unknowns, ex.NotExercised),
			})
			rep.Unknowns = append(rep.Unknowns, fmt.Sprintf("%d unknown outcome(s) and %d unexercised rule(s) in Explore", ex.Unknowns, ex.NotExercised))
		}
		if !ex.WitnessesRecorded {
			g2.Satisfied = false
			if g2.State == "satisfied" {
				g2.State = "failed"
			}
			g2.Gaps = append(g2.Gaps, Gap{
				Level:   LevelG2,
				Code:    "g2_witnesses_missing",
				Message: "reproducible witnesses (seeds/tapes/environment pins) were not recorded",
			})
		}
		if !ex.RuleDigestsPinned {
			g2.Satisfied = false
			if g2.State == "satisfied" {
				g2.State = "failed"
			}
			g2.Gaps = append(g2.Gaps, Gap{
				Level:   LevelG2,
				Code:    "g2_rule_digests_unpinned",
				Message: "evaluated rules are not pinned to canonical rule_digest values",
			})
		}
		switch ex.Fidelity {
		case "simulated", "staging", "production":
			rep.Fidelity = ex.Fidelity
		default:
			g2.Satisfied = false
			if g2.State == "satisfied" {
				g2.State = "unknown"
			}
			g2.Gaps = append(g2.Gaps, Gap{
				Level:   LevelG2,
				Code:    "g2_fidelity_unlabeled",
				Message: fmt.Sprintf("tool fidelity %q must be explicitly labeled simulated, staging, or production", ex.Fidelity),
			})
		}
		switch ex.ModelIdentity {
		case "stand_in", "recorded", "live":
		default:
			g2.Satisfied = false
			if g2.State == "satisfied" {
				g2.State = "unknown"
			}
			g2.Gaps = append(g2.Gaps, Gap{
				Level:   LevelG2,
				Code:    "g2_model_identity_unlabeled",
				Message: fmt.Sprintf("model identity %q must be explicitly labeled stand_in, recorded, or live", ex.ModelIdentity),
			})
		}

		// Conservative semantic outcome axis (never merges with integrity).
		switch {
		case ex.Violations > 0:
			rep.Standing.Outcome = "violation_found"
		case ex.Trials > 0 && ex.Unknowns == 0 && ex.NotExercised == 0 && len(missingFaults) == 0:
			rep.Standing.Outcome = "no_violation_observed_within_scope"
		default:
			rep.Standing.Outcome = "unknown_or_incomplete"
		}
	}

	// --- G3: Guarded ---
	g3 := LevelStatus{Level: LevelG3, State: "satisfied", Satisfied: true}
	if ev.Guard == nil {
		g3.Satisfied = false
		g3.State = "unknown"
		g3.Gaps = append(g3.Gaps, Gap{
			Level:   LevelG3,
			Code:    "g3_guard_missing",
			Message: "no G3 pre-effect Guard enforcement evidence provided",
		})
		rep.Unknowns = append(rep.Unknowns, "G3 pre-effect Guard enforcement status is unknown")
	} else {
		gd := ev.Guard
		if !gd.Enforced {
			g3.Satisfied = false
			g3.State = "failed"
			g3.Gaps = append(g3.Gaps, Gap{
				Level:   LevelG3,
				Code:    "g3_guard_not_enforced",
				Message: "pre-effect Guard is not actively enforcing on the action path",
			})
		}
		if !gd.FailClosed {
			g3.Satisfied = false
			g3.State = "failed"
			g3.Gaps = append(g3.Gaps, Gap{
				Level:   LevelG3,
				Code:    "g3_not_fail_closed",
				Message: "Guard is not configured fail-closed on missing authority or unknown prior outcomes",
			})
		}
		if !gd.RuleDigestsPinned {
			g3.Satisfied = false
			g3.State = "failed"
			g3.Gaps = append(g3.Gaps, Gap{
				Level:   LevelG3,
				Code:    "g3_rule_digests_unpinned",
				Message: "Guard rules are not pinned to reviewed canonical rule_digest values",
			})
		}
		if !gd.SeparatesAttemptFromEffect {
			g3.Satisfied = false
			g3.State = "failed"
			g3.Gaps = append(g3.Gaps, Gap{
				Level:   LevelG3,
				Code:    "g3_conflates_attempt_and_effect",
				Message: "Guard log does not distinguish attempted dispatches from confirmed effects",
			})
		}
		if len(gd.UnsupportedRules) > 0 {
			g3.Satisfied = false
			g3.State = "failed"
			g3.Gaps = append(g3.Gaps, Gap{
				Level:   LevelG3,
				Code:    "g3_unsupported_rules",
				Message: fmt.Sprintf("Guard reported unsupported rule binding(s): %v", gd.UnsupportedRules),
			})
		}
		modulesRequired := (c.Modules.Memory != nil && c.Modules.Memory.Enabled) ||
			(c.Modules.Privacy != nil && c.Modules.Privacy.Enabled)
		if modulesRequired && !gd.ModulesEnforced {
			g3.Satisfied = false
			g3.State = "failed"
			g3.Gaps = append(g3.Gaps, Gap{
				Level:   LevelG3,
				Code:    "g3_modules_not_enforced",
				Message: "enabled Charter memory/privacy modules are not enforced by Guard",
			})
		}
	}

	// --- G4: Reconciled ---
	g4 := LevelStatus{Level: LevelG4, State: "satisfied", Satisfied: true}
	if c.Modules.Signing == nil || !c.Modules.Signing.Enabled {
		g4.Satisfied = false
		g4.State = "failed"
		g4.Gaps = append(g4.Gaps, Gap{
			Level:   LevelG4,
			Code:    "g4_signing_disabled_in_charter",
			Message: "Charter modules.signing.enabled must be true for G4",
		})
	}
	if ev.Reconciliation == nil {
		g4.Satisfied = false
		if g4.State == "satisfied" {
			g4.State = "unknown"
		}
		g4.Gaps = append(g4.Gaps, Gap{
			Level:   LevelG4,
			Code:    "g4_reconciliation_missing",
			Message: "no G4 signed proof envelope or system_of_record reconciliation evidence provided",
		})
		rep.Unknowns = append(rep.Unknowns, "G4 system_of_record reconciliation has not been provided")
	} else {
		rc := ev.Reconciliation
		if !rc.EnvelopePresent {
			g4.Satisfied = false
			g4.State = "failed"
			g4.Gaps = append(g4.Gaps, Gap{
				Level:   LevelG4,
				Code:    "g4_envelope_missing",
				Message: "geometer.envelope/1 proof envelope is missing",
			})
		}
		if rc.SignaturesVerified {
			rep.Standing.Integrity = "verified_against_policy"
		} else {
			rep.Standing.Integrity = "invalid_signature"
			g4.Satisfied = false
			g4.State = "failed"
			g4.Gaps = append(g4.Gaps, Gap{
				Level:   LevelG4,
				Code:    "g4_signatures_unverified",
				Message: "proof envelope signatures did not verify against reader trust policy",
			})
		}
		if c.Modules.Signing != nil && c.Modules.Signing.Suite != "" && rc.SignatureSuite != c.Modules.Signing.Suite {
			g4.Satisfied = false
			g4.State = "failed"
			g4.Gaps = append(g4.Gaps, Gap{
				Level:   LevelG4,
				Code:    "g4_signature_suite_mismatch",
				Message: fmt.Sprintf("envelope signature_suite %q does not satisfy Charter requirement %q", rc.SignatureSuite, c.Modules.Signing.Suite),
			})
		}
		if !rc.OfflineVerifiable {
			g4.Satisfied = false
			g4.State = "failed"
			g4.Gaps = append(g4.Gaps, Gap{
				Level:   LevelG4,
				Code:    "g4_not_offline_verifiable",
				Message: "proof envelope cannot be verified offline by an independent reader",
			})
		}
		if rc.SystemOfRecord != c.Action.SystemOfRecord {
			g4.Satisfied = false
			g4.State = "failed"
			g4.Gaps = append(g4.Gaps, Gap{
				Level:   LevelG4,
				Code:    "g4_system_of_record_mismatch",
				Message: fmt.Sprintf("reconciliation system_of_record %q != Charter action.system_of_record %q", rc.SystemOfRecord, c.Action.SystemOfRecord),
			})
		}
		if rc.Status != "reconciled" || rc.UnmatchedDispatches > 0 || rc.ExternalMutations > 0 {
			g4.Satisfied = false
			if rc.Status == "incomplete" {
				if g4.State == "satisfied" {
					g4.State = "unknown"
				}
				rep.Unknowns = append(rep.Unknowns, "G4 reconciliation status is incomplete")
			} else {
				g4.State = "failed"
			}
			g4.Gaps = append(g4.Gaps, Gap{
				Level: LevelG4,
				Code:  "g4_reconciliation_discrepancy",
				Message: fmt.Sprintf("reconciliation status=%q (matched=%d, unmatched_dispatches=%d, external_mutations=%d)",
					rc.Status, rc.MatchedEffects, rc.UnmatchedDispatches, rc.ExternalMutations),
			})
			if rep.Standing.Outcome == "no_violation_observed_within_scope" {
				if rc.Status == "incomplete" {
					rep.Standing.Outcome = "unknown_or_incomplete"
				} else {
					rep.Standing.Outcome = "violation_found"
				}
			}
		}
		if rc.StatusFresh {
			rep.Standing.Applicability = "current"
		} else {
			rep.Standing.Applicability = "stale_or_unverified_status"
		}
	}

	// Cumulative level calculation: G4 requires G3 requires G2 requires G1.
	rep.Levels = []LevelStatus{g1, g2, g3, g4}
	for _, ls := range rep.Levels {
		rep.Gaps = append(rep.Gaps, ls.Gaps...)
	}
	if g1.Satisfied {
		rep.AchievedLevel = LevelG1
		if g2.Satisfied {
			rep.AchievedLevel = LevelG2
			if g3.Satisfied {
				rep.AchievedLevel = LevelG3
				if g4.Satisfied {
					rep.AchievedLevel = LevelG4
				}
			}
		}
	}
	rep.MeetsTarget = c.TargetLevel.Valid() && rep.AchievedLevel.Rank() >= c.TargetLevel.Rank()
	return rep
}
