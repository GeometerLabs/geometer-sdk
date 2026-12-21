// Package geoattest builds and offline-verifies tamper-evident, Ed25519-signed
// hash chains across all Geometer domains (core, commerce, markets, memory,
// privacy, and quantum).
//
// Design & architectural boundary:
//   - Pure Go standard library only (zero third-party dependencies).
//   - Zero I/O, zero wall-clock calls (callers pass recorded timestamps), and
//     zero randomness (Ed25519 signing is deterministic; keys are generated
//     outside this package).
//   - Domain-parameterized via Chain.DomainPrefix (for example DomainCommerce,
//     DomainMarkets, DomainMemory, DomainPrivacy, DomainQuantum, or DomainCore)
//     so hashes and signatures from one domain or format version can never be
//     replayed or confused with another.
//
// Cross-pack consumption:
//   - Use ComputeEventHash to deterministically compute an entry digest for a
//     given domain prefix, sequence number, previous hash, UTC timestamp, and
//     Event payload.
//   - Use Recorder + Sign to append events and emit Ed25519-signed checkpoints.
//   - Use VerifyChain for pure hash-chain integrity checks (returning the
//     verified head Hash), Verify / VerifyComplete for full checkpoint signature
//     verification, and WrapEnvelope / VerifyEnvelope for geometer.envelope/1
//     interchange across Geometer packs and geo-verify.
//
// Core invariants:
//   1. An entry's hash commits to the chain's DomainPrefix, its 1-based
//      sequence number, the previous entry's hash (or genesis for seq 1), its
//      UTC recording time, and the canonical JSON encoding of the event.
//      Modifying, deleting, reordering, or inserting any entry invalidates
//      every subsequent hash.
//   2. Recording timestamps never move backwards along a chain. Late-arriving
//      external events are recorded at arrival time while keeping their own
//      timestamps inside Event.Payload.
//   3. Each chain records a single Mode (live, shadow, or paper) committed
//      into both the genesis hash and every signed checkpoint, preventing
//      shadow or paper traffic from ever being presented as live records.
//   4. Checkpoints form their own hash chain (Statement.Previous commits to
//      the prior checkpoint statement digest, or Genesis for the first) and
//      are signed with Ed25519 over the domain-separated Statement.Digest().
//   5. Offline verification needs only the Chain, Entries, Checkpoints, and
//      a caller-supplied map of trusted Ed25519 public keys.
package geoattest

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"time"
)

// Standard Geometer attestation domain prefixes. Callers in domain packs may
// select the matching constant or supply a custom versioned domain prefix
// (for example "acme-payments-attest/1").
const (
	// DomainCore is the attestation domain prefix for Geometer core/agents records.
	DomainCore = "geometer-core-attest/1"
	// DomainCommerce is the attestation domain prefix for Geometer Commerce packs.
	DomainCommerce = "geometer-commerce-attest/1"
	// DomainMarkets is the attestation domain prefix for Geometer Markets packs.
	DomainMarkets = "geometer-markets-attest/1"
	// DomainMemory is the attestation domain prefix for Geometer Memory packs.
	DomainMemory = "geometer-memory-attest/1"
	// DomainPrivacy is the attestation domain prefix for Geometer Privacy packs.
	DomainPrivacy = "geometer-privacy-attest/1"
	// DomainQuantum is the attestation domain prefix for Geometer Quantum packs.
	DomainQuantum = "geometer-quantum-attest/1"
)

// Mode indicates whether a chain records live production traffic or simulated
// shadow/paper traffic. Because Mode is part of the genesis hash and every
// signed checkpoint, shadow or paper chains can never pass as live chains.
type Mode string

const (
	ModeLive   Mode = "live"
	ModeShadow Mode = "shadow"
	ModePaper  Mode = "paper"
)

// Sentinel verification errors, always wrapped with context identifying the
// first entry, checkpoint, or envelope field where verification failed.
var (
	ErrInvalid          = errors.New("geoattest: invalid record")
	ErrBrokenChain      = errors.New("geoattest: broken hash chain")
	ErrBadSignature     = errors.New("geoattest: invalid ed25519 signature")
	ErrCheckpointGap    = errors.New("geoattest: checkpoints do not cover the chain contiguously")
	ErrHeadMismatch     = errors.New("geoattest: checkpoint head does not match the chain")
	ErrUnknownKey       = errors.New("geoattest: checkpoint signed by an untrusted or unknown key")
	ErrDuplicateEvent   = errors.New("geoattest: duplicate event key in chain")
	ErrDomainMismatch   = errors.New("geoattest: domain prefix mismatch")
	ErrEnvelopeMismatch = errors.New("geoattest: envelope digest or metadata mismatch")
)

