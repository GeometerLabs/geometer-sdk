"""Orchestrator-agnostic Python tool wrapper for LangGraph, Google ADK, and plain tools.

Provides :class:`GuardedToolWrapper` and the :func:`guarded_tool` decorator so
Python agents built on **LangGraph** (passing ``interrupt_fn=langgraph.types.interrupt``),
**Google ADK** (which inspects function ``__name__``, ``__doc__``, and
``inspect.signature``), or any custom tool loop can enforce ``geo-guard`` policy
checks and action-bound human approvals with zero framework lock-in.

Fail-closed invariants:
  - ``200 Allowed`` invokes the wrapped tool and attaches Guard receipt metadata.
  - ``202 Held`` pauses cleanly via ``interrupt_fn`` (or raises
    :class:`ApprovalRequiredInterrupt`) with a structured payload containing
    ``approval_id`` and the action-bound SHA-256 ``payload_hash``. Resumed
    approvals MUST match both ``approval_id`` and ``payload_hash`` in constant
    time before the tool is invoked; tampered, denied, expired, or unrecognized
    resume payloads fail closed.
  - ``403 Blocked`` raises non-retryable :class:`GuardBlockedError` without
    invoking the wrapped tool.
  - ``unknown`` outcomes, ``5xx`` / ``504``, ``202`` with ``approval: null``,
    and transport/timeout errors raise non-retryable :class:`GuardUnknownError`
    without blind-retrying and without invoking the wrapped tool.

Pure Python 3.11+ standard library only. Licensed under Apache-2.0.
"""

from __future__ import annotations

from dataclasses import dataclass
import functools
import hashlib
import hmac
import inspect
import json
import time
from typing import Any, Callable, Mapping, Sequence, TypeVar
import urllib.error

from .client import GuardClient, GuardResponse
from .errors import (
    GuardApprovalExpiredError,
    GuardAuthError,
    GuardBusyError,
    GuardConflictError,
    GuardDeniedError,
    GuardError,
    GuardOutcomeUnknownError,
)

F = TypeVar("F", bound=Callable[..., Any])

#: Metadata key attached to ``dict`` tool outputs when ``attach_receipt=True``.
GUARD_RECEIPT_KEY = "_geometer_guard"

#: Schema version for structured human-in-the-loop interrupt payloads.
APPROVAL_INTERRUPT_KIND = "geometer.approval_required/1"


class GuardBlockedError(GuardDeniedError):
    """Non-retryable error raised on HTTP 403 Blocked, human denial, expiry, or approval tampering.

    Subclasses :class:`GuardDeniedError` so existing ``except GuardDeniedError:``
    handlers remain compatible while exposing ``non_retryable = True``,
    ``retryable = False``, ``tampered``, ``expired``, and ``payload_hash``.
    """

    retryable: bool = False
    non_retryable: bool = True

    def __init__(
        self,
        message: str,
        *,
        status: int = 403,
        service: str,
        path: str,
        code: str = "refused_by_policy",
        reason: str = "blocked by Guard",
        reason_code: str | None = None,
        rule: str | None = None,
        decision_id: str | None = None,
        guard: dict[str, Any] | None = None,
        approval: str | None = None,
        receipt: str | None = None,
        until_ms: int | None = None,
        resets_at_ms: int | None = None,
        denied_by_approver: bool = False,
        tampered: bool = False,
        expired: bool = False,
        payload_hash: str = "",
    ) -> None:
        super().__init__(
            message,
            denied_by_approver=denied_by_approver,
            status=status,
            service=service,
            path=path,
            code=code,
            reason=reason,
            reason_code=reason_code,
            rule=rule,
            decision_id=decision_id,
            guard=guard,
            approval=approval,
            receipt=receipt,
            until_ms=until_ms,
            resets_at_ms=resets_at_ms,
        )
        self.tampered = tampered
        self.expired = expired
        self.payload_hash = payload_hash


