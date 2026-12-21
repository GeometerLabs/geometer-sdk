package geoadapter

import (
	"bytes"
	"fmt"

	"github.com/GeometerLabs/geometer-sdk/go/geocontracts"
)

// DedupWindow matches geo_contracts::session::DEDUP_WINDOW.
const DedupWindow = 4096

type seenEntry struct {
	digest string
	status geocontracts.CommandStatus
}

// GuardAction describes what the adapter should execute after SessionGuard validates a frame.
type GuardAction uint8

// Possible actions returned by SessionGuard.Receive.
const (
	// ActionReject indicates the frame failed validation or was a duplicate; emit an ack if appropriate.
	ActionReject GuardAction = iota
	// ActionReset indicates a validated reset request; call CommitReset only after World.Reset succeeds.
	ActionReset
	// ActionApply indicates a validated permit for an eligible decision alternative.
	ActionApply
	// ActionStop indicates the host ended the current trial.
	ActionStop
	// ActionNoop indicates a well-formed non-effectful command.
	ActionNoop
)

// GuardReceipt is the outcome of SessionGuard.Receive.
type GuardReceipt struct {
	Action     GuardAction
	CommandID  string
	Status     geocontracts.CommandStatus
	Detail     string
	Session    string
	Context    geocontracts.ExecutionContext
	Generation uint64
	Decision   string
	Choice     string
	StopReason string
}

// SessionGuard enforces geo/2 protocol invariants on the adapter side:
// monotonic reset-generation fencing, session/context matching, command-id
// deduplication (byte-identical canonical digest), strict sequence ordering,
// and single-application validation of offered eligible decisions.
type SessionGuard struct {
	hasTrial   bool
	session    string
	context    geocontracts.ExecutionContext
	contextRaw []byte
	generation uint64
	nextSeq    uint64
	stopped    bool
	seen       map[string]seenEntry
	seenOrder  [DedupWindow]string
	seenHead   int
	seenCount  int
	offered    map[string]geocontracts.Decision
	applied    map[string]string
}

// NewSessionGuard constructs an empty SessionGuard awaiting its first reset.
func NewSessionGuard() *SessionGuard {
	return &SessionGuard{
		seen:    make(map[string]seenEntry),
		offered: make(map[string]geocontracts.Decision),
		applied: make(map[string]string),
	}
}

// Session returns the active trial's session identifier.
func (g *SessionGuard) Session() string { return g.session }

// Context returns the active trial's execution context.
func (g *SessionGuard) Context() geocontracts.ExecutionContext { return g.context }

// Generation returns the active trial's monotonic reset generation fence.
func (g *SessionGuard) Generation() uint64 { return g.generation }

// Stopped reports whether the active trial has received a Stop command.
func (g *SessionGuard) Stopped() bool { return g.stopped }

// HasTrial reports whether at least one reset has been committed.
func (g *SessionGuard) HasTrial() bool { return g.hasTrial }

// NoteOffered records a decision offered by the adapter so incoming apply
// commands can be validated against its eligible alternatives.
func (g *SessionGuard) NoteOffered(d geocontracts.Decision) {
	g.offered[d.Id] = d
}

// CommitReset atomically advances the guard to a validated new trial generation.
// Callers must invoke this only after World.Reset succeeds so a failing reset
// leaves the previous trial state intact.
func (g *SessionGuard) CommitReset(session string, ctx geocontracts.ExecutionContext, generation uint64) {
	g.hasTrial = true
	g.session = session
	g.context = ctx
	g.contextRaw = ctx.Encode()
	g.generation = generation
	g.nextSeq = 0
	g.stopped = false
	g.seen = make(map[string]seenEntry)
	g.seenOrder = [DedupWindow]string{}
	g.seenHead = 0
	g.seenCount = 0
	g.offered = make(map[string]geocontracts.Decision)
	g.applied = make(map[string]string)
}

func (g *SessionGuard) remember(cmd, digest string, status geocontracts.CommandStatus) {
	if g.seenCount == DedupWindow {
		old := g.seenOrder[g.seenHead]
		delete(g.seen, old)
		g.seenOrder[g.seenHead] = cmd
		g.seenHead = (g.seenHead + 1) % DedupWindow
	} else {
		idx := (g.seenHead + g.seenCount) % DedupWindow
		g.seenOrder[idx] = cmd
		g.seenCount++
	}
	g.seen[cmd] = seenEntry{digest: digest, status: status}
}

