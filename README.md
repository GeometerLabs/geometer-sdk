# Geometer SDK (`geometer-sdk`)

**Multi-Language SDKs, `geo/2` Adapters, Attestation & Charter Libraries, OpenAPI → Guard Kit, IDE Plugin, and 60-Second Interactive Demos.**

Licensed under **Apache-2.0** · Zero third-party runtime dependencies in the core Go, Python, and TypeScript SDK packages.

---

## What is in this repository?

| Directory | Purpose | Quick verification |
| --- | --- | --- |
| [`go/`](go/README.md) | Self-contained Go module `github.com/GeometerLabs/geometer-sdk/go` (`geocontracts`, `geoadapter`, `geoattest`, `geocharter`, `cmd/example-adapter`). | `cd go && GOWORK=off go test -count=1 ./...` |
| [`typescript/`](typescript/README.md) | Zero-dependency TypeScript `geo/2` canonical codecs, `intentId`, `SystemAssessment`, and cross-language test vectors. | `cd typescript && node --test test/` |
| [`python/`](python/README.md) | Zero-dependency Python 3.11+ `geo/2` canonical codecs, `intent_id`, `SystemAssessment`, and cross-language test vectors. | `cd python && python3 -m unittest discover -s tests` |
| [`openapi-guard/`](openapi-guard/README.md) | OpenAPI 3.x → human-reviewed Geometer Guard limits spec, compiled bundle, approvals inbox, and audit export kit. | `node openapi-guard/openapi-to-spec.ts --help` |
| [`examples/`](examples/README.md) | 14 multi-framework example agents across Payments, Commerce, Support, Games, and Science—each with real `broken/*.patch` failure modes. | `scripts/try-broken.sh refund-desk skips-approval` |
| [`ide-plugin/`](ide-plugin/README.md) | Geometer plugin for Claude Code (5 skills + 9 MCP tools) to configure templates, tighten limits, run crash tests, and generate monthly reports. | `cd ide-plugin && npm test` |
| [`scripts/try-broken.sh`](scripts/try-broken.sh) | One-command helper that applies any `broken/*.patch` to a disposable copy of an example agent and runs `geo check`. | `./scripts/try-broken.sh <agent> <patch>` |

---

## 60-Second Quickstarts

### 1. Go — Build a `geo/2` adapter, sign a hash chain (`geoattest`), and evaluate a Charter (`geocharter`)

```go
package main

import (
	"crypto/ed25519"
	"fmt"
	"time"

	"github.com/GeometerLabs/geometer-sdk/go/geoattest"
	"github.com/GeometerLabs/geometer-sdk/go/geocharter"
)

func main() {
	// 1. Append tamper-evident events and sign an offline-verifiable checkpoint (geoattest).
	seed := make([]byte, ed25519.SeedSize)
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)

	chain := geoattest.Chain{
		DomainPrefix: geoattest.DomainCommerce,
		ID:           "chain-demo-1",
		Subject:      "store-01",
		Authority:    "acme-merchant",
		Mode:         geoattest.ModeLive,
	}
	rec, _ := geoattest.NewRecorder(chain, nil, 0)
	t0 := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)

	ev, _ := geoattest.NewEvent("evt-1", "refund", map[string]any{"order_id": "ORD-1", "amount_cents": 2500})
	entry, _ := rec.Append(ev, t0.Add(time.Minute))
	cp, _ := geoattest.Sign(rec, nil, t0, t0.Add(time.Hour), priv)

	// Wrap in a geometer.envelope/1 outer envelope and verify offline.
	env, _ := geoattest.WrapEnvelope("commerce", "DisputePack", geoattest.Bundle{
		Chain:       chain,
		Entries:     []geoattest.Entry{entry},
		Checkpoints: []geoattest.Checkpoint{cp},
	}, nil)
	keys := map[string]ed25519.PublicKey{geoattest.KeyID(pub): pub}
	if _, err := geoattest.VerifyEnvelope(env, geoattest.DomainCommerce, keys); err != nil {
		panic(err)
	}
	fmt.Println("Envelope verified offline:", env.Digest)

	// 2. Parse a geometer.charter/1 document and evaluate G1–G4 honestly (geocharter).
	// Missing evidence is NEVER treated as pass.
	var charter geocharter.Charter
	report := geocharter.Evaluate(charter, geocharter.Evidence{})
	fmt.Printf("Achieved=%q Gaps=%d Unknowns=%d\n", report.AchievedLevel, len(report.Gaps), len(report.Unknowns))
}
```

Run the Go test suite (pure stdlib, zero external modules):