// Hash is a 32-byte SHA-256 digest serialized as 64 lower-case hex characters.
type Hash [sha256.Size]byte

// String returns the lower-case hex encoding of h.
func (h Hash) String() string { return hex.EncodeToString(h[:]) }

// IsZero reports whether h is all zero bytes.
func (h Hash) IsZero() bool { return h == (Hash{}) }

// MarshalText encodes h as 64 lower-case hex characters.
func (h Hash) MarshalText() ([]byte, error) { return []byte(h.String()), nil }

// UnmarshalText decodes 64 hex characters into h.
func (h *Hash) UnmarshalText(text []byte) error {
	b, err := hex.DecodeString(string(text))
	if err != nil || len(b) != sha256.Size {
		return fmt.Errorf("%w: hash %q is not 64 hex digits", ErrInvalid, text)
	}
	copy(h[:], b)
	return nil
}

// DigestBytes computes a domain- and label-separated SHA-256 hash over parts.
// Each part is length-prefixed with its 8-byte big-endian length so part
// boundaries are unambiguous and concatenation collisions are impossible.
//
//	H = SHA256(domain || 0x00 || label || len64(p_0) || p_0 || ... || len64(p_k) || p_k)
func DigestBytes(domain, label string, parts ...[]byte) Hash {
	h := sha256.New()
	h.Write([]byte(domain))
	h.Write([]byte{0})
	h.Write([]byte(label))
	for _, p := range parts {
		var n [8]byte
		binary.BigEndian.PutUint64(n[:], uint64(len(p)))
		h.Write(n[:])
		h.Write(p)
	}
	var out Hash
	h.Sum(out[:0])
	return out
}

// KeyID returns the 64-character lower-case hex SHA-256 fingerprint of an
// Ed25519 public key.
func KeyID(public ed25519.PublicKey) string {
	sum := sha256.Sum256(public)
	return hex.EncodeToString(sum[:])
}

// Chain uniquely identifies one hash chain under a domain prefix and mode.
// For Commerce, Subject is typically store_id and Authority is merchant;
// for Markets, Subject is account and Authority is venue;
// for Core agents, Subject is workflow_id and Authority is tenant/org.
type Chain struct {
	DomainPrefix string            `json:"domain_prefix"`
	ID           string            `json:"id"`
	Subject      string            `json:"subject"`
	Authority    string            `json:"authority"`
	Mode         Mode              `json:"mode"`
	Labels       map[string]string `json:"labels,omitempty"`
}

// Validate checks that all required chain identity fields are present and valid.
func (c Chain) Validate() error {
	if c.DomainPrefix == "" {
		return fmt.Errorf("%w: chain requires a non-empty domain_prefix", ErrInvalid)
	}
	if c.ID == "" || c.Subject == "" || c.Authority == "" {
		return fmt.Errorf("%w: chain requires id, subject, and authority", ErrInvalid)
	}
	switch c.Mode {
	case ModeLive, ModeShadow, ModePaper:
		return nil
	default:
		return fmt.Errorf("%w: chain mode %q must be live, shadow, or paper", ErrInvalid, c.Mode)
	}
}

// Equal reports whether c and other represent the exact same chain identity.
func (c Chain) Equal(other Chain) bool {
	if c.DomainPrefix != other.DomainPrefix ||
		c.ID != other.ID ||
		c.Subject != other.Subject ||
		c.Authority != other.Authority ||
		c.Mode != other.Mode ||
		len(c.Labels) != len(other.Labels) {
		return false
	}
	for k, v := range c.Labels {
		if ov, ok := other.Labels[k]; !ok || ov != v {
			return false
		}
	}
	return true
}

// Genesis returns the initial hash the chain starts from, committing to
// DomainPrefix, identity fields, Mode, and any Labels.
func (c Chain) Genesis() Hash {
	return DigestBytes(c.DomainPrefix, "genesis", mustCanonicalJSON(c))
}

