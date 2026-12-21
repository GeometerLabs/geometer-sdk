package geoattest

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"testing"
	"time"
)

func deterministicKey(seedByte byte) ed25519.PrivateKey {
	var seed [ed25519.SeedSize]byte
	for i := range seed {
		seed[i] = seedByte + byte(i)
	}
	return ed25519.NewKeyFromSeed(seed[:])
}

func sampleChain(domain string, mode Mode) Chain {
	return Chain{
		DomainPrefix: domain,
		ID:           "chain-01",
		Subject:      "store-acme-01",
		Authority:    "acme-commerce",
		Mode:         mode,
		Labels:       map[string]string{"env": "staging"},
	}
}

func buildTestChain(t *testing.T, domain string, priv ed25519.PrivateKey) (Chain, []Entry, []Checkpoint, map[string]ed25519.PublicKey) {
	t.Helper()
	chain := sampleChain(domain, ModeLive)
	rec, err := NewRecorder(chain, nil, 0)
	if err != nil {
		t.Fatalf("NewRecorder: %v", err)
	}
	base := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)

	ev1, err := NewEvent("evt-1", "quote", map[string]any{"order_id": "ORD-1", "amount_minor": 199800, "currency": "INR"})
	if err != nil {
		t.Fatalf("NewEvent 1: %v", err)
	}
	ev2, err := NewEvent("evt-2", "capture", map[string]any{"order_id": "ORD-1", "gateway": "razorpay", "captured": true})
	if err != nil {
		t.Fatalf("NewEvent 2: %v", err)
	}
	ev3, err := NewEvent("evt-3", "commit", map[string]any{"order_id": "ORD-1", "status": "settled"})
	if err != nil {
		t.Fatalf("NewEvent 3: %v", err)
	}

	e1, err := rec.Append(ev1, base.Add(1*time.Minute))
	if err != nil {
		t.Fatalf("Append 1: %v", err)
	}
	e2, err := rec.Append(ev2, base.Add(2*time.Minute))
	if err != nil {
		t.Fatalf("Append 2: %v", err)
	}
	cp1, err := Sign(rec, nil, base, base.Add(10*time.Minute), priv)
	if err != nil {
		t.Fatalf("Sign cp1: %v", err)
	}

	e3, err := rec.Append(ev3, base.Add(12*time.Minute))
	if err != nil {
		t.Fatalf("Append 3: %v", err)
	}
	cp2, err := Sign(rec, &cp1, base.Add(10*time.Minute), base.Add(20*time.Minute), priv)
	if err != nil {
		t.Fatalf("Sign cp2: %v", err)
	}

	pub := priv.Public().(ed25519.PublicKey)
	keys := map[string]ed25519.PublicKey{KeyID(pub): pub}
	return chain, []Entry{e1, e2, e3}, []Checkpoint{cp1, cp2}, keys
}

func TestChainVerifyAcrossDomains(t *testing.T) {
	priv := deterministicKey(7)
	allDomains := []string{
		DomainCore,
		DomainCommerce,
		DomainMarkets,
		DomainMemory,
		DomainPrivacy,
		DomainQuantum,
	}
	seenGenesis := make(map[Hash]string, len(allDomains))
	for _, domain := range allDomains {
		chain, entries, checkpoints, keys := buildTestChain(t, domain, priv)
		head, err := VerifyChain(chain, entries)
		if err != nil {
			t.Fatalf("domain %s failed VerifyChain: %v", domain, err)
		}
		if head != entries[len(entries)-1].Hash {
			t.Fatalf("domain %s VerifyChain head %s != last entry hash %s", domain, head, entries[len(entries)-1].Hash)
		}
		if err := VerifyComplete(chain, entries, checkpoints, keys); err != nil {
			t.Fatalf("domain %s failed VerifyComplete: %v", domain, err)
		}
		g := chain.Genesis()
		if prevDomain, exists := seenGenesis[g]; exists {
			t.Fatalf("genesis collision between %s and %s", prevDomain, domain)
		}
		seenGenesis[g] = domain
	}

	// Live vs shadow mode must also produce distinct genesis hashes.
	gLive := sampleChain(DomainCommerce, ModeLive).Genesis()
	gShadow := sampleChain(DomainCommerce, ModeShadow).Genesis()
	if gLive == gShadow {
		t.Fatalf("expected distinct genesis hashes for live vs shadow mode")
	}
}

