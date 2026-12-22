# @geometer/init

Puts Geometer in front of the MCP servers your agent uses, from one command in your project folder:

```sh
npx @geometer/init
```

It does these steps, and asks before each change:

1. Finds `geo` on your PATH or where the installer puts it. If it is missing, it prints the install command and, in a terminal, offers to run it. The installer comes only from Geometer's release URL (`https://geometer.dev/install.sh`).
2. If Docker is not ready, runs `geo doctor --fix`, which shows its commands and asks.
3. Runs `geo mcp wrap` to show, per server, what would change, then asks before writing.
4. Suggests the next step: `geo mcp try -- <how you run your agent>`, or `geo check` if the folder has no MCP configuration.

Without a terminal (CI, scripts, a pipe) it never asks and never installs: it prints the command to run. It has no dependencies and sends nothing anywhere.

Undo wrapping with `geo mcp unwrap --write`. See the guide at https://geometer.dev/docs/mcp-wrap.

## Enterprise Guard CLI & Review Bundle Import

`@geometer/init` also exposes the unified Guard workflow:

```sh
# Import a Workflow Review handoff directory (charter.json or charter.yaml) into .geometer-guard/
npx @geometer/init --from ./review-bundle

# Delegate to the unified Enterprise Guard CLI (init, spec, test, audit, approvals, oauth, export, report)
npx @geometer/init guard --help
```

Licensed under Apache-2.0.