// Event is one domain-neutral record appended to an attestation chain.
// Event.Key() uniquely identifies the event as "<kind>/<id>" so duplicate
// deliveries are rejected deterministically.
type Event struct {
	ID      string          `json:"id"`
	Kind    string          `json:"kind"`
	Payload json.RawMessage `json:"payload"`
}

// NewEvent constructs an Event by canonically JSON-encoding payload.
func NewEvent(id, kind string, payload any) (Event, error) {
	if id == "" || kind == "" {
		return Event{}, fmt.Errorf("%w: event requires non-empty id and kind", ErrInvalid)
	}
	raw, err := CanonicalJSON(payload)
	if err != nil {
		return Event{}, fmt.Errorf("%w: encode event payload: %v", ErrInvalid, err)
	}
	return Event{
		ID:      id,
		Kind:    kind,
		Payload: json.RawMessage(raw),
	}, nil
}

// Key validates the event and returns its unique deduplication key "<kind>/<id>".
func (e Event) Key() (string, error) {
	if e.ID == "" {
		return "", fmt.Errorf("%w: event requires non-empty id", ErrInvalid)
	}
	if e.Kind == "" {
		return "", fmt.Errorf("%w: event requires non-empty kind", ErrInvalid)
	}
	if len(bytes.TrimSpace(e.Payload)) == 0 {
		return "", fmt.Errorf("%w: event %s/%s requires non-empty JSON payload", ErrInvalid, e.Kind, e.ID)
	}
	if !json.Valid(e.Payload) {
		return "", fmt.Errorf("%w: event %s/%s payload is not valid JSON", ErrInvalid, e.Kind, e.ID)
	}
	return e.Kind + "/" + e.ID, nil
}

// normalized returns a copy of e whose Payload is canonically serialized so
// hash calculation never depends on JSON whitespace or object key ordering.
func (e Event) normalized() (Event, error) {
	canon, err := CanonicalizeJSONBytes(e.Payload)
	if err != nil {
		return Event{}, fmt.Errorf("%w: canonicalize event payload: %v", ErrInvalid, err)
	}
	return Event{
		ID:      e.ID,
		Kind:    e.Kind,
		Payload: json.RawMessage(canon),
	}, nil
}

// Entry is a single hash-chained link recorded at a UTC timestamp.
type Entry struct {
	Seq      uint64    `json:"seq"`
	Prev     Hash      `json:"prev"`
	Recorded time.Time `json:"recorded"`
	Event    Event     `json:"event"`
	Hash     Hash      `json:"hash"`
}

// ComputeEventHash deterministically computes the domain-separated SHA-256 hash
// of a single chain entry from its domain prefix, 1-based sequence number,
// previous entry hash (or Chain.Genesis() when seq == 1), UTC recording
// timestamp, and canonically JSON-encoded Event.
//
// Callers in external packs can use ComputeEventHash directly to construct or
// independently recompute entry digests with the exact same canonical encoding
// enforced by Recorder.Append, VerifyChain, and Verify.
func ComputeEventHash(domain string, seq uint64, prev Hash, recorded time.Time, ev Event) (Hash, error) {
	if domain == "" {
		return Hash{}, fmt.Errorf("%w: domain prefix must be non-empty", ErrInvalid)
	}
	if seq == 0 {
		return Hash{}, fmt.Errorf("%w: entry sequence number must be >= 1", ErrInvalid)
	}
	if recorded.IsZero() {
		return Hash{}, fmt.Errorf("%w: recorded timestamp must be non-zero", ErrInvalid)
	}
	if _, err := ev.Key(); err != nil {
		return Hash{}, err
	}
	norm, err := ev.normalized()
	if err != nil {
		return Hash{}, err
	}
	var seqBuf [8]byte
	binary.BigEndian.PutUint64(seqBuf[:], seq)
	stamp, err := recorded.UTC().MarshalText()
	if err != nil {
		return Hash{}, fmt.Errorf("%w: marshal recorded timestamp: %v", ErrInvalid, err)
	}
	evBytes, err := CanonicalJSON(norm)
	if err != nil {
		return Hash{}, fmt.Errorf("%w: canonicalize event: %v", ErrInvalid, err)
	}
	return DigestBytes(domain, "entry", seqBuf[:], prev[:], stamp, evBytes), nil
}

