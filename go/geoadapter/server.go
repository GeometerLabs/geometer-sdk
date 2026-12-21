// Package geoadapter implements the framed geo/2 stdio adapter protocol for
// deterministic Go systems under test.
//
// Callers implement [World] (Reset, Offer, Apply) and pass it to [NewServer]
// and [Server.ServeStdio]. [SessionGuard] enforces monotonic generation
// fencing, command deduplication, sequence ordering, and single-application
// decision checks on behalf of the adapter.
package geoadapter

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/GeometerLabs/geometer-sdk/go/geocontracts"
)

// Offer describes the eligible alternatives at the next decision point.
// Returning an empty Eligible slice signals a terminal state for the trial.
type Offer struct {
	Trigger  string
	Eligible []geocontracts.Alternative
	Excluded map[string]string
}

// StepResult is returned by World.Apply when a permitted choice executes.
type StepResult struct {
	// Phase is the terminal settlement phase (defaults to PhaseCommitted if empty).
	Phase geocontracts.Phase
	// Accesses lists the footprints actually touched by the step.
	// Set UnobservedAccesses=true only when accesses truly could not be observed.
	Accesses           []geocontracts.Footprint
	UnobservedAccesses bool
	Detail             string
	Observations       []ObservationSpec
}

// World is implemented by deterministic Go systems under test.
type World interface {
	// Reset restores the world to a clean initial state for the new trial context.
	Reset(ctx geocontracts.ExecutionContext) error
	// Offer returns all currently eligible alternatives (or none when done).
	Offer() Offer
	// Apply executes the permitted alternative and returns its settlement result.
	Apply(decisionID, choiceID string) StepResult
}

// Option configures a Server.
type Option func(*Server)

// WithSourceID sets the Observation.Source and command prefix used by the adapter.
func WithSourceID(source string) Option {
	return func(s *Server) {
		if source != "" {
			s.source = source
		}
	}
}

// WithMaxFrame overrides the maximum framed message size.
func WithMaxFrame(max uint32) Option {
	return func(s *Server) {
		if max > 0 {
			s.maxFrame = max
		}
	}
}

// Server speaks the framed geo/2 stdio adapter protocol on behalf of a World.
type Server struct {
	world     World
	guard     *SessionGuard
	source    string
	maxFrame  uint32
	outSeq    uint64
	obsSeq    uint64
	decisions uint64
	open      string
	out       [][]byte
}

// NewServer constructs a conforming geo/2 protocol server for world.
func NewServer(world World, opts ...Option) *Server {
	s := &Server{
		world:    world,
		guard:    NewSessionGuard(),
		source:   "go-adapter",
		maxFrame: DefaultMaxFrame,
	}
	for _, opt := range opts {
		opt(s)
	}
	return s
}

func (s *Server) emit(body geocontracts.Command) {
	env := geocontracts.Envelope{
		Protocol: geocontracts.Protocol,
		Session:  s.guard.Session(),
		Context:  s.guard.Context(),
		Seq:      s.outSeq,
		Command:  fmt.Sprintf("%s-%d", s.source, s.outSeq),
		Body:     body,
	}
	s.outSeq++
	s.out = append(s.out, env.Encode())
}

func (s *Server) ackFor(session string, ctx geocontracts.ExecutionContext, of string, status geocontracts.CommandStatus, detail string) {
	var d *string
	if detail != "" {
		d = &detail
	}
	env := geocontracts.Envelope{
		Protocol: geocontracts.Protocol,
		Session:  session,
		Context:  ctx,
		Seq:      0,
		Command:  fmt.Sprintf("%s-reject-%s", s.source, of),
		Body: geocontracts.CommandAck{
			Of:     of,
			Status: status,
			Detail: d,
		},
	}
	s.out = append(s.out, env.Encode())
}

func (s *Server) ack(of string, status geocontracts.CommandStatus, detail string) {
	var d *string
	if detail != "" {
		d = &detail
	}
	s.emit(geocontracts.CommandAck{
		Of:     of,
		Status: status,
		Detail: d,
	})
}