func TestComputeEventHashAndVerifyChain(t *testing.T) {
	chain := sampleChain(DomainPrivacy, ModeLive)
	t1 := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)

	// Empty chain verifies cleanly and returns the chain genesis hash.
	emptyHead, err := VerifyChain(chain, nil)
	if err != nil {
		t.Fatalf("VerifyChain(empty): %v", err)
	}
	if emptyHead != chain.Genesis() {
		t.Fatalf("empty VerifyChain head %s != genesis %s", emptyHead, chain.Genesis())
	}

	// Equivalent JSON payloads with different key order / whitespace must produce identical hashes.
	evA := Event{ID: "p-1", Kind: "redaction", Payload: json.RawMessage(`{"b":2, "a":1}`)}
	evB := Event{ID: "p-1", Kind: "redaction", Payload: json.RawMessage(`{"a":1,"b":2}`)}
	hA, err := ComputeEventHash(DomainPrivacy, 1, chain.Genesis(), t1, evA)
	if err != nil {
		t.Fatalf("ComputeEventHash(evA): %v", err)
	}
	hB, err := ComputeEventHash(DomainPrivacy, 1, chain.Genesis(), t1.In(time.FixedZone("IST", 19800)), evB)
	if err != nil {
		t.Fatalf("ComputeEventHash(evB): %v", err)
	}
	if hA != hB {
		t.Fatalf("expected identical deterministic hashes across key ordering & timezone: %s vs %s", hA, hB)
	}

	// Different domain prefix produces a different hash for the exact same event.
	hQuantum, err := ComputeEventHash(DomainQuantum, 1, chain.Genesis(), t1, evB)
	if err != nil {
		t.Fatalf("ComputeEventHash(DomainQuantum): %v", err)
	}
	if hA == hQuantum {
		t.Fatalf("expected distinct event hashes for DomainPrivacy vs DomainQuantum")
	}

	// Input validation errors fail cleanly with ErrInvalid.
	if _, err := ComputeEventHash("", 1, chain.Genesis(), t1, evB); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty domain, got %v", err)
	}
	if _, err := ComputeEventHash(DomainPrivacy, 0, chain.Genesis(), t1, evB); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for seq 0, got %v", err)
	}
	if _, err := ComputeEventHash(DomainPrivacy, 1, chain.Genesis(), time.Time{}, evB); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for zero timestamp, got %v", err)
	}

	// Manually built Entry using ComputeEventHash passes VerifyChain and matches Recorder.Append.
	rec, err := NewRecorder(chain, nil, 0)
	if err != nil {
		t.Fatalf("NewRecorder: %v", err)
	}
	recEntry, err := rec.Append(evA, t1)
	if err != nil {
		t.Fatalf("Recorder.Append: %v", err)
	}
	if recEntry.Hash != hA {
		t.Fatalf("Recorder.Append hash %s != ComputeEventHash %s", recEntry.Hash, hA)
	}
	manualEntry := Entry{Seq: 1, Prev: chain.Genesis(), Recorded: t1, Event: evB, Hash: hB}
	gotHead, err := VerifyChain(chain, []Entry{manualEntry})
	if err != nil {
		t.Fatalf("VerifyChain(manual): %v", err)
	}
	if gotHead != hB {
		t.Fatalf("VerifyChain head %s != expected %s", gotHead, hB)
	}

	// Tampered entry fails VerifyChain with ErrBrokenChain.
	bad := manualEntry
	bad.Hash[0] ^= 0xff
	if _, err := VerifyChain(chain, []Entry{bad}); !errors.Is(err, ErrBrokenChain) {
		t.Fatalf("expected ErrBrokenChain on tampered manual entry, got %v", err)
	}
}