// Recorder appends events to a single attestation chain in sequence.
// Recorder is not safe for concurrent use; callers serialize appends.
type Recorder struct {
	chain        Chain
	head         Hash
	seq          uint64
	seen         map[string]bool
	lastRecorded time.Time
	pending      uint64
	pendingFrom  time.Time
	pendingLast  time.Time
}

// NewRecorder starts a new chain (when history is empty) or resumes an existing
// chain after verifying every link in history. checkpointedThrough is the last
// sequence number already covered by a signed checkpoint.
func NewRecorder(chain Chain, history []Entry, checkpointedThrough uint64) (*Recorder, error) {
	if err := chain.Validate(); err != nil {
		return nil, err
	}
	heads, err := verifyEntries(chain, history)
	if err != nil {
		return nil, err
	}
	if checkpointedThrough > uint64(len(history)) {
		return nil, fmt.Errorf("%w: checkpoints cover entry %d but history has %d",
			ErrCheckpointGap, checkpointedThrough, len(history))
	}
	r := &Recorder{
		chain: chain,
		head:  heads[len(history)],
		seq:   uint64(len(history)),
		seen:  make(map[string]bool, len(history)),
	}
	for _, e := range history {
		key, _ := e.Event.Key()
		r.seen[key] = true
		r.lastRecorded = e.Recorded.UTC()
		if e.Seq > checkpointedThrough {
			r.notePending(e.Recorded.UTC())
		}
	}
	return r, nil
}

func (r *Recorder) notePending(t time.Time) {
	if r.pending == 0 || t.Before(r.pendingFrom) {
		r.pendingFrom = t
	}
	if r.pending == 0 || t.After(r.pendingLast) {
		r.pendingLast = t
	}
	r.pending++
}

// Chain returns the chain identity bound to this recorder.
func (r *Recorder) Chain() Chain { return r.chain }

// Head returns the current sequence number and head hash.
func (r *Recorder) Head() (uint64, Hash) { return r.seq, r.head }

// Pending returns the number of entries appended since the last checkpoint.
func (r *Recorder) Pending() uint64 { return r.pending }

// Append records ev at recorded (converted to UTC, must be non-zero and
// non-decreasing relative to the previous entry) and returns the new Entry.
// Duplicate event keys return ErrDuplicateEvent and leave the chain unchanged.
func (r *Recorder) Append(ev Event, recorded time.Time) (Entry, error) {
	key, err := ev.Key()
	if err != nil {
		return Entry{}, err
	}
	if r.seen[key] {
		return Entry{}, fmt.Errorf("%w: %s", ErrDuplicateEvent, key)
	}
	if recorded.IsZero() || (!r.lastRecorded.IsZero() && recorded.Before(r.lastRecorded)) {
		return Entry{}, fmt.Errorf("%w: recorded at %s, before previous entry at %s", ErrInvalid,
			recorded.UTC().Format(time.RFC3339Nano), r.lastRecorded.UTC().Format(time.RFC3339Nano))
	}
	norm, err := ev.normalized()
	if err != nil {
		return Entry{}, err
	}
	recUTC := recorded.UTC()
	h, err := ComputeEventHash(r.chain.DomainPrefix, r.seq+1, r.head, recUTC, norm)
	if err != nil {
		return Entry{}, err
	}
	entry := Entry{
		Seq:      r.seq + 1,
		Prev:     r.head,
		Recorded: recUTC,
		Event:    norm,
		Hash:     h,
	}
	r.seq = entry.Seq
	r.head = entry.Hash
	r.seen[key] = true
	r.lastRecorded = recUTC
	r.notePending(recUTC)
	return entry, nil
}

// Statement is the canonical payload signed by a Checkpoint: domain prefix,
// chain identity, half-open recording-time window [From, To), contiguous
// sequence span [FirstSeq, LastSeq], head hash, and previous statement digest.
// An empty checkpoint window has FirstSeq = LastSeq + 1.
type Statement struct {
	DomainPrefix string    `json:"domain_prefix"`
	Chain        Chain     `json:"chain"`
	From         time.Time `json:"from"`
	To           time.Time `json:"to"`
	FirstSeq     uint64    `json:"first_seq"`
	LastSeq      uint64    `json:"last_seq"`
	Head         Hash      `json:"head"`
	Previous     Hash      `json:"previous"`
}

