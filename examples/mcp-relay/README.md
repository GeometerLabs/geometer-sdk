# 1-Command MCP Relay Quickstart (`geo-mcp-relay`)

Put Geometer in front of **any** existing MCP server for **Claude Code**, **Cursor**, or internal enterprise agents in under 2 minutes — with **zero changes to your agent or orchestrator code**.

```
Claude Code / Cursor / Enterprise Host
        │  (standard MCP JSON-RPC over stdio)
        ▼
  geo-mcp-relay  ◄── charter.json (ops.mcp-tool-guard) + geo-guard policy
        │  (allowed reads pass; writes hold for action-bound approval;
        │   forbidden calls block 403; unknown outcomes fail closed)
        ▼
  Upstream MCP Server (Stripe, Linear, GitHub, internal tools, ...)
```

---

## Option A — 1-Command Automatic Wrap (Recommended)

In any project that already has `.mcp.json` or `.cursor/mcp.json`, run:

```sh
npx @geometer/init
```

`@geometer/init` previews `geo mcp wrap` for each configured MCP server, asks before writing changes, and gives you the exact next command (`geo mcp try -- <your agent>`).

---

## Option B — Conversational Charter Authoring + Drop-In `geo-mcp-relay` Config

### 1. Author & validate your Charter conversationally in Claude Code / Cursor

`npx -y @geometer/cli mcp serve` exposes Charter authoring MCP tools directly inside your IDE with zero manual binary install:

- **`charter_template`** — generate a starter `geometer.charter/1` skeleton for your workflow
- **`charter_validate`** — strictly validate fields, fail-closed unknown-outcome policy, and non-empty exclusions
- **`charter_write`** — write the verified Charter file to disk

This lets developers draft and validate their `geometer.charter/1` document conversationally before running `geo bench` or placing `geo-mcp-relay` in front of production tools.

### 2. Copy the relay config snippet

Copy [`mcp-relay.example.json`](mcp-relay.example.json) into `.mcp.json` (Claude Code), `claude_desktop_config.json`, or `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "geometer": {
      "command": "npx",
      "args": ["-y", "@geometer/cli", "mcp", "serve"]
    },
    "payments-mcp": {
      "command": "geo-mcp-relay",
      "args": [
        "--charter", "./charter.json",
        "--mode", "guard",
        "--",
        "npx", "-y", "@stripe/mcp"
      ],
      "env": {
        "GEOMETER_GUARD_URL": "http://127.0.0.1:8080",
        "GEOMETER_CREDENTIALS_FILE": "./secrets/agent/credentials.env"
      }
    }
  }
}
```

### 3. What `charter.json` (`ops.mcp-tool-guard`) enforces

| Partition | Policy in [`charter.json`](charter.json) | Runtime behavior |
| --- | --- | --- |
| **Allow** | Read-only tools (`list_*`, `get_*`, `search_*`, `read_*`, `describe_*`) | Forwarded directly to the upstream MCP server with decision logging |
| **Require Human** | State-mutating write tools (`create_*`, `update_*`, `post_*`, financial calls) | Held (`202 Held`) for action-bound human approval tied to the exact SHA-256 payload digest |
| **Forbid** | Destructive operations (`delete_*`, `drop_*`, `purge_*`), secret egress, unlisted tools | Refused (`403 Blocked`), non-retryable |
| **Unknown Outcome** | `hold_for_human` | Fails closed — never blindly retries an uncertain tool invocation |

### 4. Verify this quickstart offline (zero network required)

```sh
node verify-quickstart.mjs
```

`verify-quickstart.mjs` strictly parses [`charter.json`](charter.json) with `@geometer/contracts` (`parseCharter` + `charterDigest`) and validates [`mcp-relay.example.json`](mcp-relay.example.json).

---

## Honest Scope & Exclusions

Per Geometer's Honesty Invariants, [`charter.json`](charter.json) explicitly declares what `geo-mcp-relay` does **not** cover:

- Direct shell commands or HTTP requests executed outside MCP tool servers
- Manual changes made directly in upstream SaaS dashboards outside the relayed MCP server
- Upstream provider side effects occurring inside non-idempotent third-party webhooks
