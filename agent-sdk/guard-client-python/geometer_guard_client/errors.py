"""Typed fail-closed exceptions for geometer-guard-client."""

from __future__ import annotations

from typing import Any


class GuardError(Exception):
    """Base exception for all Guard client errors."""

    def __init__(
        self,
        message: str,
        *,
        status: int,
        service: str,
        path: str,
        code: str,
        reason: str,
        reason_code: str | None = None,
        rule: str | None = None,
        decision_id: str | None = None,
        guard: dict[str, Any] | None = None,
        approval: str | None = None,
        receipt: str | None = None,
        until_ms: int | None = None,
        resets_at_ms: int | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.service = service
        self.path = path
        self.code = code
        self.reason = reason
        self.reason_code = reason_code
        self.rule = rule
        self.decision_id = decision_id
        self.guard = guard
        self.approval = approval
        self.receipt = receipt
        self.until_ms = until_ms
        self.resets_at_ms = resets_at_ms


class GuardDeniedError(GuardError):
    """Raised on HTTP 403 when a policy rule or named approver denies a call.

    Check ``denied_by_approver`` to distinguish human denial from policy refusal.
    """

    def __init__(
        self,
        message: str,
        *,
        denied_by_approver: bool,
        status: int = 403,
        service: str,
        path: str,
        code: str,
        reason: str,
        reason_code: str | None = None,
        rule: str | None = None,
        decision_id: str | None = None,
        guard: dict[str, Any] | None = None,
        approval: str | None = None,
        receipt: str | None = None,
        until_ms: int | None = None,
        resets_at_ms: int | None = None,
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
            until_ms=until_ms,
            resets_at_ms=resets_at_ms,
        )
        self.denied_by_approver = denied_by_approver


class GuardOutcomeUnknownError(GuardError):
    """Raised on HTTP 504 (``guard-outcome: unknown`` / ``code: outcome_unknown``)
    or an unknown-outcome 202 hold (``approval: null``).

    Callers MUST NOT blindly retry: the upstream side effect may have already happened.
    """

    retryable: bool = False


class GuardApprovalExpiredError(GuardError):
    """Raised when a held approval reaches ``expires_at_ms`` without a decision.

    No request is ever sent at or after ``expires_at_ms``.
    """

    def __init__(
        self,
        message: str,
        *,
        expires_at_ms: int,
        status: int = 202,
        service: str,
        path: str,
        code: str = "approval_expired",
        reason: str = "approval window expired",
        reason_code: str | None = None,
        rule: str | None = None,
        decision_id: str | None = None,
        guard: dict[str, Any] | None = None,
        approval: str | None = None,
        receipt: str | None = None,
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
        self.expires_at_ms = expires_at_ms


class GuardConflictError(GuardError):
    """Raised on HTTP 409 conflict (e.g. duplicate intent with different parameters or ``already_done``)."""

    def __init__(
        self,
        message: str,
        *,
        already_done: bool = False,
        confirmed_by: str | None = None,
        provider_status: int | None = None,
        status: int = 409,
        service: str,
        path: str,
        code: str = "conflict",
        reason: str = "conflict",
        reason_code: str | None = None,
        rule: str | None = None,
        decision_id: str | None = None,
        guard: dict[str, Any] | None = None,
        approval: str | None = None,
        receipt: str | None = None,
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
        self.already_done = already_done
        self.confirmed_by = confirmed_by
        self.provider_status = provider_status


class GuardAuthError(GuardError):
    """Raised when Guard returns 401 Unauthorized (even after reloading credentials) or no token is configured."""


class GuardBusyError(GuardError):
    """Raised on HTTP 503 when Guard is busy, draining, killed, or self-check failed."""

    def __init__(
        self,
        message: str,
        *,
        retry_after: float | None = None,
        status: int = 503,
        service: str,
        path: str,
        code: str = "guard_unavailable",
        reason: str = "guard busy or unavailable",
        reason_code: str | None = None,
        rule: str | None = None,
        decision_id: str | None = None,
        guard: dict[str, Any] | None = None,
        approval: str | None = None,
        receipt: str | None = None,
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
        self.retry_after = retry_after