// Digest computes the domain-separated SHA-256 hash that Ed25519 signs.
func (s Statement) Digest() Hash {
	return DigestBytes(s.DomainPrefix, "statement", mustCanonicalJSON(s))
}

// Anchor is an optional external timestamping receipt (e.g. OpenTimestamps or
// a transparency log inclusion proof) committing to Statement.Digest().
type Anchor struct {
	Service string `json:"service"`
	Digest  Hash   `json:"digest"`
	Receipt []byte `json:"receipt"`
}

// Checkpoint is a signed Statement over a contiguous window of entries.
type Checkpoint struct {
	Statement Statement `json:"statement"`
	KeyID     string    `json:"key_id"`
	Signature []byte    `json:"signature"`
	Anchors   []Anchor  `json:"anchors,omitempty"`
}

// Sign creates an Ed25519-signed Checkpoint covering [from, to) up to the
// recorder's current head, chaining from previous (nil for the first).
func Sign(r *Recorder, previous *Checkpoint, from, to time.Time, key ed25519.PrivateKey) (Checkpoint, error) {
	if len(key) != ed25519.PrivateKeySize {
		return Checkpoint{}, fmt.Errorf("%w: invalid ed25519 private key length %d", ErrInvalid, len(key))
	}
	if !to.After(from) {
		return Checkpoint{}, fmt.Errorf("%w: checkpoint period must end after it starts", ErrInvalid)
	}
	statement := Statement{
		DomainPrefix: r.chain.DomainPrefix,
		Chain:        r.chain,
		From:         from.UTC(),
		To:           to.UTC(),
		FirstSeq:     1,
		LastSeq:      r.seq,
		Head:         r.head,
		Previous:     r.chain.Genesis(),
	}
	if previous != nil {
		if previous.Statement.DomainPrefix != r.chain.DomainPrefix {
			return Checkpoint{}, fmt.Errorf("%w: previous checkpoint domain %q != chain domain %q",
				ErrDomainMismatch, previous.Statement.DomainPrefix, r.chain.DomainPrefix)
		}
		if !previous.Statement.To.Equal(statement.From) {
			return Checkpoint{}, fmt.Errorf("%w: period starts at %s but previous ended at %s",
				ErrCheckpointGap, statement.From.Format(time.RFC3339Nano), previous.Statement.To.Format(time.RFC3339Nano))
		}
		statement.FirstSeq = previous.Statement.LastSeq + 1
		statement.Previous = previous.Statement.Digest()
	}
	if statement.LastSeq-(statement.FirstSeq-1) != r.pending {
		return Checkpoint{}, fmt.Errorf("%w: recorder holds %d pending entries, but previous checkpoint ends at %d of %d",
			ErrCheckpointGap, r.pending, statement.FirstSeq-1, r.seq)
	}
	if r.pending > 0 && (r.pendingFrom.Before(statement.From) || !r.pendingLast.Before(statement.To)) {
		return Checkpoint{}, fmt.Errorf("%w: pending entries [%s, %s] lie outside [%s, %s)", ErrInvalid,
			r.pendingFrom.Format(time.RFC3339Nano), r.pendingLast.Format(time.RFC3339Nano),
			statement.From.Format(time.RFC3339Nano), statement.To.Format(time.RFC3339Nano))
	}
	d := statement.Digest()
	r.pending = 0
	pub := key.Public().(ed25519.PublicKey)
	return Checkpoint{
		Statement: statement,
		KeyID:     KeyID(pub),
		Signature: ed25519.Sign(key, d[:]),
	}, nil
}

