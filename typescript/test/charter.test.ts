// Cross-language Charter (`geometer.charter/1`) conformance tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CHARTER_SPEC,
  CharterValidationError,
  canonicalCharterJson,
  charterDigest,
  parseCharter,
  validateCharter,
} from "../src/index.ts";

interface PositiveVector {
  id: string;
  charter: Record<string, unknown>;
  expected_digest: string;
}

interface NegativeVector {
  id: string;
  charter: Record<string, unknown>;
  expected_error_hint: string;
}

interface CharterVectorFile {
  spec: string;
  positive: PositiveVector[];
  negative: NegativeVector[];
}

const vectors: CharterVectorFile = JSON.parse(
  readFileSync(new URL("../testdata/charter-vectors.json", import.meta.url), "utf8"),
);

test("positive charter conformance vectors validate and match expected SHA-256 digests", () => {
  assert.ok(vectors.positive.length >= 5, "expected at least 5 positive charter vectors");

  for (const vec of vectors.positive) {
    const raw = JSON.stringify(vec.charter);
    const parsed = parseCharter(raw);
    assert.equal(parsed.spec, CHARTER_SPEC, vec.id);
    assert.equal(parsed.id, vec.id, vec.id);

    const validated = validateCharter(vec.charter);
    assert.equal(charterDigest(validated), vec.expected_digest, `${vec.id}: validateCharter digest`);
    assert.equal(charterDigest(parsed), vec.expected_digest, `${vec.id}: parseCharter digest`);

    // Canonical JSON must be a fixed point under re-parsing and digesting.
    const canon = canonicalCharterJson(parsed);
    const reparsed = parseCharter(canon);
    assert.equal(canonicalCharterJson(reparsed), canon, `${vec.id}: canonical fixed point`);
    assert.equal(charterDigest(reparsed), vec.expected_digest, `${vec.id}: reparsed digest`);
  }
});

test("negative charter conformance vectors fail both parseCharter and validateCharter", () => {
  assert.ok(vectors.negative.length >= 8, "expected at least 8 negative charter vectors");

  for (const vec of vectors.negative) {
    assert.throws(
      () => parseCharter(JSON.stringify(vec.charter)),
      (err: unknown) => err instanceof CharterValidationError && err.errors.length >= 1,
      `parseCharter must reject ${vec.id} (${vec.expected_error_hint})`,
    );

    assert.throws(
      () => validateCharter(vec.charter),
      (err: unknown) => err instanceof CharterValidationError && err.errors.length >= 1,
      `validateCharter must reject ${vec.id} (${vec.expected_error_hint})`,
    );
  }
});

test("parseCharter rejects duplicate JSON keys, trailing data, and malformed syntax", () => {
  const base = JSON.stringify(vectors.positive[0].charter);
  const dupKey = base.replace('"target_level":"G3"', '"target_level":"G1","target_level":"G3"');

  assert.throws(() => parseCharter(dupKey), CharterValidationError);
  assert.throws(() => parseCharter(`${base} {"extra":true}`), CharterValidationError);
  assert.throws(() => parseCharter("[]"), CharterValidationError);
  assert.throws(() => parseCharter("{not valid json"), CharterValidationError);
});

test("strict type checks reject nulls for optional fields and non-integer numbers", () => {
  const base = structuredClone(vectors.positive[0].charter) as Record<string, any>;

  const nullModule = structuredClone(base);
  nullModule.modules.memory = null;
  assert.throws(() => validateCharter(nullModule), CharterValidationError);

  const floatRetention = structuredClone(base);
  floatRetention.modules.memory.max_retention_days = 1.5;
  assert.throws(() => validateCharter(floatRetention), CharterValidationError);

  const floatLiteralJson = JSON.stringify(base).replace('"max_retention_days":7', '"max_retention_days":7.0');
  assert.throws(() => parseCharter(floatLiteralJson), CharterValidationError);

  const zeroTimeout = structuredClone(base);
  zeroTimeout.tests.runner.timeout_seconds = 0;
  assert.throws(() => validateCharter(zeroTimeout), CharterValidationError);

  const blankExclusion = structuredClone(base);
  blankExclusion.coverage.exclusions = ["   "];
  assert.throws(() => validateCharter(blankExclusion), CharterValidationError);
});

test("canonicalCharterJson preserves literal HTML characters without escaping", () => {
  const refundVec = vectors.positive.find((v) => v.id === "payments.refund-agent");
  assert.ok(refundVec, "payments.refund-agent vector must exist");
  const parsed = parseCharter(JSON.stringify(refundVec.charter));
  const canon = canonicalCharterJson(parsed);

  // Refund charter includes "<= 50.00 USD" and must not escape "<" as "\u003c".
  assert.ok(canon.includes("<= 50.00 USD"), "must preserve literal '<='");
  assert.ok(!canon.includes("\\u003c"), "must not HTML-escape '<'");
});

test("ADR-0072 hardware-inspired optional Charter fields validate and reject invalid configs", () => {
  const refundVec = vectors.positive.find((v) => v.id === "payments.refund-agent");
  assert.ok(refundVec, "payments.refund-agent vector must exist");
  const extended = structuredClone(refundVec.charter) as Record<string, any>;
  extended.autonomy.simplex_fallback = {
    target: "payments.orders.reconcile_status",
    mode: "reconcile_lookup",
    triggers: ["stale_context", "category_revoked"],
    description: "Re-check authoritative order record on stale state",
  };
  extended.autonomy.hardware_approval = {
    required: true,
    methods: ["webauthn_es256", "webauthn_ed25519"],
    rp_id: "approvals.example.com",
  };
  extended.leases = {
    default_ttl_seconds: 900,
    max_ttl_seconds: 3600,
    allow_attenuation: true,
    resource_caps: {
      currency_minor_units: 50000,
      effect_count: 25,
      llm_tokens: 200000,
      records_read: 500,
    },
  };
  extended.freshness = {
    max_staleness_ms: 15000,
    require_snapshot_match: true,
  };
  extended.revocation_categories = ["money_movement"];

  const parsed = parseCharter(JSON.stringify(extended));
  const d1 = charterDigest(parsed);
  const canon = canonicalCharterJson(parsed);
  assert.equal(charterDigest(parseCharter(canon)), d1);

  const badTtl = structuredClone(extended);
  badTtl.leases.default_ttl_seconds = 7200;
  assert.throws(() => validateCharter(badTtl), CharterValidationError);

  const badHw = structuredClone(extended);
  delete badHw.autonomy.hardware_approval.methods;
  assert.throws(() => validateCharter(badHw), CharterValidationError);

  const badFresh = structuredClone(extended);
  badFresh.freshness.max_staleness_ms = 0;
  assert.throws(() => validateCharter(badFresh), CharterValidationError);
});