// Receive validates an incoming framed geo/2 envelope.
// For CommandReset, Receive validates the generation fence without mutating
// guard state; the caller must call CommitReset after World.Reset succeeds.
func (g *SessionGuard) Receive(frame []byte) GuardReceipt {
	env, err := geocontracts.DecodeEnvelopeBytes(frame)
	if err != nil {
		return GuardReceipt{
			Action: ActionReject,
			Status: geocontracts.CommandStatusRejectedInvalid,
			Detail: err.Error(),
		}
	}
	if env.Protocol != geocontracts.Protocol {
		return GuardReceipt{
			Action:    ActionReject,
			CommandID: env.Command,
			Session:   env.Session,
			Context:   env.Context,
			Status:    geocontracts.CommandStatusRejectedInvalid,
			Detail:    fmt.Sprintf("protocol %s not supported", env.Protocol),
		}
	}

	// Reset starts a new trial when its generation strictly exceeds the current fence
	// and matches the envelope's test_trial context generation. State mutation is
	// deferred to CommitReset so a failing World.Reset leaves the prior trial intact.
	if reset, ok := env.Body.(geocontracts.CommandReset); ok {
		tt, isTrial := env.Context.(geocontracts.ExecutionContextTestTrial)
		if !isTrial || tt.Generation == nil || *tt.Generation != reset.Generation || reset.Generation <= g.generation {
			return GuardReceipt{
				Action:    ActionReject,
				CommandID: env.Command,
				Session:   env.Session,
				Context:   env.Context,
				Status:    geocontracts.CommandStatusRejectedStale,
				Detail:    fmt.Sprintf("reset to generation %d not after %d", reset.Generation, g.generation),
			}
		}
		return GuardReceipt{
			Action:     ActionReset,
			CommandID:  env.Command,
			Status:     geocontracts.CommandStatusAccepted,
			Session:    env.Session,
			Context:    env.Context,
			Generation: reset.Generation,
		}
	}

	if !g.hasTrial || env.Session != g.session || !bytes.Equal(env.Context.Encode(), g.contextRaw) {
		return GuardReceipt{
			Action:    ActionReject,
			CommandID: env.Command,
			Session:   env.Session,
			Context:   env.Context,
			Status:    geocontracts.CommandStatusRejectedStale,
			Detail:    "envelope for another session or trial",
		}
	}

	digest := geocontracts.DigestOf(env.Encode())
	if prev, ok := g.seen[env.Command]; ok {
		if prev.digest == digest {
			return GuardReceipt{
				Action:    ActionReject,
				CommandID: env.Command,
				Status:    geocontracts.CommandStatusDuplicate,
				Detail:    fmt.Sprintf("already %s", prev.status),
			}
		}
		return GuardReceipt{
			Action:    ActionReject,
			CommandID: env.Command,
			Status:    geocontracts.CommandStatusRejectedInvalid,
			Detail:    "command id reused with different content",
		}
	}

	if env.Seq != g.nextSeq {
		return GuardReceipt{
			Action:    ActionReject,
			CommandID: env.Command,
			Status:    geocontracts.CommandStatusRejectedOutOfOrder,
			Detail:    fmt.Sprintf("expected seq %d, got %d", g.nextSeq, env.Seq),
		}
	}

	if g.stopped {
		return GuardReceipt{
			Action:    ActionReject,
			CommandID: env.Command,
			Status:    geocontracts.CommandStatusRejectedStale,
			Detail:    "session stopped",
		}
	}

	var receipt GuardReceipt
	receipt.CommandID = env.Command

	switch body := env.Body.(type) {
	case geocontracts.CommandApply:
		d, offered := g.offered[body.Decision]
		switch {
		case !offered:
			receipt.Action = ActionReject
			receipt.Status = geocontracts.CommandStatusRejectedInvalid
			receipt.Detail = fmt.Sprintf("decision %s was not offered", body.Decision)
		case g.applied[body.Decision] != "":
			receipt.Action = ActionReject
			receipt.Status = geocontracts.CommandStatusDuplicate
			receipt.Detail = fmt.Sprintf("decision %s already applied with %s", body.Decision, g.applied[body.Decision])
		default:
			eligible := false
			for _, a := range d.Eligible {
				if a.Id == body.Choice {
					eligible = true
					break
				}
			}
			if !eligible {
				receipt.Action = ActionReject
				receipt.Status = geocontracts.CommandStatusRejectedInvalid
				receipt.Detail = fmt.Sprintf("%s is not eligible for %s", body.Choice, body.Decision)
			} else {
				g.applied[body.Decision] = body.Choice
				receipt.Action = ActionApply
				receipt.Status = geocontracts.CommandStatusApplied
				receipt.Decision = body.Decision
				receipt.Choice = body.Choice
			}
		}
	case geocontracts.CommandStop:
		g.stopped = true
		receipt.Action = ActionStop
		receipt.Status = geocontracts.CommandStatusAccepted
		receipt.StopReason = body.Reason
	default:
		receipt.Action = ActionNoop
		receipt.Status = geocontracts.CommandStatusAccepted
	}

	// Sequence advances for every well-formed in-order command, matching Rust SessionGuard.
	g.nextSeq++
	g.remember(env.Command, digest, receipt.Status)
	return receipt
}