```sh
cd go && GOWORK=off go test -count=1 ./...
```

---

### 2. Python — Canonical `geo/2` round-trip and intent identity

```python
from geometer_contracts.canon import decode_value, parse
from geometer_contracts.generated import decode_tool_contract, roundtrip_named
from geometer_contracts.intent import intent_id, material

contract = decode_tool_contract(
    parse(b'{"name":"payments.refund","material_fields":["order_id","amount_cents"]}'),
    "$",
)
args = {
    k: decode_value(v, "$")
    for k, v in parse(b'{"order_id":"ord-42","amount_cents":2500}').items()
}
print("Intent ID:", intent_id(material(contract, "tenant-acme", "stripe-prod", args)))
```

Run the Python test suite (standalone, zero third-party packages):

```sh
cd python && python3 -m unittest discover -s tests
```

---

### 3. TypeScript — Canonical `geo/2` codecs and assessment verification (Node 24+)

```ts
import { decodeAssessment, assessmentId } from "./typescript/src/index.ts";
import { readFileSync } from "node:fs";

const bytes = readFileSync("./typescript/testdata/assessment/example-refund-agent.json");
const assessment = decodeAssessment(bytes);
console.log("Assessment ID:", assessment.id, "Matches:", assessment.id === assessmentId(assessment.manifest));
```

Run the TypeScript test suite:

```sh
cd typescript && node --test test/
```

---

### 4. OpenAPI → Guard Limits (`openapi-guard/`)

Turn any OpenAPI 3.x JSON specification into a human-reviewed Guard limits draft, accept template, compiled bundle, and sidecar config:

```sh
node openapi-guard/openapi-to-spec.ts draft \
  openapi-guard/examples/refunds-api/refunds-api.openapi.json \
  --out /tmp/work/draft.json \
  --tool refunds
```

Then copy `/tmp/work/accept.template.json` → `/tmp/work/accept.json`, review each flagged consequential route, and run `build` (see [`openapi-guard/README.md`](openapi-guard/README.md)).

---

### 5. Try the 14 Interactive Example Agents & `broken/*.patch` Demos

Every example under [`examples/`](examples/README.md) is a small, runnable agent (Payments, Commerce, Support, Games, Science) paired with one-line realistic bugs in `broken/*.patch` (such as skipping human approval, blindly retrying after a lost reply, or double-paying a claim):

```sh
# Check the clean refund-desk agent:
cd examples/payments/refund-desk && geo check .

# Apply a one-line mistake in a disposable temp copy and watch Geometer catch it:
./scripts/try-broken.sh refund-desk skips-approval
./scripts/try-broken.sh refund-desk blind-retry
./scripts/try-broken.sh booking-change double-charge
```

---

## Packages Deep Dive

### `go/geoattest` — Domain-Parameterized Ed25519 Hash-Chain Attestation
Consolidates the hash-chain attestation logic shared by Geometer Commerce and Geometer Markets into one pure-stdlib package:
- **Zero I/O, zero wall-clock, zero randomness** — deterministic signing and hashing over canonical JSON.
- **Domain-parameterized** (`DomainCore`, `DomainCommerce`, `DomainMarkets`, `DomainMemory`, or any custom versioned prefix) so records from one domain can never replay into another.
- **Mode-committed genesis** (`live`, `shadow`, `paper`) so shadow/paper runs can never pass as live records.
- **`geometer.envelope/1` outer wrapping** (`WrapEnvelope`, `VerifyEnvelope`) compatible with `geo-verify inspect`.

### `go/geocharter` — `geometer.charter/1` Validator & `G1`–`G4` Evaluator
Implements the normative [`geometer.charter/1`](ARCHITECTURE.md) schema and `G1`–`G4` progressive assurance model:
- Strict JSON decoding (`DisallowUnknownFields`) so typos in policy keys fail loudly.
- Deterministic canonical SHA-256 Charter digests (`Charter.Digest()`).
- Cumulative `G1` (Declared) → `G2` (Crash-Tested) → `G3` (Guarded) → `G4` (Reconciled) evaluation enforcing Geometer's four Honesty Invariants: **Count, Never Grade**; **Unknown Is Never Pass**; **Simulation != Production**; and **Signature Proves Integrity, Not Completeness**.

---

## Architecture, Provenance & License

- Architecture & wire-protocol relationship with `geometer-spec` and `geometer`: [`ARCHITECTURE.md`](ARCHITECTURE.md)
- Source commit provenance: [`PROVENANCE.md`](PROVENANCE.md)
- License: Apache License 2.0 ([`LICENSE`](LICENSE), [`NOTICE`](NOTICE))
