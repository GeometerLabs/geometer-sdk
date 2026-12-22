"""Offline unit tests for LangGraph / Google ADK tool wrappers (orchestrators.py)."""

from __future__ import annotations

import inspect
import json
import unittest
import urllib.error

from geometer_guard_client import (
    APPROVAL_INTERRUPT_KIND,
    GUARD_RECEIPT_KEY,
    ApprovalRequiredInterrupt,
    GuardBlockedError,
    GuardDeniedError,
    GuardOutcomeUnknownError,
    GuardUnknownError,
    GuardedToolResult,
    GuardedToolWrapper,
    RawHttpResponse,
    compute_action_payload_hash,
    create_guard_client,
    guarded_tool,
)


def _json_resp(
    status: int, body: object, headers: dict[str, str] | None = None
) -> RawHttpResponse:
    hdrs = {"content-type": "application/json", **(headers or {})}
    return RawHttpResponse(status=status, headers=hdrs, body=json.dumps(body))


class OrchestratorWrapperTests(unittest.TestCase):
    def test_payload_hash_deterministic_and_sensitive_to_mutation(self) -> None:
        h1 = compute_action_payload_hash(
            "payments.refund",
            {"amount_cents": 2500, "order_id": "ORD-1", "meta": {"b": 2, "a": 1}},
            idempotency_key="idem-1",
        )
        h2 = compute_action_payload_hash(
            "payments.refund",
            {"meta": {"a": 1, "b": 2}, "order_id": "ORD-1", "amount_cents": 2500},
            idempotency_key="idem-1",
        )
        self.assertEqual(h1, h2)
        self.assertTrue(h1.startswith("sha256:"))
        self.assertEqual(len(h1), 71)

        mutated = compute_action_payload_hash(
            "payments.refund",
            {"amount_cents": 25000, "order_id": "ORD-1", "meta": {"a": 1, "b": 2}},
            idempotency_key="idem-1",
        )
        self.assertNotEqual(mutated, h1)

    def test_200_allowed_executes_tool_attaches_receipt_and_preserves_signature(self) -> None:
        seen_headers: list[dict[str, str]] = []

        def req_fn(
            method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float
        ) -> RawHttpResponse:
            seen_headers.append(headers)
            return _json_resp(
                200,
                {"ok": True, "receipt": "rcpt_allow_42"},
                headers={"guard-decision": "dec_allow_42"},
            )

        client = create_guard_client(
            base_url="https://guard.test/g/bot/payments",
            token="gg_tok_1",
            request_fn=req_fn,
        )
        tool_calls: list[tuple[str, int]] = []

        @guarded_tool(
            guard_client=client,
            service="payments",
            path="/v1/refunds",
            action="payments.refund",
            idempotency_key_fn=lambda args: f"refund-{args['order_id']}",
            requested_by="alice",
        )
        def issue_refund(order_id: str, amount_cents: int = 1000) -> dict[str, object]:
            """Issue a customer refund on a settled order."""
            tool_calls.append((order_id, amount_cents))
            return {"order_id": order_id, "refunded_cents": amount_cents}

        # Metadata & signature preserved for Google ADK / LangGraph tool inspection
        self.assertIsInstance(issue_refund, GuardedToolWrapper)
        self.assertEqual(issue_refund.__name__, "issue_refund")
        self.assertIn("customer refund", issue_refund.__doc__ or "")
        self.assertEqual(
            list(inspect.signature(issue_refund).parameters.keys()),
            ["order_id", "amount_cents"],
        )

        # Positional vs keyword invocation produce identical action-bound digests
        out_pos = issue_refund("ORD-9", 5000)
        out_kw = issue_refund(order_id="ORD-9", amount_cents=5000)

        self.assertEqual(len(tool_calls), 2)
        self.assertEqual(out_pos["order_id"], "ORD-9")
        self.assertEqual(out_pos[GUARD_RECEIPT_KEY]["decision"], "allow")
        self.assertEqual(out_pos[GUARD_RECEIPT_KEY]["decision_id"], "dec_allow_42")
        self.assertEqual(out_pos[GUARD_RECEIPT_KEY]["receipt"], "rcpt_allow_42")
        self.assertEqual(
            out_pos[GUARD_RECEIPT_KEY]["payload_hash"],
            out_kw[GUARD_RECEIPT_KEY]["payload_hash"],
        )
        self.assertEqual(seen_headers[0]["Idempotency-Key"], "refund-ORD-9")
        self.assertEqual(seen_headers[0]["Geo-Requested-By"], "alice")
        self.assertEqual(
            seen_headers[0]["X-Geometer-Payload-SHA256"],
            out_pos[GUARD_RECEIPT_KEY]["payload_hash"],
        )

    def test_200_allowed_wrap_result_supports_primitive_returns(self) -> None:
        client = create_guard_client(
            base_url="https://guard.test",
            token="gg_tok",
            request_fn=lambda *_: _json_resp(200, {"ok": True}),
        )

        @guarded_tool(
            guard_client=client,
            service="ops",
            path="/v1/check",
            wrap_result=True,
        )
        def restart_worker(worker_id: str) -> str:
            return f"restarted:{worker_id}"

        res = restart_worker("w-1")
        self.assertIsInstance(res, GuardedToolResult)
        self.assertEqual(res.output, "restarted:w-1")
        self.assertEqual(res.receipt.decision, "allow")

    def test_202_held_without_interrupt_fn_raises_approval_required_interrupt(self) -> None:
        client = create_guard_client(
            base_url="https://guard.test",
            token="gg_tok",
            request_fn=lambda *_: _json_resp(
                202,
                {
                    "guard": {
                        "decision": "hold",
                        "rule": "refund-above-100",
                        "reason": "needs finance sign-off",
                        "detail": {"approval": "apr_101", "expires_at_ms": 2_000_000},
                    }
                },
            ),
        )
        called = False

        @guarded_tool(
            guard_client=client,
            service="payments",
            path="/v1/refunds",
            action="payments.refund",
        )
        def issue_refund(order_id: str, amount_cents: int) -> dict[str, object]:
            nonlocal called
            called = True
            return {"order_id": order_id}

        expected_hash = compute_action_payload_hash(
            "payments.refund", {"order_id": "ORD-7", "amount_cents": 25000}
        )
        with self.assertRaises(ApprovalRequiredInterrupt) as ctx:
            issue_refund(order_id="ORD-7", amount_cents=25000)

        self.assertFalse(called)
        self.assertEqual(ctx.exception.approval_id, "apr_101")
        self.assertEqual(ctx.exception.payload_hash, expected_hash)
        self.assertEqual(ctx.exception.expires_at_ms, 2_000_000)
        self.assertEqual(ctx.exception.interrupt_payload["kind"], APPROVAL_INTERRUPT_KIND)
        self.assertEqual(ctx.exception.interrupt_payload["approval_id"], "apr_101")
        self.assertEqual(ctx.exception.interrupt_payload["payload_hash"], expected_hash)

    def test_202_held_langgraph_interrupt_approve_deny_and_tampered_hash(self) -> None:
        now = 1_000_000
        held_resp = _json_resp(
            202,
            {
                "guard": {
                    "decision": "hold",
                    "reason": "above threshold",
                    "detail": {"approval": "apr_lg_1", "expires_at_ms": now + 60_000},
                }
            },
        )
        client = create_guard_client(
            base_url="https://guard.test",
            token="gg_tok",
            request_fn=lambda *_: held_resp,
        )

        # 1. LangGraph-style interrupt_fn approves with matching approval_id + payload_hash
        seen_payloads: list[dict[str, object]] = []

        def approve_interrupt(payload: dict[str, object]) -> dict[str, object]:
            seen_payloads.append(payload)
            return {
                "approval_id": payload["approval_id"],
                "payload_hash": payload["payload_hash"],
                "decision": "approved",
                "approver": "cfo@example.com",
            }

        executed = 0

        @guarded_tool(
            guard_client=client,
            service="payments",
            path="/v1/refunds",
            action="payments.refund",
            interrupt_fn=approve_interrupt,
            now_ms=lambda: now,
        )
        def refund_ok(order_id: str, amount_cents: int) -> dict[str, object]:
            nonlocal executed
            executed += 1
            return {"order_id": order_id, "amount_cents": amount_cents}

        out = refund_ok("ORD-55", 30000)
        self.assertEqual(executed, 1)
        self.assertEqual(len(seen_payloads), 1)
        self.assertEqual(out[GUARD_RECEIPT_KEY]["decision"], "approved")
        self.assertEqual(out[GUARD_RECEIPT_KEY]["approval_id"], "apr_lg_1")
        self.assertEqual(out[GUARD_RECEIPT_KEY]["approver"], "cfo@example.com")

        # 2. LangGraph interrupt_fn returns denied -> GuardBlockedError, tool NOT called
        executed_deny = 0

        @guarded_tool(
            guard_client=client,
            service="payments",
            path="/v1/refunds",
            action="payments.refund",
            interrupt_fn=lambda p: {
                "approval_id": p["approval_id"],
                "payload_hash": p["payload_hash"],
                "decision": "denied",
                "reason": "fraud suspected",
            },
            now_ms=lambda: now,
        )
        def refund_deny(order_id: str, amount_cents: int) -> dict[str, object]:
            nonlocal executed_deny
            executed_deny += 1
            return {"ok": True}

        with self.assertRaises(GuardBlockedError) as deny_ctx:
            refund_deny("ORD-55", 30000)
        self.assertEqual(executed_deny, 0)
        self.assertTrue(deny_ctx.exception.denied_by_approver)
        self.assertTrue(deny_ctx.exception.non_retryable)
        self.assertIsInstance(deny_ctx.exception, GuardDeniedError)

        # 3. Tampered payload_hash on resume -> GuardBlockedError(tampered=True), tool NOT called
        executed_tamper = 0

        @guarded_tool(
            guard_client=client,
            service="payments",
            path="/v1/refunds",
            action="payments.refund",
            interrupt_fn=lambda p: {
                "approval_id": p["approval_id"],
                "payload_hash": "sha256:" + ("0" * 64),
                "decision": "approved",
            },
            now_ms=lambda: now,
        )
        def refund_tamper(order_id: str, amount_cents: int) -> dict[str, object]:
            nonlocal executed_tamper
            executed_tamper += 1
            return {"ok": True}

        with self.assertRaises(GuardBlockedError) as tamper_ctx:
            refund_tamper("ORD-55", 30000)
        self.assertEqual(executed_tamper, 0)
        self.assertTrue(tamper_ctx.exception.tampered)
        self.assertTrue(tamper_ctx.exception.non_retryable)

        # 4. Unrecognized decision on resume -> GuardUnknownError (never auto-approved)
        executed_weird = 0

        @guarded_tool(
            guard_client=client,
            service="payments",
            path="/v1/refunds",
            action="payments.refund",
            interrupt_fn=lambda p: {
                "approval_id": p["approval_id"],
                "payload_hash": p["payload_hash"],
                "decision": "maybe",
            },
            now_ms=lambda: now,
        )
        def refund_weird(order_id: str) -> dict[str, object]:
            nonlocal executed_weird
            executed_weird += 1
            return {"ok": True}

        with self.assertRaises(GuardUnknownError):
            refund_weird("ORD-55")
        self.assertEqual(executed_weird, 0)

    def test_403_blocked_and_unknown_transport_errors_fail_closed_with_zero_retries(self) -> None:
        # 403 Blocked
        calls_403 = 0

        def req_403(*_: object) -> RawHttpResponse:
            nonlocal calls_403
            calls_403 += 1
            return _json_resp(
                403,
                {"guard": {"decision": "deny", "rule": "max-bound", "reason": "above 50000"}},
            )

        client_403 = create_guard_client(
            base_url="https://guard.test", token="gg_tok", request_fn=req_403
        )
        ran_403 = 0

        @guarded_tool(guard_client=client_403, service="payments", path="/v1/refunds")
        def blocked_fn(amount_cents: int) -> dict[str, object]:
            nonlocal ran_403
            ran_403 += 1
            return {"ok": True}

        with self.assertRaises(GuardBlockedError) as ctx_403:
            blocked_fn(999999)
        self.assertEqual(calls_403, 1)
        self.assertEqual(ran_403, 0)
        self.assertFalse(ctx_403.exception.retryable)
        self.assertEqual(ctx_403.exception.rule, "max-bound")

        # 504 guard-outcome: unknown -> GuardUnknownError, zero retries, tool NOT called
        calls_504 = 0

        def req_504(*_: object) -> RawHttpResponse:
            nonlocal calls_504
            calls_504 += 1
            return _json_resp(
                504,
                {"guard": {"code": "outcome_unknown", "reason": "upstream reply lost"}},
                headers={"guard-outcome": "unknown"},
            )

        client_504 = create_guard_client(
            base_url="https://guard.test", token="gg_tok", request_fn=req_504
        )
        ran_504 = 0

        @guarded_tool(guard_client=client_504, service="payments", path="/v1/refunds")
        def unknown_fn(amount_cents: int) -> dict[str, object]:
            nonlocal ran_504
            ran_504 += 1
            return {"ok": True}

        with self.assertRaises(GuardUnknownError) as ctx_504:
            unknown_fn(5000)
        self.assertEqual(calls_504, 1)
        self.assertEqual(ran_504, 0)
        self.assertFalse(ctx_504.exception.retryable)
        self.assertIsInstance(ctx_504.exception, GuardOutcomeUnknownError)

        # Network transport failure (URLError) -> GuardUnknownError, zero retries, tool NOT called
        calls_net = 0

        def req_net(*_: object) -> RawHttpResponse:
            nonlocal calls_net
            calls_net += 1
            raise urllib.error.URLError("connection reset")

        client_net = create_guard_client(
            base_url="https://guard.test", token="gg_tok", request_fn=req_net
        )
        ran_net = 0

        @guarded_tool(guard_client=client_net, service="payments", path="/v1/refunds")
        def net_fn(amount_cents: int) -> dict[str, object]:
            nonlocal ran_net
            ran_net += 1
            return {"ok": True}

        with self.assertRaises(GuardUnknownError) as ctx_net:
            net_fn(5000)
        self.assertEqual(calls_net, 1)
        self.assertEqual(ran_net, 0)
        self.assertFalse(ctx_net.exception.retryable)

        # HTTP 500 -> GuardUnknownError, zero retries, tool NOT called
        calls_500 = 0

        def req_500(*_: object) -> RawHttpResponse:
            nonlocal calls_500
            calls_500 += 1
            return _json_resp(500, {"error": "internal server error"})

        client_500 = create_guard_client(
            base_url="https://guard.test", token="gg_tok", request_fn=req_500
        )

        @guarded_tool(guard_client=client_500, service="payments", path="/v1/refunds")
        def err500_fn(amount_cents: int) -> dict[str, object]:
            return {"ok": True}

        with self.assertRaises(GuardUnknownError):
            err500_fn(5000)
        self.assertEqual(calls_500, 1)


if __name__ == "__main__":
    unittest.main()
