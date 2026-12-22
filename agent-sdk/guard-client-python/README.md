# `geometer-guard-client`

Zero-dependency Python 3.11+ client for BYO agents calling `geo-guard` (standard library only).

## What it handles

- **Credentials & rotation overlap**: loads `secrets/agents/<name>/credentials.env` (via `GEOMETER_CREDENTIALS_FILE`), `GEOMETER_<KIND>_URL` / `GEOMETER_<KIND>_CREDENTIAL`, or explicit `base_url` + `token` / `token_file`. Automatically reloads credential files on mtime change and retries once after reload on HTTP `401`.
- **Multi-approver requester exclusion (B37/D82)**: attaches `Geo-Requested-By` (single approver ID or sequence of IDs) so Guard prevents the requester from approving or denying their own call.
- **HTTP `202` approval polling**: keeps the held `approval` ID and `expires_at_ms` from Guard's clock, calls `on_held`, polls with the identical call until approved, stops strictly before `expires_at_ms` (`GuardApprovalExpiredError`), and never retries when `approval` is `None` (`GuardOutcomeUnknownError`).
- **Fail-closed typed exceptions**:
  - `GuardDeniedError` on HTTP `403` (`denied_by_approver`, `rule`, `reason`, `decision_id`, `until_ms`, `resets_at_ms`).
  - `GuardOutcomeUnknownError` on HTTP `504` / `guard-outcome: unknown` or unknown-outcome `202` holds (`approval: null`) — never retried (`retryable = False`).
  - `GuardApprovalExpiredError` when `expires_at_ms` is reached without a decision.
  - `GuardConflictError` on HTTP `409` (exposing `already_done`, `confirmed_by`, `provider_status`).
  - `GuardAuthError` on HTTP `401` and `GuardBusyError` on HTTP `503` (exposing `retry_after`).
- **LangGraph / Google ADK tool wrapper (`geometer_guard_client.orchestrators`)**: `GuardedToolWrapper` and `@guarded_tool(...)` with action-bound SHA-256 payload hashing, LangGraph `interrupt_fn` support, `ApprovalRequiredInterrupt`, preserved `inspect.signature` for Google ADK, and fail-closed `GuardBlockedError` / `GuardUnknownError`.

## Quick example

```python
import os
from geometer_guard_client import (
    GuardDeniedError,
    GuardOutcomeUnknownError,
    create_guard_client,
)

guard = create_guard_client(
    credentials_file=os.environ.get("GEOMETER_CREDENTIALS_FILE"),
)

try:
    res = guard.razorpay(
        "/v1/payments/pay_123/refund",
        method="POST",
        body={"amount": 20000, "receipt": "booking-42"},
        receipt="booking-42",
        requested_by="asha",
        on_held=lambda notice: print(
            f"Waiting for approval {notice.approval} until {notice.expires_at_ms}"
        ),
    )
    print("Refund complete:", res.data, "replayed:", res.replayed)
except GuardDeniedError as err:
    if err.denied_by_approver:
        print("Approver denied the refund — stopping.")
    else:
        print(f"Policy refused ({err.rule}): {err.reason}")
except GuardOutcomeUnknownError:
    print("Upstream outcome unknown — do not retry; hand to operator.")
```

## Running tests

```bash
python3 -m unittest discover -s tests
```
