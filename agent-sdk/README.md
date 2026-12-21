# Geometer Guard Client SDKs (`agent-sdk/`)

Zero-dependency client libraries for Bring-Your-Own (BYO) agents calling `geo-guard`. Both libraries handle automatic `credentials.env` rotation reload, HTTP `202` approval polling up to Guard's `expires_at_ms`, and fail-closed typed errors for `403` denials and `504` unknown outcomes.

| Package | Language | Quick verification |
| --- | --- | --- |
| [`guard-client/`](guard-client/README.md) (`@geometer/guard-client`) | TypeScript / ESM (Node 22.6+) | `cd agent-sdk/guard-client && node --test test/guard-client.test.ts` (run `npm run build` with `tsc` before packing `dist/`) |
| [`guard-client-python/`](guard-client-python/README.md) (`geometer-guard-client`) | Python 3.11+ (stdlib only) | `cd agent-sdk/guard-client-python && python3 -m unittest discover -s tests` |

Licensed under **Apache-2.0**.