func (s *Server) emitObservation(spec ObservationSpec) {
	phase := spec.Phase
	if phase == "" {
		phase = geocontracts.PhaseCommitted
	}
	fps := spec.Footprints
	if fps == nil {
		fps = []geocontracts.Footprint{}
	}
	ents := spec.Entities
	if ents == nil {
		ents = []geocontracts.EntityRef{}
	}
	vals := spec.Values
	if vals == nil {
		vals = map[string]geocontracts.Value{}
	}
	obs := geocontracts.Observation{
		Id:         fmt.Sprintf("obs-g%d-%d", s.guard.Generation(), s.obsSeq),
		Context:    s.guard.Context(),
		Seq:        s.obsSeq,
		Phase:      phase,
		Source:     s.source,
		Actor:      optActor(spec.Actor),
		Op:         spec.Op,
		Footprints: fps,
		Entities:   ents,
		Values:     vals,
		Causes:     []geocontracts.CausalEdge{},
		Observer:   spec.Observer,
	}
	s.obsSeq++
	s.emit(geocontracts.CommandObserve{Observation: obs})
}

func (s *Server) maybeOffer() {
	if s.open != "" || s.guard.Stopped() || !s.guard.HasTrial() {
		return
	}
	o := s.world.Offer()
	if len(o.Eligible) == 0 {
		return
	}
	s.decisions++
	id := fmt.Sprintf("g%d.d%d", s.guard.Generation(), s.decisions)
	trigger := o.Trigger
	if trigger == "" {
		trigger = fmt.Sprintf("%d alternative(s) ready", len(o.Eligible))
	}
	excluded := o.Excluded
	if excluded == nil {
		excluded = map[string]string{}
	}
	d := geocontracts.Decision{
		Id:       id,
		Context:  s.guard.Context(),
		Trigger:  trigger,
		Eligible: o.Eligible,
		Excluded: excluded,
	}
	s.guard.NoteOffered(d)
	s.open = id
	s.emit(geocontracts.CommandOffer{Decision: d})
}

// HandleFrame processes one incoming host frame (nil/empty = poll) and returns
// the canonical JSON frames to write before the end-of-batch delimiter.
func (s *Server) HandleFrame(frame []byte) [][]byte {
	s.out = nil
	if len(frame) == 0 {
		s.maybeOffer()
		return s.out
	}

	r := s.guard.Receive(frame)
	switch r.Action {
	case ActionReset:
		if err := s.world.Reset(r.Context); err != nil {
			// Do not mutate guard or server sequence state when World.Reset fails.
			s.ackFor(r.Session, r.Context, r.CommandID, geocontracts.CommandStatusRejectedInvalid, err.Error())
		} else {
			s.guard.CommitReset(r.Session, r.Context, r.Generation)
			s.outSeq = 0
			s.obsSeq = 0
			s.decisions = 0
			s.open = ""
		}
	case ActionApply:
		s.ack(r.CommandID, geocontracts.CommandStatusApplied, "")
		if s.open == r.Decision {
			s.open = ""
		}
		res := s.world.Apply(r.Decision, r.Choice)
		for _, obs := range res.Observations {
			s.emitObservation(obs)
		}
		phase := res.Phase
		if phase == "" {
			phase = geocontracts.PhaseCommitted
		}
		var accesses *[]geocontracts.Footprint
		if !res.UnobservedAccesses {
			cp := make([]geocontracts.Footprint, len(res.Accesses))
			copy(cp, res.Accesses)
			accesses = &cp
		}
		var detail *string
		if res.Detail != "" {
			d := res.Detail
			detail = &d
		}
		s.emit(geocontracts.CommandSettle{
			Decision: r.Decision,
			Choice:   r.Choice,
			Phase:    phase,
			Accesses: accesses,
			Detail:   detail,
		})
		s.maybeOffer()
	case ActionStop:
		// Guard already marked session stopped; nothing further to emit.
	case ActionNoop:
		// Well-formed non-effectful command.
	case ActionReject:
		if r.CommandID != "" && s.guard.HasTrial() {
			s.ack(r.CommandID, r.Status, r.Detail)
		}
	}
	return s.out
}

// Serve runs the framed turn-taking loop on r/w until EOF.
func (s *Server) Serve(r io.Reader, w io.Writer) error {
	in := bufio.NewReader(r)
	out := bufio.NewWriter(w)
	for {
		frame, err := ReadFrame(in, s.maxFrame)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
		msgs := s.HandleFrame(frame)
		for _, b := range msgs {
			if err := WriteFrame(out, b, s.maxFrame); err != nil {
				return err
			}
		}
		// Empty delimiter frame marks end of batch.
		if err := WriteFrame(out, nil, s.maxFrame); err != nil {
			return err
		}
		if err := out.Flush(); err != nil {
			return err
		}
	}
}

// ServeStdio runs Serve over os.Stdin and os.Stdout.
func (s *Server) ServeStdio() error {
	return s.Serve(os.Stdin, os.Stdout)
}
