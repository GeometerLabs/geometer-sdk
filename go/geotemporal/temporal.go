// Package geotemporal provides an official, zero-dependency Temporal adapter
// for enforcing Geometer Guard (`geo-guard`) policy checks and action-bound
// human approvals around Temporal Activities and Workflows.
//
// Design goals:
//   - Pure Go standard library only: zero external module dependencies in go.mod
//     and zero Temporal SDK version lock-in.
//   - Minimal Temporal-compatible interfaces (`SignalChannel`, `ApprovalSignal`,
//     `Checker`, `GuardClient`, `Interceptor`, `CheckRequest`, `Decision`) that
//     bridge to `go.temporal.io/sdk/interceptor` and `workflow.GetSignalChannel`
//     with a ~10-line glue wrapper.
//   - Fail-closed honesty invariants:
//       * HTTP 200 Allowed executes the guarded action and returns a receipt.
//       * HTTP 202 Held returns a non-retryable *HeldActionError (carrying
//         SignalName = "geometer.approval." + approvalID and the action-bound
//         SHA-256 PayloadHash), or awaits an action-bound ApprovalSignal on a
//         SignalChannel and rejects tampered payload hashes, denials, expiry,
//         or context cancellation.
//       * HTTP 403 Blocked returns a non-retryable *BlockedError.
//       * HTTP 5xx, HTTP 504, `guard-outcome: unknown`, `202` with null
//         approval, network timeouts, and malformed responses return a
//         non-retryable *UnknownOutcomeError. Blind retries are NEVER performed.
//
// Example 10-line Temporal Go SDK signal glue:
//
//	type temporalSignalSource struct {
//	    wctx workflow.Context
//	    ch   workflow.ReceiveChannel
//	}
//	func (s temporalSignalSource) Receive(ctx context.Context) (geotemporal.ApprovalSignal, error) {
//	    var sig geotemporal.ApprovalSignal
//	    if !s.ch.Receive(s.wctx, &sig) {
//	        return geotemporal.ApprovalSignal{}, io.EOF
//	    }
//	    return sig, nil
//	}
//
// Licensed under Apache-2.0.
package geotemporal

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

// ApprovalSignalPrefix is the Temporal signal name prefix for action-bound
// Geometer human approvals (`"geometer.approval." + approvalID`).
const ApprovalSignalPrefix = "geometer.approval."

// DefaultCheckPath is used when CheckRequest.Path is empty.
const DefaultCheckPath = "/v1/guard/check"

// DefaultHTTPTimeout bounds a single Guard HTTP check when no custom
// HTTPClient timeout is configured.
const DefaultHTTPTimeout = 20 * time.Second

// Sentinel errors wrapped by typed fail-closed errors so callers can inspect
// outcomes with either errors.Is or errors.As.
var (
	// ErrBlocked indicates Guard or a human approver refused the action.
	ErrBlocked = errors.New("geotemporal: action blocked")
	// ErrHeld indicates Guard held the action pending human approval.
	ErrHeld = errors.New("geotemporal: action held for human approval")
	// ErrUnknownOutcome indicates the action's status or downstream effect is
	// uncertain; callers MUST NOT blindly retry.
	ErrUnknownOutcome = errors.New("geotemporal: outcome unknown (fail closed; do not retry)")
	// ErrApprovalTampered indicates a received approval signal's ApprovalID or
	// action-bound SHA-256 PayloadHash did not match the proposed action.
	ErrApprovalTampered = errors.New("geotemporal: approval signal payload hash mismatch")
	// ErrApprovalDenied indicates a human approver explicitly denied the action.
	ErrApprovalDenied = errors.New("geotemporal: approval denied by approver")
	// ErrApprovalExpired indicates the approval window expired before a decision arrived.
	ErrApprovalExpired = errors.New("geotemporal: approval expired")
)

// ApprovalSignalName returns the canonical Temporal signal channel name for
// a held Geometer approval (`"geometer.approval." + approvalID`).
func ApprovalSignalName(approvalID string) string {
	return ApprovalSignalPrefix + strings.TrimSpace(approvalID)
}

// DecisionKind classifies Guard's verdict for a proposed action.
type DecisionKind string

// Possible Guard decision kinds.
const (
	DecisionAllowed DecisionKind = "allow"
	DecisionHeld    DecisionKind = "hold"
	DecisionBlocked DecisionKind = "block"
	DecisionUnknown DecisionKind = "unknown"
)

// ApprovalStatus represents the terminal verdict carried by an ApprovalSignal.
type ApprovalStatus string

// Permitted approval signal verdicts. Any unrecognized value fails closed.
const (
	ApprovalApproved ApprovalStatus = "approved"
	ApprovalDenied   ApprovalStatus = "denied"
	ApprovalExpired  ApprovalStatus = "expired"
)

// ApprovalSignal is delivered over a Temporal workflow signal channel when a
// human reviewer decides on a held action.
type ApprovalSignal struct {
	// ApprovalID must match the approval ID issued by geo-guard.
	ApprovalID string `json:"approval_id"`
	// Decision must be "approved", "denied", or "expired".
	Decision ApprovalStatus `json:"decision"`
	// PayloadHash is the action-bound SHA-256 digest (`sha256:<hex>`) of the
	// exact action that the reviewer approved. Verified in constant time.
	PayloadHash string `json:"payload_hash"`
	// Approver optionally identifies the human reviewer who signed off.
	Approver string `json:"approver,omitempty"`
	// Reason optionally records human commentary or denial rationale.
	Reason string `json:"reason,omitempty"`
	// DecidedAt optionally records when the decision was made.
	DecidedAt time.Time `json:"decided_at,omitempty"`
}

