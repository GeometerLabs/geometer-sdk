"""Zero-dependency Python client for BYO agents calling geo-guard."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import os
import re
import time
from typing import Any, Callable, Mapping, Protocol, Sequence
import urllib.error
import urllib.parse
import urllib.request

from .errors import (
    GuardApprovalExpiredError,
    GuardAuthError,
    GuardBusyError,
    GuardConflictError,
    GuardDeniedError,
    GuardError,
    GuardOutcomeUnknownError,
)


_ENV_PART_RE = re.compile(r"[^A-Z0-9]")
_URL_ENV_RE = re.compile(r"^GEOMETER_([A-Z0-9_]+)_URL$")
_CRED_ENV_RE = re.compile(r"^GEOMETER_([A-Z0-9_]+)_CREDENTIAL$")
_INT_STR_RE = re.compile(r"^\d{1,16}$")
_ABS_URL_RE = re.compile(r"^https?://", re.IGNORECASE)


def _env_part(service: str) -> str:
    return _ENV_PART_RE.sub("_", service.upper())


def _service_from_env_part(part: str) -> str:
    return part.lower().replace("_", "-")


def _to_ms(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and value >= 0:
        return value
    if isinstance(value, float) and value >= 0 and value == int(value):
        return int(value)
    if isinstance(value, str) and _INT_STR_RE.match(value):
        return int(value)
    return None


def _parse_retry_after(headers: Mapping[str, str], guard: dict[str, Any] | None) -> float | None:
    raw = _header_get(headers, "retry-after")
    if raw is not None:
        raw = raw.strip()
        try:
            val = float(raw)
            if val >= 0:
                return val
        except ValueError:
            pass
    if isinstance(guard, dict):
        detail = guard.get("detail")
        if isinstance(detail, dict):
            for key in ("retry_after_s", "retry_after", "retry_after_seconds"):
                v = detail.get(key)
                if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0:
                    return float(v)
    return None


def _header_get(headers: Mapping[str, str], name: str) -> str | None:
    target = name.lower()
    for k, v in headers.items():
        if k.lower() == target:
            return v
    return None


def _extract_rule_and_decision(
    guard: dict[str, Any] | None, headers: Mapping[str, str]
) -> tuple[str | None, str | None]:
    rule: str | None = None
    decision_id: str | None = None
    if isinstance(guard, dict):
        detail = guard.get("detail")
        if isinstance(guard.get("rule"), str):
            rule = guard["rule"]
        elif isinstance(detail, dict) and isinstance(detail.get("rule"), str):
            rule = detail["rule"]

        for key in ("decision_id", "id"):
            if isinstance(guard.get(key), str):
                decision_id = guard[key]
                break
        if decision_id is None and isinstance(detail, dict):
            for key in ("decision_id", "decision"):
                if isinstance(detail.get(key), str):
                    decision_id = detail[key]
                    break
    if decision_id is None:
        hdr = _header_get(headers, "guard-decision") or _header_get(headers, "x-geo-decision")
        if hdr:
            decision_id = hdr.strip()
    return rule, decision_id


def _format_requested_by(requested_by: str | Sequence[str] | None) -> str | None:
    if requested_by is None:
        return None
    if isinstance(requested_by, str):
        cleaned = requested_by.strip()
        return cleaned or None
    parts = [str(item).strip() for item in requested_by if str(item).strip()]
    return ", ".join(parts) if parts else None


@dataclass(frozen=True)
class ParsedCredentialsEnv:
    """Parsed contents of a Geometer ``credentials.env`` file."""

    urls: dict[str, str] = field(default_factory=dict)
    tokens: dict[str, str] = field(default_factory=dict)
    shared_token: str | None = None


def parse_credentials_env(text: str) -> ParsedCredentialsEnv:
    """Parse a ``credentials.env`` file written by ``geometer agent add`` / ``geometer agent rotate``."""
    urls: dict[str, str] = {}
    tokens: dict[str, str] = {}
    shared_token: str | None = None

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        eq = line.find("=")
        if eq <= 0:
            continue
        key = line[:eq].strip()
        val = line[eq + 1 :].strip()
        if (val.startswith('"') and val.endswith('"')) or (
            val.startswith("'") and val.endswith("'")
        ):
            if len(val) >= 2:
                val = val[1:-1]
        if key == "GEOMETER_CREDENTIAL" and val:
            shared_token = val
            continue
        url_match = _URL_ENV_RE.match(key)
        if url_match and val:
            svc = _service_from_env_part(url_match.group(1))
            urls[svc] = val.rstrip("/")
            continue
        cred_match = _CRED_ENV_RE.match(key)
        if cred_match and val:
            svc = _service_from_env_part(cred_match.group(1))
            tokens[svc] = val

    return ParsedCredentialsEnv(urls=urls, tokens=tokens, shared_token=shared_token)


def load_credentials_env(file_path: str | os.PathLike[str]) -> ParsedCredentialsEnv:
    """Read and parse a ``credentials.env`` file from disk."""
    with open(file_path, "r", encoding="utf-8") as fh:
        return parse_credentials_env(fh.read())


def guard_service_url(server_base_url: str, agent: str, service: str) -> str:
    """Build the default Guard route URL ``/g/<agent>/<service>``."""
    clean_base = server_base_url.rstrip("/")
    clean_agent = urllib.parse.quote(agent, safe="")
    clean_service = urllib.parse.quote(service, safe="")
    return f"{clean_base}/g/{clean_agent}/{clean_service}"


@dataclass(frozen=True)
class HeldNotice:
    """Metadata passed to ``on_held`` when Guard holds a call (HTTP 202)."""

    service: str
    path: str
    approval: str
    expires_at_ms: int
    receipt: str | None = None
    reason: str | None = None


@dataclass(frozen=True)
class RawHttpResponse:
    """Minimal HTTP response returned by an injectable ``request_fn``."""

    status: int
    headers: Mapping[str, str] = field(default_factory=dict)
    body: bytes | str = b""


@dataclass(frozen=True)
class GuardResponse:
    """Result returned by ``GuardClient.call``."""

    status: int
    ok: bool
    held: bool
    replayed: bool
    data: Any
    headers: dict[str, str]
    approval: str | None = None
    expires_at_ms: int | None = None
    receipt: str | None = None


class HttpOpener(Protocol):
    """Protocol compatible with ``urllib.request.OpenerDirector``."""

    def open(self, fullurl: urllib.request.Request, timeout: float | None = None) -> Any: ...


RequestFn = Callable[
    [str, str, dict[str, str], bytes | None, float],
    RawHttpResponse | tuple[int, Mapping[str, str], bytes | str],
]


class GuardClient:
    """Zero-dependency client for BYO Python agents talking to ``geo-guard``."""

    def __init__(
        self,
        *,
        credentials_file: str | os.PathLike[str] | None = None,
        server_base_url: str | None = None,
        agent: str | None = None,
        base_url: str | None = None,
        base_urls: Mapping[str, str] | None = None,
        token: str | None = None,
        tokens: Mapping[str, str] | None = None,
        token_file: str | os.PathLike[str] | None = None,
        shared_token: str | None = None,
        requested_by: str | Sequence[str] | None = None,
        env: Mapping[str, str] | None = None,
        opener: HttpOpener | None = None,
        request_fn: RequestFn | None = None,
        now_ms: Callable[[], int] | None = None,
        sleep_ms: Callable[[int], None] | None = None,
        poll_interval_ms: int = 2_000,
        expiry_buffer_ms: int = 1_500,
        timeout_ms: int = 20_000,
    ) -> None:
        self._env: Mapping[str, str] = env if env is not None else os.environ
        cred_from_env = self._env.get("GEOMETER_CREDENTIALS_FILE")
        self._credentials_file: str | None = (
            os.fspath(credentials_file)
            if credentials_file is not None
            else (cred_from_env if cred_from_env else None)
        )
        self._token_file: str | None = os.fspath(token_file) if token_file is not None else None
        self._server_base_url = server_base_url
        self._agent = agent
        self._explicit_base_url = base_url.rstrip("/") if base_url else None
        self._explicit_urls: dict[str, str] = {
            k.lower(): v.rstrip("/") for k, v in (base_urls or {}).items()
        }
        self._explicit_tokens: dict[str, str] = {
            k.lower(): v for k, v in (tokens or {}).items()
        }
        self._explicit_shared_token = token or shared_token
        self._default_requested_by = requested_by
        self._opener = opener
        self._request_fn = request_fn
        self._now_ms = now_ms if now_ms is not None else (lambda: int(time.time() * 1000))
        self._sleep_ms = sleep_ms if sleep_ms is not None else (lambda ms: time.sleep(ms / 1000.0))
        self._poll_interval_ms = poll_interval_ms
        self._expiry_buffer_ms = expiry_buffer_ms
        self._timeout_ms = timeout_ms

        self._cached_file_mtime_ns: int = -1
        self._cached_file_creds = ParsedCredentialsEnv()
        self._cached_token_file_mtime_ns: int = -1
        self._cached_token_file_value: str | None = None

    def reload_credentials(self, force: bool = False) -> ParsedCredentialsEnv:
        """Reload ``credentials.env`` if its mtime changed or when forced (e.g. after a 401)."""
        if not self._credentials_file:
            return self._cached_file_creds
        try:
            st = os.stat(self._credentials_file)
            mtime_ns = st.st_mtime_ns
            if force or mtime_ns != self._cached_file_mtime_ns:
                self._cached_file_creds = load_credentials_env(self._credentials_file)
                self._cached_file_mtime_ns = mtime_ns
        except OSError:
            if force:
                self._cached_file_creds = ParsedCredentialsEnv()
                self._cached_file_mtime_ns = -1
        return self._cached_file_creds

    def _reload_token_file(self, force: bool = False) -> str | None:
        if not self._token_file:
            return None
        try:
            st = os.stat(self._token_file)
            mtime_ns = st.st_mtime_ns
            if force or mtime_ns != self._cached_token_file_mtime_ns:
                with open(self._token_file, "r", encoding="utf-8") as fh:
                    val = fh.read().strip()
                self._cached_token_file_value = val or None
                self._cached_token_file_mtime_ns = mtime_ns
        except OSError:
            if force:
                self._cached_token_file_value = None
                self._cached_token_file_mtime_ns = -1
        return self._cached_token_file_value

    def resolve_base_url(self, service: str) -> str:
        """Resolve the base URL for a Guard service."""
        key = service.lower()
        if key in self._explicit_urls and self._explicit_urls[key]:
            return self._explicit_urls[key]
        if self._explicit_base_url:
            return self._explicit_base_url
        creds = self.reload_credentials(False)
        if key in creds.urls and creds.urls[key]:
            return creds.urls[key]
        from_env = (self._env.get(f"GEOMETER_{_env_part(service)}_URL") or "").strip()
        if from_env:
            return from_env.rstrip("/")
        if self._server_base_url and self._agent:
            return guard_service_url(self._server_base_url, self._agent, key)
        raise GuardError(
            f'No Guard URL configured for service "{service}". '
            f"Set credentials_file, base_url, base_urls[{key!r}], "
            f"GEOMETER_{_env_part(service)}_URL, or server_base_url + agent.",
            status=0,
            service=service,
            path="",
            code="missing_url",
            reason="missing Guard URL",
        )

    def resolve_token(self, service: str, force_reload: bool = False) -> str:
        """Resolve the bearer token for a Guard service."""
        key = service.lower()
        if key in self._explicit_tokens and self._explicit_tokens[key]:
            return self._explicit_tokens[key]
        file_tok = self._reload_token_file(force_reload)
        if file_tok:
            return file_tok
        creds = self.reload_credentials(force_reload)
        if key in creds.tokens and creds.tokens[key]:
            return creds.tokens[key]
        from_env = (self._env.get(f"GEOMETER_{_env_part(service)}_CREDENTIAL") or "").strip()
        if from_env:
            return from_env
        if self._explicit_shared_token:
            return self._explicit_shared_token
        if creds.shared_token:
            return creds.shared_token
        shared_env = (self._env.get("GEOMETER_CREDENTIAL") or "").strip()
        if shared_env:
            return shared_env
        raise GuardAuthError(
            f'No Guard bearer token found for service "{service}".',
            status=401,
            service=service,
            path="",
            code="missing_credential",
            reason="missing Guard bearer token",
        )

    def _transport(
        self,
        method: str,
        url: str,
        headers: dict[str, str],
        body: bytes | None,
        timeout_sec: float,
    ) -> tuple[int, dict[str, str], bytes]:
        if self._request_fn is not None:
            raw = self._request_fn(method, url, headers, body, timeout_sec)
            if isinstance(raw, RawHttpResponse):
                status, resp_headers, resp_body = raw.status, raw.headers, raw.body
            else:
                status, resp_headers, resp_body = raw
            body_bytes = (
                resp_body.encode("utf-8") if isinstance(resp_body, str) else bytes(resp_body)
            )
            return int(status), {str(k).lower(): str(v) for k, v in resp_headers.items()}, body_bytes

        req = urllib.request.Request(url=url, data=body, headers=headers, method=method)
        try:
            if self._opener is not None:
                resp = self._opener.open(req, timeout=timeout_sec)
            else:
                resp = urllib.request.urlopen(req, timeout=timeout_sec)
            with resp:
                status = getattr(resp, "status", resp.getcode())
                resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                body_bytes = resp.read()
                return int(status), resp_headers, body_bytes
        except urllib.error.HTTPError as exc:
            try:
                body_bytes = exc.read()
            finally:
                exc.close()
            resp_headers = {k.lower(): v for k, v in (exc.headers.items() if exc.headers else [])}
            return int(exc.code), resp_headers, body_bytes

    def call(
        self,
        service: str,
        path: str,
        *,
        method: str | None = None,
        body: Any = None,
        headers: Mapping[str, str] | None = None,
        receipt: str | None = None,
        requested_by: str | Sequence[str] | None = None,
        wait_for_approval: bool = True,
        poll_interval_ms: int | None = None,
        expiry_buffer_ms: int | None = None,
        on_held: Callable[[HeldNotice], None] | None = None,
        timeout_ms: int | None = None,
    ) -> GuardResponse:
        """Call a Guard-protected service path with 401 rotation reload, 202 polling, and fail-closed errors."""
        is_absolute = bool(_ABS_URL_RE.match(path))
        normalized_path = path if is_absolute else (path if path.startswith("/") else f"/{path}")
        target_url = path if is_absolute else f"{self.resolve_base_url(service)}{normalized_path}"
        resolved_method = (method or ("POST" if body is not None else "GET")).upper()

        serialized_body: bytes | None
        if body is None:
            serialized_body = None
        elif isinstance(body, bytes):
            serialized_body = body
        elif isinstance(body, str):
            serialized_body = body.encode("utf-8")
        else:
            serialized_body = json.dumps(body, separators=(",", ":")).encode("utf-8")

        effective_poll_ms = max(10, poll_interval_ms if poll_interval_ms is not None else self._poll_interval_ms)
        effective_buffer_ms = max(0, expiry_buffer_ms if expiry_buffer_ms is not None else self._expiry_buffer_ms)
        effective_timeout_sec = (timeout_ms if timeout_ms is not None else self._timeout_ms) / 1000.0
        effective_requested_by = _format_requested_by(
            requested_by if requested_by is not None else self._default_requested_by
        )

        def send_once(force_reload_token: bool) -> tuple[str, int, dict[str, str], Any]:
            tok = self.resolve_token(service, force_reload=force_reload_token)
            req_headers: dict[str, str] = {str(k): str(v) for k, v in (headers or {}).items()}
            lower_keys = {k.lower() for k in req_headers}
            req_headers["Authorization"] = f"Bearer {tok}"
            if serialized_body is not None and "content-type" not in lower_keys:
                req_headers["Content-Type"] = "application/json"
            if receipt and "x-geometer-receipt" not in lower_keys:
                req_headers["X-Geometer-Receipt"] = receipt
            if effective_requested_by and "geo-requested-by" not in lower_keys:
                req_headers["Geo-Requested-By"] = effective_requested_by

            status, resp_headers, raw_bytes = self._transport(
                resolved_method, target_url, req_headers, serialized_body, effective_timeout_sec
            )
            raw_text = raw_bytes.decode("utf-8", errors="replace")
            parsed: Any = raw_text
            if raw_text:
                try:
                    parsed = json.loads(raw_text)
                except json.JSONDecodeError:
                    parsed = raw_text
            return tok, status, resp_headers, parsed

        def send_with_rotation() -> tuple[int, dict[str, str], Any]:
            tok_used, status, resp_headers, parsed = send_once(False)
            if status == 401 and (self._credentials_file or self._token_file):
                refreshed = self.resolve_token(service, force_reload=True)
                if refreshed != tok_used:
                    _, status, resp_headers, parsed = send_once(False)
            return status, resp_headers, parsed

        held_approval_id: str | None = None
        held_expires_at_ms: int | None = None

        while True:
            status, resp_headers, parsed = send_with_rotation()
            guard: dict[str, Any] | None = (
                parsed.get("guard")
                if isinstance(parsed, dict) and isinstance(parsed.get("guard"), dict)
                else None
            )
            detail: dict[str, Any] = (
                guard.get("detail")
                if isinstance(guard, dict) and isinstance(guard.get("detail"), dict)
                else {}
            )
            rule, decision_id = _extract_rule_and_decision(guard, resp_headers)
            outcome_header = (_header_get(resp_headers, "guard-outcome") or "").lower()

            # 504 or guard-outcome: unknown or code == outcome_unknown -> FAIL CLOSED IMMEDIATELY, NEVER RETRY
            if status == 504 or outcome_header == "unknown" or (guard and guard.get("code") == "outcome_unknown"):
                reason = (guard.get("reason") if guard else None) or "upstream outcome unknown"
                msg = (
                    (guard.get("reason") if guard else None)
                    or f"Guard returned unknown outcome (HTTP {status}) for {service} {normalized_path}; do not blindly retry."
                )
                raise GuardOutcomeUnknownError(
                    msg,
                    status=status,
                    service=service,
                    path=normalized_path,
                    code=(guard.get("code") if guard else None) or "outcome_unknown",
                    reason_code=guard.get("reason_code") if guard else None,
                    reason=reason,
                    rule=rule,
                    decision_id=decision_id,
                    guard=guard,
                    approval=held_approval_id,
                    receipt=receipt,
                )

            if status == 401:
                reason = (guard.get("reason") if guard else None) or "unauthorized"
                msg = (
                    (guard.get("reason") if guard else None)
                    or f"Guard rejected credentials (HTTP 401) for {service}."
                )
                raise GuardAuthError(
                    msg,
                    status=401,
                    service=service,
                    path=normalized_path,
                    code=(guard.get("code") if guard else None) or "unauthorized",
                    reason_code=guard.get("reason_code") if guard else None,
                    reason=reason,
                    rule=rule,
                    decision_id=decision_id,
                    guard=guard,
                    receipt=receipt,
                )

            if status == 403:
                reason_code = guard.get("reason_code") if guard else None
                denied_by_approver = reason_code == "denied_by_approver"
                reason = (guard.get("reason") if guard else None) or "refused by policy"
                msg = (guard.get("reason") if guard else None) or (
                    "Approval denied by approver."
                    if denied_by_approver
                    else f"Refused by Guard policy (HTTP 403) for {service} {normalized_path}."
                )
                approval_val = detail.get("approval") if isinstance(detail.get("approval"), str) else held_approval_id
                raise GuardDeniedError(
                    msg,
                    denied_by_approver=denied_by_approver,
                    status=403,
                    service=service,
                    path=normalized_path,
                    code=(guard.get("code") if guard else None) or "refused_by_policy",
                    reason_code=reason_code,
                    reason=reason,
                    rule=rule,
                    decision_id=decision_id,
                    guard=guard,
                    approval=approval_val,
                    receipt=receipt,
                    until_ms=_to_ms(detail.get("until_ms")),
                    resets_at_ms=_to_ms(detail.get("resets_at_ms")),
                )

            if status == 409:
                reason_code = guard.get("reason_code") if guard else None
                reason = (guard.get("reason") if guard else None) or "conflict"
                msg = (
                    (guard.get("reason") if guard else None)
                    or f"Guard conflict (HTTP 409) for {service} {normalized_path}."
                )
                confirmed_by = detail.get("confirmed_by") if isinstance(detail.get("confirmed_by"), str) else None
                provider_status = (
                    detail.get("provider_status")
                    if isinstance(detail.get("provider_status"), int)
                    and not isinstance(detail.get("provider_status"), bool)
                    else None
                )
                raise GuardConflictError(
                    msg,
                    already_done=(reason_code == "already_done"),
                    confirmed_by=confirmed_by,
                    provider_status=provider_status,
                    status=409,
                    service=service,
                    path=normalized_path,
                    code=(guard.get("code") if guard else None) or "conflict",
                    reason_code=reason_code,
                    reason=reason,
                    rule=rule,
                    decision_id=decision_id,
                    guard=guard,
                    receipt=receipt,
                )

            if status == 503:
                reason = (guard.get("reason") if guard else None) or "guard busy or unavailable"
                msg = (
                    (guard.get("reason") if guard else None)
                    or f"Guard unavailable or busy (HTTP 503) for {service} {normalized_path}."
                )
                raise GuardBusyError(
                    msg,
                    retry_after=_parse_retry_after(resp_headers, guard),
                    status=503,
                    service=service,
                    path=normalized_path,
                    code=(guard.get("code") if guard else None) or "guard_unavailable",
                    reason_code=guard.get("reason_code") if guard else None,
                    reason=reason,
                    rule=rule,
                    decision_id=decision_id,
                    guard=guard,
                    receipt=receipt,
                )

            if status == 202:
                if "approval" in detail:
                    approval_raw = detail.get("approval")
                else:
                    approval_raw = _header_get(resp_headers, "guard-held")

                # Unknown-outcome 202 hold has approval: null or empty -> fail closed immediately!
                if approval_raw is None or str(approval_raw).strip() == "":
                    reason = (
                        (guard.get("reason") if guard else None)
                        or "earlier attempt has unknown outcome"
                    )
                    msg = (
                        (guard.get("reason") if guard else None)
                        or f"Call is held due to an earlier unknown outcome ({service} {normalized_path}); human resolution required."
                    )
                    raise GuardOutcomeUnknownError(
                        msg,
                        status=202,
                        service=service,
                        path=normalized_path,
                        code=(guard.get("code") if guard else None) or "outcome_unknown",
                        reason_code=guard.get("reason_code") if guard else None,
                        reason=reason,
                        rule=rule,
                        decision_id=decision_id,
                        guard=guard,
                        receipt=receipt,
                    )

                approval = str(approval_raw).strip()
                expires_at_ms = _to_ms(detail.get("expires_at_ms"))

                # Legacy Guard signals approver denial by opening a different approval id on re-send
                if held_approval_id is not None and approval != held_approval_id:
                    raise GuardDeniedError(
                        f"Approver denied request {held_approval_id} (Guard opened a different approval {approval}); stopping without re-asking.",
                        denied_by_approver=True,
                        status=403,
                        service=service,
                        path=normalized_path,
                        code="refused_by_policy",
                        reason_code="denied_by_approver",
                        reason="denied by approver (new approval id observed)",
                        rule=rule,
                        decision_id=decision_id,
                        guard=guard,
                        approval=held_approval_id,
                        receipt=receipt,
                    )

                if held_approval_id is None:
                    held_approval_id = approval
                    held_expires_at_ms = expires_at_ms
                    if on_held is not None:
                        on_held(
                            HeldNotice(
                                service=service,
                                path=normalized_path,
                                approval=approval,
                                expires_at_ms=expires_at_ms or 0,
                                receipt=receipt,
                                reason=guard.get("reason") if guard else None,
                            )
                        )

                if not wait_for_approval:
                    return GuardResponse(
                        status=202,
                        ok=False,
                        held=True,
                        replayed=False,
                        data=parsed,
                        headers=resp_headers,
                        approval=held_approval_id,
                        expires_at_ms=held_expires_at_ms,
                        receipt=receipt,
                    )

                now = self._now_ms()
                deadline = (
                    held_expires_at_ms - effective_buffer_ms
                    if held_expires_at_ms is not None
                    else None
                )
                if deadline is not None and now >= deadline:
                    iso = datetime.fromtimestamp(
                        held_expires_at_ms / 1000.0, tz=timezone.utc
                    ).isoformat()
                    raise GuardApprovalExpiredError(
                        f"Approval {held_approval_id} expired at {iso} without a decision.",
                        expires_at_ms=held_expires_at_ms,
                        status=202,
                        service=service,
                        path=normalized_path,
                        guard=guard,
                        approval=held_approval_id,
                        receipt=receipt,
                    )

                wait_ms = (
                    min(effective_poll_ms, max(1, deadline - now))
                    if deadline is not None
                    else effective_poll_ms
                )
                if held_expires_at_ms is not None and now + wait_ms >= held_expires_at_ms:
                    iso = datetime.fromtimestamp(
                        held_expires_at_ms / 1000.0, tz=timezone.utc
                    ).isoformat()
                    raise GuardApprovalExpiredError(
                        f"Approval {held_approval_id} expired at {iso} without a decision.",
                        expires_at_ms=held_expires_at_ms,
                        status=202,
                        service=service,
                        path=normalized_path,
                        guard=guard,
                        approval=held_approval_id,
                        receipt=receipt,
                    )

                self._sleep_ms(wait_ms)
                continue

            return GuardResponse(
                status=status,
                ok=200 <= status < 300,
                held=False,
                replayed=(_header_get(resp_headers, "guard-replayed") or "").lower() == "true",
                data=parsed,
                headers=resp_headers,
                approval=held_approval_id,
                receipt=receipt,
            )

    def razorpay(self, path: str, **kwargs: Any) -> GuardResponse:
        """Convenience helper for ``/g/<agent>/razorpay`` calls."""
        return self.call("razorpay", path, **kwargs)

    def whatsapp(self, path: str, **kwargs: Any) -> GuardResponse:
        """Convenience helper for ``/g/<agent>/whatsapp`` calls."""
        return self.call("whatsapp", path, **kwargs)

    def calendar(self, path: str, **kwargs: Any) -> GuardResponse:
        """Convenience helper for ``/g/<agent>/calendar`` calls."""
        return self.call("calendar", path, **kwargs)


def create_guard_client(**kwargs: Any) -> GuardClient:
    """Factory function mirroring ``createGuardClient`` in ``@geometer/guard-client``."""
    return GuardClient(**kwargs)