class GuardUnknownError(GuardOutcomeUnknownError):
    """Fail-closed non-retryable error raised when Guard's verdict or transport outcome is unknown.

    Subclasses :class:`GuardOutcomeUnknownError`. Callers MUST NOT blindly retry
    and MUST NOT invoke the underlying tool when this exception is raised.
    """

    retryable: bool = False
    non_retryable: bool = True

    def __init__(
        self,
        message: str,
        *,
        status: int = 0,
        service: str,
        path: str,
        code: str = "outcome_unknown",
        reason: str = "outcome unknown",
        reason_code: str | None = None,
        rule: str | None = None,
        decision_id: str | None = None,
        guard: dict[str, Any] | None = None,
        approval: str | None = None,
        receipt: str | None = None,
        payload_hash: str = "",
        cause: BaseException | None = None,
    ) -> None:
        super().__init__(
            message,
            status=status,
            service=service,
            path=path,
            code=code,
            reason=reason,
            reason_code=reason_code,
            rule=rule,
            decision_id=decision_id,
            guard=guard,
            approval=approval,
            receipt=receipt,
        )
        self.payload_hash = payload_hash
        self.cause = cause


class ApprovalRequiredInterrupt(GuardError):
    """Raised on HTTP 202 Held when no ``interrupt_fn`` is configured on the wrapper.

    Carries the full action-bound approval metadata (``approval_id``,
    ``payload_hash``, ``expires_at_ms``, and ``interrupt_payload``) so custom
    orchestrators or Google ADK tool loops can pause execution and resume after
    human sign-off.
    """

    retryable: bool = False
    non_retryable: bool = True

    def __init__(
        self,
        message: str,
        *,
        action: str,
        service: str,
        path: str,
        approval_id: str,
        payload_hash: str,
        interrupt_payload: dict[str, Any],
        expires_at_ms: int | None = None,
        reason: str = "held for human approval",
        rule: str | None = None,
        decision_id: str | None = None,
        guard: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            message,
            status=202,
            service=service,
            path=path,
            code="held_for_approval",
            reason=reason,
            rule=rule,
            decision_id=decision_id,
            guard=guard,
            approval=approval_id,
        )
        self.action = action
        self.approval_id = approval_id
        self.payload_hash = payload_hash
        self.expires_at_ms = expires_at_ms
        self.interrupt_payload = interrupt_payload


@dataclass(frozen=True)
class GuardReceipt:
    """Immutable Guard authorization receipt recorded after an authorized tool call."""

    action: str
    service: str
    path: str
    decision: str
    payload_hash: str
    idempotency_key: str
    status: int
    replayed: bool = False
    decision_id: str | None = None
    approval_id: str | None = None
    approver: str | None = None
    receipt: str | None = None

    def to_dict(self) -> dict[str, Any]:
        """Serialize receipt fields into a JSON-compatible dictionary."""
        out: dict[str, Any] = {
            "action": self.action,
            "service": self.service,
            "path": self.path,
            "decision": self.decision,
            "payload_hash": self.payload_hash,
            "idempotency_key": self.idempotency_key,
            "status": self.status,
            "replayed": self.replayed,
        }
        if self.decision_id is not None:
            out["decision_id"] = self.decision_id
        if self.approval_id is not None:
            out["approval_id"] = self.approval_id
        if self.approver is not None:
            out["approver"] = self.approver
        if self.receipt is not None:
            out["receipt"] = self.receipt
        return out


@dataclass(frozen=True)
class GuardedToolResult:
    """Explicit result container returned when ``wrap_result=True``."""

    output: Any
    receipt: GuardReceipt


def _canonical_json_bytes(value: Any) -> bytes:
    """Serialize *value* to compact, UTF-8 sorted-key canonical JSON bytes."""
    # Reject NaN/Infinity explicitly so hashes are portable across JSON engines.
    text = json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )
    return text.encode("utf-8")


def compute_action_payload_hash(
    action: str,
    arguments: Mapping[str, Any],
    idempotency_key: str = "",
) -> str:
    """Compute a deterministic action-bound SHA-256 digest (``sha256:<64-hex>``).

    Binding human approvals to this digest ensures an approval issued for one
    tool invocation (for example ``amount_cents=5000``) can never be replayed
    against mutated arguments (for example ``amount_cents=500000``).
    """
    if not isinstance(action, str) or not action.strip():
        raise ValueError("action must be a non-empty string")
    envelope = {
        "action": action,
        "idempotency_key": idempotency_key,
        "payload": dict(arguments),
    }
    digest = hashlib.sha256(_canonical_json_bytes(envelope)).hexdigest()
    return f"sha256:{digest}"


