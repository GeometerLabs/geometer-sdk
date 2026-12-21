package geoadapter

import "github.com/GeometerLabs/geometer-sdk/go/geocontracts"

// Access helpers matching geo/2 Access enum.
const (
	AccessRead      = geocontracts.AccessRead
	AccessWrite     = geocontracts.AccessWrite
	AccessReadWrite = geocontracts.AccessReadWrite
)

// Op builds an OperationRef.
func Op(boundary geocontracts.Boundary, name string) geocontracts.OperationRef {
	return geocontracts.OperationRef{Boundary: boundary, Name: name}
}

// CustomOp builds a BoundaryCustom OperationRef.
func CustomOp(name string) geocontracts.OperationRef {
	return geocontracts.OperationRef{Boundary: geocontracts.BoundaryCustom, Name: name}
}

// FootprintExact creates a footprint with exact composite keys.
func FootprintExact(ns string, access geocontracts.Access, keys ...[]geocontracts.Value) geocontracts.Footprint {
	if keys == nil {
		keys = [][]geocontracts.Value{}
	}
	return geocontracts.Footprint{
		Ns:     ns,
		Access: access,
		Scope:  geocontracts.FootprintScopeExact{Keys: keys},
	}
}

// FootprintRange creates a footprint over an inclusive key range.
func FootprintRange(ns string, access geocontracts.Access, low, high *[]geocontracts.Value) geocontracts.Footprint {
	return geocontracts.Footprint{
		Ns:     ns,
		Access: access,
		Scope:  geocontracts.FootprintScopeRange{Low: low, High: high},
	}
}

// FootprintPredicate creates a predicate-scoped footprint.
func FootprintPredicate(ns string, access geocontracts.Access, expr string) geocontracts.Footprint {
	return geocontracts.Footprint{
		Ns:     ns,
		Access: access,
		Scope:  geocontracts.FootprintScopePredicate{Expr: expr},
	}
}

// FootprintUnknown creates an unknown-scope footprint (conflicts with everything in ns).
func FootprintUnknown(ns string, access geocontracts.Access) geocontracts.Footprint {
	return geocontracts.Footprint{
		Ns:     ns,
		Access: access,
		Scope:  geocontracts.FootprintScopeUnknown{},
	}
}

// ReadKey returns an exact read footprint for a single composite key.
func ReadKey(ns string, key ...geocontracts.Value) geocontracts.Footprint {
	return FootprintExact(ns, AccessRead, key)
}

// WriteKey returns an exact write footprint for a single composite key.
func WriteKey(ns string, key ...geocontracts.Value) geocontracts.Footprint {
	return FootprintExact(ns, AccessWrite, key)
}

// ReadWriteKey returns an exact read_write footprint for a single composite key.
func ReadWriteKey(ns string, key ...geocontracts.Value) geocontracts.Footprint {
	return FootprintExact(ns, AccessReadWrite, key)
}

// ReadStr returns an exact read footprint for a single string key.
func ReadStr(ns, key string) geocontracts.Footprint {
	return ReadKey(ns, geocontracts.ValStr(key))
}

// WriteStr returns an exact write footprint for a single string key.
func WriteStr(ns, key string) geocontracts.Footprint {
	return WriteKey(ns, geocontracts.ValStr(key))
}

// ReadWriteStr returns an exact read_write footprint for a single string key.
func ReadWriteStr(ns, key string) geocontracts.Footprint {
	return ReadWriteKey(ns, geocontracts.ValStr(key))
}

func nonNilIDs(ids []string) *[]string {
	cp := make([]string, len(ids))
	copy(cp, ids)
	return &cp
}

func optActor(actor string) *string {
	if actor == "" {
		return nil
	}
	return &actor
}

// Ordinary builds an ordinary scheduling alternative. Passing zero enabledBy IDs
// declares an explicit empty causality set (required for source-set DPOR).
func Ordinary(id, actor string, op geocontracts.OperationRef, footprints []geocontracts.Footprint, enabledBy ...string) geocontracts.Alternative {
	if footprints == nil {
		footprints = []geocontracts.Footprint{}
	}
	return geocontracts.Alternative{
		Id:         id,
		Op:         op,
		Actor:      optActor(actor),
		Footprints: footprints,
		EnabledBy:  nonNilIDs(enabledBy),
	}
}

