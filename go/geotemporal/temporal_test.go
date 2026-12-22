package geotemporal

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// pipeListener implements net.Listener over pure in-memory net.Pipe() pairs so
// httptest.Server exercises full HTTP/1.1 wire framing even inside network-
// isolated sandboxes where loopback TCP connect returns EPERM.
type pipeListener struct {
	conns  chan net.Conn
	closed chan struct{}
	once   sync.Once
}

func newPipeListener() *pipeListener {
	return &pipeListener{
		conns:  make(chan net.Conn, 16),
		closed: make(chan struct{}),
	}
}

func (l *pipeListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *pipeListener) Close() error {
	l.once.Do(func() { close(l.closed) })
	return nil
}

func (l *pipeListener) Addr() net.Addr { return pipeAddr{} }

func (l *pipeListener) DialContext(ctx context.Context, _, _ string) (net.Conn, error) {
	serverConn, clientConn := net.Pipe()
	select {
	case l.conns <- serverConn:
		return clientConn, nil
	case <-l.closed:
		serverConn.Close()
		clientConn.Close()
		return nil, net.ErrClosed
	case <-ctx.Done():
		serverConn.Close()
		clientConn.Close()
		return nil, ctx.Err()
	}
}

type pipeAddr struct{}

func (pipeAddr) Network() string { return "pipe" }
func (pipeAddr) String() string  { return "127.0.0.1:0" }

// newTestGuardServer starts an httptest.Server backed by real loopback TCP when
// permitted by the environment, and transparently falls back to an in-memory
// net.Pipe()-backed httptest.Server when running inside a socket-restricted
// sandbox where loopback connect returns EPERM.
func newTestGuardServer(t *testing.T, handler http.Handler) (string, *http.Client) {
	t.Helper()
	srv := httptest.NewServer(handler)
	// Probe whether loopback TCP connect is permitted in this environment.
	probe, err := net.DialTimeout("tcp", srv.Listener.Addr().String(), 200*time.Millisecond)
	if err == nil {
		_ = probe.Close()
		t.Cleanup(srv.Close)
		return srv.URL, srv.Client()
	}
	srv.Close()
	if !errors.Is(err, syscall.EPERM) && !errors.Is(err, syscall.EACCES) {
		t.Fatalf("unexpected loopback dial error: %v", err)
	}

	pl := newPipeListener()
	pipeSrv := httptest.NewUnstartedServer(handler)
	pipeSrv.Listener = pl
	pipeSrv.Start()
	t.Cleanup(pipeSrv.Close)

	client := &http.Client{
		Transport: &http.Transport{
			DialContext: pl.DialContext,
		},
	}
	return "http://guard.test", client
}

func newTestClient(t *testing.T, handler http.Handler, timeout time.Duration) *GuardClient {
	t.Helper()
	baseURL, httpClient := newTestGuardServer(t, handler)
	if timeout > 0 {
		httpClient.Timeout = timeout
	}
	gc, err := NewGuardClient(ClientConfig{
		BaseURL:     baseURL,
		BearerToken: "gg_test_token",
		HTTPClient:  httpClient,
	})
	if err != nil {
		t.Fatalf("NewGuardClient failed: %v", err)
	}
	return gc
}

func TestComputePayloadHashDeterministicAndSensitive(t *testing.T) {
	reqA := CheckRequest{
		Action:         "payments.refund",
		IdempotencyKey: "idem-1",
		Payload: map[string]any{
			"amount_cents": 2500,
			"order_id":     "ORD-42",
			"meta":         map[string]any{"b": 2, "a": 1},
		},
	}
	reqB := CheckRequest{
		Action:         "payments.refund",
		IdempotencyKey: "idem-1",
		Payload: map[string]any{
			"meta":         map[string]any{"a": 1, "b": 2},
			"order_id":     "ORD-42",
			"amount_cents": 2500,
		},
	}
	hashA, err := ComputePayloadHash(reqA)
	if err != nil {
		t.Fatalf("ComputePayloadHash(reqA) error: %v", err)
	}
	hashB, err := ComputePayloadHash(reqB)
	if err != nil {
		t.Fatalf("ComputePayloadHash(reqB) error: %v", err)
	}
	if hashA != hashB {
		t.Fatalf("expected identical hashes across key orders, got %s vs %s", hashA, hashB)
	}

	// Changing a single numeric value MUST produce a different digest.
	reqMutated := CheckRequest{
		Action:         "payments.refund",
		IdempotencyKey: "idem-1",
		Payload: map[string]any{
			"amount_cents": 25000,
			"order_id":     "ORD-42",
			"meta":         map[string]any{"a": 1, "b": 2},
		},
	}
	hashMut, err := ComputePayloadHash(reqMutated)
	if err != nil {
		t.Fatalf("ComputePayloadHash(reqMutated) error: %v", err)
	}
	if hashMut == hashA {
		t.Fatalf("expected payload mutation to change digest, both were %s", hashA)
	}
}