def _extract_guard_fields(response: GuardResponse) -> tuple[dict[str, Any] | None, str | None, str | None, str | None]:
    data = response.data
    guard = data.get("guard") if isinstance(data, dict) and isinstance(data.get("guard"), dict) else None
    detail = guard.get("detail") if isinstance(guard, dict) and isinstance(guard.get("detail"), dict) else {}
    rule = None
    if isinstance(guard, dict) and isinstance(guard.get("rule"), str):
        rule = guard["rule"]
    elif isinstance(detail.get("rule"), str):
        rule = detail["rule"]

    decision_id = None
    if isinstance(guard, dict):
        for key in ("decision_id", "id"):
            if isinstance(guard.get(key), str):
                decision_id = guard[key]
                break
    if decision_id is None and isinstance(detail.get("decision_id"), str):
        decision_id = detail["decision_id"]
    if decision_id is None:
        hdr = response.headers.get("guard-decision") or response.headers.get("x-geo-decision")
        if hdr:
            decision_id = hdr.strip()

    reason = None
    if isinstance(guard, dict) and isinstance(guard.get("reason"), str):
        reason = guard["reason"]
    elif isinstance(data, dict) and isinstance(data.get("reason"), str):
        reason = data["reason"]
    return guard, rule, decision_id, reason