// Verify performs complete offline verification of a chain:
//   - validates Chain identity and domain prefix
//   - recomputes every entry link, uniqueness key, monotonic UTC timestamp, and hash
//   - checks every checkpoint's domain prefix, chain match, contiguity in time
//     and sequence number, head hash match, entry window containment, trusted
//     Ed25519 key lookup, Ed25519 signature, and anchor digest binding.
//
// Verify returns the first error encountered, wrapped with a sentinel error.
func Verify(chain Chain, entries []Entry, checkpoints []Checkpoint, keys map[string]ed25519.PublicKey) error {
	if err := chain.Validate(); err != nil {
		return err
	}
	heads, err := verifyEntries(chain, entries)
	if err != nil {
		return err
	}
	previous := chain.Genesis()
	var next uint64 = 1
	var end time.Time
	for i, c := range checkpoints {
		s := c.Statement
		where := fmt.Sprintf("checkpoint %d", i+1)
		if s.DomainPrefix != chain.DomainPrefix {
			return fmt.Errorf("%w: %s has domain %q, expected %q",
				ErrDomainMismatch, where, s.DomainPrefix, chain.DomainPrefix)
		}
		if !s.Chain.Equal(chain) {
			return fmt.Errorf("%w: %s belongs to a different chain", ErrInvalid, where)
		}
		if !s.To.After(s.From) {
			return fmt.Errorf("%w: %s period must end after it starts", ErrInvalid, where)
		}
		if s.Previous != previous {
			return fmt.Errorf("%w: %s does not chain from previous statement", ErrCheckpointGap, where)
		}
		if i > 0 && !s.From.Equal(end) {
			return fmt.Errorf("%w: %s starts at %s, expected %s",
				ErrCheckpointGap, where, s.From.Format(time.RFC3339Nano), end.Format(time.RFC3339Nano))
		}
		if s.FirstSeq != next || s.LastSeq+1 < s.FirstSeq || s.LastSeq > uint64(len(entries)) {
			return fmt.Errorf("%w: %s covers entries %d..%d, expected start %d (history has %d)",
				ErrCheckpointGap, where, s.FirstSeq, s.LastSeq, next, len(entries))
		}
		if heads[s.LastSeq] != s.Head {
			return fmt.Errorf("%w: %s claims head %s at entry %d, computed %s",
				ErrHeadMismatch, where, s.Head, s.LastSeq, heads[s.LastSeq])
		}
		for seq := s.FirstSeq; seq <= s.LastSeq; seq++ {
			at := entries[seq-1].Recorded
			if at.Before(s.From) || !at.Before(s.To) {
				return fmt.Errorf("%w: entry %d at %s lies outside %s period [%s, %s)",
					ErrInvalid, seq, at.Format(time.RFC3339Nano), where,
					s.From.Format(time.RFC3339Nano), s.To.Format(time.RFC3339Nano))
			}
		}
		public, ok := keys[c.KeyID]
		if !ok {
			return fmt.Errorf("%w: %s, key %s", ErrUnknownKey, where, c.KeyID)
		}
		if len(public) != ed25519.PublicKeySize {
			return fmt.Errorf("%w: %s, trusted key %s has invalid length %d",
				ErrInvalid, where, c.KeyID, len(public))
		}
		d := s.Digest()
		if !ed25519.Verify(public, d[:], c.Signature) {
			return fmt.Errorf("%w: %s", ErrBadSignature, where)
		}
		for _, a := range c.Anchors {
			if a.Digest != d {
				return fmt.Errorf("%w: %s has %s anchor for another statement", ErrInvalid, where, a.Service)
			}
		}
		previous, next, end = d, s.LastSeq+1, s.To
	}
	return nil
}

// VerifyComplete runs Verify and additionally requires that at least one
// signed checkpoint exists and that the final checkpoint covers the very last
// entry in the chain (no uncheckpointed tail).
func VerifyComplete(chain Chain, entries []Entry, checkpoints []Checkpoint, keys map[string]ed25519.PublicKey) error {
	if err := Verify(chain, entries, checkpoints, keys); err != nil {
		return err
	}
	if len(checkpoints) == 0 {
		return fmt.Errorf("%w: no signed checkpoints present", ErrCheckpointGap)
	}
	lastCovered := checkpoints[len(checkpoints)-1].Statement.LastSeq
	if lastCovered != uint64(len(entries)) {
		return fmt.Errorf("%w: checkpoints cover through entry %d, but chain has %d entries",
			ErrCheckpointGap, lastCovered, len(entries))
	}
	return nil
}

