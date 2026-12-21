# Provenance

`geometer-sdk` was assembled as a clean, standalone Apache-2.0 repository from the following pinned Geometer source repository revisions:

| Source repository | Commit | Imported / consolidated paths | Destination in `geometer-sdk` |
| --- | --- | --- | --- |
| `GeometerLabs/monorepo` | `f72dd9eca3a9` | `contracts/go/` (`geocontracts/`, `geoadapter/`, `cmd/example-adapter/`, `go.mod`) and `contracts/fixtures/vectors.json` | `go/` (`go/testdata/vectors.json`; module path updated to `github.com/GeometerLabs/geometer-sdk/go`) |
| `GeometerLabs/monorepo` | `f72dd9eca3a9` | `contracts/ts/` and `contracts/fixtures/` | `typescript/` (`typescript/testdata/`) |
| `GeometerLabs/monorepo` | `f72dd9eca3a9` | `contracts/python/` and `contracts/fixtures/` | `python/` (`python/testdata/`) |
| `GeometerLabs/monorepo` | `f72dd9eca3a9` | `packages/init/` (`@geometer/init`) | `packages/init/` |
| `GeometerLabs/agents` | `7dcaa8d23c17` | `companies/` | `openapi-guard/` |
| `GeometerLabs/agents` | `7dcaa8d23c17` | `examples/` (all 14 example agents), `LIMITS.md`, `scripts/try-broken.sh`, and `install.sh` | `examples/`, `docs/LIMITS.md`, `scripts/try-broken.sh`, and `scripts/install.sh` |
| `GeometerLabs/agents` | `7dcaa8d23c17` | `sdk/guard-client/` and `sdk/guard-client-python/` | `agent-sdk/guard-client/` and `agent-sdk/guard-client-python/` |
| `GeometerLabs/agents` | `7dcaa8d23c17` | `specs/` (`shop-feed`, `shop-check`, `agent-card`, `directory`) | `specs/` |
| `GeometerLabs/agents` | `7dcaa8d23c17` | `plugin/` | `ide-plugin/` |
| `GeometerLabs/commerce` | `bfe39a62f9b4` | `core/attest/attest.go` (consolidated and domain-parameterized) | `go/geoattest/` |
| `GeometerLabs/markets` | `223d18941ac2` | `core/attest/attest.go` (consolidated and domain-parameterized) | `go/geoattest/` |

## Notable Packaging Changes

1. **Self-contained test fixtures:** Copied `vectors.json` (and `assessment/` + `semantic/` fixtures) into `go/testdata/`, `python/testdata/`, and `typescript/testdata/` and updated relative test paths so every language's test suite runs completely standalone without parent-directory lookups.
2. **Unified `go/geoattest` package:** Consolidated the duplicated Ed25519 hash-chain attestation logic from `commerce` (`bfe39a62f9b4`) and `markets` (`223d18941ac2`) into one domain-parameterized, pure-Go stdlib package with all six standard domain constants (`DomainCore`, `DomainCommerce`, `DomainMarkets`, `DomainMemory`, `DomainPrivacy`, `DomainQuantum`), deterministic `ComputeEventHash` and `VerifyChain` helpers, and `geometer.envelope/1` wrapping (`WrapEnvelope`) and offline verification (`VerifyEnvelope`) for direct consumption by `geometer-packs`.
3. **New `go/geocharter` package:** Implemented pure-Go stdlib parsing, strict validation, canonical SHA-256 digesting, and cumulative `G1`–`G4` evaluation aligned with `geometer-spec/charter/geometer-charter.v1.schema.json` and `geometer-spec/levels/LEVELS.md`.
4. **Updated repo pointers:** Updated package metadata in `agent-sdk/guard-client/package.json` and `agent-sdk/guard-client-python/pyproject.toml` to point to `GeometerLabs/geometer-sdk`, and added clear repository/provenance comments in `scripts/install.sh`, `specs/README.md`, and `docs/LIMITS.md`.
5. **Excluded build artifacts:** `node_modules/`, `.venv/`, `__pycache__/`, `dist/`, `target/`, and `.DS_Store` were excluded during import.
