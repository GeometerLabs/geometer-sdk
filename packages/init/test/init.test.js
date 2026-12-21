// Fake `geo` programs on PATH. Nothing is installed and no network is used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { findGeo, mayPrompt, run, INSTALL_COMMAND } from "../src/init.js";

const bin = new URL("../bin/init.js", import.meta.url).pathname;
const NODE_DIR = join(process.execPath, "..");

// A fake `geo` that logs its arguments and answers like the real one for the cases below.
function fakeGeo(dir, { wrap = "preview", doctor = 0 } = {}) {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, "geo");
  const preview = ".mcp.json\\n  stripe: npx -y @stripe/mcp → through Geometer (pass: nothing changes until you choose try or guard)\\n\\nNothing was written. To wrap 1 server(s) in 1 file(s), run again with --write.";
  writeFileSync(
    p,
    `#!/bin/sh
echo "$@" >> "${dir}/calls.log"
case "$1 $2 $3" in
  "doctor --quiet "*) exit ${doctor} ;;
  "doctor --fix "*) exit 0 ;;
  "mcp wrap --write") echo "Wrapped: .mcp.json"; exit 0 ;;
  "mcp wrap "*) ${wrap === "none" ? 'echo "Geometer found no MCP configuration in this folder." >&2; exit 3' : `printf '${preview}\\n'; exit 0`} ;;
esac
exit 0
`,
  );
  chmodSync(p, 0o755);
  return p;
}
const calls = (dir) => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n") : []);
const home = () => mkdtempSync(join(tmpdir(), "init-home-"));
function env(pathDirs, h = home()) {
  return { PATH: [...pathDirs, NODE_DIR, "/usr/bin", "/bin"].join(":"), HOME: h };
}
function collect() {
  const lines = [];
  return { lines, out: (s) => lines.push(s), text: () => lines.join("\n") };
}

test("finds geo on the PATH, in the installer's folders, and not otherwise", () => {
  const d = mkdtempSync(join(tmpdir(), "init-bin-"));
  const geo = fakeGeo(d);
  assert.equal(findGeo(env([d])), geo);
  const h = home();
  assert.equal(findGeo(env([], h)), null);
  const local = fakeGeo(join(h, ".local/lib/geometer/current/bin"));
  assert.equal(findGeo(env([], h)), local);
  const h2 = home();
  const dotlocal = fakeGeo(join(h2, ".local/bin"));
  assert.equal(findGeo(env([], h2)), dotlocal);
});

test("a terminal is needed to ask: not CI, not a pipe", () => {
  const tty = { isTTY: true };
  assert.equal(mayPrompt({}, tty, tty), true);
  assert.equal(mayPrompt({ CI: "true" }, tty, tty), false);
  assert.equal(mayPrompt({}, { isTTY: false }, tty), false);
});

test("geo missing, no terminal: prints the install command and never installs or asks", () => {
  const r = spawnSync(process.execPath, [bin], { env: env([]), encoding: "utf8", cwd: mkdtempSync(join(tmpdir(), "init-proj-")), input: "" });
  assert.equal(r.status, 3);
  assert.ok(r.stdout.includes(INSTALL_COMMAND), r.stdout);
  assert.ok(r.stdout.includes("https://geometer.dev/install.sh"));
  assert.ok(!/\[y\/N\]/.test(r.stdout), "no prompt without a terminal");
});

test("geo missing, terminal: asks, and a no installs nothing", async () => {
  const c = collect();
  const asked = [];
  const code = await run({ env: env([]), tty: true, out: c.out, ask: async (q) => (asked.push(q), "n") });
  assert.equal(code, 0);
  assert.equal(asked.length, 1);
  assert.ok(c.text().includes("Nothing was installed"));
});

test("geo missing, terminal, yes: runs the installer from Geometer's URL (a fake curl and sh)", async () => {
  const fakes = mkdtempSync(join(tmpdir(), "init-fakes-"));
  const h = home();
  const log = join(fakes, "ran.log");
  // The fake `curl` records its URL and prints a script; the fake `sh -c` line is run by the real sh with the fake curl first on PATH.
  writeFileSync(join(fakes, "curl"), `#!/bin/sh\necho "$@" >> "${log}"\necho 'mkdir -p "$HOME/.local/bin"; printf "#!/bin/sh\\nexit 0\\n" > "$HOME/.local/bin/geo"; chmod +x "$HOME/.local/bin/geo"'\n`);
  chmodSync(join(fakes, "curl"), 0o755);
  const c = collect();
  const code = await run({ env: env([fakes], h), tty: true, out: c.out, ask: async () => "y", cwd: mkdtempSync(join(tmpdir(), "init-proj-")) });
  assert.match(readFileSync(log, "utf8"), /https:\/\/geometer\.dev\/install\.sh/);
  assert.equal(code, 0, c.text());
  assert.ok(findGeo(env([], h)), "geo is where the installer put it");
});

test("geo found, not a terminal: previews the wrap, never asks, never writes", () => {
  const d = mkdtempSync(join(tmpdir(), "init-bin-"));
  fakeGeo(d);
  const r = spawnSync(process.execPath, [bin], { env: env([d]), encoding: "utf8", cwd: mkdtempSync(join(tmpdir(), "init-proj-")), input: "" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("stripe: npx -y @stripe/mcp → through Geometer"), r.stdout);
  assert.ok(r.stdout.includes("Next: geo mcp wrap --write"));
  assert.ok(!/\[y\/N\]/.test(r.stdout));
  const log = calls(d);
  assert.ok(!log.some((l) => l.includes("--write") || l.includes("--fix")), log.join("\n"));
});

test("geo found, terminal, yes: previews, asks, writes, and suggests geo mcp try", async () => {
  const d = mkdtempSync(join(tmpdir(), "init-bin-"));
  fakeGeo(d);
  const c = collect();
  const asked = [];
  const code = await run({ env: env([d]), tty: true, out: c.out, ask: async (q) => (asked.push(q), "yes") });
  assert.equal(code, 0);
  assert.deepEqual(asked, ["Wrap these servers now? [y/N] "]);
  assert.ok(calls(d).includes("mcp wrap --write --yes"));
  assert.equal(c.lines.at(-1), "Next: geo mcp try -- <how you run your agent>");
});

test("geo found, terminal, no: nothing is written", async () => {
  const d = mkdtempSync(join(tmpdir(), "init-bin-"));
  fakeGeo(d);
  const c = collect();
  await run({ env: env([d]), tty: true, out: c.out, ask: async () => "" });
  assert.ok(!calls(d).some((l) => l.includes("--write")));
  assert.equal(c.lines.at(-1), "Next: geo mcp wrap --write");
});

test("no MCP configuration: suggests geo check", async () => {
  const d = mkdtempSync(join(tmpdir(), "init-bin-"));
  fakeGeo(d, { wrap: "none" });
  const c = collect();
  assert.equal(await run({ env: env([d]), tty: false, out: c.out }), 0);
  assert.equal(c.lines.at(-1), "Next: geo check");
});

test("Docker not ready: geo doctor --fix in a terminal, only the message otherwise", async () => {
  const d = mkdtempSync(join(tmpdir(), "init-bin-"));
  fakeGeo(d, { doctor: 1 });
  await run({ env: env([d]), tty: true, out: () => {}, ask: async () => "n" });
  assert.ok(calls(d).includes("doctor --fix"));
  const d2 = mkdtempSync(join(tmpdir(), "init-bin-"));
  fakeGeo(d2, { doctor: 1 });
  await run({ env: env([d2]), tty: false, out: () => {} });
  assert.ok(!calls(d2).includes("doctor --fix"));
});