func TestTamperDetectionAndBrokenChain(t *testing.T) {
	priv := deterministicKey(11)
	chain, entries, checkpoints, keys := buildTestChain(t, DomainCommerce, priv)

	// 1. Mutating an event payload breaks the entry hash.
	mutPayload := append([]Entry(nil), entries...)
	mutPayload[0].Event.Payload = json.RawMessage(`{"amount_minor":199801,"currency":"INR","order_id":"ORD-1"}`)
	if err := Verify(chain, mutPayload, checkpoints, keys); !errors.Is(err, ErrBrokenChain) {
		t.Fatalf("expected ErrBrokenChain on payload tamper, got %v", err)
	}

	// 2. Breaking the prev hash link between entries fails with ErrBrokenChain.
	brokenLink := append([]Entry(nil), entries...)
	brokenLink[1].Prev[0] ^= 0xff
	if err := Verify(chain, brokenLink, checkpoints, keys); !errors.Is(err, ErrBrokenChain) {
		t.Fatalf("expected ErrBrokenChain on prev link tamper, got %v", err)
	}

	// 3. Reordering entries fails with ErrBrokenChain.
	reordered := []Entry{entries[1], entries[0], entries[2]}
	if err := Verify(chain, reordered, checkpoints, keys); !errors.Is(err, ErrBrokenChain) {
		t.Fatalf("expected ErrBrokenChain on reordered entries, got %v", err)
	}

	// 4. Corrupting a checkpoint signature fails with ErrBadSignature.
	badSig := append([]Checkpoint(nil), checkpoints...)
	badSig[0].Signature = append([]byte(nil), checkpoints[0].Signature...)
	badSig[0].Signature[0] ^= 0x01
	if err := Verify(chain, entries, badSig, keys); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("expected ErrBadSignature on corrupted signature, got %v", err)
	}

	// 5. Tampering with checkpoint Head hash fails with ErrHeadMismatch.
	badHead := append([]Checkpoint(nil), checkpoints...)
	badHead[0].Statement.Head[0] ^= 0x55
	if err := Verify(chain, entries, badHead, keys); !errors.Is(err, ErrHeadMismatch) {
		t.Fatalf("expected ErrHeadMismatch on head tamper, got %v", err)
	}
}

func TestWrongDomainPrefixRejected(t *testing.T) {
	priv := deterministicKey(19)
	chain, entries, checkpoints, keys := buildTestChain(t, DomainCommerce, priv)

	// Presenting a commerce chain as a markets chain fails at genesis/entry verification.
	marketsChain := chain
	marketsChain.DomainPrefix = DomainMarkets
	if err := Verify(marketsChain, entries, checkpoints, keys); !errors.Is(err, ErrBrokenChain) {
		t.Fatalf("expected ErrBrokenChain when verifying entries under wrong domain, got %v", err)
	}

	// Checkpoint bearing a different domain prefix than the chain fails with ErrDomainMismatch.
	badDomainCP := append([]Checkpoint(nil), checkpoints...)
	badDomainCP[0].Statement.DomainPrefix = DomainMarkets
	if err := Verify(chain, entries, badDomainCP, keys); !errors.Is(err, ErrDomainMismatch) {
		t.Fatalf("expected ErrDomainMismatch on checkpoint domain mismatch, got %v", err)
	}
}

func TestUnknownKeyRejected(t *testing.T) {
	priv := deterministicKey(23)
	chain, entries, checkpoints, _ := buildTestChain(t, DomainMarkets, priv)

	otherPriv := deterministicKey(99)
	otherPub := otherPriv.Public().(ed25519.PublicKey)
	untrusted := map[string]ed25519.PublicKey{KeyID(otherPub): otherPub}

	if err := Verify(chain, entries, checkpoints, untrusted); !errors.Is(err, ErrUnknownKey) {
		t.Fatalf("expected ErrUnknownKey for untrusted key map, got %v", err)
	}
}

func TestCheckpointGapAndUncheckpointedTail(t *testing.T) {
	priv := deterministicKey(31)
	chain, entries, checkpoints, keys := buildTestChain(t, DomainCore, priv)

	// 1. Dropping checkpoint 1 leaves checkpoint 2 unchained -> ErrCheckpointGap.
	if err := Verify(chain, entries, checkpoints[1:], keys); !errors.Is(err, ErrCheckpointGap) {
		t.Fatalf("expected ErrCheckpointGap when first checkpoint is missing, got %v", err)
	}

	// 2. Truncating the last entry leaves cp2 claiming more entries than exist -> ErrCheckpointGap.
	if err := Verify(chain, entries[:2], checkpoints, keys); !errors.Is(err, ErrCheckpointGap) {
		t.Fatalf("expected ErrCheckpointGap when entries are truncated, got %v", err)
	}

	// 3. Verify allows an uncheckpointed tail (cp1 covers 1..2 while entry 3 is pending),
	//    whereas VerifyComplete rejects the uncovered tail with ErrCheckpointGap.
	if err := Verify(chain, entries, checkpoints[:1], keys); err != nil {
		t.Fatalf("Verify should accept valid prefix checkpoints: %v", err)
	}
	if err := VerifyComplete(chain, entries, checkpoints[:1], keys); !errors.Is(err, ErrCheckpointGap) {
		t.Fatalf("VerifyComplete expected ErrCheckpointGap on uncheckpointed tail, got %v", err)
	}
}

