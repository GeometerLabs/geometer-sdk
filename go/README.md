# Geometer Go SDK (`github.com/GeometerLabs/geometer-sdk/go`)

Self-contained, **pure Go standard library** module (zero third-party dependencies) providing `geo/2` wire contracts, a framed stdio exploration adapter, Ed25519 hash-chain attestation, and `geometer.charter/1` validation & `G1`–`G4` assurance evaluation.

## Packages

| Package | What it provides |
| --- | --- |
| `geocontracts` | Generated `geo/2` wire types, strict canonical JSON codec, and cross-language test vectors (`testdata/vectors.json`). |
| `geoadapter` | Framed `geo/2` stdio adapter server (`World`, `Server`, `SessionGuard`, `ReadFrame`/`WriteFrame`) plus ergonomic helpers for footprints, faults, timers, and observations. |
| `geoattest` | Domain-parameterized, pure-stdlib Ed25519 hash-chain attestation across all six Geometer domains (`DomainCore`, `DomainCommerce`, `DomainMarkets`, `DomainMemory`, `DomainPrivacy`, `DomainQuantum`) with deterministic `ComputeEventHash`, `VerifyChain`, `Recorder`, `Sign`, `Verify`, `VerifyComplete`, and `geometer.envelope/1` helpers (`WrapEnvelope`, `VerifyEnvelope`). Zero I/O, zero wall-clock calls, zero randomness. |
| `geocharter` | Strict `geometer.charter/1` JSON parser, schema validator, canonical SHA-256 digest computation, and cumulative `G1`–`G4` assurance evaluator (`Evaluate`) enforcing all four Geometer Honesty Invariants. |
| `geotemporal` | Official thin, pure-stdlib Temporal adapter (`GuardClient`, `Interceptor`, `GuardActivity`, `AwaitApprovalSignal`, `SignalChannel`) with action-bound SHA-256 payload hashing and non-retryable fail-closed errors (`*BlockedError`, `*HeldActionError`, `*UnknownOutcomeError`). |
| `cmd/example-adapter` | Runnable example `geo/2` stdio adapter with `clean`, `race`, `disjoint`, and `fault` modes. |

## Run tests

```sh
cd go
GOWORK=off go test -count=1 ./...
```

## Run the example `geo/2` adapter

```sh
cd go
GOWORK=off go run ./cmd/example-adapter -mode=fault
```