func TestGuardActivity200AllowedExecutesAndReturnsReceipt(t *testing.T) {
	var seenHeaders http.Header
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenHeaders = r.Header.Clone()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Guard-Decision", "dec_allow_1")
		w.Header().Set("X-Geometer-Receipt", "rcpt_allow_1")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":  "ok",
			"receipt": "rcpt_allow_1",
		})
	}), 5*time.Second)

	req := CheckRequest{
		Action:         "payments.refund",
		Path:           "/v1/refunds",
		IdempotencyKey: "idem-allow-1",
		Payload:        map[string]any{"order_id": "ORD-1", "amount_cents": 5000},
		RequestedBy:    []string{"alice"},
		WorkflowID:     "wf-101",
		RunID:          "run-202",
	}
	expectedHash, err := ComputePayloadHash(req)
	if err != nil {
		t.Fatalf("ComputePayloadHash: %v", err)
	}

	executed := 0
	res, err := GuardActivity(context.Background(), client, req, func(ctx context.Context) (string, error) {
		executed++
		return "refund-created", nil
	})
	if err != nil {
		t.Fatalf("GuardActivity returned unexpected error: %v", err)
	}
	if executed != 1 {
		t.Fatalf("expected executeFn called once, got %d", executed)
	}
	if res.Output != "refund-created" {
		t.Fatalf("unexpected output %q", res.Output)
	}
	if res.Decision.Kind != DecisionAllowed || res.Receipt != "rcpt_allow_1" {
		t.Fatalf("unexpected decision/receipt: %+v", res)
	}
	if seenHeaders.Get("Authorization") != "Bearer gg_test_token" {
		t.Fatalf("missing bearer token header: %q", seenHeaders.Get("Authorization"))
	}
	if seenHeaders.Get("Idempotency-Key") != "idem-allow-1" {
		t.Fatalf("missing Idempotency-Key header: %q", seenHeaders.Get("Idempotency-Key"))
	}
	if seenHeaders.Get("X-Geometer-Payload-SHA256") != expectedHash {
		t.Fatalf("payload hash header mismatch: got %q want %q", seenHeaders.Get("X-Geometer-Payload-SHA256"), expectedHash)
	}
	if seenHeaders.Get("Geo-Requested-By") != "alice" {
		t.Fatalf("Geo-Requested-By mismatch: %q", seenHeaders.Get("Geo-Requested-By"))
	}
	if seenHeaders.Get("X-Temporal-Workflow-ID") != "wf-101" || seenHeaders.Get("X-Temporal-Run-ID") != "run-202" {
		t.Fatalf("Temporal correlation headers missing: wf=%q run=%q", seenHeaders.Get("X-Temporal-Workflow-ID"), seenHeaders.Get("X-Temporal-Run-ID"))
	}
}

