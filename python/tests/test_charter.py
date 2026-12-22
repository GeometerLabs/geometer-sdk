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


if __name__ == "__main__":
    unittest.main()