// SignalChannel is the minimal interface matching Temporal's workflow signal
// channels (`workflow.ReceiveChannel`) so callers can wire human approvals
// without importing `go.temporal.io/sdk` into this module.
type SignalChannel interface {
	// Receive blocks until an ApprovalSignal arrives, the channel closes
	// (returning io.EOF), or ctx is canceled / exceeds its deadline.
	Receive(ctx context.Context) (ApprovalSignal, error)
}

type channelSignalSource struct {
	ch <-chan ApprovalSignal
}

// NewChannelSignalSource wraps a standard Go receive-only channel as a
// SignalChannel. Useful for unit tests, local workers, and in-process bridges.
func NewChannelSignalSource(ch <-chan ApprovalSignal) SignalChannel {
	return channelSignalSource{ch: ch}
}

func (c channelSignalSource) Receive(ctx context.Context) (ApprovalSignal, error) {
	if c.ch == nil {
		return ApprovalSignal{}, errors.New("geotemporal: nil approval signal channel")
	}
	select {
	case sig, ok := <-c.ch:
		if !ok {
			return ApprovalSignal{}, io.EOF
		}
		return sig, nil
	case <-ctx.Done():
		return ApprovalSignal{}, ctx.Err()
	}
}

// CheckRequest describes a side-effecting Temporal activity or tool call
// checked through geo-guard before execution.
type CheckRequest struct {
	// Action is the logical operation name (e.g. "payments.refund").
	Action string `json:"action"`
	// Path is the geo-guard HTTP path (e.g. "/v1/refunds"). Defaults to DefaultCheckPath.
	Path string `json:"path,omitempty"`
	// Method is the HTTP method sent to geo-guard. Defaults to http.MethodPost.
	Method string `json:"method,omitempty"`
	// IdempotencyKey uniquely identifies this logical intent across retries.
	IdempotencyKey string `json:"idempotency_key"`
	// Payload holds the action arguments bound into the SHA-256 PayloadHash.
	Payload map[string]any `json:"payload,omitempty"`
	// RequestedBy optionally lists the human requester ID(s) for requester-exclusion.
	RequestedBy []string `json:"requested_by,omitempty"`
	// WorkflowID optionally tags the check with Temporal's workflow ID.
	WorkflowID string `json:"workflow_id,omitempty"`
	// RunID optionally tags the check with Temporal's run ID.
	RunID string `json:"run_id,omitempty"`
	// Headers carries optional extra HTTP headers forwarded to geo-guard.
	Headers map[string]string `json:"headers,omitempty"`
}

// Decision captures the parsed geo-guard response and action-bound digest.
type Decision struct {
	Kind        DecisionKind   `json:"kind"`
	StatusCode  int            `json:"status_code"`
	DecisionID  string         `json:"decision_id,omitempty"`
	ApprovalID  string         `json:"approval_id,omitempty"`
	SignalName  string         `json:"signal_name,omitempty"`
	PayloadHash string         `json:"payload_hash"`
	Rule        string         `json:"rule,omitempty"`
	Reason      string         `json:"reason,omitempty"`
	ReasonCode  string         `json:"reason_code,omitempty"`
	ExpiresAt   time.Time      `json:"expires_at,omitempty"`
	Receipt     string         `json:"receipt,omitempty"`
	RawBody     map[string]any `json:"raw_body,omitempty"`
}

// ActivityResult bundles the guarded activity output together with Guard's
// decision and optional verified human ApprovalSignal receipt.
type ActivityResult struct {
	Output   any
	Decision Decision
	Approval *ApprovalSignal
	Receipt  string
}

// TypedActivityResult is the generic counterpart to ActivityResult used by the
// package-level GuardActivity helper.
type TypedActivityResult[T any] struct {
	Output   T
	Decision Decision
	Approval *ApprovalSignal
	Receipt  string
}

// BlockedError is returned when Guard refuses an action (HTTP 403), a human
// approver denies it, an approval expires, or a signal fails action-bound hash
// verification. It implements NonRetryable() == true for Temporal retry policies.
type BlockedError struct {
	StatusCode       int
	Rule             string
	Reason           string
	ReasonCode       string
	ApprovalID       string
	DecisionID       string
	PayloadHash      string
	DeniedByApprover bool
	Tampered         bool
	Expired          bool
}

// Error implements the error interface.
func (e *BlockedError) Error() string {
	switch {
	case e.Tampered:
		return fmt.Sprintf("geotemporal: blocked (tampered approval %q): %s", e.ApprovalID, e.Reason)
	case e.Expired:
		return fmt.Sprintf("geotemporal: blocked (approval %q expired): %s", e.ApprovalID, e.Reason)
	case e.DeniedByApprover:
		return fmt.Sprintf("geotemporal: blocked (denied by approver for %q): %s", e.ApprovalID, e.Reason)
	case e.Rule != "":
		return fmt.Sprintf("geotemporal: blocked by policy rule %q (HTTP %d): %s", e.Rule, e.StatusCode, e.Reason)
	default:
		return fmt.Sprintf("geotemporal: blocked (HTTP %d): %s", e.StatusCode, e.Reason)
	}
}

// NonRetryable reports true so Temporal's default retry policy does not retry
// policy refusals, human denials, expired holds, or tampered approvals.
func (e *BlockedError) NonRetryable() bool { return true }

// Is supports errors.Is matching against ErrBlocked and specific approval sentinels.
func (e *BlockedError) Is(target error) bool {
	if target == ErrBlocked {
		return true
	}
	if e.Tampered && target == ErrApprovalTampered {
		return true
	}
	if e.DeniedByApprover && target == ErrApprovalDenied {
		return true
	}
	if e.Expired && target == ErrApprovalExpired {
		return true
	}
	return false
}