func TestDuplicateEventAndResumeRecorder(t *testing.T) {
	priv := deterministicKey(41)
	chain, entries, checkpoints, keys := buildTestChain(t, DomainCommerce, priv)

	// Resume from persisted entries and checkpointedThrough=len(entries).
	rec, err := NewRecorder(chain, entries, uint64(len(entries)))
	if err != nil {
		t.Fatalf("NewRecorder resume: %v", err)
	}
	if seq, head := rec.Head(); seq != 3 || head != entries[2].Hash {
		t.Fatalf("unexpected resumed head: seq=%d head=%s", seq, head)
	}

	// Re-appending an already seen event key fails with ErrDuplicateEvent.
	dup, _ := NewEvent("evt-1", "quote", map[string]any{"duplicate": true})
	if _, err := rec.Append(dup, checkpoints[1].Statement.To.Add(time.Second)); !errors.Is(err, ErrDuplicateEvent) {
		t.Fatalf("expected ErrDuplicateEvent, got %v", err)
	}

	// Backwards timestamp fails with ErrInvalid.
	ev4, _ := NewEvent("evt-4", "refund", map[string]any{"amount_minor": 500})
	if _, err := rec.Append(ev4, entries[2].Recorded.Add(-time.Second)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid on backwards timestamp, got %v", err)
	}

	// Valid forward append + next checkpoint verifies cleanly.
	e4, err := rec.Append(ev4, checkpoints[1].Statement.To.Add(time.Minute))
	if err != nil {
		t.Fatalf("Append evt-4: %v", err)
	}
	cp3, err := Sign(rec, &checkpoints[1], checkpoints[1].Statement.To, checkpoints[1].Statement.To.Add(10*time.Minute), priv)
	if err != nil {
		t.Fatalf("Sign cp3: %v", err)
	}
	if err := VerifyComplete(chain, append(entries, e4), append(checkpoints, cp3), keys); err != nil {
		t.Fatalf("VerifyComplete after resume failed: %v", err)
	}
}

func TestEnvelopeWrapAndOfflineVerify(t *testing.T) {
	priv := deterministicKey(53)
	pub := priv.Public().(ed25519.PublicKey)
	chain, entries, checkpoints, keys := buildTestChain(t, DomainCommerce, priv)

	bundle := Bundle{
		FormatVersion: DomainCommerce,
		Chain:         chain,
		Entries:       entries,
		Checkpoints:   checkpoints,
		PublicKeys:    map[string]string{KeyID(pub): hex.EncodeToString(pub)},
	}
	env, err := WrapEnvelope("commerce", "DisputePack", bundle, nil)
	if err != nil {
		t.Fatalf("WrapEnvelope: %v", err)
	}
	if env.Envelope != EnvelopeVersion || env.SchemaVersion != DomainCommerce || env.SignatureSuite != SignatureSuiteEd25519 {
		t.Fatalf("unexpected envelope header: %+v", env)
	}

	// Round-trip through JSON bytes and verify offline.
	wire, err := json.Marshal(env)
	if err != nil {
		t.Fatalf("marshal envelope: %v", err)
	}
	var decoded Envelope
	if err := json.Unmarshal(wire, &decoded); err != nil {
		t.Fatalf("unmarshal envelope: %v", err)
	}
	got, err := VerifyEnvelope(decoded, DomainCommerce, keys)
	if err != nil {
		t.Fatalf("VerifyEnvelope: %v", err)
	}
	if len(got.Entries) != 3 || len(got.Checkpoints) != 2 {
		t.Fatalf("unexpected verified bundle counts: %d entries, %d checkpoints", len(got.Entries), len(got.Checkpoints))
	}

	// Wrong expectedDomain must fail with ErrDomainMismatch.
	if _, err := VerifyEnvelope(decoded, DomainMarkets, keys); !errors.Is(err, ErrDomainMismatch) {
		t.Fatalf("expected ErrDomainMismatch for wrong expectedDomain, got %v", err)
	}

	// Mutating envelope payload breaks digest check with ErrEnvelopeMismatch.
	tampered := decoded
	tampered.Payload = json.RawMessage(`{"tampered":true}`)
	if _, err := VerifyEnvelope(tampered, DomainCommerce, keys); !errors.Is(err, ErrEnvelopeMismatch) {
		t.Fatalf("expected ErrEnvelopeMismatch on payload tamper, got %v", err)
	}
}
