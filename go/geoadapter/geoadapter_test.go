package geoadapter

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"testing"

	"github.com/GeometerLabs/geometer-sdk/go/geocontracts"
)

func TestFramingRoundtripAndBounds(t *testing.T) {
	var buf bytes.Buffer
	if err := WriteFrame(&buf, []byte(`{"a":1}`), 64); err != nil {
		t.Fatalf("write 1: %v", err)
	}
	if err := WriteFrame(&buf, nil, 64); err != nil {
		t.Fatalf("write empty: %v", err)
	}
	if err := WriteFrame(&buf, make([]byte, 65), 64); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("expected ErrFrameTooLarge, got %v", err)
	}

	r := bytes.NewReader(buf.Bytes())
	f1, err := ReadFrame(r, 64)
	if err != nil || string(f1) != `{"a":1}` {
		t.Fatalf("read 1: %q, %v", f1, err)
	}
	f2, err := ReadFrame(r, 64)
	if err != nil || len(f2) != 0 {
		t.Fatalf("read empty: %q, %v", f2, err)
	}
	if _, err := ReadFrame(r, 64); !errors.Is(err, io.EOF) {
		t.Fatalf("expected EOF, got %v", err)
	}

	// Oversized header must be rejected without allocating.
	oversize := bytes.NewReader([]byte{0xff, 0xff, 0xff, 0xff, 1})
	if _, err := ReadFrame(oversize, 64); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("expected ErrFrameTooLarge, got %v", err)
	}

	// Truncated payload.
	trunc := bytes.NewReader([]byte{0, 0, 0, 5, 'a'})
	if _, err := ReadFrame(trunc, 64); !errors.Is(err, ErrTruncated) {
		t.Fatalf("expected ErrTruncated, got %v", err)
	}
}

type twoActorWorld struct {
	pc        map[string]int
	failRace  bool
	a0Read    bool
	a1Wrote   bool
}

func (w *twoActorWorld) Reset(_ geocontracts.ExecutionContext) error {
	w.pc = map[string]int{"a0": 0, "a1": 0}
	w.a0Read = false
	w.a1Wrote = false
	return nil
}

func (w *twoActorWorld) Offer() Offer {
	var el []geocontracts.Alternative
	if w.pc["a0"] == 0 {
		el = append(el, Ordinary("a0/1", "a0", CustomOp("read"), []geocontracts.Footprint{ReadStr("state", "k")}))
	} else if w.pc["a0"] == 1 {
		el = append(el, Ordinary("a0/2", "a0", CustomOp("write"), []geocontracts.Footprint{WriteStr("state", "k")}))
	}
	if w.pc["a1"] == 0 {
		el = append(el, Ordinary("a1/1", "a1", CustomOp("write"), []geocontracts.Footprint{WriteStr("state", "k")}))
	}
	return Offer{Eligible: el}
}

func (w *twoActorWorld) Apply(_, choice string) StepResult {
	var obs []ObservationSpec
	switch choice {
	case "a0/1":
		w.pc["a0"] = 1
		w.a0Read = true
		return StepResult{Accesses: []geocontracts.Footprint{ReadStr("state", "k")}}
	case "a0/2":
		w.pc["a0"] = 2
		if w.failRace && w.a0Read && w.a1Wrote {
			obs = append(obs, Violation("no_lost_update", "a1 overwrote k between a0 read and write", map[string]geocontracts.Value{
				"key": geocontracts.ValStr("k"),
			}))
		}
		return StepResult{Accesses: []geocontracts.Footprint{WriteStr("state", "k")}, Observations: obs}
	case "a1/1":
		w.pc["a1"] = 1
		w.a1Wrote = true
		return StepResult{Accesses: []geocontracts.Footprint{WriteStr("state", "k")}}
	default:
		panic(fmt.Sprintf("unexpected choice %s", choice))
	}
}

func testCtx(trial string, gen uint64) geocontracts.ExecutionContext {
	return geocontracts.ExecutionContextTestTrial{Trial: trial, Generation: geocontracts.Ptr(gen)}
}