// HeldActionError is returned when Guard holds an action (HTTP 202) and no
// SignalChannel was provided to await the human decision inline. Workflows can
// catch *HeldActionError, subscribe to SignalName, and call AwaitApprovalSignal.
type HeldActionError struct {
	ApprovalID  string
	SignalName  string
	PayloadHash string
	ExpiresAt   time.Time
	Rule        string
	Reason      string
	Decision    Decision
}

// Error implements the error interface.
func (e *HeldActionError) Error() string {
	return fmt.Sprintf(
		"geotemporal: action held pending approval %q on signal %q (payload_hash=%s): %s",
		e.ApprovalID, e.SignalName, e.PayloadHash, e.Reason,
	)
}

// NonRetryable reports true so Temporal never silently retries a held activity
// behind the workflow's back; the workflow must wait on SignalName instead.
func (e *HeldActionError) NonRetryable() bool { return true }

// Is supports errors.Is(err, ErrHeld).
func (e *HeldActionError) Is(target error) bool { return target == ErrHeld }

// UnknownOutcomeError is returned whenever Guard's verdict or the upstream
// effect is uncertain (HTTP 5xx, HTTP 504, `guard-outcome: unknown`, `202` with
// null approval, network timeout, or malformed JSON).
//
// FAIL-CLOSED INVARIANT: NonRetryable() always returns true. Callers MUST NOT
// blindly retry because an upstream side effect may already have occurred.
type UnknownOutcomeError struct {
	StatusCode  int
	Code        string
	Reason      string
	PayloadHash string
	Cause       error
}

// Error implements the error interface.
func (e *UnknownOutcomeError) Error() string {
	if e.StatusCode > 0 {
		return fmt.Sprintf("geotemporal: unknown outcome (HTTP %d, code=%s): %s", e.StatusCode, e.Code, e.Reason)
	}
	if e.Cause != nil {
		return fmt.Sprintf("geotemporal: unknown outcome (%s): %s: %v", e.Code, e.Reason, e.Cause)
	}
	return fmt.Sprintf("geotemporal: unknown outcome (%s): %s", e.Code, e.Reason)
}

// Unwrap returns the underlying transport or parse error, if any.
func (e *UnknownOutcomeError) Unwrap() error { return e.Cause }

// NonRetryable reports true: unknown outcomes MUST NEVER be blind-retried.
func (e *UnknownOutcomeError) NonRetryable() bool { return true }

// Is supports errors.Is(err, ErrUnknownOutcome).
func (e *UnknownOutcomeError) Is(target error) bool { return target == ErrUnknownOutcome }

// Checker is the minimal interface satisfied by *GuardClient for checking
// proposed actions against geo-guard.
type Checker interface {
	Check(ctx context.Context, req CheckRequest) (Decision, error)
}

// ClientConfig configures a GuardClient talking to geo-guard over HTTP.
type ClientConfig struct {
	// BaseURL is the geo-guard base URL (e.g. "http://127.0.0.1:8080" or
	// "https://guard.internal/g/my-agent/payments"). Required.
	BaseURL string
	// BearerToken is sent as `Authorization: Bearer <token>` when non-empty.
	BearerToken string
	// HTTPClient overrides the underlying HTTP client. If nil, a client with
	// DefaultHTTPTimeout is constructed.
	HTTPClient *http.Client
	// DefaultPath overrides DefaultCheckPath when CheckRequest.Path is empty.
	DefaultPath string
}

// GuardClient calls geo-guard over HTTP with an idempotency key and an
// action-bound SHA-256 payload digest, translating all responses fail-closed.
type GuardClient struct {
	baseURL     string
	bearerToken string
	httpClient  *http.Client
	defaultPath string
}

// NewGuardClient creates a configured GuardClient for geo-guard.
func NewGuardClient(cfg ClientConfig) (*GuardClient, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if base == "" {
		return nil, errors.New("geotemporal: ClientConfig.BaseURL is required")
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: DefaultHTTPTimeout}
	}
	defPath := strings.TrimSpace(cfg.DefaultPath)
	if defPath == "" {
		defPath = DefaultCheckPath
	}
	return &GuardClient{
		baseURL:     base,
		bearerToken: strings.TrimSpace(cfg.BearerToken),
		httpClient:  hc,
		defaultPath: defPath,
	}, nil
}

// ComputePayloadHash returns the deterministic, action-bound SHA-256 digest
// (`"sha256:<64-lowercase-hex>"`) over the canonical JSON encoding of req's
// action, idempotency key, and payload.
//
// Binding approvals to this digest guarantees that an approval granted for one
// payload (e.g. refund $50) can never be replayed against a modified payload
// (e.g. refund $5,000), regardless of Go map iteration order.
func ComputePayloadHash(req CheckRequest) (string, error) {
	if strings.TrimSpace(req.Action) == "" {
		return "", errors.New("geotemporal: CheckRequest.Action is required")
	}
	envelope := map[string]any{
		"action":          req.Action,
		"idempotency_key": req.IdempotencyKey,
		"payload":         req.Payload,
	}
	canon, err := canonicalJSON(envelope)
	if err != nil {
		return "", fmt.Errorf("geotemporal: canonicalize payload: %w", err)
	}
	sum := sha256.Sum256(canon)
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}

