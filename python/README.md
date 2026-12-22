# Geometer Python SDK (`geometer-contracts`)

Zero-dependency Python 3.11+ codecs and helpers generated from the Geometer `geo/2` schema (`geometer-spec/protocol/core.toml`).

## What is included

- **Canonical JSON & strict codecs** (`geometer_contracts/canon.py`, `geometer_contracts/generated.py`): Deterministic canonical serialization and strict decoding with typed `DecodeError` classes matching Rust, Go, and TypeScript byte-for-byte.
- **`geo/1` compatibility migration** (`geometer_contracts/compat.py`): Deterministic migration helpers (`migrate_named`).
- **Intent identity derivation** (`geometer_contracts/intent.py`): Deterministic `material()` and `intent_id()` derivation for call-bound approvals and at-most-once execution.
- **SystemAssessment decoding** (`geometer_contracts/assessment.py`): Strict assessment certificate decoding and content-ID verification (`decode_assessment`, `assessment_id`).
- **Charter validation & canonical digests** (`geometer_contracts/charter.py`): Strict pure-stdlib `geometer.charter/1` parser, validator, UTF-8 sorted canonical JSON serializer, and `sha256:` digest (`parse_charter`, `validate_charter`, `canonical_charter_json`, `charter_digest`).
- **Self-contained test fixtures** (`testdata/`): Cross-language `vectors.json`, `charter-vectors.json`, semantic fixtures, and assessment vectors so tests run standalone without cloning any other repository.

## Quick 60-second example

```python
from geometer_contracts.canon import parse, to_canonical
from geometer_contracts.generated import roundtrip_named

raw = b'{"protocol":"geo/2","session":"s1","context":{"kind":"live"},"seq":"0","command":"c0","body":{"kind":"stop","reason":"done"}}'
canonical = roundtrip_named("Envelope", raw)
print(canonical.decode("utf-8"))
```

## Run tests

```sh
cd python
python3 -m unittest discover -s tests
```