class GuardedToolWrapper:
    """Orchestrator-agnostic callable wrapper enforcing ``geo-guard`` before a Python tool runs.

    Works directly with:
      - **LangGraph** by passing ``interrupt_fn=langgraph.types.interrupt``
      - **Google ADK** by passing the wrapped callable as a tool function
        (preserves ``__name__``, ``__doc__``, ``__annotations__``, and
        ``__signature__``)
      - Any plain Python agent tool dispatcher.
    """

    def __init__(
        self,
        fn: Callable[..., Any],
        *,
        guard_client: GuardClient,
        service: str,
        path: str,
        action: str | None = None,
        method: str = "POST",
        interrupt_fn: Callable[[dict[str, Any]], Any] | None = None,
        idempotency_key_fn: Callable[[Mapping[str, Any]], str] | None = None,
        requested_by: str | Sequence[str] | None = None,
        attach_receipt: bool = True,
        wrap_result: bool = False,
        now_ms: Callable[[], int] | None = None,
        timeout_ms: int | None = None,
    ) -> None:
        if not callable(fn):
            raise TypeError("fn must be callable")
        self._fn = fn
        self._signature = inspect.signature(fn)
        self.guard_client = guard_client
        self.service = service
        self.path = path
        self.action = action or getattr(fn, "__name__", "tool")
        self.method = method.upper()
        self.interrupt_fn = interrupt_fn
        self.idempotency_key_fn = idempotency_key_fn
        self.requested_by = requested_by
        self.attach_receipt = attach_receipt
        self.wrap_result = wrap_result
        self._now_ms = now_ms if now_ms is not None else (lambda: int(time.time() * 1000))
        self.timeout_ms = timeout_ms
        self.last_receipt: GuardReceipt | None = None

        # Preserve function metadata and signature for Google ADK / LangGraph
        # tool schema introspectors.
        functools.update_wrapper(self, fn)
        self.__signature__ = self._signature

    def _bind_arguments(self, args: tuple[Any, ...], kwargs: dict[str, Any]) -> dict[str, Any]:
        bound = self._signature.bind(*args, **kwargs)
        bound.apply_defaults()
        return dict(bound.arguments)

    def _format_output(self, output: Any, receipt: GuardReceipt) -> Any:
        self.last_receipt = receipt
        if self.wrap_result:
            return GuardedToolResult(output=output, receipt=receipt)
        if self.attach_receipt and isinstance(output, dict):
            # Return a shallow copy so callers' original dicts are never mutated unexpectedly.
            annotated = dict(output)
            annotated[GUARD_RECEIPT_KEY] = receipt.to_dict()
            return annotated
        return output

    def _verify_resumed_approval(
        self,
        resumed: Any,
        *,
        approval_id: str,
        payload_hash: str,
        expires_at_ms: int | None,
    ) -> str | None:
        if not isinstance(resumed, Mapping):
            raise GuardUnknownError(
                f"Resume value for approval {approval_id!r} must be a mapping; failing closed.",
                status=202,
                service=self.service,
                path=self.path,
                code="invalid_resume_payload",
                reason="invalid approval resume payload",
                approval=approval_id,
                payload_hash=payload_hash,
            )

        # Verify approval_id and action-bound payload_hash BEFORE honoring any
        # decision so a stale or tampered resume payload can never run the tool.
        resumed_approval_id = str(resumed.get("approval_id") or "").strip()
        if resumed_approval_id != approval_id:
            raise GuardBlockedError(
                f"Resumed approval_id {resumed_approval_id!r} does not match held approval {approval_id!r}.",
                status=403,
                service=self.service,
                path=self.path,
                code="approval_id_mismatch",
                reason="approval id mismatch on resume",
                reason_code="approval_id_mismatch",
                approval=approval_id,
                tampered=True,
                payload_hash=payload_hash,
            )

        resumed_hash = resumed.get("payload_hash")
        if not isinstance(resumed_hash, str) or not resumed_hash or not hmac.compare_digest(
            resumed_hash, payload_hash
        ):
            raise GuardBlockedError(
                f"Resumed payload_hash {resumed_hash!r} does not match action digest {payload_hash!r}.",
                status=403,
                service=self.service,
                path=self.path,
                code="payload_hash_mismatch",
                reason="payload hash mismatch on resume (tampered approval)",
                reason_code="payload_hash_mismatch",
                approval=approval_id,
                tampered=True,
                payload_hash=payload_hash,
            )

        decision = str(resumed.get("decision") or "").strip().lower()
        if decision == "approved":
            if expires_at_ms is not None and expires_at_ms > 0 and self._now_ms() >= expires_at_ms:
                raise GuardBlockedError(
                    f"Approval {approval_id!r} expired before resume.",
                    status=202,
                    service=self.service,
                    path=self.path,
                    code="approval_expired",
                    reason="approval expired before resume",
                    reason_code="approval_expired",
                    approval=approval_id,
                    expired=True,
                    payload_hash=payload_hash,
                )
            approver_raw = resumed.get("approver")
            return str(approver_raw).strip() if isinstance(approver_raw, str) and approver_raw.strip() else None

        if decision == "denied":
            reason = str(resumed.get("reason") or "").strip() or "human approver denied the action"
            raise GuardBlockedError(
                reason,
                status=403,
                service=self.service,
                path=self.path,
                code="refused_by_policy",
                reason=reason,
                reason_code="denied_by_approver",
                approval=approval_id,
                denied_by_approver=True,
                payload_hash=payload_hash,
            )

        if decision == "expired":
            reason = str(resumed.get("reason") or "").strip() or "approval expired without decision"
            raise GuardBlockedError(
                reason,
                status=202,
                service=self.service,
                path=self.path,
                code="approval_expired",
                reason=reason,
                reason_code="approval_expired",
                approval=approval_id,
                expired=True,
                payload_hash=payload_hash,
            )

        # Never silently auto-approve missing or unrecognized decisions.
        raise GuardUnknownError(
            f"Unrecognized approval decision {decision!r} for {approval_id!r}; failing closed.",
            status=202,
            service=self.service,
            path=self.path,
            code="unknown_approval_decision",
            reason="unrecognized approval decision on resume",
            approval=approval_id,
            payload_hash=payload_hash,
        )

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        """Check Guard policy for the bound tool call, handle 202 holds, and invoke ``fn`` if authorized."""
        bound_args = self._bind_arguments(args, kwargs)
        idempotency_key = (
            self.idempotency_key_fn(bound_args)
            if self.idempotency_key_fn is not None
            else ""
        )
        try:
            payload_hash = compute_action_payload_hash(
                self.action, bound_args, idempotency_key=idempotency_key
            )
        except (TypeError, ValueError) as exc:
            raise GuardUnknownError(
                f"Failed to compute action-bound payload hash for {self.action!r}: {exc}",
                status=0,
                service=self.service,
                path=self.path,
                code="invalid_payload",
                reason=str(exc),
                cause=exc,
            ) from exc

        req_headers: dict[str, str] = {
            "X-Geometer-Action": self.action,
            "X-Geometer-Payload-SHA256": payload_hash,
        }
        if idempotency_key:
            req_headers["Idempotency-Key"] = idempotency_key

        request_body = {
            "action": self.action,
            "idempotency_key": idempotency_key,
            "payload_hash": payload_hash,
            "payload": bound_args,
        }

        # Single check with wait_for_approval=False: never block worker threads in
        # a polling loop, and never blind-retry on transport or unknown errors.
        try:
            response = self.guard_client.call(
                self.service,
                self.path,
                method=self.method,
                body=request_body,
                headers=req_headers,
                requested_by=self.requested_by,
                wait_for_approval=False,
                timeout_ms=self.timeout_ms,
            )
        except GuardDeniedError as exc:
            raise GuardBlockedError(
                str(exc),
                status=exc.status,
                service=exc.service,
                path=exc.path,
                code=exc.code,
                reason=exc.reason,
                reason_code=exc.reason_code,
                rule=exc.rule,
                decision_id=exc.decision_id,
                guard=exc.guard,
                approval=exc.approval,
                receipt=exc.receipt,
                until_ms=exc.until_ms,
                resets_at_ms=exc.resets_at_ms,
                denied_by_approver=exc.denied_by_approver,
                payload_hash=payload_hash,
            ) from exc
        except GuardOutcomeUnknownError as exc:
            raise GuardUnknownError(
                str(exc),
                status=exc.status,
                service=exc.service,
                path=exc.path,
                code=exc.code,
                reason=exc.reason,
                reason_code=exc.reason_code,
                rule=exc.rule,
                decision_id=exc.decision_id,
                guard=exc.guard,
                approval=exc.approval,
                receipt=exc.receipt,
                payload_hash=payload_hash,
                cause=exc,
            ) from exc
        except (
            GuardApprovalExpiredError,
            GuardAuthError,
            GuardBusyError,
            GuardConflictError,
            GuardError,
            urllib.error.URLError,
            TimeoutError,
            OSError,
        ) as exc:
            # Any transport failure, timeout, or non-allow Guard error fails closed
            # without calling the wrapped tool and without retrying.
            status = getattr(exc, "status", 0)
            code = getattr(exc, "code", "transport_error")
            reason = getattr(exc, "reason", str(exc) or "transport error")
            raise GuardUnknownError(
                f"Guard check for {self.action!r} failed closed ({code}): {reason}",
                status=status,
                service=self.service,
                path=self.path,
                code=code,
                reason=reason,
                payload_hash=payload_hash,
                cause=exc,
            ) from exc

        guard, rule, decision_id, reason = _extract_guard_fields(response)

        # HTTP 202 Held -> pause via LangGraph interrupt_fn or raise ApprovalRequiredInterrupt.
        if response.held or response.status == 202:
            approval_id = (response.approval or "").strip()
            if not approval_id:
                raise GuardUnknownError(
                    f"Guard held {self.action!r} without an approval id (prior unknown outcome).",
                    status=202,
                    service=self.service,
                    path=self.path,
                    code="outcome_unknown",
                    reason=reason or "earlier attempt has unknown outcome",
                    rule=rule,
                    decision_id=decision_id,
                    guard=guard,
                    payload_hash=payload_hash,
                )

            interrupt_payload: dict[str, Any] = {
                "kind": APPROVAL_INTERRUPT_KIND,
                "action": self.action,
                "service": self.service,
                "path": self.path,
                "approval_id": approval_id,
                "payload_hash": payload_hash,
                "idempotency_key": idempotency_key,
                "expires_at_ms": response.expires_at_ms,
                "arguments": bound_args,
                "reason": reason or "held for human approval",
                "rule": rule,
            }

            if self.interrupt_fn is None:
                raise ApprovalRequiredInterrupt(
                    f"Action {self.action!r} held pending human approval {approval_id!r}.",
                    action=self.action,
                    service=self.service,
                    path=self.path,
                    approval_id=approval_id,
                    payload_hash=payload_hash,
                    interrupt_payload=interrupt_payload,
                    expires_at_ms=response.expires_at_ms,
                    reason=reason or "held for human approval",
                    rule=rule,
                    decision_id=decision_id,
                    guard=guard,
                )

            resumed = self.interrupt_fn(interrupt_payload)
            approver = self._verify_resumed_approval(
                resumed,
                approval_id=approval_id,
                payload_hash=payload_hash,
                expires_at_ms=response.expires_at_ms,
            )

            output = self._fn(*args, **kwargs)
            receipt_obj = GuardReceipt(
                action=self.action,
                service=self.service,
                path=self.path,
                decision="approved",
                payload_hash=payload_hash,
                idempotency_key=idempotency_key,
                status=response.status,
                replayed=response.replayed,
                decision_id=decision_id,
                approval_id=approval_id,
                approver=approver,
                receipt=response.receipt,
            )
            return self._format_output(output, receipt_obj)

        # HTTP 5xx or unexpected non-2xx -> fail closed, never invoke tool.
        if not response.ok:
            raise GuardUnknownError(
                f"Guard returned HTTP {response.status} for {self.action!r}; failing closed.",
                status=response.status,
                service=self.service,
                path=self.path,
                code=f"http_{response.status}",
                reason=reason or f"unexpected HTTP {response.status}",
                rule=rule,
                decision_id=decision_id,
                guard=guard,
                payload_hash=payload_hash,
            )

        # Verify Guard response did not embed a contradictory non-allow decision.
        if isinstance(guard, dict):
            g_decision = str(guard.get("decision") or "").strip().lower()
            if g_decision in ("hold", "deny", "unknown"):
                raise GuardUnknownError(
                    f"HTTP {response.status} contained contradictory Guard decision {g_decision!r}.",
                    status=response.status,
                    service=self.service,
                    path=self.path,
                    code="inconsistent_decision",
                    reason=f"contradictory Guard decision {g_decision!r}",
                    rule=rule,
                    decision_id=decision_id,
                    guard=guard,
                    payload_hash=payload_hash,
                )

        # 200 Allowed -> execute wrapped tool and attach Guard receipt metadata.
        output = self._fn(*args, **kwargs)
        receipt_val = response.receipt
        if receipt_val is None and isinstance(response.data, dict) and isinstance(response.data.get("receipt"), str):
            receipt_val = response.data["receipt"]
        receipt_obj = GuardReceipt(
            action=self.action,
            service=self.service,
            path=self.path,
            decision="allow",
            payload_hash=payload_hash,
            idempotency_key=idempotency_key,
            status=response.status,
            replayed=response.replayed,
            decision_id=decision_id,
            approval_id=response.approval,
            receipt=receipt_val,
        )
        return self._format_output(output, receipt_obj)