// Check sends req to geo-guard over HTTP and returns a classified Decision.
//
// Return semantics:
//   - HTTP 200..299 (excluding 202) -> (Decision{Kind: DecisionAllowed}, nil)
//   - HTTP 202 Held with non-empty approval ID -> (Decision{Kind: DecisionHeld, ...}, nil)
//   - HTTP 403 Blocked -> (Decision{Kind: DecisionBlocked, ...}, *BlockedError)
//   - HTTP 5xx, 504, `guard-outcome: unknown`, `202` with null approval,
//     network timeout, or malformed response -> (Decision{Kind: DecisionUnknown}, *UnknownOutcomeError)
func (c *GuardClient) Check(ctx context.Context, req CheckRequest) (Decision, error) {
	payloadHash, err := ComputePayloadHash(req)
	if err != nil {
		return Decision{Kind: DecisionUnknown}, &UnknownOutcomeError{
			Code:   "invalid_request",
			Reason: err.Error(),
			Cause:  err,
		}
	}

	method := strings.ToUpper(strings.TrimSpace(req.Method))
	if method == "" {
		method = http.MethodPost
	}
	path := strings.TrimSpace(req.Path)
	if path == "" {
		path = c.defaultPath
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	targetURL := c.baseURL + path

	bodyMap := map[string]any{
		"action":          req.Action,
		"idempotency_key": req.IdempotencyKey,
		"payload_hash":    payloadHash,
		"payload":         req.Payload,
	}
	if req.WorkflowID != "" {
		bodyMap["workflow_id"] = req.WorkflowID
	}
	if req.RunID != "" {
		bodyMap["run_id"] = req.RunID
	}
	bodyBytes, err := canonicalJSON(bodyMap)
	if err != nil {
		return Decision{Kind: DecisionUnknown, PayloadHash: payloadHash}, &UnknownOutcomeError{
			Code:        "marshal_error",
			Reason:      "failed to encode Guard check request",
			PayloadHash: payloadHash,
			Cause:       err,
		}
	}

	httpReq, err := http.NewRequestWithContext(ctx, method, targetURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return Decision{Kind: DecisionUnknown, PayloadHash: payloadHash}, &UnknownOutcomeError{
			Code:        "request_build_error",
			Reason:      "failed to build HTTP request for Guard",
			PayloadHash: payloadHash,
			Cause:       err,
		}
	}

	for k, v := range req.Headers {
		httpReq.Header.Set(k, v)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("X-Geometer-Action", req.Action)
	httpReq.Header.Set("X-Geometer-Payload-SHA256", payloadHash)
	if req.IdempotencyKey != "" {
		httpReq.Header.Set("Idempotency-Key", req.IdempotencyKey)
	}
	if c.bearerToken != "" {
		httpReq.Header.Set("Authorization", "Bearer "+c.bearerToken)
	}
	if req.WorkflowID != "" {
		httpReq.Header.Set("X-Temporal-Workflow-ID", req.WorkflowID)
	}
	if req.RunID != "" {
		httpReq.Header.Set("X-Temporal-Run-ID", req.RunID)
	}
	if len(req.RequestedBy) > 0 {
		clean := make([]string, 0, len(req.RequestedBy))
		for _, r := range req.RequestedBy {
			if t := strings.TrimSpace(r); t != "" {
				clean = append(clean, t)
			}
		}
		if len(clean) > 0 {
			httpReq.Header.Set("Geo-Requested-By", strings.Join(clean, ", "))
		}
	}

	// Single attempt only: never retry transport errors or timeouts automatically
	// because geo-guard or upstream may already have observed or dispatched the effect.
	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return Decision{Kind: DecisionUnknown, PayloadHash: payloadHash}, &UnknownOutcomeError{
			Code:        "transport_error",
			Reason:      "Guard HTTP check failed or timed out; do not blind-retry",
			PayloadHash: payloadHash,
			Cause:       err,
		}
	}
	defer resp.Body.Close()

	// Cap response reads at 2 MiB to avoid unbounded memory usage on hostile responses.
	rawBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if readErr != nil {
		return Decision{Kind: DecisionUnknown, StatusCode: resp.StatusCode, PayloadHash: payloadHash}, &UnknownOutcomeError{
			StatusCode:  resp.StatusCode,
			Code:        "read_error",
			Reason:      "failed reading Guard response body; outcome unknown",
			PayloadHash: payloadHash,
			Cause:       readErr,
		}
	}

	return parseGuardResponse(resp.StatusCode, resp.Header, rawBytes, payloadHash)
}

func parseGuardResponse(status int, headers http.Header, raw []byte, payloadHash string) (Decision, error) {
	var body map[string]any
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) > 0 {
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.UseNumber()
		if err := dec.Decode(&body); err != nil {
			// Malformed JSON from Guard always fails closed so we never proceed
			// on a truncated or corrupted policy decision.
			return Decision{Kind: DecisionUnknown, StatusCode: status, PayloadHash: payloadHash}, &UnknownOutcomeError{
				StatusCode:  status,
				Code:        "malformed_response",
				Reason:      "Guard returned non-JSON or truncated response body",
				PayloadHash: payloadHash,
				Cause:       err,
			}
		}
	}

	guardObj := asMap(body["guard"])
	detailObj := asMap(guardObj["detail"])
	outcomeHeader := strings.ToLower(strings.TrimSpace(headers.Get("Guard-Outcome")))
	code := firstString(guardObj["code"], body["code"])
	reasonCode := firstString(guardObj["reason_code"], body["reason_code"])
	reason := firstString(guardObj["reason"], body["reason"], body["error"])
	rule := firstString(guardObj["rule"], detailObj["rule"], body["rule"])
	decisionID := firstString(
		guardObj["decision_id"],
		guardObj["id"],
		detailObj["decision_id"],
		body["decision_id"],
		headers.Get("Guard-Decision"),
		headers.Get("X-Geo-Decision"),
	)
	receipt := firstString(body["receipt"], guardObj["receipt"], headers.Get("X-Geometer-Receipt"))

	// Explicit unknown outcome (504, 5xx, Guard-Outcome: unknown, or code == outcome_unknown).
	if status >= 500 || outcomeHeader == "unknown" || code == "outcome_unknown" {
		if code == "" {
			code = "outcome_unknown"
		}
		if reason == "" {
			reason = fmt.Sprintf("Guard returned HTTP %d / unknown outcome", status)
		}
		d := Decision{
			Kind:        DecisionUnknown,
			StatusCode:  status,
			DecisionID:  decisionID,
			PayloadHash: payloadHash,
			Rule:        rule,
			Reason:      reason,
			ReasonCode:  reasonCode,
			Receipt:     receipt,
			RawBody:     body,
		}
		return d, &UnknownOutcomeError{
			StatusCode:  status,
			Code:        code,
			Reason:      reason,
			PayloadHash: payloadHash,
		}
	}

	// HTTP 403 Blocked -> fail closed, non-retryable.
	if status == http.StatusForbidden {
		if reason == "" {
			reason = "refused by Guard policy"
		}
		approvalID := firstString(detailObj["approval"], body["approval_id"])
		deniedByApprover := reasonCode == "denied_by_approver"
		d := Decision{
			Kind:        DecisionBlocked,
			StatusCode:  status,
			DecisionID:  decisionID,
			ApprovalID:  approvalID,
			PayloadHash: payloadHash,
			Rule:        rule,
			Reason:      reason,
			ReasonCode:  reasonCode,
			Receipt:     receipt,
			RawBody:     body,
		}
		return d, &BlockedError{
			StatusCode:       status,
			Rule:             rule,
			Reason:           reason,
			ReasonCode:       reasonCode,
			ApprovalID:       approvalID,
			DecisionID:       decisionID,
			PayloadHash:      payloadHash,
			DeniedByApprover: deniedByApprover,
		}
	}

	// HTTP 202 Held -> distinguish approvable hold vs unknown-outcome hold (approval == null).
	if status == http.StatusAccepted {
		var approvalID string
		if _, hasKey := detailObj["approval"]; hasKey {
			if s, ok := detailObj["approval"].(string); ok {
				approvalID = strings.TrimSpace(s)
			}
		} else {
			approvalID = strings.TrimSpace(firstString(body["approval_id"], headers.Get("Guard-Held")))
		}

		// FAIL-CLOSED: A 202 hold with null/empty approval ID means Guard held a
		// repeat of a previous unknown-outcome call. There is nothing to approve.
		if approvalID == "" {
			if reason == "" {
				reason = "call held due to prior unknown outcome; manual reconciliation required"
			}
			d := Decision{
				Kind:        DecisionUnknown,
				StatusCode:  status,
				DecisionID:  decisionID,
				PayloadHash: payloadHash,
				Rule:        rule,
				Reason:      reason,
				ReasonCode:  reasonCode,
				RawBody:     body,
			}
			return d, &UnknownOutcomeError{
				StatusCode:  status,
				Code:        "outcome_unknown",
				Reason:      reason,
				PayloadHash: payloadHash,
			}
		}

		expiresAt := parseExpiry(detailObj["expires_at_ms"], body["expires_at_ms"], detailObj["expires_at"], body["expires_at"])
		if reason == "" {
			reason = "held for human approval"
		}
		return Decision{
			Kind:        DecisionHeld,
			StatusCode:  status,
			DecisionID:  decisionID,
			ApprovalID:  approvalID,
			SignalName:  ApprovalSignalName(approvalID),
			PayloadHash: payloadHash,
			Rule:        rule,
			Reason:      reason,
			ReasonCode:  reasonCode,
			ExpiresAt:   expiresAt,
			Receipt:     receipt,
			RawBody:     body,
		}, nil
	}

	// HTTP 2xx (excluding 202) -> Allowed unless the Guard envelope explicitly signals hold/deny/unknown.
	if status >= 200 && status < 300 {
		guardDecision := strings.ToLower(strings.TrimSpace(firstString(guardObj["decision"])))
		if guardDecision == "hold" || guardDecision == "deny" || guardDecision == "unknown" {
			return Decision{Kind: DecisionUnknown, StatusCode: status, PayloadHash: payloadHash, RawBody: body}, &UnknownOutcomeError{
				StatusCode:  status,
				Code:        "inconsistent_decision",
				Reason:      fmt.Sprintf("HTTP %d contained non-allow Guard decision %q", status, guardDecision),
				PayloadHash: payloadHash,
			}
		}
		return Decision{
			Kind:        DecisionAllowed,
			StatusCode:  status,
			DecisionID:  decisionID,
			PayloadHash: payloadHash,
			Rule:        rule,
			Reason:      reason,
			Receipt:     receipt,
			RawBody:     body,
		}, nil
	}

	// Any other unexpected status (400, 401, 404, 409, 429, etc.) fails closed
	// as non-retryable UnknownOutcomeError so side effects are never executed.
	if reason == "" {
		reason = fmt.Sprintf("unexpected HTTP %d from Guard", status)
	}
	if code == "" {
		code = fmt.Sprintf("http_%d", status)
	}
	return Decision{
			Kind:        DecisionUnknown,
			StatusCode:  status,
			DecisionID:  decisionID,
			PayloadHash: payloadHash,
			Rule:        rule,
			Reason:      reason,
			ReasonCode:  reasonCode,
			RawBody:     body,
		}, &UnknownOutcomeError{
			StatusCode:  status,
			Code:        code,
			Reason:      reason,
			PayloadHash: payloadHash,
		}
}