func TestGuardActivity202HeldWithoutSignalReturnsHeldActionError(t *testing.T) {
	expires := time.Now().Add(10 * time.Minute).UTC().Truncate(time.Millisecond)
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"guard": map[string]any{
				"decision": "hold",
				"code":     "held_for_approval",
				"rule":     "refund-above-100",
				"reason":   "refund exceeds autonomous threshold",
				"detail": map[string]any{
					"approval":      "apr_777",
					"expires_at_ms": expires.UnixMilli(),
				},
			},
		})
	}), 5*time.Second)

	req := CheckRequest{
		Action:         "payments.refund",
		IdempotencyKey: "idem-held-1",
		Payload:        map[string]any{"amount_cents": 25000},
	}
	expectedHash, _ := ComputePayloadHash(req)

	executed := 0
	_, err := GuardActivity(context.Background(), client, req, func(ctx context.Context) (string, error) {
		executed++
		return "should-not-run", nil
	})
	if executed != 0 {
		t.Fatalf("executeFn must NOT run when held without signal, ran %d times", executed)
	}
	var heldErr *HeldActionError
	if !errors.As(err, &heldErr) || !errors.Is(err, ErrHeld) {
		t.Fatalf("expected *HeldActionError, got %T (%v)", err, err)
	}
	if !heldErr.NonRetryable() {
		t.Fatal("HeldActionError must report NonRetryable() == true")
	}
	if heldErr.ApprovalID != "apr_777" {
		t.Fatalf("ApprovalID=%q want apr_777", heldErr.ApprovalID)
	}
	if heldErr.SignalName != "geometer.approval.apr_777" {
		t.Fatalf("SignalName=%q want geometer.approval.apr_777", heldErr.SignalName)
	}
	if heldErr.PayloadHash != expectedHash {
		t.Fatalf("PayloadHash=%q want %q", heldErr.PayloadHash, expectedHash)
	}
	if !heldErr.ExpiresAt.Equal(expires) {
		t.Fatalf("ExpiresAt=%v want %v", heldErr.ExpiresAt, expires)
	}
}

func TestGuardActivity202HeldApprovedSignalExecutes(t *testing.T) {
	expires := time.Now().Add(5 * time.Minute).UTC()
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"guard": map[string]any{
				"decision": "hold",
				"reason":   "needs finance approval",
				"detail": map[string]any{
					"approval":      "apr_ok_1",
					"expires_at_ms": expires.UnixMilli(),
				},
			},
		})
	}), 5*time.Second)

	req := CheckRequest{
		Action:         "payments.refund",
		IdempotencyKey: "idem-held-ok",
		Payload:        map[string]any{"amount_cents": 20000},
	}
	expectedHash, _ := ComputePayloadHash(req)

	sigCh := make(chan ApprovalSignal, 1)
	sigCh <- ApprovalSignal{
		ApprovalID:  "apr_ok_1",
		Decision:    ApprovalApproved,
		PayloadHash: expectedHash,
		Approver:    "finance.lead@example.com",
	}

	interceptor := NewInterceptor(
		client,
		WithSignalResolver(func(ctx context.Context, d Decision) SignalChannel {
			if d.SignalName != "geometer.approval.apr_ok_1" {
				t.Errorf("unexpected SignalName %q", d.SignalName)
			}
			return NewChannelSignalSource(sigCh)
		}),
		WithApprovalTimeout(2*time.Second),
	)

	executed := 0
	res, err := interceptor.GuardActivity(context.Background(), req, func(ctx context.Context) (any, error) {
		executed++
		return map[string]any{"refunded": true}, nil
	})
	if err != nil {
		t.Fatalf("expected approved activity to succeed, got %v", err)
	}
	if executed != 1 {
		t.Fatalf("expected executeFn called once, got %d", executed)
	}
	if res.Approval == nil || res.Approval.Approver != "finance.lead@example.com" {
		t.Fatalf("expected approval metadata on result, got %+v", res.Approval)
	}
}

func TestGuardActivity202HeldTamperedPayloadHashRejected(t *testing.T) {
	expires := time.Now().Add(5 * time.Minute).UTC()
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"guard": map[string]any{
				"decision": "hold",
				"detail": map[string]any{
					"approval":      "apr_tamper_1",
					"expires_at_ms": expires.UnixMilli(),
				},
			},
		})
	}), 5*time.Second)

	req := CheckRequest{
		Action:         "payments.refund",
		IdempotencyKey: "idem-tamper",
		Payload:        map[string]any{"amount_cents": 50000},
	}

	// Attacker replays an approval signal computed for a different payload hash.
	sigCh := make(chan ApprovalSignal, 1)
	sigCh <- ApprovalSignal{
		ApprovalID:  "apr_tamper_1",
		Decision:    ApprovalApproved,
		PayloadHash: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
		Approver:    "finance.lead@example.com",
	}

	executed := 0
	_, err := GuardActivityWithSignal(
		context.Background(),
		client,
		req,
		NewChannelSignalSource(sigCh),
		2*time.Second,
		func(ctx context.Context) (string, error) {
			executed++
			return "bad", nil
		},
	)
	if executed != 0 {
		t.Fatalf("executeFn MUST NOT run when approval PayloadHash is tampered, ran %d times", executed)
	}
	var blocked *BlockedError
	if !errors.As(err, &blocked) || !errors.Is(err, ErrApprovalTampered) {
		t.Fatalf("expected *BlockedError wrapping ErrApprovalTampered, got %T (%v)", err, err)
	}
	if !blocked.Tampered || !blocked.NonRetryable() {
		t.Fatalf("expected Tampered=true and NonRetryable=true, got %+v", blocked)
	}
}

