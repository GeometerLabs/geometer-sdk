# `geometer-sdk` Architecture

`geometer-sdk` is the **developer-facing, Apache-2.0 integration layer** of the Geometer ecosystem. It connects application code (Go, TypeScript, Python, OpenAPI services, and IDE workflows) to the open standard in `geometer-spec` and the verification/enforcement engines in `geometer` and `geometer-verify`.

---

## 1. Position in the Geometer Ecosystem

```text
                       +----------------------------+
                       |       geometer-spec        |
                       |  (Normative Open Standard) |
                       |                            |
                       | - charter/geometer.charter/1
                       | - levels/LEVELS.md (G1–G4) |
                       | - proof/geometer.envelope/1|
                       | - protocol/core.toml (geo/2)
                       | - fixtures/vectors.json    |
                       +-------------+--------------+
                                     |
                   schemas, vectors, & invariants
                                     v
+-------------------------------------------------------------------+
|                           geometer-sdk                            |
|                        (This Repository)                          |
|                                                                   |
|  go/geocontracts     typescript/      python/      openapi-guard/ |
|  go/geoadapter       go/geoattest     go/geocharter  ide-plugin/  |
|  go/cmd/example-adapter               examples/ (14 agents)       |
+---------------+-----------------------------------+---------------+
                |                                   |
   geo/2 framed stdio wire protocol     geometer.envelope/1 JSON artifacts
   (4-byte BE length + canonical JSON)  (signed hash chains & assessments)
                |                                   |
                v                                   v
+-------------------------------+   +-------------------------------+
|           geometer            |   |        geometer-verify        |
|  Explore (DPOR / Faults)      |   |  Offline third-party readers  |
|  Guard   (Fail-closed proxy)  |   |  (geo-verify, commerce-verify |
|  Prove   (Formal & evidence)  |   |   markets-verify, ...)        |
+-------------------------------+   +-------------------------------+
```

---

## 2. How `geometer-sdk` Consumes `geometer-spec`

1. **`geo/2` Wire Contracts (`go/geocontracts`, `typescript/`, `python/`)**
   - Generated directly from `geometer-spec/protocol/core.toml` (sourced from `monorepo/contracts/schemas/core.toml`).
   - All three languages implement the exact same canonical JSON representation: UTF-8 byte-ordered object keys, compact encoding, decimal-string `u64` encoding (avoiding JS/JSON precision loss), omitted optional fields, and identical `DecodeError` rejection classes.
   - Each language carries a self-contained copy of `vectors.json` (and assessment/semantic fixtures in `testdata/`) so `go test`, `python3 -m unittest`, and `node --test` verify byte-for-byte parity standalone without cloning any other repo.

2. **Geometer Charter & Assurance Levels (`go/geocharter`)**
   - Implements the `geometer.charter/1` schema (`geometer-spec/charter/geometer-charter.v1.schema.json`) with strict field validation (`DisallowUnknownFields`) and canonical SHA-256 digests (`Charter.Digest()`).
   - Evaluates `G1` (Declared) → `G2` (Crash-Tested) → `G3` (Guarded) → `G4` (Reconciled) cumulatively per `geometer-spec/levels/LEVELS.md`, preserving all four Honesty Invariants:
     1. *Count, Never Grade*
     2. *Unknown Is Never Pass*
     3. *Simulation != Production*
     4. *Signature Proves Integrity, Not Completeness*

3. **Proof Envelopes & Hash-Chain Attestation (`go/geoattest`)**
   - Consolidates the pure-Go stdlib Ed25519 hash-chain attestation pattern used across Geometer Commerce and Geometer Markets into one domain-parameterized package (`DomainPrefix`).
   - Wraps attestation bundles into the common `geometer.envelope/1` outer envelope (`WrapEnvelope`, `VerifyEnvelope`) with canonical SHA-256 payload digests so offline tools such as `geo-verify inspect` can verify headers, payload integrity, domain separation, and Ed25519 checkpoints without trusting the producer.

---

## 3. How `geometer-sdk` Talks to `geometer`

### A. `geo/2` Framed Stdio Exploration Protocol (`go/geoadapter`)

When `geometer` runs bounded fault-injection and DPOR exploration (`G2`), it launches a deterministic System Under Test (SUT) adapter as a child process and exchanges length-prefixed canonical JSON frames over stdin/stdout:

1. **Framing (`geoadapter/framing.go`):** 4-byte unsigned big-endian length prefix followed by canonical UTF-8 JSON bytes (default limit: 1 MiB). A zero-length frame (`0x00000000`) marks either a host poll or an adapter end-of-batch delimiter.
2. **Turn-Taking & Session Fencing (`geoadapter/guard.go`, `geoadapter/server.go`):**
   - Host sends `CommandReset` with a strictly increasing `generation` fence. `SessionGuard` commits the new trial only after `World.Reset` succeeds—a failing reset leaves the previous trial intact.
   - Adapter emits `CommandOffer` listing eligible scheduling, fault (`FaultClass`), timer, or data alternatives, each with explicit read/write `Footprint` sets for source-set DPOR.
   - Host sends `CommandApply` for one eligible choice. `SessionGuard` enforces strict sequence ordering, a bounded `4096`-entry ring-buffer command deduplication window, and single-application decision checks.
   - Adapter executes `World.Apply`, emits any `CommandObserve` records (including `violation` or `stalled` observations), emits `CommandSettle` with observed accesses, and offers the next decision point.

### B. Runtime Guard Boundary (`openapi-guard/`)

For `G3` pre-effect enforcement in front of HTTP APIs:
- `openapi-guard/openapi-to-spec.ts` reads an OpenAPI 3.x JSON file and drafts a human-reviewable policy (`draft.json` + `accept.template.json`), flagging consequential routes and numeric bounds.
- After an accountable human fills `accept.json`, `build` compiles a Guard limits spec and bundle checked by `geo-guard compile` and `geo-guard verify-bundle`.
- At runtime, the agent calls Guard instead of the upstream API; Guard enforces bounds, call-bound approvals, and at-most-once intent tracking before dispatching upstream.

### C. Offline Verification (`geoattest` + `geometer-verify`)

For `G4` reconciled proof:
- Domain services append events to a `geoattest.Recorder`, sign contiguous Ed25519 checkpoints (`geoattest.Sign`), and wrap the resulting `Bundle` in a `geometer.envelope/1` envelope (`geoattest.WrapEnvelope`).
- Any independent auditor or CI pipeline verifies the envelope offline (`geoattest.VerifyEnvelope` or `geo-verify inspect`) using only the reader's own trusted public keys—never trusting keys embedded inside the artifact itself.

---

## 4. Architectural Boundaries

- **Pure stdlib core:** `go/geocontracts`, `go/geoadapter`, `go/geoattest`, `go/geocharter`, `python/geometer_contracts`, and `typescript/src` carry **zero** third-party runtime dependencies.
- **No ambient I/O or randomness in attestation/charter logic:** `geoattest` and `geocharter` accept timestamps, keys, and evidence explicitly as arguments so every hash, signature, and evaluation report is 100% deterministic and reproducible.
- **No build artifacts in source control:** `node_modules/`, `.venv/`, `__pycache__/`, `dist/`, and `target/` are strictly excluded from this repository.
