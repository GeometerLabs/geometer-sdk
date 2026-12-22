# Geometer Homepage Demo Chat Worker (`geometer-demo-chat`)

Isolated, rate-limited Cloudflare Worker powering the terminal interactive on `https://geometer.dev/#demo`.

Kept **strictly separate** from `mcp.geometer.dev` (`../mcp-charter-worker`) so the hosted Streamable HTTP Charter MCP server maintains its zero-binding, zero-inference, zero-secret security posture.

## The 4 Enforced Abuse & Cost Guardrails

1. **Isolated Sandbox & Zero Storage**
   - Separate Worker (`demo-chat.geometer.dev`) with strict `Origin` allowlisting (`https://geometer.dev`), a 16 KiB streaming body cap, zero KV/D1/R2 storage, and metadata-only JSON logs (never logs prompts or Charter text).
2. **Cloudflare Turnstile + Per-IP & Server-Signed Session Caps**
   - Canonical fail-closed Turnstile `siteverify` (`action = "demo_chat"`, `hostname = "geometer.dev"`).
   - Native Cloudflare edge per-IP rate limit binding (`CHAT_RATE_LIMITER`: 10 req / 60s per hashed IP).
   - Hard 500-character message limit + stateless HMAC-SHA256 signed session token enforcing 5 live AI turns per 15-minute session.
3. **Presets & Docs Bypass Model Calls (\$0)**
   - Scenario chips, `/preset`, `/schema`, `/charter`, `/levels`, `/guardrails`, `/test`, and direct prompt-injection checks run deterministically in TypeScript without spending neurons or DeepInfra tokens.
4. **Free-First Inference Cascade + Fail-Closed Fallback**
   - Tries **Cloudflare Workers AI** (`env.AI`, 10,000 free daily neurons on `@cf/meta/llama-3.1-8b-instruct-fp8-fast`) first.
   - Fails over to **DeepInfra** (`meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo`, ~\$0.18 / 10,000 turns) if Workers AI quota is reached (or set `AI_PROVIDER_ORDER=deepinfra,workers_ai` to prefer DeepInfra first).
   - Degrades gracefully to **Guided Deterministic Fallback** if both providers are unavailable or `DEMO_BUDGET_PAUSED=true` — the homepage never breaks.

## Offline Verification

```sh
cd demo-chat-worker
npm test
```

## Production Setup (When Ready to Deploy)

1. Create a free Cloudflare Turnstile widget (`managed` mode) for `geometer.dev` (and optionally `localhost`, `127.0.0.1` for local testing).
2. Set the three Worker secrets (never commit them to `wrangler.jsonc`):

```sh
wrangler secret put DEEPINFRA_API_KEY
wrangler secret put TURNSTILE_SECRET
openssl rand -hex 32 | wrangler secret put SESSION_HMAC_SECRET
```

3. Deploy the Worker and update the Turnstile public sitekey on `geometer.dev`:

```sh
wrangler deploy
```

4. *(Optional)* Add a Cloudflare WAF rate-limiting rule on `demo-chat.geometer.dev/chat` (e.g., 20 requests/hour per IP) as a coarse hourly backstop alongside the 60-second edge limiter.
