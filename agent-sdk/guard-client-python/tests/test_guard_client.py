"""Offline unit tests for geometer-guard-client (stdlib only, no sockets)."""

from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
import urllib.error
import urllib.request
from email.message import Message

from geometer_guard_client import (
    GuardApprovalExpiredError,
    GuardAuthError,
    GuardBusyError,
    GuardConflictError,
    GuardDeniedError,
    GuardError,
    GuardOutcomeUnknownError,
    HeldNotice,
    RawHttpResponse,
    create_guard_client,
    guard_service_url,
    parse_credentials_env,
)


def _json_resp(
    status: int, body: object, headers: dict[str, str] | None = None
) -> RawHttpResponse:
    hdrs = {"content-type": "application/json", **(headers or {})}
    return RawHttpResponse(status=status, headers=hdrs, body=json.dumps(body))


class GuardClientTests(unittest.TestCase):
    def test_parse_credentials_env_and_service_url(self) -> None:
        parsed = parse_credentials_env(
            "\n".join(
                [
                    "# comment line",
                    "GEOMETER_RAZORPAY_URL=https://guard.example.test/g/my-bot/razorpay/",
                    'GEOMETER_RAZORPAY_CREDENTIAL="gg_rzp_111"',
                    "GEOMETER_WHATSAPP_URL=https://guard.example.test/g/my-bot/whatsapp",
                    "GEOMETER_WHATSAPP_CREDENTIAL='gg_wa_222'",
                    "GEOMETER_OWN_API_URL=https://guard.example.test/g/my-bot/own-api",
                    "GEOMETER_OWN_API_CREDENTIAL=gg_own_333",
                    "GEOMETER_CREDENTIAL=gg_shared_999",
                ]
            )
        )
        self.assertEqual(parsed.urls["razorpay"], "https://guard.example.test/g/my-bot/razorpay")
        self.assertEqual(parsed.tokens["razorpay"], "gg_rzp_111")
        self.assertEqual(parsed.tokens["whatsapp"], "gg_wa_222")
        self.assertEqual(parsed.urls["own-api"], "https://guard.example.test/g/my-bot/own-api")
        self.assertEqual(parsed.tokens["own-api"], "gg_own_333")
        self.assertEqual(parsed.shared_token, "gg_shared_999")
        self.assertEqual(
            guard_service_url("https://guard.example.test/", "my-bot", "calendar"),
            "https://guard.example.test/g/my-bot/calendar",
        )

    def test_credential_resolution_env_and_explicit_base_url_token_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tok_file = os.path.join(tmp, "agent_token")
            with open(tok_file, "w", encoding="utf-8") as fh:
                fh.write("gg_file_tok_1\n")

            seen: list[tuple[str, str, dict[str, str]]] = []

            def req_fn(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float) -> RawHttpResponse:
                seen.append((method, url, headers))
                return _json_resp(200, {"ok": True})

            client = create_guard_client(
                base_url="https://guard.local:8080/",
                token_file=tok_file,
                request_fn=req_fn,
            )
            res = client.call("refunds", "/v1/refunds", method="POST", body={"amount": 100})
            self.assertTrue(res.ok)
            self.assertEqual(seen[0][0], "POST")
            self.assertEqual(seen[0][1], "https://guard.local:8080/v1/refunds")
            self.assertEqual(seen[0][2]["Authorization"], "Bearer gg_file_tok_1")

            # Also verify env var resolution
            env_client = create_guard_client(
                env={
                    "GEOMETER_REFUNDS_URL": "https://env.guard.test/g/bot/refunds",
                    "GEOMETER_REFUNDS_CREDENTIAL": "gg_env_tok",
                },
                request_fn=req_fn,
            )
            env_client.call("refunds", "v1/status")
            self.assertEqual(seen[1][1], "https://env.guard.test/g/bot/refunds/v1/status")
            self.assertEqual(seen[1][2]["Authorization"], "Bearer gg_env_tok")

    def test_auto_reloads_credentials_file_and_retries_once_on_401(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cred_file = os.path.join(tmp, "credentials.env")
            with open(cred_file, "w", encoding="utf-8") as fh:
                fh.write(
                    "GEOMETER_RAZORPAY_URL=https://guard.test/g/bot1/razorpay\n"
                    "GEOMETER_RAZORPAY_CREDENTIAL=gg_old_token\n"
                )

            seen_auth: list[str] = []

            def req_fn(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float) -> RawHttpResponse:
                auth = headers.get("Authorization", "")
                seen_auth.append(auth)
                if auth == "Bearer gg_old_token":
                    with open(cred_file, "w", encoding="utf-8") as fh:
                        fh.write(
                            "GEOMETER_RAZORPAY_URL=https://guard.test/g/bot1/razorpay\n"
                            "GEOMETER_RAZORPAY_CREDENTIAL=gg_new_token\n"
                        )
                    future = os.stat(cred_file).st_mtime + 5
                    os.utime(cred_file, (future, future))
                    return _json_resp(401, {"error": "expired token"})
                return _json_resp(200, {"ok": True, "id": "pl_1"})

            client = create_guard_client(credentials_file=cred_file, request_fn=req_fn)
            res = client.razorpay("/v1/payment_links", method="POST", body={"amount": 20000})
            self.assertEqual(res.status, 200)
            self.assertEqual(res.data["id"], "pl_1")
            self.assertEqual(seen_auth, ["Bearer gg_old_token", "Bearer gg_new_token"])

    def test_token_file_reload_retries_only_once_on_persistent_401(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tok_file = os.path.join(tmp, "token")
            with open(tok_file, "w", encoding="utf-8") as fh:
                fh.write("gg_tok_a\n")

            calls = 0

            def req_fn(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float) -> RawHttpResponse:
                nonlocal calls
                calls += 1
                if calls == 1:
                    with open(tok_file, "w", encoding="utf-8") as fh:
                        fh.write("gg_tok_b\n")
                return _json_resp(401, {"guard": {"code": "unauthorized", "reason": "bad token"}})

            client = create_guard_client(
                base_url="https://guard.test",
                token_file=tok_file,
                request_fn=req_fn,
            )
            with self.assertRaises(GuardAuthError) as ctx:
                client.call("api", "/v1/items")
            self.assertEqual(calls, 2)
            self.assertEqual(ctx.exception.status, 401)

    def test_geo_requested_by_header_single_and_multiple(self) -> None:
        seen_headers: list[dict[str, str]] = []

        def req_fn(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float) -> RawHttpResponse:
            seen_headers.append(dict(headers))
            return _json_resp(200, {"ok": True})

        client = create_guard_client(
            base_url="https://guard.test",
            token="gg_tok",
            requested_by="asha",
            request_fn=req_fn,
        )
        client.call("refunds", "/v1/refunds", method="POST", body={"amount": 500})
        client.call(
            "refunds",
            "/v1/refunds",
            method="POST",
            body={"amount": 500},
            requested_by=["asha", "ravi"],
        )
        self.assertEqual(seen_headers[0]["Geo-Requested-By"], "asha")
        self.assertEqual(seen_headers[1]["Geo-Requested-By"], "asha, ravi")

    def test_202_approval_polling_until_approved_with_on_held_and_replayed(self) -> None:
        clock = 1_000_000
        calls = 0
        held_notices: list[HeldNotice] = []

        def sleep_ms(ms: int) -> None:
            nonlocal clock
            clock += ms

        def req_fn(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float) -> RawHttpResponse:
            nonlocal calls
            calls += 1
            self.assertEqual(url, "https://guard.test/g/salon-bot/razorpay/v1/payments/pay_1/refund")
            self.assertEqual(headers.get("X-Geometer-Receipt"), "bk-42")
            if calls < 3:
                return _json_resp(
                    202,
                    {
                        "error": "held",
                        "guard": {
                            "decision": "hold",
                            "code": "held_for_approval",
                            "sent": "no",
                            "retry": "after_approval",
                            "reason": "above threshold",
                            "detail": {
                                "approval": "apr_123",
                                "status": "pending",
                                "expires_at_ms": 1_010_000,
                            },
                        },
                    },
                    {"guard-held": "apr_123"},
                )
            return _json_resp(201, {"id": "rfnd_99", "amount": 20000}, {"guard-replayed": "true"})

        client = create_guard_client(
            server_base_url="https://guard.test",
            agent="salon-bot",
            tokens={"razorpay": "gg_tok_1"},
            now_ms=lambda: clock,
            sleep_ms=sleep_ms,
            poll_interval_ms=500,
            expiry_buffer_ms=100,
            request_fn=req_fn,
        )
        res = client.razorpay(
            "/v1/payments/pay_1/refund",
            method="POST",
            body={"amount": 20000},
            receipt="bk-42",
            on_held=held_notices.append,
        )
        self.assertEqual(calls, 3)
        self.assertEqual(res.status, 201)
        self.assertTrue(res.replayed)
        self.assertEqual(res.approval, "apr_123")
        self.assertEqual(res.receipt, "bk-42")
        self.assertEqual(res.data["id"], "rfnd_99")
        self.assertEqual(len(held_notices), 1)
        self.assertEqual(held_notices[0].approval, "apr_123")
        self.assertEqual(held_notices[0].expires_at_ms, 1_010_000)

    def test_202_approval_expires_strictly_before_expires_at_ms(self) -> None:
        clock = 5_000_000
        expires_at = clock + 1_200
        sent_at: list[int] = []

        def sleep_ms(ms: int) -> None:
            nonlocal clock
            clock += ms

        def req_fn(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float) -> RawHttpResponse:
            sent_at.append(clock)
            return _json_resp(
                202,
                {
                    "guard": {
                        "decision": "hold",
                        "code": "held_for_approval",
                        "detail": {"approval": "apr_exp", "expires_at_ms": expires_at},
                    }
                },
            )

        client = create_guard_client(
            base_urls={"razorpay": "https://guard.test/g/a/razorpay"},
            tokens={"razorpay": "gg_tok"},
            now_ms=lambda: clock,
            sleep_ms=sleep_ms,
            poll_interval_ms=500,
            expiry_buffer_ms=250,
            request_fn=req_fn,
        )
        with self.assertRaises(GuardApprovalExpiredError) as ctx:
            client.razorpay("/v1/refunds", method="POST", body={"amount": 20000})
        self.assertEqual(ctx.exception.expires_at_ms, expires_at)
        self.assertTrue(all(t < expires_at for t in sent_at), f"sent at or after expiry: {sent_at}")

    def test_202_with_null_approval_fails_closed_immediately_without_retry(self) -> None:
        calls = 0

        def req_fn(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float) -> RawHttpResponse:
            nonlocal calls
            calls += 1
            return _json_resp(
                202,
                {
                    "guard": {
                        "decision": "hold",
                        "code": "held_for_approval",
                        "reason": "earlier attempt has unknown outcome",
                        "detail": {"approval": None, "status": "pending", "expires_at_ms": None},
                    }
                },
            )

        client = create_guard_client(
            base_url="https://guard.test",
            token="gg_tok",
            request_fn=req_fn,
        )
        with self.assertRaises(GuardOutcomeUnknownError) as ctx:
            client.whatsapp("/v1/messages", method="POST", body={})
        self.assertEqual(calls, 1)
        self.assertFalse(ctx.exception.retryable)

    def test_504_outcome_unknown_never_retries(self) -> None:
        calls = 0

        def req_fn(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float) -> RawHttpResponse:
            nonlocal calls
            calls += 1
            return _json_resp(
                504,
                {"guard": {"code": "outcome_unknown", "retry": "do_not_repeat", "reason": "upstream reply lost"}},
                {"guard-outcome": "unknown"},
            )

        client = create_guard_client(base_url="https://guard.test", token="gg_tok", request_fn=req_fn)
        with self.assertRaises(GuardOutcomeUnknownError) as ctx:
            client.razorpay("/v1/refunds", method="POST", body={"amount": 5000})
        self.assertEqual(calls, 1)
        self.assertEqual(ctx.exception.status, 504)
        self.assertFalse(ctx.exception.retryable)

    def test_403_denied_by_approver_and_policy_rule_fields(self) -> None:
        clock = 2_000_000
        calls = 0

        def sleep_ms(ms: int) -> None:
            nonlocal clock
            clock += ms

        def approver_deny(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float) -> RawHttpResponse:
            nonlocal calls
            calls += 1
            if calls == 1:
                return _json_resp(
                    202,
                    {"guard": {"decision": "hold", "detail": {"approval": "apr_deny", "expires_at_ms": clock + 60_000}}},
                )
            return _json_resp(
                403,
                {
                    "guard": {
                        "decision": "deny",
                        "code": "refused_by_policy",
                        "reason_code": "denied_by_approver",
                        "rule": "refund-needs-owner",
                        "decision_id": "dec_991",
                        "reason": "Owner said no",
                        "detail": {"approval": "apr_deny", "until_ms": clock + 86_400_000},
                    }
                },
            )

        client = create_guard_client(
            base_url="https://guard.test",
            token="gg_tok",
            now_ms=lambda: clock,
            sleep_ms=sleep_ms,
            poll_interval_ms=500,
            request_fn=approver_deny,
        )
        with self.assertRaises(GuardDeniedError) as ctx:
            client.razorpay("/v1/refunds", method="POST", body={"amount": 20000}, receipt="rcpt-1")
        self.assertEqual(calls, 2)
        self.assertTrue(ctx.exception.denied_by_approver)
        self.assertEqual(ctx.exception.rule, "refund-needs-owner")
        self.assertEqual(ctx.exception.decision_id, "dec_991")
        self.assertEqual(ctx.exception.reason, "Owner said no")
        self.assertEqual(ctx.exception.approval, "apr_deny")
        self.assertEqual(ctx.exception.receipt, "rcpt-1")

        # Policy limit denial
        policy_client = create_guard_client(
            base_url="https://guard.test",
            token="gg_tok",
            request_fn=lambda *a: _json_resp(
                403,
                {
                    "guard": {
                        "decision": "deny",
                        "code": "refused_by_policy",
                        "reason_code": "limit_exceeded",
                        "rule": "daily-spend-cap",
                        "reason": "daily spend cap exceeded",
                        "detail": {"resets_at_ms": clock + 3_600_000},
                    }
                },
                {"guard-decision": "dec_lim_42"},
            ),
        )
        with self.assertRaises(GuardDeniedError) as pctx:
            policy_client.razorpay("/v1/refunds", method="POST", body={"amount": 20000})
        self.assertFalse(pctx.exception.denied_by_approver)
        self.assertEqual(pctx.exception.rule, "daily-spend-cap")
        self.assertEqual(pctx.exception.decision_id, "dec_lim_42")
        self.assertEqual(pctx.exception.resets_at_ms, clock + 3_600_000)

    def test_409_conflict_already_done_and_503_busy_retry_after(self) -> None:
        conflict_client = create_guard_client(
            base_url="https://guard.test",
            token="gg_tok",
            request_fn=lambda *a: _json_resp(
                409,
                {
                    "guard": {
                        "decision": "deny",
                        "code": "conflict",
                        "reason_code": "already_done",
                        "reason": "already reconciled",
                        "detail": {
                            "state": "reconciled",
                            "confirmed_by": "operator:owner",
                            "provider_status": 500,
                        },
                    }
                },
            ),
        )
        with self.assertRaises(GuardConflictError) as cctx:
            conflict_client.calendar("/v3/events", method="POST", body={})
        self.assertTrue(cctx.exception.already_done)
        self.assertEqual(cctx.exception.confirmed_by, "operator:owner")
        self.assertEqual(cctx.exception.provider_status, 500)

        busy_client = create_guard_client(
            base_url="https://guard.test",
            token="gg_tok",
            request_fn=lambda *a: _json_resp(
                503,
                {"guard": {"code": "guard_unavailable", "reason": "Guard is busy"}},
                {"Retry-After": "12"},
            ),
        )
        with self.assertRaises(GuardBusyError) as bctx:
            busy_client.call("refunds", "/v1/refunds", method="POST", body={})
        self.assertEqual(bctx.exception.status, 503)
        self.assertEqual(bctx.exception.retry_after, 12.0)

    def test_wait_for_approval_false_and_legacy_new_approval_id_denial(self) -> None:
        clock = 9_000_000
        non_blocking = create_guard_client(
            base_url="https://guard.test",
            token="gg_tok",
            now_ms=lambda: clock,
            request_fn=lambda *a: _json_resp(
                202,
                {"guard": {"detail": {"approval": "apr_nb", "expires_at_ms": clock + 60_000}}},
            ),
        )
        held = non_blocking.razorpay(
            "/v1/refunds", method="POST", body={"amount": 20000}, receipt="r-nb", wait_for_approval=False
        )
        self.assertEqual(held.status, 202)
        self.assertTrue(held.held)
        self.assertEqual(held.approval, "apr_nb")

        # Legacy new-approval-id denial
        t = clock
        legacy_calls = 0

        def legacy_req(*a: object) -> RawHttpResponse:
            nonlocal legacy_calls
            legacy_calls += 1
            aid = "apr_1" if legacy_calls == 1 else "apr_2"
            return _json_resp(202, {"guard": {"detail": {"approval": aid, "expires_at_ms": clock + 60_000}}})

        def adv(ms: int) -> None:
            nonlocal t
            t += ms

        legacy_client = create_guard_client(
            base_url="https://guard.test",
            token="gg_tok",
            now_ms=lambda: t,
            sleep_ms=adv,
            poll_interval_ms=100,
            request_fn=legacy_req,
        )
        with self.assertRaises(GuardDeniedError) as lctx:
            legacy_client.razorpay("/v1/refunds", method="POST", body={"amount": 20000})
        self.assertTrue(lctx.exception.denied_by_approver)
        self.assertEqual(lctx.exception.approval, "apr_1")

    def test_opener_transport_handles_http_error_without_sockets(self) -> None:
        class FakeOpener:
            def open(self, req: urllib.request.Request, timeout: float | None = None) -> object:
                hdrs = Message()
                hdrs["Content-Type"] = "application/json"
                hdrs["Retry-After"] = "5"
                raise urllib.error.HTTPError(
                    req.full_url,
                    503,
                    "Service Unavailable",
                    hdrs,
                    io.BytesIO(json.dumps({"guard": {"code": "busy", "reason": "too many calls"}}).encode("utf-8")),
                )

        client = create_guard_client(
            base_url="https://guard.test",
            token="gg_tok",
            opener=FakeOpener(),
        )
        with self.assertRaises(GuardBusyError) as ctx:
            client.call("refunds", "/v1/refunds")
        self.assertEqual(ctx.exception.retry_after, 5.0)

    def test_missing_url_and_missing_token_fail_closed(self) -> None:
        client = create_guard_client(env={})
        with self.assertRaises(GuardError) as uctx:
            client.resolve_base_url("razorpay")
        self.assertEqual(uctx.exception.code, "missing_url")

        with self.assertRaises(GuardAuthError) as tctx:
            client.resolve_token("razorpay")
        self.assertEqual(tctx.exception.code, "missing_credential")


if __name__ == "__main__":
    unittest.main()
