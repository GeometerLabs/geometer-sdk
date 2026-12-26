"""Cross-language Geometer Charter (geometer.charter/1) conformance tests."""

import copy
import json
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
from geometer_contracts import (  # noqa: E402
    CHARTER_SPEC,
    CharterValidationError,
    canonical_charter_json,
    charter_digest,
    parse_charter,
    validate_charter,
)

VECTORS = json.loads(
    (pathlib.Path(__file__).resolve().parent.parent / "testdata" / "charter-vectors.json").read_text(
        encoding="utf-8"
    )
)


class CharterConformanceTests(unittest.TestCase):
    def test_positive_vectors_validate_and_match_digests(self):
        self.assertGreaterEqual(len(VECTORS["positive"]), 5)
        for entry in VECTORS["positive"]:
            with self.subTest(entry["id"]):
                raw = json.dumps(entry["charter"], ensure_ascii=False)
                parsed = parse_charter(raw)
                self.assertEqual(parsed["spec"], CHARTER_SPEC)
                self.assertEqual(parsed["id"], entry["id"])

                validated = validate_charter(entry["charter"])
                self.assertEqual(charter_digest(validated), entry["expected_digest"])
                self.assertEqual(charter_digest(parsed), entry["expected_digest"])

                # Canonical JSON must be a fixed point under re-parsing.
                canon = canonical_charter_json(parsed)
                reparsed = parse_charter(canon)
                self.assertEqual(canonical_charter_json(reparsed), canon)
                self.assertEqual(charter_digest(reparsed), entry["expected_digest"])

    def test_negative_vectors_rejected(self):
        self.assertGreaterEqual(len(VECTORS["negative"]), 8)
        for entry in VECTORS["negative"]:
            with self.subTest(entry["id"]):
                raw = json.dumps(entry["charter"], ensure_ascii=False)
                with self.assertRaises(CharterValidationError) as cm_parse:
                    parse_charter(raw)
                self.assertGreaterEqual(len(cm_parse.exception.errors), 1)

                with self.assertRaises(CharterValidationError) as cm_val:
                    validate_charter(entry["charter"])
                self.assertGreaterEqual(len(cm_val.exception.errors), 1)

    def test_parse_charter_rejects_duplicate_keys_and_nonstandard_json(self):
        base = json.dumps(VECTORS["positive"][0]["charter"])
        dup_key = base.replace(
            '"target_level": "G3"', '"target_level": "G1", "target_level": "G3"'
        )
        self.assertNotEqual(dup_key, base)
        with self.assertRaises(CharterValidationError):
            parse_charter(dup_key)

        nan_val = base.replace('"max_retention_days": 7', '"max_retention_days": NaN')
        with self.assertRaises(CharterValidationError):
            parse_charter(nan_val)

        with self.assertRaises(CharterValidationError):
            parse_charter("[]")

        with self.assertRaises(CharterValidationError):
            parse_charter("{broken json")

    def test_strict_type_checks(self):
        base = copy.deepcopy(VECTORS["positive"][0]["charter"])

        # bool must not be accepted as integer
        bool_retention = copy.deepcopy(base)
        bool_retention["modules"]["memory"]["max_retention_days"] = True
        with self.assertRaises(CharterValidationError):
            validate_charter(bool_retention)

        # float must not be accepted as integer
        float_retention = copy.deepcopy(base)
        float_retention["modules"]["memory"]["max_retention_days"] = 7.0
        with self.assertRaises(CharterValidationError):
            validate_charter(float_retention)

        # None is forbidden for optional typed fields
        none_scope = copy.deepcopy(base)
        none_scope["modules"]["memory"]["scope"] = None
        with self.assertRaises(CharterValidationError):
            validate_charter(none_scope)

        # timeout_seconds must be >= 1
        zero_timeout = copy.deepcopy(base)
        zero_timeout["tests"]["runner"]["timeout_seconds"] = 0
        with self.assertRaises(CharterValidationError):
            validate_charter(zero_timeout)

        # non-ASCII digits must be rejected in geo/2 id grammar
        unicode_id = copy.deepcopy(base)
        unicode_id["id"] = "agent.١٢٣"
        with self.assertRaises(CharterValidationError):
            validate_charter(unicode_id)

    def test_canonical_preserves_literal_html_characters(self):
        refund = next(v for v in VECTORS["positive"] if v["id"] == "payments.refund-agent")
        canon = canonical_charter_json(refund["charter"])
        self.assertIn("<= 50.00 USD", canon)
        self.assertNotIn("\\u003c", canon)

    def test_hardware_primitives_adr0072_validate_and_reject_invalid(self):
        refund = next(v for v in VECTORS["positive"] if v["id"] == "payments.refund-agent")
        extended = copy.deepcopy(refund["charter"])
        extended["autonomy"]["simplex_fallback"] = {
            "target": "payments.orders.reconcile_status",
            "mode": "reconcile_lookup",
            "triggers": ["stale_context", "category_revoked"],
            "description": "Re-check authoritative order record on stale state",
        }
        extended["autonomy"]["hardware_approval"] = {
            "required": True,
            "methods": ["webauthn_es256", "webauthn_ed25519"],
            "rp_id": "approvals.example.com",
        }
        extended["leases"] = {
            "default_ttl_seconds": 900,
            "max_ttl_seconds": 3600,
            "allow_attenuation": True,
            "resource_caps": {
                "currency_minor_units": 50000,
                "effect_count": 25,
                "llm_tokens": 200000,
                "records_read": 500,
            },
        }
        extended["freshness"] = {
            "max_staleness_ms": 15000,
            "require_snapshot_match": True,
        }
        extended["revocation_categories"] = ["money_movement"]

        parsed = parse_charter(json.dumps(extended))
        d1 = charter_digest(parsed)
        canon = canonical_charter_json(parsed)
        self.assertEqual(charter_digest(parse_charter(canon)), d1)

        # Invalid TTL ordering must fail.
        bad_ttl = copy.deepcopy(extended)
        bad_ttl["leases"]["default_ttl_seconds"] = 7200
        with self.assertRaises(CharterValidationError):
            validate_charter(bad_ttl)

        # hardware_approval.required=True without methods must fail.
        bad_hw = copy.deepcopy(extended)
        del bad_hw["autonomy"]["hardware_approval"]["methods"]
        with self.assertRaises(CharterValidationError):
            validate_charter(bad_hw)

        # Zero freshness ceiling must fail.
        bad_fresh = copy.deepcopy(extended)
        bad_fresh["freshness"]["max_staleness_ms"] = 0
        with self.assertRaises(CharterValidationError):
            validate_charter(bad_fresh)


if __name__ == "__main__":
    unittest.main()
