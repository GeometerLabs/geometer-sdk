package geoattest

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
)

// EnvelopeVersion is the common Geometer outer envelope identifier accepted by
// geo-verify inspect / wrap across all Geometer products.
const EnvelopeVersion = "geometer.envelope/1"

// SignatureSuiteEd25519 names the Ed25519 signature suite used by geoattest.
const SignatureSuiteEd25519 = "ed25519"

// Bundle is a self-contained offline-verifiable attestation bundle consisting
// of a chain identity, ordered entries, signed checkpoints, and optional
// public-key hints.
//
// Honesty note: PublicKeys embedded in a bundle are hints only and NEVER confer
// trust on their own. Offline verifiers MUST supply their own trusted key map.
type Bundle struct {
	FormatVersion string            `json:"format_version"`
	Chain         Chain             `json:"chain"`
	Entries       []Entry           `json:"entries"`
	Checkpoints   []Checkpoint      `json:"checkpoints"`
	PublicKeys    map[string]string `json:"public_keys,omitempty"`
}

// Envelope wraps any Geometer JSON artifact (such as a Bundle) in the common
// geometer.envelope/1 outer envelope so auditors and automated tools like
// geo-verify inspect can route and digest-check artifacts across products.
type Envelope struct {
	Envelope       string          `json:"envelope"`
	Product        string          `json:"product"`
	Format         string          `json:"format"`
	SchemaVersion  string          `json:"schema_version"`
	Digest         string          `json:"digest"`
	SignatureSuite string          `json:"signature_suite"`
	Anchor         *Anchor         `json:"anchor"`
	Payload        json.RawMessage `json:"payload"`
}

// WrapEnvelope deterministically wraps a Bundle into a geometer.envelope/1
// Envelope with a canonical SHA-256 payload digest ("sha256:<64-hex>").
//
// product is typically one of "agents", "commerce", "markets", "memory",
// "privacy", "quantum", "geometerdb", or "trust". format names the artifact
// kind (for example "DisputePack", "ExecutionReceipt", or "PrivacyLedger") and
// defaults to "AttestationBundle" if empty.
//
// WrapEnvelope fills bundle.FormatVersion from bundle.Chain.DomainPrefix when
// omitted, rejects mismatched domain prefixes, canonicalizes the JSON payload,
// and emits an Envelope compatible with VerifyEnvelope and `geo-verify inspect`.
func WrapEnvelope(product, format string, bundle Bundle, anchor *Anchor) (Envelope, error) {
	if product == "" {
		return Envelope{}, fmt.Errorf("%w: envelope requires a non-empty product", ErrInvalid)
	}
	if err := bundle.Chain.Validate(); err != nil {
		return Envelope{}, err
	}
	if bundle.FormatVersion == "" {
		bundle.FormatVersion = bundle.Chain.DomainPrefix
	} else if bundle.FormatVersion != bundle.Chain.DomainPrefix {
		return Envelope{}, fmt.Errorf("%w: bundle format_version %q != chain domain_prefix %q",
			ErrDomainMismatch, bundle.FormatVersion, bundle.Chain.DomainPrefix)
	}
	if format == "" {
		format = "AttestationBundle"
	}
	canonicalPayload, err := CanonicalJSON(bundle)
	if err != nil {
		return Envelope{}, fmt.Errorf("%w: canonicalize bundle: %v", ErrInvalid, err)
	}
	sum := sha256.Sum256(canonicalPayload)
	return Envelope{
		Envelope:       EnvelopeVersion,
		Product:        product,
		Format:         format,
		SchemaVersion:  bundle.Chain.DomainPrefix,
		Digest:         "sha256:" + hex.EncodeToString(sum[:]),
		SignatureSuite: SignatureSuiteEd25519,
		Anchor:         anchor,
		Payload:        json.RawMessage(canonicalPayload),
	}, nil
}

// VerifyEnvelope performs complete offline verification of a geometer.envelope/1
// Envelope containing an attestation Bundle:
//  1. Validates envelope header metadata and version.
//  2. Recomputes sha256 over the canonical JSON bytes of Payload and verifies
//     exact equality with Envelope.Digest.
//  3. Decodes Payload into a Bundle and ensures Bundle.FormatVersion,
//     Bundle.Chain.DomainPrefix, and Envelope.SchemaVersion all agree.
//  4. Verifies the full hash chain and Ed25519 checkpoints against keys (using
//     VerifyComplete so no uncheckpointed tail is silently accepted).
//
// If expectedDomain is non-empty, VerifyEnvelope also rejects any envelope
// whose SchemaVersion / DomainPrefix does not match expectedDomain.
func VerifyEnvelope(env Envelope, expectedDomain string, keys map[string]ed25519.PublicKey) (Bundle, error) {
	if env.Envelope != EnvelopeVersion {
		return Bundle{}, fmt.Errorf("%w: unsupported envelope %q (want %q)",
			ErrEnvelopeMismatch, env.Envelope, EnvelopeVersion)
	}
	if env.Product == "" || env.Format == "" || env.SchemaVersion == "" {
		return Bundle{}, fmt.Errorf("%w: envelope requires product, format, and schema_version", ErrEnvelopeMismatch)
	}
	if env.SignatureSuite != SignatureSuiteEd25519 {
		return Bundle{}, fmt.Errorf("%w: unsupported signature_suite %q", ErrEnvelopeMismatch, env.SignatureSuite)
	}
	if expectedDomain != "" && env.SchemaVersion != expectedDomain {
		return Bundle{}, fmt.Errorf("%w: envelope schema_version %q != expected domain %q",
			ErrDomainMismatch, env.SchemaVersion, expectedDomain)
	}
	canonicalPayload, err := CanonicalizeJSONBytes(env.Payload)
	if err != nil {
		return Bundle{}, fmt.Errorf("%w: canonicalize payload: %v", ErrEnvelopeMismatch, err)
	}
	sum := sha256.Sum256(canonicalPayload)
	wantDigest := "sha256:" + hex.EncodeToString(sum[:])
	if env.Digest != wantDigest {
		return Bundle{}, fmt.Errorf("%w: payload digest %q does not match header %q",
			ErrEnvelopeMismatch, wantDigest, env.Digest)
	}
	var bundle Bundle
	if err := json.Unmarshal(canonicalPayload, &bundle); err != nil {
		return Bundle{}, fmt.Errorf("%w: decode bundle payload: %v", ErrInvalid, err)
	}
	if bundle.FormatVersion != env.SchemaVersion || bundle.Chain.DomainPrefix != env.SchemaVersion {
		return Bundle{}, fmt.Errorf("%w: bundle domain (%q / %q) does not match envelope schema_version %q",
			ErrDomainMismatch, bundle.FormatVersion, bundle.Chain.DomainPrefix, env.SchemaVersion)
	}
	if err := VerifyComplete(bundle.Chain, bundle.Entries, bundle.Checkpoints, keys); err != nil {
		return Bundle{}, err
	}
	return bundle, nil
}
