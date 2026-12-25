# Geometer Charter MCP Worker (`mcp.geometer.dev/mcp`)

Stateless Streamable HTTP [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server deployed on Cloudflare Workers for drafting, validating, and explaining [`geometer.charter/1`](https://docs.geometer.dev/standard/) specifications.

Licensed under **Apache-2.0** · Zero runtime dependencies · Zero data retention.

---

## Architecture & Security Posture

- **100% Stateless & Zero Data Retention:** Zero KV, D1, R2, or external database bindings; zero module-level mutable request state; structured JSON observability logs (`event`, `method`, `path`, `rpc_method`, `status`) that **never log request bodies or customer charter text**.
- **Normative `geometer.charter/1` Parity:** Reuses [`../typescript/src/charter.ts`](../typescript/src/charter.ts) directly (`parseCharter`, `validateCharter`, `canonicalCharterJson`, `charterDigest`) alongside a strict zero-dependency YAML 1.2 subset parser ([`src/yaml.ts`](src/yaml.ts)) so both YAML and JSON inputs yield byte-identical SHA-256 digests matching Rust (`geo-charter`), Go (`geocharter`), and Python.
- **Bounded Request Streaming:** Enforces a strict **64 KiB** maximum request body while streaming chunks (`413 Payload Too Large`), preventing unbounded memory buffering.
- **Read-Only MCP Surface:** Every advertised tool sets `readOnlyHint: true`. The server never writes files or fabricates human owner sign-off.

---

## Endpoints

| Route | Method | Behavior |
| --- | --- | --- |
| `/mcp` | `POST` | Streamable HTTP JSON-RPC 2.0 MCP endpoint (`2025-11-25`, `2025-06-18`, `2025-03-26`). Notifications return `202 Accepted`. |
| `/mcp` | `OPTIONS` | CORS preflight (`204 No Content`) for browser and remote MCP clients. |
| `/mcp` | `GET` | Returns `405 Method Not Allowed` with a JSON hint (stateless profile; no SSE streams). |
| `/health` | `GET` | Readiness JSON: `{ ok: true, service, version, stateless: true, data_retention: "none" }`. |
| `/` | `GET` | Service discovery JSON listing `/mcp`, capabilities, privacy posture, and docs link. |

### Advertised MCP Primitives

- **Prompt:** `setup_charter` (optional `domain`: `secops`, `devfactory`, `payments`, `commerce`, `markets`, or `general`) — plain-English Charter Setup Wizard covering the 4 boundary questions and mandatory human sign-off guardrail.
- **Tools (all `readOnlyHint: true`):**
  - `charter_template` — generates a schema-valid domain starter in YAML + canonical JSON + SHA-256 digest + field explanations (defaults to `G2`; selecting `G4` auto-enables `modules.signing`).
  - `charter_validate` — parses and checks inline YAML or JSON against `geometer.charter/1`, returning `{ valid, digest, id, title, target_level, required_faults, exclusions, errors }`.
  - `charter_explain` — validates inline YAML or JSON and renders a concise, plain-English executive summary (**Owner**, **Allowed Action**, **Needs Approval**, **On Unknown Outcome**, **Explicit Exclusions**, **Source of Truth**, **Target Level**, **Canonical Digest**) for human review and sign-off.
  - `plugin_catalog` — lists all 10 standalone Legible Agency plugins and 4 pre-built combined modules (`combo.active-oversight`, `combo.software-factory`, `combo.traceable-truth`, `combo.embodied-service`).
  - `plugin_compose` — combines any selection of plugin IDs and/or combo IDs into a schema-checked `geometer.charter/1` YAML, canonical JSON, SHA-256 digest, and MCP config.
  - `handoff_preview` — previews where a proposed action lands on Geometer's three-place line: it goes ahead (`goes_ahead`), needs approval (`waits_for_person`) or is blocked (`stopped`), separating anchored facts from agent assumptions and open unknowns.
- **MCP App UI Resource:** `ui://geometer/line-hud` (`text/html;profile=mcp-app`) — self-contained interactive three-place boundary HUD.

---

## Local Testing (100% Offline, Node 24+)

No `npm install` or network access is required:

```sh
cd mcp-charter-worker
npm test
```

The test suite invokes `worker.fetch(new Request(...))` directly and validates all 5 positive and 11 negative cross-language conformance vectors from [`../typescript/testdata/charter-vectors.json`](../typescript/testdata/charter-vectors.json) in both JSON and YAML formats.

---

## Deploy to Cloudflare Workers

Requires [Wrangler](https://developers.cloudflare.com/workers/wrangler/) authenticated to your Cloudflare account:

```sh
cd mcp-charter-worker

# Local Workers runtime preview
npx wrangler dev

# Production deploy (uses wrangler.jsonc with nodejs_compat + observability logs & traces)
npx wrangler deploy
```

To bind the custom domain `mcp.geometer.dev`, uncomment the `routes` block in [`wrangler.jsonc`](wrangler.jsonc) before deploying.

---

## Connect from MCP Clients

Point any Streamable HTTP MCP client at `https://mcp.geometer.dev/mcp` (or your own deployed `workers.dev` URL):

### Claude.ai (Web / Desktop Connectors)

1. Open **Settings → Connectors → Add custom connector**.
2. Name: **Geometer Charter**.
3. Remote MCP Server URL: `https://mcp.geometer.dev/mcp`.
4. Start a chat with: *"Run the `setup_charter` prompt to draft a `geometer.charter/1` file for my agent."*

### ChatGPT (Apps / Connectors)

1. Enable **Developer mode** in ChatGPT settings and open **Connectors → Create**.
2. MCP Server URL: `https://mcp.geometer.dev/mcp` (Authentication: **None** — stateless, zero retention).
3. Ask ChatGPT to draft, validate, and explain your `geometer.charter.yaml`.

### Claude Code

```sh
claude mcp add --transport http geometer-charter https://mcp.geometer.dev/mcp
```

### Cursor

Add to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "geometer-charter": {
      "url": "https://mcp.geometer.dev/mcp"
    }
  }
}
```