func makeEnv(session string, ctx geocontracts.ExecutionContext, seq uint64, cmd string, body geocontracts.Command) []byte {
	return geocontracts.Envelope{
		Protocol: geocontracts.Protocol,
		Session:  session,
		Context:  ctx,
		Seq:      seq,
		Command:  cmd,
		Body:     body,
	}.Encode()
}

func TestServerGuardAndTurnTaking(t *testing.T) {
	srv := NewServer(&twoActorWorld{failRace: true}, WithSourceID("test-world"))
	ctx1 := testCtx("t1", 1)

	// Reset gen 1 accepted silently.
	if out := srv.HandleFrame(makeEnv("s1", ctx1, 0, "r1", geocontracts.CommandReset{Generation: 1})); len(out) != 0 {
		t.Fatalf("expected empty response to reset, got %d frames", len(out))
	}
	// Stale reset gen 1 rejected.
	out := srv.HandleFrame(makeEnv("s1", ctx1, 0, "r1-dup", geocontracts.CommandReset{Generation: 1}))
	if len(out) != 1 {
		t.Fatalf("expected 1 ack for stale reset, got %d", len(out))
	}
	env, err := geocontracts.DecodeEnvelopeBytes(out[0])
	if err != nil {
		t.Fatalf("decode stale reset ack: %v", err)
	}
	ack, ok := env.Body.(geocontracts.CommandAck)
	if !ok || ack.Status != geocontracts.CommandStatusRejectedStale {
		t.Fatalf("expected rejected_stale, got %#v", env.Body)
	}

	// Poll yields first offer.
	out = srv.HandleFrame(nil)
	if len(out) != 1 {
		t.Fatalf("expected 1 offer, got %d", len(out))
	}
	offerEnv, err := geocontracts.DecodeEnvelopeBytes(out[0])
	if err != nil {
		t.Fatalf("decode offer: %v", err)
	}
	offer := offerEnv.Body.(geocontracts.CommandOffer).Decision
	if len(offer.Eligible) != 2 {
		t.Fatalf("expected 2 eligible alternatives, got %d", len(offer.Eligible))
	}

	// Out-of-order seq is rejected without advancing seq.
	skip := makeEnv("s1", ctx1, 5, "c5", geocontracts.CommandApply{Decision: offer.Id, Choice: "a0/1"})
	out = srv.HandleFrame(skip)
	skipAck := mustDecode(t, out[0]).Body.(geocontracts.CommandAck)
	if skipAck.Status != geocontracts.CommandStatusRejectedOutOfOrder {
		t.Fatalf("expected rejected_out_of_order, got %v", skipAck.Status)
	}

	// Valid permit a0/1 -> applied + settle + next offer.
	p0 := makeEnv("s1", ctx1, 0, "c0", geocontracts.CommandApply{Decision: offer.Id, Choice: "a0/1"})
	out = srv.HandleFrame(p0)
	if len(out) != 3 {
		t.Fatalf("expected ack + settle + offer, got %d", len(out))
	}
	if a := mustDecode(t, out[0]).Body.(geocontracts.CommandAck); a.Status != geocontracts.CommandStatusApplied {
		t.Fatalf("expected applied, got %v", a.Status)
	}
	if st := mustDecode(t, out[1]).Body.(geocontracts.CommandSettle); st.Choice != "a0/1" || st.Accesses == nil {
		t.Fatalf("unexpected settle: %#v", st)
	}
	d2 := mustDecode(t, out[2]).Body.(geocontracts.CommandOffer).Decision

	// Retransmitted permit -> duplicate, no settle!
	out = srv.HandleFrame(p0)
	if len(out) != 1 {
		t.Fatalf("expected single duplicate ack, got %d frames", len(out))
	}
	if a := mustDecode(t, out[0]).Body.(geocontracts.CommandAck); a.Status != geocontracts.CommandStatusDuplicate {
		t.Fatalf("expected duplicate, got %v", a.Status)
	}

	// Reused command id with different content -> rejected_invalid!
	p0Diff := makeEnv("s1", ctx1, 0, "c0", geocontracts.CommandApply{Decision: offer.Id, Choice: "a1/1"})
	out = srv.HandleFrame(p0Diff)
	if a := mustDecode(t, out[0]).Body.(geocontracts.CommandAck); a.Status != geocontracts.CommandStatusRejectedInvalid {
		t.Fatalf("expected rejected_invalid, got %v", a.Status)
	}

	// Apply a1/1 then a0/2 to trigger the violation observation.
	out = srv.HandleFrame(makeEnv("s1", ctx1, 1, "c1", geocontracts.CommandApply{Decision: d2.Id, Choice: "a1/1"}))
	d3 := mustDecode(t, out[2]).Body.(geocontracts.CommandOffer).Decision
	out = srv.HandleFrame(makeEnv("s1", ctx1, 2, "c2", geocontracts.CommandApply{Decision: d3.Id, Choice: "a0/2"}))
	// Expect ack + observe(violation) + settle (terminal, no next offer).
	if len(out) != 3 {
		t.Fatalf("expected ack + observe + settle, got %d", len(out))
	}
	obs := mustDecode(t, out[1]).Body.(geocontracts.CommandObserve).Observation
	if obs.Op.Name != "violation" || obs.Values["rule"].Str != "no_lost_update" {
		t.Fatalf("unexpected violation obs: %#v", obs)
	}
}

