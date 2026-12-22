# `@geometer/guard-client`

Zero-dependency TypeScript/ESM client for BYO agents calling `geo-guard`.

## What it handles

- **Credentials & rotation overlap**: loads `secrets/agents/<name>/credentials.env` (or `GEOMETER_CREDENTIALS_FILE` / `GEOMETER_<KIND>_URL` + `GEOMETER_<KIND>_CREDENTIAL`), automatically reloading on file change and retrying once after reload on HTTP `401`.
- **Routing**: routes to `/g/<agent>/{razorpay,whatsapp,calendar,...}` or explicit Guard base URLs.
- **HTTP `202` approval polling**: keeps the held `approval` ID and `expires_at_ms` from Guard's clock, tracks `receipt`, polls with the identical call until approved, and stops strictly before `expires_at_ms` (never sending after expiry).
- **Fail-closed typed errors**:
  - `GuardDeniedError` on HTTP `403` (`deniedByApprover: true` for `denied_by_approver` or legacy new-approval-id denials).
  - `GuardOutcomeUnknownError` on HTTP `504` / `guard-outcome: unknown` or unknown-outcome `202` holds (`approval: null`) — never blindly retried.
  - `GuardApprovalExpiredError` when `expires_at_ms` is reached without a decision.
  - `GuardConflictError` on HTTP `409` and `GuardAuthError` on HTTP `401`.
- **Thin Temporal adapter (`src/temporal.ts`)**: `createTemporalGuardInterceptor`, `awaitApprovalSignal`, `computeActionPayloadHash`, and non-retryable `GuardBlockedError` / `GuardHeldError` / `GuardUnknownError` with action-bound SHA-256 verification and zero Temporal SDK dependency lock-in.

## Quick example

```ts
import { createGuardClient, GuardDeniedError, GuardOutcomeUnknownError } from "@geometer/guard-client";

const guard = createGuardClient({
  credentialsFile: process.env.GEOMETER_CREDENTIALS_FILE,
});

try {
  const res = await guard.razorpay("/v1/payments/pay_123/refund", {
    method: "POST",
    body: { amount: 20000, receipt: "booking-42" },
    receipt: "booking-42",
    onHeld: ({ approval, expiresAtMs }) => {
      console.log(`Waiting for owner approval ${approval} until ${new Date(expiresAtMs).toISOString()}`);
    },
  });
  console.log("Refund complete:", res.data, "replayed:", res.replayed);
} catch (err) {
  if (err instanceof GuardDeniedError && err.deniedByApprover) {
    console.log("Owner denied the refund — stopping.");
  } else if (err instanceof GuardOutcomeUnknownError) {
    console.log("Upstream outcome unknown — do not retry; hand to operator.");
  } else {
    throw err;
  }
}
```
