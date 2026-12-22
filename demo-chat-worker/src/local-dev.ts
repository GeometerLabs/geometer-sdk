/**
 * Lightweight zero-dependency Node 24 local server for testing `geometer-demo-chat`
 * against your local DeepInfra API key without needing Wrangler installed.
 *
 * Usage:
 *   1. Copy `.dev.vars.example` to `.dev.vars` and set `DEEPINFRA_API_KEY=...`
 *   2. Run `npm run dev:node` (listens on http://127.0.0.1:8787)
 *   3. Open `http://127.0.0.1:4174/?api=local`
 */

import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import worker from "./index.ts";
import type { DemoChatEnv } from "./env.ts";

function loadDevVars(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  const vars: Record<string, string> = {};
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val.length > 0) vars[key] = val;
  }
  return vars;
}

const devVars = loadDevVars(resolve(process.cwd(), ".dev.vars"));
const port = Number(process.env.PORT || 8787);

const env: DemoChatEnv = {
  ALLOWED_ORIGINS: "https://geometer.dev",
  ALLOW_LOCAL_ORIGINS: "true",
  TURNSTILE_HOSTNAMES: "localhost,127.0.0.1",
  TURNSTILE_ACTION: "demo_chat",
  AI_PROVIDER_ORDER: devVars.AI_PROVIDER_ORDER || process.env.AI_PROVIDER_ORDER || "deepinfra,workers_ai",
  WORKERS_AI_MODEL: devVars.WORKERS_AI_MODEL || process.env.WORKERS_AI_MODEL || "@cf/meta/llama-3.1-8b-instruct-fp8-fast",
  DEEPINFRA_MODEL: devVars.DEEPINFRA_MODEL || process.env.DEEPINFRA_MODEL || "meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo",
  DEEPINFRA_BASE_URL: devVars.DEEPINFRA_BASE_URL || process.env.DEEPINFRA_BASE_URL || "https://api.deepinfra.com/v1/openai",
  MAX_TURNS_PER_SESSION: devVars.MAX_TURNS_PER_SESSION || process.env.MAX_TURNS_PER_SESSION || "5",
  DEMO_BUDGET_PAUSED: devVars.DEMO_BUDGET_PAUSED || process.env.DEMO_BUDGET_PAUSED || "false",
  DEEPINFRA_API_KEY: devVars.DEEPINFRA_API_KEY || process.env.DEEPINFRA_API_KEY || "",
  TURNSTILE_SECRET: devVars.TURNSTILE_SECRET || process.env.TURNSTILE_SECRET || "",
  SESSION_HMAC_SECRET: devVars.SESSION_HMAC_SECRET || process.env.SESSION_HMAC_SECRET || "local-dev-hmac-secret",
};

createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
      else if (Array.isArray(value)) headers.set(key, value.join(", "));
    }
    const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    const webReq = new Request(url, {
      method: req.method || "GET",
      headers,
      body: req.method && !["GET", "HEAD"].includes(req.method.toUpperCase()) ? body : undefined,
    });
    const webRes = await worker.fetch(webReq, env);
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
    const out = Buffer.from(await webRes.arrayBuffer());
    res.end(out);
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "local_server_error", message: err instanceof Error ? err.message : "error" }));
  }
}).listen(port, "127.0.0.1", () => {
  const mode = env.DEEPINFRA_API_KEY ? `DeepInfra live (${env.DEEPINFRA_MODEL})` : "Guided deterministic fallback (set DEEPINFRA_API_KEY in .dev.vars for live DeepInfra)";
  console.log(`Geometer demo-chat local API: http://127.0.0.1:${port}/chat — ${mode}`);
});
