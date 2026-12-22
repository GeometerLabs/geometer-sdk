"""Zero-dependency Python client for BYO agents calling geo-guard."""

from .client import (
    GuardClient,
    GuardResponse,
    HeldNotice,
    ParsedCredentialsEnv,
    RawHttpResponse,
    create_guard_client,
    guard_service_url,
    load_credentials_env,
    parse_credentials_env,
)
from .errors import (
    GuardApprovalExpiredError,
    GuardAuthError,
    GuardBusyError,
    GuardConflictError,
    GuardDeniedError,
    GuardError,
    GuardOutcomeUnknownError,
)
from .orchestrators import (
    APPROVAL_INTERRUPT_KIND,
    GUARD_RECEIPT_KEY,
    ApprovalRequiredInterrupt,
    GuardBlockedError,
    GuardReceipt,
    GuardUnknownError,
    GuardedToolResult,
    GuardedToolWrapper,
    compute_action_payload_hash,
    guarded_tool,
)

__all__ = [
    "APPROVAL_INTERRUPT_KIND",
    "GUARD_RECEIPT_KEY",
    "ApprovalRequiredInterrupt",
    "GuardApprovalExpiredError",
    "GuardAuthError",
    "GuardBlockedError",
    "GuardBusyError",
    "GuardClient",
    "GuardConflictError",
    "GuardDeniedError",
    "GuardError",
    "GuardOutcomeUnknownError",
    "GuardReceipt",
    "GuardResponse",
    "GuardUnknownError",
    "GuardedToolResult",
    "GuardedToolWrapper",
    "HeldNotice",
    "ParsedCredentialsEnv",
    "RawHttpResponse",
    "compute_action_payload_hash",
    "create_guard_client",
    "guard_service_url",
    "guarded_tool",
    "load_credentials_env",
    "parse_credentials_env",
]

__version__ = "0.1.0"