func TestAwaitApprovalSignalDeniedExpiredAndCanceled(t *testing.T) {
	held := Decision{
		Kind:        DecisionHeld,
		StatusCode:  http.StatusAccepted,
		ApprovalID:  "apr_case_1",
		SignalName:  "geometer.approval.apr_case_1",
		PayloadHash: "sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
		ExpiresAt:   time.Now().Add(1 * time.Minute),
	}

	// 1. Denied by approver
	denyCh := make(chan ApprovalSignal, 1)
	denyCh <- ApprovalSignal{
		ApprovalID:  held.ApprovalID,
		Decision:    ApprovalDenied,
		PayloadHash: held.PayloadHash,
		Reason:      "customer charge already reversed",
	}
	_, err := AwaitApprovalSignal(context.Background(), NewChannelSignalSource(denyCh), held, time.Second)
	var blocked *BlockedError
	if !errors.As(err, &blocked) || !errors.Is(err, ErrApprovalDenied) || !blocked.NonRetryable() {
		t.Fatalf("expected non-retryable ErrApprovalDenied, got %T (%v)", err, err)
	}

	// 2. Explicit expired signal
	expCh := make(chan ApprovalSignal, 1)
	expCh <- ApprovalSignal{
		ApprovalID:  held.ApprovalID,
		Decision:    ApprovalExpired,
		PayloadHash: held.PayloadHash,
	}
	_, err = AwaitApprovalSignal(context.Background(), NewChannelSignalSource(expCh), held, time.Second)
	if !errors.Is(err, ErrApprovalExpired) {
		t.Fatalf("expected ErrApprovalExpired, got %v", err)
	}

	// 3. Timeout waiting for signal -> fail closed with ErrApprovalExpired
	silentCh := make(chan ApprovalSignal)
	_, err = AwaitApprovalSignal(context.Background(), NewChannelSignalSource(silentCh), held, 25*time.Millisecond)
	if !errors.Is(err, ErrApprovalExpired) {
		t.Fatalf("expected ErrApprovalExpired on timeout, got %v", err)
	}

	// 4. Context canceled -> fail closed with UnknownOutcomeError wrapping context.Canceled
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = AwaitApprovalSignal(ctx, NewChannelSignalSource(silentCh), held, time.Second)
	var unk *UnknownOutcomeError
	if !errors.As(err, &unk) || !errors.Is(err, context.Canceled) || !unk.NonRetryable() {
		t.Fatalf("expected non-retryable UnknownOutcomeError wrapping context.Canceled, got %T (%v)", err, err)
	}

	// 5. Unrecognized decision string -> NEVER silently auto-approve
	weirdCh := make(chan ApprovalSignal, 1)
	weirdCh <- ApprovalSignal{
		ApprovalID:  held.ApprovalID,
		Decision:    ApprovalStatus("maybe"),
		PayloadHash: held.PayloadHash,
	}
	_, err = AwaitApprovalSignal(context.Background(), NewChannelSignalSource(weirdCh), held, time.Second)
	if !errors.Is(err, ErrUnknownOutcome) {
		t.Fatalf("expected ErrUnknownOutcome for unknown approval verdict, got %v", err)
	}
}