// AwaitApprovalSignal waits on signalCh for a human decision bound to decision
// and verifies that the received signal matches both decision.ApprovalID and
// decision.PayloadHash (using constant-time comparison).
//
// Fail-closed guarantees:
//   - Tampered or missing PayloadHash / ApprovalID -> non-retryable *BlockedError (ErrApprovalTampered).
//   - Denied decision -> non-retryable *BlockedError (ErrApprovalDenied).
//   - Expired decision, timeout elapsed, or past decision.ExpiresAt -> non-retryable *BlockedError (ErrApprovalExpired).
//   - Context cancellation, closed channel, or unknown status -> non-retryable *UnknownOutcomeError.
func AwaitApprovalSignal(
	ctx context.Context,
	signalCh SignalChannel,
	decision Decision,
	timeout time.Duration,
) (ApprovalSignal, error) {
	return awaitApprovalSignalAt(ctx, signalCh, decision, timeout, time.Now)
}

func awaitApprovalSignalAt(
	ctx context.Context,
	signalCh SignalChannel,
	decision Decision,
	timeout time.Duration,
	nowFn func() time.Time,
) (ApprovalSignal, error) {
	if nowFn == nil {
		nowFn = time.Now
	}
	if decision.Kind != DecisionHeld || strings.TrimSpace(decision.ApprovalID) == "" || strings.TrimSpace(decision.PayloadHash) == "" {
		return ApprovalSignal{}, &UnknownOutcomeError{
			Code:        "invalid_held_decision",
			Reason:      "cannot await approval without a valid held Decision (approval_id and payload_hash required)",
			PayloadHash: decision.PayloadHash,
		}
	}
	if signalCh == nil {
		return ApprovalSignal{}, &UnknownOutcomeError{
			Code:        "missing_signal_channel",
			Reason:      "nil SignalChannel passed to AwaitApprovalSignal",
			PayloadHash: decision.PayloadHash,
		}
	}

	now := nowFn()
	// Compute the strictest deadline between the explicit caller timeout and
	// Guard's own ExpiresAt timestamp so we never accept an expired approval.
	var effectiveTimeout time.Duration
	hasDeadline := false
	if timeout > 0 {
		effectiveTimeout = timeout
		hasDeadline = true
	}
	if !decision.ExpiresAt.IsZero() {
		untilExpiry := decision.ExpiresAt.Sub(now)
		if untilExpiry <= 0 {
			return ApprovalSignal{}, &BlockedError{
				StatusCode:  http.StatusAccepted,
				ApprovalID:  decision.ApprovalID,
				PayloadHash: decision.PayloadHash,
				ReasonCode:  "approval_expired",
				Reason:      "approval window already elapsed before waiting",
				Expired:     true,
			}
		}
		if !hasDeadline || untilExpiry < effectiveTimeout {
			effectiveTimeout = untilExpiry
			hasDeadline = true
		}
	}

	waitCtx := ctx
	var cancel context.CancelFunc
	if hasDeadline {
		waitCtx, cancel = context.WithTimeout(ctx, effectiveTimeout)
		defer cancel()
	}

	sig, err := signalCh.Receive(waitCtx)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return ApprovalSignal{}, &BlockedError{
				StatusCode:  http.StatusAccepted,
				ApprovalID:  decision.ApprovalID,
				PayloadHash: decision.PayloadHash,
				ReasonCode:  "approval_expired",
				Reason:      "timed out waiting for human approval signal",
				Expired:     true,
			}
		}
		return ApprovalSignal{}, &UnknownOutcomeError{
			Code:        "approval_wait_interrupted",
			Reason:      "approval signal channel closed or context canceled before decision arrived",
			PayloadHash: decision.PayloadHash,
			Cause:       err,
		}
	}

	// Verify ApprovalID and action-bound SHA-256 PayloadHash BEFORE trusting any
	// approval verdict so a mismatched or replayed signal can never authorize
	// a different payload.
	if sig.ApprovalID != decision.ApprovalID {
		return ApprovalSignal{}, &BlockedError{
			StatusCode:  http.StatusForbidden,
			ApprovalID:  decision.ApprovalID,
			PayloadHash: decision.PayloadHash,
			ReasonCode:  "approval_id_mismatch",
			Reason:      fmt.Sprintf("signal approval_id %q does not match held approval %q", sig.ApprovalID, decision.ApprovalID),
			Tampered:    true,
		}
	}
	if sig.PayloadHash == "" || subtle.ConstantTimeCompare([]byte(sig.PayloadHash), []byte(decision.PayloadHash)) != 1 {
		return ApprovalSignal{}, &BlockedError{
			StatusCode:  http.StatusForbidden,
			ApprovalID:  decision.ApprovalID,
			PayloadHash: decision.PayloadHash,
			ReasonCode:  "payload_hash_mismatch",
			Reason:      fmt.Sprintf("signal payload_hash %q does not match action digest %q", sig.PayloadHash, decision.PayloadHash),
			Tampered:    true,
		}
	}

	switch sig.Decision {
	case ApprovalApproved:
		if !decision.ExpiresAt.IsZero() && nowFn().After(decision.ExpiresAt) {
			return ApprovalSignal{}, &BlockedError{
				StatusCode:  http.StatusAccepted,
				ApprovalID:  decision.ApprovalID,
				PayloadHash: decision.PayloadHash,
				ReasonCode:  "approval_expired",
				Reason:      "approval arrived after expires_at deadline",
				Expired:     true,
			}
		}
		return sig, nil
	case ApprovalDenied:
		reason := strings.TrimSpace(sig.Reason)
		if reason == "" {
			reason = "human approver denied the action"
		}
		return ApprovalSignal{}, &BlockedError{
			StatusCode:       http.StatusForbidden,
			ApprovalID:       decision.ApprovalID,
			PayloadHash:      decision.PayloadHash,
			ReasonCode:       "denied_by_approver",
			Reason:           reason,
			DeniedByApprover: true,
		}
	case ApprovalExpired:
		reason := strings.TrimSpace(sig.Reason)
		if reason == "" {
			reason = "approval expired without human sign-off"
		}
		return ApprovalSignal{}, &BlockedError{
			StatusCode:  http.StatusAccepted,
			ApprovalID:  decision.ApprovalID,
			PayloadHash: decision.PayloadHash,
			ReasonCode:  "approval_expired",
			Reason:      reason,
			Expired:     true,
		}
	default:
		// Never silently auto-approve unrecognized or empty signal decisions.
		return ApprovalSignal{}, &UnknownOutcomeError{
			Code:        "unknown_approval_decision",
			Reason:      fmt.Sprintf("unrecognized approval signal decision %q", sig.Decision),
			PayloadHash: decision.PayloadHash,
		}
	}
}

