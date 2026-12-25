// `npx @geometer/init` (ADR-0053 slice M8). It finds `geo`, offers Geometer's own installer when it is missing,
// previews wrapping the project's MCP servers, asks, and says what to run next. Nothing is downloaded or changed
// without a yes typed in a terminal; without a terminal it only prints the commands. No dependencies.

import { accessSync, constants, statSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { spawnSync } from "node:child_process";
import { delimiter, join } from "node:path";
import { formatInitHelp, runGuardCommand } from "./guard-init.js";
import { runPluginsCommand } from "./plugins-init.js";

/** Geometer's own release URL; the same one the install guide (docs/user/install.md) uses. */
export const INSTALL_URL = "https://geometer.dev/install.sh";
export const INSTALL_COMMAND = `curl -fsSL ${INSTALL_URL} | sh`;

const CI_VARS = ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI", "JENKINS_URL", "TF_BUILD"];

const isExecutable = (p) => {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Where `geo` is: on the PATH or where the installer puts it. Returns a path or null. */
export function findGeo(env = process.env) {
  const home = env.HOME ?? "";
  const candidates = [
    ...(env.PATH ?? "").split(delimiter).filter(Boolean).map((d) => join(d, "geo")),
    join(home, ".local/lib/geometer/current/bin/geo"),
    join(home, ".local/bin/geo"),
  ];
  return candidates.find(isExecutable) ?? null;
}

/** Ask only when a person is there: both ends are a terminal and this is not CI. */
export function mayPrompt(env = process.env, stdin = process.stdin, stdout = process.stdout) {
  const ci = CI_VARS.some((k) => env[k] && !["", "0", "false"].includes(env[k].trim()));
  return Boolean(stdin.isTTY && stdout.isTTY) && !ci;
}

const isYes = (a) => ["y", "yes"].includes(a.trim().toLowerCase());

async function readAnswer(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/**
 * Runs the flow and returns the exit code. `io` is for tests: `tty` (whether to ask), `ask(question)`, `out(text)`,
 * `err(text)`, `argv`, `env`, and `cwd`.
 *
 * When invoked with `guard <subcommand> ...` or `--from <review-bundle-dir>`, routes to the unified
 * Enterprise Guard CLI without altering the default interactive MCP wrap workflow.
 */
export async function run(io = {}) {
  const argv = io.argv ?? [];
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const tty = io.tty ?? mayPrompt(env);
  const ask = io.ask ?? readAnswer;
  const out = io.out ?? ((s) => process.stdout.write(`${s}\n`));
  const err = io.err ?? ((s) => process.stderr.write(`${s}\n`));

  if (argv.length > 0) {
    const [first, ...rest] = argv;
    if (first === "--help" || first === "-h") {
      out(formatInitHelp());
      return 0;
    }
    if (first === "guard") {
      return runGuardCommand(rest, { cwd, env, out, err });
    }
    if (first === "plugins" || first === "plugin") {
      return runPluginsCommand(rest, { cwd, env, out, err });
    }
    if (first === "--from" || argv.includes("--from")) {
      return runGuardCommand(["init", ...argv], { cwd, env, out, err });
    }
  }

  const geoEnv = { ...env, PATH: env.PATH ?? "" };
  const sh = (cmd, args, stdio) => spawnSync(cmd, args, { cwd, env: geoEnv, stdio, encoding: "utf8" });

  let geo = findGeo(env);
  if (!geo) {
    out("Geometer's `geo` command is not installed on this computer.");
    out(`Install it with:\n  ${INSTALL_COMMAND}`);
    if (!tty) {
      out("Then run `npx @geometer/init` again.");
      return 3;
    }
    if (!isYes(await ask("Run that installer now? [y/N] "))) {
      out("Nothing was installed. Run the command above when you are ready.");
      return 0;
    }
    const r = sh("sh", ["-c", INSTALL_COMMAND], "inherit");
    geo = r.status === 0 ? findGeo(env) : null;
    if (!geo) {
      out(r.status === 0 ? "The installer finished, but `geo` was not found. Open a new terminal and run `npx @geometer/init` again." : "The installer did not finish. Nothing else was changed.");
      return 3;
    }
  }

  // Docker is the one thing a first check cannot do without. Reuse the first-run set-up that `geo doctor --fix` offers.
  const doctor = sh(geo, ["doctor", "--quiet"], "pipe");
  if (doctor.status !== 0) {
    if (tty) sh(geo, ["doctor", "--fix"], "inherit");
    else out((doctor.stdout || doctor.stderr || "").trimEnd());
  }

  const wrap = sh(geo, ["mcp", "wrap"], "pipe");
  const said = `${wrap.stdout ?? ""}${wrap.stderr ?? ""}`;
  if (wrap.status !== 0) {
    if (/no MCP configuration/.test(said)) {
      out("No MCP configuration found in this folder.");
      out("Next: geo check");
      return 0;
    }
    out(said.trimEnd());
    return wrap.status ?? 1;
  }
  out(wrap.stdout.trimEnd());

  if (/Nothing was written/.test(wrap.stdout)) {
    if (tty && isYes(await ask("Wrap these servers now? [y/N] "))) {
      const w = sh(geo, ["mcp", "wrap", "--write", "--yes"], "inherit");
      if (w.status !== 0) return w.status ?? 1;
    } else {
      out("Next: geo mcp wrap --write");
      return 0;
    }
  }
  out("Next: geo mcp try -- <how you run your agent>");
  return 0;
}