func TestGuardActivity403BlockedIsNonRetryable(t *testing.T) {
	var calls atomic.Int32
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"guard": map[string]any{
				"decision": "deny",
				"code":     "refused_by_policy",
				"rule":     "refund-max-bound",
				"reason":   "amount 999999 exceeds max 50000",
			},
		})
	}), 5*time.Second)

	executed := 0
	_, err := GuardActivity(context.Background(), client, CheckRequest{
		Action:         "payments.refund",
		IdempotencyKey: "idem-403",
		Payload:        map[string]any{"amount_cents": 999999},
	}, func(ctx context.Context) (string, error) {
		executed++
		return "bad", nil
	})

	if executed != 0 {
		t.Fatalf("executeFn must not run on 403 Blocked")
	}
	if calls.Load() != 1 {
		t.Fatalf("expected exactly 1 Guard call, got %d", calls.Load())
	}
	var blocked *BlockedError
	if !errors.As(err, &blocked) || !errors.Is(err, ErrBlocked) {
		t.Fatalf("expected *BlockedError, got %T (%v)", err, err)
	}
	if !blocked.NonRetryable() || blocked.Rule != "refund-max-bound" {
		t.Fatalf("unexpected BlockedError fields: %+v", blocked)
	}
}

func TestGuardActivity500TimeoutAndNullApprovalFailClosedWithoutRetry(t *testing.T) {
	t.Run("http_500", func(t *testing.T) {
		var calls atomic.Int32
		client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, `{"error":"internal error"}`)
		}), 5*time.Second)

		executed := 0
		_, err := GuardActivity(context.Background(), client, CheckRequest{
			Action:         "payments.refund",
			IdempotencyKey: "idem-500",
		}, func(ctx context.Context) (string, error) {
			executed++
			return "bad", nil
		})
		if executed != 0 || calls.Load() != 1 {
			t.Fatalf("expected 0 executions and 1 Guard call (zero retries), got exec=%d calls=%d", executed, calls.Load())
		}
		var unk *UnknownOutcomeError
		if !errors.As(err, &unk) || !errors.Is(err, ErrUnknownOutcome) || !unk.NonRetryable() {
			t.Fatalf("expected non-retryable *UnknownOutcomeError, got %T (%v)", err, err)
		}
	})

	t.Run("http_202_null_approval", func(t *testing.T) {
		client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"guard":{"decision":"hold","code":"outcome_unknown","detail":{"approval":null}}}`)
		}), 5*time.Second)

		_, err := GuardActivity(context.Background(), client, CheckRequest{
			Action:         "payments.refund",
			IdempotencyKey: "idem-202-null",
		}, func(ctx context.Context) (string, error) { return "bad", nil })
		var unk *UnknownOutcomeError
		if !errors.As(err, &unk) || !unk.NonRetryable() {
			t.Fatalf("202 with approval:null must fail closed as UnknownOutcomeError, got %T (%v)", err, err)
		}
	})

	t.Run("malformed_json", func(t *testing.T) {
		client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{truncated`)
		}), 5*time.Second)

		_, err := GuardActivity(context.Background(), client, CheckRequest{
			Action:         "payments.refund",
			IdempotencyKey: "idem-bad-json",
		}, func(ctx context.Context) (string, error) { return "bad", nil })
		var unk *UnknownOutcomeError
		if !errors.As(err, &unk) || !unk.NonRetryable() {
			t.Fatalf("malformed JSON must fail closed as UnknownOutcomeError, got %T (%v)", err, err)
		}
	})

	t.Run("timeout_no_retry", func(t *testing.T) {
		var calls atomic.Int32
		unblock := make(chan struct{})

		client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			select {
			case <-unblock:
			case <-r.Context().Done():
			}
		}), 60*time.Millisecond)
		// Register unblock AFTER newTestClient so LIFO cleanup unblocks the
		// server goroutine BEFORE httptest.Server.Close() waits for handlers.
		t.Cleanup(func() { close(unblock) })

		executed := 0
		_, err := GuardActivity(context.Background(), client, CheckRequest{
			Action:         "payments.refund",
			IdempotencyKey: "idem-timeout",
		}, func(ctx context.Context) (string, error) {
			executed++
			return "bad", nil
		})
		if executed != 0 || calls.Load() != 1 {
			t.Fatalf("timeout must NOT retry or execute activity; exec=%d calls=%d", executed, calls.Load())
		}
		var unk *UnknownOutcomeError
		if !errors.As(err, &unk) || !unk.NonRetryable() {
			t.Fatalf("timeout must fail closed as UnknownOutcomeError, got %T (%v)", err, err)
		}
	})
}