func TestAlternativeBuilders(t *testing.T) {
	f := FaultAlternative("a0/1+lost-reply", "a0", CustomOp("pay"), geocontracts.FaultClassTimeoutAfterEffect, "a0/1", []geocontracts.Footprint{WriteStr("pay", "1")})
	if f.Kind == nil || (*f.Kind).AlternativeKindKind() != "fault" {
		t.Fatalf("expected fault kind: %#v", f.Kind)
	}
	tm := TimerAlternative("t/1", "", CustomOp("expire"), "lease-1", 5000, []geocontracts.Footprint{WriteStr("leases", "1")})
	if tm.Kind == nil || (*tm.Kind).AlternativeKindKind() != "timer" {
		t.Fatalf("expected timer kind: %#v", tm.Kind)
	}
	da := DataAlternative("d/1", "a0", CustomOp("llm"), "reply", "approve", geocontracts.ChoiceSourceRecorded, []geocontracts.Footprint{ReadStr("cfg", "1")})
	if da.Kind == nil || (*da.Kind).AlternativeKindKind() != "data" {
		t.Fatalf("expected data kind: %#v", da.Kind)
	}
	// All round-trip canonically.
	for _, alt := range []geocontracts.Alternative{f, tm, da} {
		b := alt.Encode()
		dec, err := geocontracts.DecodeAlternativeBytes(b)
		if err != nil {
			t.Fatalf("decode %s: %v", alt.Id, err)
		}
		if !bytes.Equal(dec.Encode(), b) {
			t.Fatalf("non-canonical roundtrip for %s", alt.Id)
		}
	}
}

type failingResetWorld struct {
	twoActorWorld
	failGen uint64
}

func (w *failingResetWorld) Reset(ctx geocontracts.ExecutionContext) error {
	if tt, ok := ctx.(geocontracts.ExecutionContextTestTrial); ok && tt.Generation != nil && *tt.Generation == w.failGen {
		return errors.New("simulated reset failure")
	}
	return w.twoActorWorld.Reset(ctx)
}