// GuardActivity checks req against client before invoking executeFn.
//
//   - On 200 Allowed: invokes executeFn(ctx) and returns its output + receipt.
//   - On 202 Held: returns *HeldActionError (carrying ApprovalID, SignalName,
//     PayloadHash, and ExpiresAt) without invoking executeFn.
//   - On 403 Blocked: returns non-retryable *BlockedError without invoking executeFn.
//   - On unknown / 5xx / timeout: returns non-retryable *UnknownOutcomeError
//     without invoking executeFn and without retrying.
func GuardActivity[T any](
	ctx context.Context,
	client Checker,
	req CheckRequest,
	executeFn func(context.Context) (T, error),
) (TypedActivityResult[T], error) {
	return GuardActivityWithSignal(ctx, client, req, nil, 0, executeFn)
}

// GuardActivityWithSignal behaves like GuardActivity, except that when Guard
// returns 202 Held and signalCh is non-nil, it awaits an action-bound
// ApprovalSignal via AwaitApprovalSignal before invoking executeFn.
func GuardActivityWithSignal[T any](
	ctx context.Context,
	client Checker,
	req CheckRequest,
	signalCh SignalChannel,
	approvalTimeout time.Duration,
	executeFn func(context.Context) (T, error),
) (TypedActivityResult[T], error) {
	return guardActivityWithClock(ctx, client, req, signalCh, approvalTimeout, time.Now, executeFn)
}

