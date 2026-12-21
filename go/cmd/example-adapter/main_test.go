package main

import (
	"testing"

	"github.com/GeometerLabs/geometer-sdk/go/geoadapter"
	"github.com/GeometerLabs/geometer-sdk/go/geocontracts"
)

func TestExampleAdapterFaultModeDetectsDuplicateRefund(t *testing.T) {
	srv := geoadapter.NewServer(&world{mode: "fault"}, geoadapter.WithSourceID("example-go-adapter"))
	ctx := geocontracts.ExecutionContextTestTrial{Trial: "fault-1", Generation: geocontracts.Ptr(uint64(1))}

	makeEnv := func(seq uint64, cmd string, body geocontracts.Command) []byte {
		return geocontracts.Envelope{
			Protocol: geocontracts.Protocol,
			Session:  "sess-1",
			Context:  ctx,
			Seq:      seq,
			Command:  cmd,
			Body:     body,
		}.Encode()
	}

	// Reset trial at generation 1.
	if out := srv.HandleFrame(makeEnv(0, "reset-1", geocontracts.CommandReset{Generation: 1})); len(out) != 0 {
		t.Fatalf("expected silent reset, got %d frames", len(out))
	}

	// Poll yields both ordinary a0/1 and fault a0/1+lost-reply.
	out := srv.HandleFrame(nil)
	if len(out) != 1 {
		t.Fatalf("expected 1 offer, got %d", len(out))
	}
	offerEnv, err := geocontracts.DecodeEnvelopeBytes(out[0])
	if err != nil {
		t.Fatalf("decode offer 1: %v", err)
	}
	d1 := offerEnv.Body.(geocontracts.CommandOffer).Decision
	if len(d1.Eligible) != 2 {
		t.Fatalf("expected 2 alternatives (ordinary + lost-reply fault), got %d", len(d1.Eligible))
	}

	// Choose lost-reply fault -> triggers retry offer a0/2.
	out = srv.HandleFrame(makeEnv(0, "apply-1", geocontracts.CommandApply{Decision: d1.Id, Choice: "a0/1+lost-reply"}))
	if len(out) != 3 {
		t.Fatalf("expected ack + settle + next offer, got %d", len(out))
	}
	offer2Env, err := geocontracts.DecodeEnvelopeBytes(out[2])
	if err != nil {
		t.Fatalf("decode offer 2: %v", err)
	}
	d2 := offer2Env.Body.(geocontracts.CommandOffer).Decision

	// Apply retry a0/2 -> triggers at_most_once_refund violation observation.
	out = srv.HandleFrame(makeEnv(1, "apply-2", geocontracts.CommandApply{Decision: d2.Id, Choice: "a0/2"}))
	if len(out) != 3 {
		t.Fatalf("expected ack + violation observe + settle, got %d", len(out))
	}
	obsEnv, err := geocontracts.DecodeEnvelopeBytes(out[1])
	if err != nil {
		t.Fatalf("decode observation: %v", err)
	}
	obs := obsEnv.Body.(geocontracts.CommandObserve).Observation
	if obs.Op.Name != "violation" || obs.Values["rule"].Str != "at_most_once_refund" {
		t.Fatalf("expected at_most_once_refund violation, got %#v", obs)
	}
}