func TestFailedResetLeavesPriorGenerationIntact(t *testing.T) {
	w := &failingResetWorld{failGen: 2}
	srv := NewServer(w, WithSourceID("test-reset"))
	ctx1 := testCtx("t1", 1)
	ctx2 := testCtx("t2", 2)

	// Gen 1 succeeds.
	if out := srv.HandleFrame(makeEnv("s1", ctx1, 0, "r1", geocontracts.CommandReset{Generation: 1})); len(out) != 0 {
		t.Fatalf("expected silent gen 1 reset, got %d frames", len(out))
	}
	if srv.guard.Generation() != 1 {
		t.Fatalf("expected generation 1, got %d", srv.guard.Generation())
	}

	// Poll gen 1 to get offer.
	out := srv.HandleFrame(nil)
	if len(out) != 1 {
		t.Fatalf("expected 1 offer, got %d", len(out))
	}
	offer := mustDecode(t, out[0]).Body.(geocontracts.CommandOffer).Decision

	// Gen 2 reset fails in World.Reset -> rejected_invalid ack, prior gen 1 stays intact.
	out = srv.HandleFrame(makeEnv("s1", ctx2, 0, "r2", geocontracts.CommandReset{Generation: 2}))
	if len(out) != 1 {
		t.Fatalf("expected 1 rejection ack, got %d frames", len(out))
	}
	ack := mustDecode(t, out[0]).Body.(geocontracts.CommandAck)
	if ack.Status != geocontracts.CommandStatusRejectedInvalid {
		t.Fatalf("expected rejected_invalid, got %v", ack.Status)
	}
	if srv.guard.Generation() != 1 {
		t.Fatalf("failed reset must not advance generation: got %d", srv.guard.Generation())
	}

	// Prior trial (gen 1) still accepts valid commands cleanly.
	out = srv.HandleFrame(makeEnv("s1", ctx1, 0, "c0", geocontracts.CommandApply{Decision: offer.Id, Choice: "a0/1"}))
	if len(out) < 2 {
		t.Fatalf("expected applied + settle on intact gen 1 trial, got %d frames", len(out))
	}
	if a := mustDecode(t, out[0]).Body.(geocontracts.CommandAck); a.Status != geocontracts.CommandStatusApplied {
		t.Fatalf("expected applied on intact gen 1 trial, got %v", a.Status)
	}

	// Subsequent gen 2 reset succeeds once failure clears.
	w.failGen = 0
	if out := srv.HandleFrame(makeEnv("s1", ctx2, 0, "r2-retry", geocontracts.CommandReset{Generation: 2})); len(out) != 0 {
		t.Fatalf("expected silent gen 2 reset on retry, got %d frames", len(out))
	}
	if srv.guard.Generation() != 2 {
		t.Fatalf("expected generation 2 after retry, got %d", srv.guard.Generation())
	}
}

func TestSessionGuardRingBufferEviction(t *testing.T) {
	g := NewSessionGuard()
	ctx1 := testCtx("t1", 1)
	r := g.Receive(makeEnv("s1", ctx1, 0, "r1", geocontracts.CommandReset{Generation: 1}))
	if r.Action != ActionReset {
		t.Fatalf("expected ActionReset, got %v", r.Action)
	}
	g.CommitReset(r.Session, r.Context, r.Generation)

	// Send DedupWindow + 5 distinct valid commands (no-op CommandHello) to exercise wrap-around.
	for i := uint64(0); i < DedupWindow+5; i++ {
		frame := makeEnv("s1", ctx1, i, fmt.Sprintf("cmd-%d", i), geocontracts.CommandAck{
			Of:     "x",
			Status: geocontracts.CommandStatusAccepted,
		})
		rec := g.Receive(frame)
		if rec.Action != ActionNoop {
			t.Fatalf("seq %d: expected ActionNoop, got %v (%s)", i, rec.Action, rec.Detail)
		}
	}
	if len(g.seen) != DedupWindow {
		t.Fatalf("expected seen map bounded at %d, got %d", DedupWindow, len(g.seen))
	}
	if _, evicted := g.seen["cmd-0"]; evicted {
		t.Fatalf("expected oldest command cmd-0 to be evicted")
	}
	if _, kept := g.seen[fmt.Sprintf("cmd-%d", DedupWindow+4)]; !kept {
		t.Fatalf("expected newest command to remain in seen window")
	}
}

func mustDecode(t *testing.T, frame []byte) geocontracts.Envelope {
	t.Helper()
	env, err := geocontracts.DecodeEnvelopeBytes(frame)
	if err != nil {
		t.Fatalf("decode envelope: %v (%s)", err, string(frame))
	}
	return env
}