// VerifyChain validates chain identity and verifies every link in entries
// deterministically without requiring checkpoints:
//   - contiguous 1-based sequence numbers (1..len(entries))
//   - exact Prev linkage starting from chain.Genesis()
//   - valid, unique Event keys ("<kind>/<id>")
//   - non-zero, monotonically non-decreasing UTC timestamps
//   - exact Hash match against ComputeEventHash
//
// On success, VerifyChain returns the verified head Hash (which equals
// chain.Genesis() when entries is empty).
func VerifyChain(chain Chain, entries []Entry) (Hash, error) {
	if err := chain.Validate(); err != nil {
		return Hash{}, err
	}
	heads, err := verifyEntries(chain, entries)
	if err != nil {
		return Hash{}, err
	}
	return heads[len(entries)], nil
}

func verifyEntries(chain Chain, entries []Entry) ([]Hash, error) {
	heads := make([]Hash, len(entries)+1)
	heads[0] = chain.Genesis()
	seen := make(map[string]bool, len(entries))
	for i, e := range entries {
		seq := uint64(i + 1)
		if e.Seq != seq {
			return nil, fmt.Errorf("%w: entry %d has sequence %d", ErrBrokenChain, seq, e.Seq)
		}
		if e.Prev != heads[i] {
			return nil, fmt.Errorf("%w: entry %d prev does not match entry %d hash", ErrBrokenChain, seq, i)
		}
		key, err := e.Event.Key()
		if err != nil {
			return nil, fmt.Errorf("entry %d: %w", seq, err)
		}
		if seen[key] {
			return nil, fmt.Errorf("entry %d: %w: %s", seq, ErrDuplicateEvent, key)
		}
		seen[key] = true
		if e.Recorded.IsZero() || (i > 0 && e.Recorded.Before(entries[i-1].Recorded)) {
			return nil, fmt.Errorf("%w: entry %d timestamp is zero or precedes entry %d", ErrInvalid, seq, i)
		}
		want, err := ComputeEventHash(chain.DomainPrefix, e.Seq, e.Prev, e.Recorded, e.Event)
		if err != nil {
			return nil, fmt.Errorf("entry %d: %w", seq, err)
		}
		if e.Hash != want {
			return nil, fmt.Errorf("%w: entry %d content does not match its hash", ErrBrokenChain, seq)
		}
		heads[i+1] = e.Hash
	}
	return heads, nil
}

// CanonicalJSON marshals v into deterministic compact JSON with every object's
// keys sorted strictly by UTF-8 byte order and HTML escaping disabled.
func CanonicalJSON(v any) ([]byte, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return CanonicalizeJSONBytes(raw)
}

// CanonicalizeJSONBytes parses valid JSON bytes and re-emits them as compact,
// UTF-8-key-sorted canonical JSON matching geometer.envelope/1 canonicalization.
func CanonicalizeJSONBytes(raw []byte) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var val any
	if err := dec.Decode(&val); err != nil {
		return nil, err
	}
	var extra any
	if err := dec.Decode(&extra); err != ioEOF {
		return nil, fmt.Errorf("%w: trailing JSON tokens", ErrInvalid)
	}
	var buf bytes.Buffer
	if err := writeCanonical(&buf, val); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

var ioEOF = errors.New("EOF")

func init() {
	// Ensure CanonicalizeJSONBytes compares against encoding/json's real io.EOF.
	var v any
	ioEOF = json.NewDecoder(bytes.NewReader(nil)).Decode(&v)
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
		writeCanonicalString(buf, x)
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
			writeCanonicalString(buf, k)
			buf.WriteByte(':')
			if err := writeCanonical(buf, x[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
	default:
		return fmt.Errorf("geoattest: unsupported JSON value type %T", v)
	}
	return nil
}

func writeCanonicalString(buf *bytes.Buffer, s string) {
	// Standard json.Encoder with SetEscapeHTML(false) produces minimal RFC 8259
	// string escaping without mangling <, >, or &.
	var tmp bytes.Buffer
	enc := json.NewEncoder(&tmp)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	b := tmp.Bytes()
	if len(b) > 0 && b[len(b)-1] == '\n' {
		b = b[:len(b)-1]
	}
	buf.Write(b)
}

func mustCanonicalJSON(v any) []byte {
	b, err := CanonicalJSON(v)
	if err != nil {
		panic(err)
	}
	return b
}
