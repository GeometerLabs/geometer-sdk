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

__all__ = [
    "GuardApprovalExpiredError",
    "GuardAuthError",
    "GuardBusyError",
    "GuardClient",
    "GuardConflictError",
    "GuardDeniedError",
    "GuardError",
    "GuardOutcomeUnknownError",
    "GuardResponse",
    "HeldNotice",
    "ParsedCredentialsEnv",
    "RawHttpResponse",
    "create_guard_client",
    "guard_service_url",
    "load_credentials_env",
    "parse_credentials_env",
]

__version__ = "0.1.0"
