# Geometer TypeScript SDK (`@geometer/contracts`)

Zero-dependency TypeScript codecs and verification helpers generated from the Geometer `geo/2` schema (`geometer-spec/protocol/core.toml`).

## What is included

- **Canonical JSON & strict codecs** (`src/canon.ts`, `src/generated.ts`): UTF-8 byte-ordered keys, compact serialization, exact `bigint` handling for 64-bit unsigned integers encoded as decimal strings, and typed `DecodeError` classes matching the Rust, Go, and Python implementations byte-for-byte.
- **`geo/1` compatibility migration** (`src/compat.ts`): Deterministic upgrade helpers for legacy `geo/1` records.
- **Intent identity derivation** (`src/intent.ts`): Deterministic `material()` and `intentId()` derivation for call-bound approvals and at-most-once execution.
- **SystemAssessment decoding** (`src/assessment.ts`): Strict decoding, canonical content-ID verification (`assessmentId()`), and refusal checks (`AssessmentRefusal`).
- **Charter validation & canonical digests** (`src/charter.ts`): Strict `geometer.charter/1` parser, validator, UTF-8 sorted canonical JSON serializer, and `sha256:` content digest (`parseCharter`, `validateCharter`, `canonicalCharterJson`, `charterDigest`).
- **Self-contained test fixtures** (`testdata/`): Cross-language `vectors.json`, `charter-vectors.json`, semantic fixtures, and assessment certificate vectors.

## Requirements

- Node.js 24+ (runs TypeScript natively via `node --test` with zero build step and zero `node_modules`).

## Quick 60-second example

```ts
import {
  parse,
  toCanonical,
  decodeToolContract,
  decodeValue,
  material,
  intentId,
  type JObj,
  type Value,
} from "./src/index.ts";

const enc = new TextEncoder();
const contract = decodeToolContract(
  parse(enc.encode(JSON.stringify({
    name: "payments.refund",
    material_fields: ["order_id", "amount_cents"],
  }))),
  "$",
);

const rawArgs = parse(enc.encode('{"order_id":"ord-42","amount_cents":2500}')) as JObj;
const args = new Map<string, Value>([...rawArgs.m].map(([k, v]) => [k, decodeValue(v, "$")]));
const id = intentId(material(contract, "tenant-acme", "stripe-prod", args));
console.log("Deterministic intent ID:", id);
```

## Run tests

```sh
cd typescript
node --test test/
```