func guardActivityWithClock[T any](
	ctx context.Context,
	client Checker,
	req CheckRequest,
	signalCh SignalChannel,
	approvalTimeout time.Duration,
	nowFn func() time.Time,
	executeFn func(context.Context) (T, error),
) (TypedActivityResult[T], error) {
	var zero TypedActivityResult[T]
	if client == nil {
		return zero, &UnknownOutcomeError{Code: "missing_client", Reason: "nil Guard Checker"}
	}
	if executeFn == nil {
		return zero, &UnknownOutcomeError{Code: "missing_execute_fn", Reason: "nil executeFn"}
	}

	decision, err := client.Check(ctx, req)
	if err != nil {
		return TypedActivityResult[T]{Decision: decision}, err
	}

	switch decision.Kind {
	case DecisionAllowed:
		out, execErr := executeFn(ctx)
		return TypedActivityResult[T]{
			Output:   out,
			Decision: decision,
			Receipt:  decision.Receipt,
		}, execErr

	case DecisionHeld:
		if signalCh == nil {
			return TypedActivityResult[T]{Decision: decision}, &HeldActionError{
				ApprovalID:  decision.ApprovalID,
				SignalName:  decision.SignalName,
				PayloadHash: decision.PayloadHash,
				ExpiresAt:   decision.ExpiresAt,
				Rule:        decision.Rule,
				Reason:      decision.Reason,
				Decision:    decision,
			}
		}
		sig, sigErr := awaitApprovalSignalAt(ctx, signalCh, decision, approvalTimeout, nowFn)
		if sigErr != nil {
			return TypedActivityResult[T]{Decision: decision}, sigErr
		}
		out, execErr := executeFn(ctx)
		return TypedActivityResult[T]{
			Output:   out,
			Decision: decision,
			Approval: &sig,
			Receipt:  decision.Receipt,
		}, execErr

	default:
		return TypedActivityResult[T]{Decision: decision}, &UnknownOutcomeError{
			StatusCode:  decision.StatusCode,
			Code:        "unhandled_decision",
			Reason:      fmt.Sprintf("refusing to execute action for decision kind %q", decision.Kind),
			PayloadHash: decision.PayloadHash,
		}
	}
}

// SignalResolver resolves a SignalChannel for a held Decision (for example by
// calling `workflow.GetSignalChannel(wctx, decision.SignalName)`).
type SignalResolver func(ctx context.Context, decision Decision) SignalChannel

// InterceptorOption configures an Interceptor instance.
type InterceptorOption func(*Interceptor)

// WithSignalResolver attaches a SignalResolver so Interceptor.GuardActivity
// automatically awaits human approval signals on HTTP 202 Held responses.
func WithSignalResolver(resolver SignalResolver) InterceptorOption {
	return func(i *Interceptor) { i.signalResolver = resolver }
}

// WithApprovalTimeout sets the maximum duration Interceptor.GuardActivity waits
// on a SignalChannel before failing closed with ErrApprovalExpired.
func WithApprovalTimeout(timeout time.Duration) InterceptorOption {
	return func(i *Interceptor) { i.approvalTimeout = timeout }
}

// WithClock overrides the clock used for approval expiry checks (useful in tests
// and Temporal deterministic workflow replay using `workflow.Now`).
func WithClock(nowFn func() time.Time) InterceptorOption {
	return func(i *Interceptor) { i.nowFn = nowFn }
}