// FaultAlternative builds an injected fault alternative perturbing ordinary alternative `of`.
func FaultAlternative(id, actor string, op geocontracts.OperationRef, class geocontracts.FaultClass, of string, footprints []geocontracts.Footprint, enabledBy ...string) geocontracts.Alternative {
	if footprints == nil {
		footprints = []geocontracts.Footprint{}
	}
	var kind geocontracts.AlternativeKind = geocontracts.AlternativeKindFault{
		Class: class,
		Of:    of,
	}
	return geocontracts.Alternative{
		Id:         id,
		Op:         op,
		Actor:      optActor(actor),
		Footprints: footprints,
		EnabledBy:  nonNilIDs(enabledBy),
		Kind:       &kind,
	}
}

// TimerAlternative builds a virtual timer expiry alternative.
func TimerAlternative(id, actor string, op geocontracts.OperationRef, timer string, deadline uint64, footprints []geocontracts.Footprint, enabledBy ...string) geocontracts.Alternative {
	if footprints == nil {
		footprints = []geocontracts.Footprint{}
	}
	var kind geocontracts.AlternativeKind = geocontracts.AlternativeKindTimer{
		Timer:    timer,
		Deadline: deadline,
	}
	return geocontracts.Alternative{
		Id:         id,
		Op:         op,
		Actor:      optActor(actor),
		Footprints: footprints,
		EnabledBy:  nonNilIDs(enabledBy),
		Kind:       &kind,
	}
}

// DataAlternative builds a recorded or sampled data choice alternative.
func DataAlternative(id, actor string, op geocontracts.OperationRef, slot, label string, source geocontracts.ChoiceSource, footprints []geocontracts.Footprint, enabledBy ...string) geocontracts.Alternative {
	if footprints == nil {
		footprints = []geocontracts.Footprint{}
	}
	var kind geocontracts.AlternativeKind = geocontracts.AlternativeKindData{
		Slot:   slot,
		Label:  label,
		Source: source,
	}
	return geocontracts.Alternative{
		Id:         id,
		Op:         op,
		Actor:      optActor(actor),
		Footprints: footprints,
		EnabledBy:  nonNilIDs(enabledBy),
		Kind:       &kind,
	}
}

// ObservationSpec is a simplified observation emitted by a World during Apply.
// Server fills in id, context, seq, and source automatically.
type ObservationSpec struct {
	Phase      geocontracts.Phase
	Actor      string
	Op         geocontracts.OperationRef
	Footprints []geocontracts.Footprint
	Entities   []geocontracts.EntityRef
	Values     map[string]geocontracts.Value
	Observer   bool
}

// Violation builds a confirmed invariant violation observation (BoundaryCustom "violation").
func Violation(rule, detail string, evidence map[string]geocontracts.Value) ObservationSpec {
	vals := make(map[string]geocontracts.Value, len(evidence)+3)
	for k, v := range evidence {
		vals[k] = v
	}
	vals["rule"] = geocontracts.ValStr(rule)
	vals["detail"] = geocontracts.ValStr(detail)
	vals["intent"] = geocontracts.ValStr(string(geocontracts.IntentLevelApprovedRule))
	return ObservationSpec{
		Phase:    geocontracts.PhaseCommitted,
		Op:       CustomOp("violation"),
		Values:   vals,
		Observer: true,
	}
}

// CandidateViolation builds a non-gating candidate violation observation.
func CandidateViolation(rule, detail string, evidence map[string]geocontracts.Value) ObservationSpec {
	spec := Violation(rule, detail, evidence)
	spec.Values["intent"] = geocontracts.ValStr(string(geocontracts.IntentLevelCandidateRule))
	return spec
}

// Stalled builds a geo/2 uncontrolled stall observation (BoundaryCustom "stalled").
func Stalled(reason string) ObservationSpec {
	return ObservationSpec{
		Phase:    geocontracts.PhaseUnknownOutcome,
		Op:       CustomOp("stalled"),
		Values:   map[string]geocontracts.Value{"reason": geocontracts.ValStr(reason)},
		Observer: true,
	}
}

// OrderSensitiveMonitor builds a monitor declaration observation telling the host
// that ordering across the named namespaces/ops is property-sensitive.
func OrderSensitiveMonitor(id string, namespaces, ops []string) ObservationSpec {
	nsVals := make([]geocontracts.Value, len(namespaces))
	for i, ns := range namespaces {
		nsVals[i] = geocontracts.ValStr(ns)
	}
	opVals := make([]geocontracts.Value, len(ops))
	for i, op := range ops {
		opVals[i] = geocontracts.ValStr(op)
	}
	return ObservationSpec{
		Phase: geocontracts.PhaseCommitted,
		Op:    CustomOp("monitor"),
		Values: map[string]geocontracts.Value{
			"id":              geocontracts.ValStr(id),
			"namespaces":      geocontracts.ValList(nsVals),
			"ops":             geocontracts.ValList(opVals),
			"order_sensitive": geocontracts.ValBool(true),
		},
		Observer: true,
	}
}