def guarded_tool(
    *,
    guard_client: GuardClient,
    service: str,
    path: str,
    action: str | None = None,
    method: str = "POST",
    interrupt_fn: Callable[[dict[str, Any]], Any] | None = None,
    idempotency_key_fn: Callable[[Mapping[str, Any]], str] | None = None,
    requested_by: str | Sequence[str] | None = None,
    attach_receipt: bool = True,
    wrap_result: bool = False,
    now_ms: Callable[[], int] | None = None,
    timeout_ms: int | None = None,
) -> Callable[[Callable[..., Any]], GuardedToolWrapper]:
    """Decorator wrapping a Python tool function in a :class:`GuardedToolWrapper`.

    Example (LangGraph)::

        from langgraph.types import interrupt
        from geometer_guard_client import create_guard_client, guarded_tool

        @guarded_tool(
            guard_client=guard,
            service="payments",
            path="/v1/refunds",
            action="payments.refund",
            interrupt_fn=interrupt,
        )
        def issue_refund(order_id: str, amount_cents: int) -> dict:
            return {"order_id": order_id, "refunded": amount_cents}
    """

    def decorator(fn: Callable[..., Any]) -> GuardedToolWrapper:
        return GuardedToolWrapper(
            fn,
            guard_client=guard_client,
            service=service,
            path=path,
            action=action,
            method=method,
            interrupt_fn=interrupt_fn,
            idempotency_key_fn=idempotency_key_fn,
            requested_by=requested_by,
            attach_receipt=attach_receipt,
            wrap_result=wrap_result,
            now_ms=now_ms,
            timeout_ms=timeout_ms,
        )

    return decorator


__all__ = [
    "APPROVAL_INTERRUPT_KIND",
    "GUARD_RECEIPT_KEY",
    "ApprovalRequiredInterrupt",
    "GuardBlockedError",
    "GuardReceipt",
    "GuardUnknownError",
    "GuardedToolResult",
    "GuardedToolWrapper",
    "compute_action_payload_hash",
    "guarded_tool",
]