// Interceptor wraps a Guard Checker for ergonomic drop-in integration with
// Temporal activity/workflow interceptors.
type Interceptor struct {
	client          Checker
	signalResolver  SignalResolver
	approvalTimeout time.Duration
	nowFn           func() time.Time
}

// NewInterceptor creates an Interceptor backed by client.
func NewInterceptor(client Checker, opts ...InterceptorOption) *Interceptor {
	ic := &Interceptor{
		client: client,
		nowFn:  time.Now,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(ic)
		}
	}
	return ic
}

// Check delegates directly to the underlying Guard Checker.
func (i *Interceptor) Check(ctx context.Context, req CheckRequest) (Decision, error) {
	if i == nil || i.client == nil {
		return Decision{Kind: DecisionUnknown}, &UnknownOutcomeError{
			Code:   "missing_client",
			Reason: "Interceptor has no configured Guard Checker",
		}
	}
	return i.client.Check(ctx, req)
}

// GuardActivity checks req against Guard, optionally awaits an action-bound
// approval signal when a SignalResolver is configured, and executes executeFn
// only when authorized.
func (i *Interceptor) GuardActivity(
	ctx context.Context,
	req CheckRequest,
	executeFn func(context.Context) (any, error),
) (ActivityResult, error) {
	if i == nil || i.client == nil {
		return ActivityResult{}, &UnknownOutcomeError{
			Code:   "missing_client",
			Reason: "Interceptor has no configured Guard Checker",
		}
	}
	if executeFn == nil {
		return ActivityResult{}, &UnknownOutcomeError{
			Code:   "missing_execute_fn",
			Reason: "nil executeFn",
		}
	}

	decision, err := i.client.Check(ctx, req)
	if err != nil {
		return ActivityResult{Decision: decision}, err
	}

	switch decision.Kind {
	case DecisionAllowed:
		out, execErr := executeFn(ctx)
		return ActivityResult{
			Output:   out,
			Decision: decision,
			Receipt:  decision.Receipt,
		}, execErr

	case DecisionHeld:
		var ch SignalChannel
		if i.signalResolver != nil {
			ch = i.signalResolver(ctx, decision)
		}
		if ch == nil {
			return ActivityResult{Decision: decision}, &HeldActionError{
				ApprovalID:  decision.ApprovalID,
				SignalName:  decision.SignalName,
				PayloadHash: decision.PayloadHash,
				ExpiresAt:   decision.ExpiresAt,
				Rule:        decision.Rule,
				Reason:      decision.Reason,
				Decision:    decision,
			}
		}
		sig, sigErr := awaitApprovalSignalAt(ctx, ch, decision, i.approvalTimeout, i.nowFn)
		if sigErr != nil {
			return ActivityResult{Decision: decision}, sigErr
		}
		out, execErr := executeFn(ctx)
		return ActivityResult{
			Output:   out,
			Decision: decision,
			Approval: &sig,
			Receipt:  decision.Receipt,
		}, execErr

	default:
		return ActivityResult{Decision: decision}, &UnknownOutcomeError{
			StatusCode:  decision.StatusCode,
			Code:        "unhandled_decision",
			Reason:      fmt.Sprintf("refusing to execute action for decision kind %q", decision.Kind),
			PayloadHash: decision.PayloadHash,
		}
	}
}

// -----------------------------------------------------------------------------
// Internal JSON canonicalization & response parsing helpers
// -----------------------------------------------------------------------------

func canonicalJSON(v any) ([]byte, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var parsed any
	if err := dec.Decode(&parsed); err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	if err := writeCanonical(&buf, parsed); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func writeCanonical(buf *bytes.Buffer, v any) error {
	switch x := v.(type) {
	case nil:
		buf.WriteString("null")
	case bool:
		if x {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
	case json.Number:
		buf.WriteString(x.String())
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return errors.New("non-finite floating point number is not allowed")
		}
		buf.WriteString(strconv.FormatFloat(x, 'f', -1, 64))
	case string:
		var tmp bytes.Buffer
		enc := json.NewEncoder(&tmp)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(x); err != nil {
			return err
		}
		b := tmp.Bytes()
		if len(b) > 0 && b[len(b)-1] == '\n' {
			b = b[:len(b)-1]
		}
		buf.Write(b)
	case []any:
		buf.WriteByte('[')
		for idx, elem := range x {
			if idx > 0 {
				buf.WriteByte(',')
			}
			if err := writeCanonical(buf, elem); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		buf.WriteByte('{')
		for idx, k := range keys {
			if idx > 0 {
				buf.WriteByte(',')
			}
			if err := writeCanonical(buf, k); err != nil {
				return err
			}
			buf.WriteByte(':')
			if err := writeCanonical(buf, x[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
	default:
		return fmt.Errorf("unsupported JSON value type %T", v)
	}
	return nil
}

func asMap(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return nil
}

func firstString(vals ...any) string {
	for _, v := range vals {
		if s, ok := v.(string); ok {
			if t := strings.TrimSpace(s); t != "" {
				return t
			}
		}
	}
	return ""
}

func parseExpiry(vals ...any) time.Time {
	for _, v := range vals {
		switch x := v.(type) {
		case json.Number:
			if ms, err := x.Int64(); err == nil && ms > 0 {
				return time.UnixMilli(ms).UTC()
			}
		case float64:
			if x > 0 {
				return time.UnixMilli(int64(x)).UTC()
			}
		case int64:
			if x > 0 {
				return time.UnixMilli(x).UTC()
			}
		case string:
			s := strings.TrimSpace(x)
			if s == "" {
				continue
			}
			if ms, err := strconv.ParseInt(s, 10, 64); err == nil && ms > 0 {
				return time.UnixMilli(ms).UTC()
			}
			if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
				return t.UTC()
			}
		}
	}
	return time.Time{}
}
