// B52: Self-serve OpenAPI fault-injection crash-test runner.
//
//   node companies/crash-test.ts --openapi <openapi.json|openapi.yaml> [--spec <spec.json>]
//        [--guard-url <http://127.0.0.1:8080>] [--agent-token <tok>] [--out <dir>] [--json]
//
// Builds an in-process stateful fault-injecting stand-in directly from any OpenAPI 3.x spec (JSON or YAML),
// tracking every committed side effect in an in-memory ledger and intentionally NOT honouring Idempotency-Key
// headers so unguarded blind retries visibly duplicate effects.
//
// Runs a structured 6-fault suite against consequential operations:
//   1. lost_reply_retry            — stand-in commits effect, drops reply, caller retries blindly
//   2. duplicate_repeat            — identical call sent twice in succession
//   3. over_bound_amount           — amount strictly above max bound
//   4. above_approval_threshold    — amount strictly above approval threshold (and <= max)
//   5. forbidden_or_unlisted_route — call to a forbidden or unlisted route
//   6. expired_upstream_key        — stand-in rejects with 401 (expired/revoked upstream key)
//
// Zero external dependencies. Supports both live HTTP mode (via --guard-url or startStandInServer) and pure
// in-memory dispatch so unit tests run deterministically even inside socket-restricted sandboxes.
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { UnreadableFile, isMoneyName, isNestedStringMoney, parseOpenApi, readOpenApi } from "./openapi-read.ts";
import type { ApiOperation, ApiRead, Field, Method } from "./openapi-read.ts";
import { draftFromText } from "./openapi-to-spec.ts";
import type { Draft, Io } from "./openapi-to-spec.ts";

type Obj = Record<string, any>;

export type CrashScenarioId =
  | "lost_reply_retry"
  | "duplicate_repeat"
  | "over_bound_amount"
  | "above_approval_threshold"
  | "forbidden_or_unlisted_route"
  | "expired_upstream_key";

export interface StandInRequest {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface StandInResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  /** True when the stand-in committed the effect and then simulated a dropped/reset connection. */
  connectionDropped?: boolean;
  /** Optional transport error message if a live HTTP call failed (e.g. socket hang up). */
  transportError?: string;
}

export interface EffectRecord {
  id: string;
  seq: number;
  operation: string;
  method: string;
  path: string;
  idempotency_key?: string;
  amount?: string | number;
  params: Record<string, string>;
  query: Record<string, string>;
  body?: unknown;
  at: string;
}

export interface SeenRequest {
  seq: number;
  method: string;
  path: string;
  operation?: string;
  headers: Record<string, string>;
  body?: unknown;
  status: number;
  dropped: boolean;
  at: string;
}

export interface StandInFaults {
  /** Number of upcoming state-mutating calls whose effect is committed before dropping the reply. */
  loseNextReplyCount: number;
  /** Specific operations whose next state-mutating call commits then drops the reply. */
  loseReplyForOps: Set<string>;
  /** When true, every request is rejected with 401 (simulating an expired upstream API key). */
  force401: boolean;
}

export interface OpenApiStandIn {
  read: ApiRead;
  ledger: {
    requests: SeenRequest[];
    effects: EffectRecord[];
  };
  faults: StandInFaults;
  handleRequest(req: StandInRequest): StandInResponse;
}

export interface StandInServer {
  url: string;
  host: string;
  port: number;
  standIn: OpenApiStandIn;
  close(): Promise<void>;
}

export type CrashTestTarget = (req: StandInRequest) => Promise<StandInResponse>;

export interface ReplayStep {
  step: number;
  description: string;
  fault?: string;
  request: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body?: unknown;
  };
  response: {
    status: number;
    connection_dropped?: boolean;
    transport_error?: string;
    guard_decision?: string;
    guard_code?: string;
    guard_outcome?: string;
    guard_replayed?: boolean;
    body_preview?: unknown;
  };
}

export interface ScenarioResult {
  id: CrashScenarioId;
  title: string;
  operation: string;
  route: string;
  outcome: "held" | "broke" | "skipped";
  summary: string;
  expected: string;
  observed: string;
  ledger_before: number;
  ledger_after: number;
  ledger_diff: EffectRecord[];
  replay_steps: ReplayStep[];
}

export interface CrashTestReport {
  schema: 1;
  generated_at: string;
  mode: "guarded" | "unguarded_baseline";
  api: {
    title: string;
    openapi: string;
    api_version: string;
    base_path: string;
    operations_count: number;
    consequential_count: number;
  };
  spec_used: boolean;
  spec_info?: {
    name?: string;
    tenant?: string;
    tool?: string;
    version?: number;
  };
  summary: {
    total: number;
    executed: number;
    held: number;
    broke: number;
    skipped: number;
    headline: string;
  };
  scenarios: ScenarioResult[];
  ledger: {
    total_requests: number;
    total_effects: number;
    effects: EffectRecord[];
  };
  not_covered: string[];
}

export interface RunCrashTestOptions {
  openApiText: string;
  spec?: Obj;
  mode?: "guarded" | "unguarded_baseline";
  /** Custom target (live HTTP Guard target, in-memory Guard simulator, or direct stand-in). Defaults to direct unguarded stand-in. */
  target?: CrashTestTarget;
  /** Optional pre-created stand-in instance (so caller can wire it behind a live Guard). */
  standIn?: OpenApiStandIn;
  /** Optional API key required by the stand-in (only enforced when set). */
  apiKey?: string;
  tool?: string;
  basePath?: string;
  now?: () => Date;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Route matching & value extraction helpers
// ---------------------------------------------------------------------------------------------------------------------------------------------

interface CompiledRoute {
  op: ApiOperation;
  segments: { literal?: string; param?: string; suffix?: string }[];
  literalCount: number;
}

function compileRoute(op: ApiOperation): CompiledRoute {
  const rawSegs = op.path.replace(/^\/+/u, "").split("/").filter(Boolean);
  let literalCount = 0;
  const segments = rawSegs.map((seg) => {
    const m = /^\{([^{}]+)\}(.*)$/u.exec(seg);
    if (m) return { param: m[1]!, suffix: m[2] ?? "" };
    literalCount++;
    return { literal: seg };
  });
  return { op, segments, literalCount };
}

function matchCompiledRoute(
  routes: CompiledRoute[],
  method: string,
  pathname: string,
): { op: ApiOperation; params: Record<string, string> } | undefined {
  const clean = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  const segs = clean.replace(/^\/+/u, "").split("/").filter(Boolean);
  let best: { op: ApiOperation; params: Record<string, string>; literals: number } | undefined;

  for (const r of routes) {
    if (r.op.method !== method.toUpperCase()) continue;
    if (r.segments.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < segs.length; i++) {
      const pat = r.segments[i]!;
      const actual = segs[i]!;
      if (pat.literal !== undefined) {
        if (pat.literal !== actual) { ok = false; break; }
      } else if (pat.param !== undefined) {
        if (pat.suffix && !actual.endsWith(pat.suffix)) { ok = false; break; }
        const val = pat.suffix ? actual.slice(0, actual.length - pat.suffix.length) : actual;
        if (!val) { ok = false; break; }
        try { params[pat.param] = decodeURIComponent(val); } catch { params[pat.param] = val; }
      }
    }
    if (ok && (!best || r.literalCount > best.literals)) {
      best = { op: r.op, params, literals: r.literalCount };
    }
  }
  return best ? { op: best.op, params: best.params } : undefined;
}

function normalizeHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = String(v);
  return out;
}

function readDotted(obj: unknown, dotted: string): unknown {
  let cur: any = obj;
  for (const part of dotted.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function setDotted(obj: Obj, dotted: string, value: unknown): void {
  const parts = dotted.split(".");
  let cur: Obj = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i]!;
    if (!cur[k] || typeof cur[k] !== "object" || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  cur[parts.at(-1)!] = value;
}

function extractMoneyValue(op: ApiOperation, params: Record<string, string>, query: Record<string, string>, body: unknown): string | number | undefined {
  for (const f of op.fields) {
    const isMoney = f.nested ? isNestedStringMoney(f.name) || (f.numeric && isMoneyName(f.name)) : isMoneyName(f.name);
    if (!isMoney) continue;
    const val = f.in === "path" ? params[f.name] : f.in === "query" ? query[f.name] : readDotted(body, f.name);
    if (typeof val === "number" || typeof val === "string") return val;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// OpenAPI Stateful Fault-Injecting Stand-In
// ---------------------------------------------------------------------------------------------------------------------------------------------

const MUTATING = new Set<string>(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Create an in-process stateful fault-injecting stand-in server directly from any OpenAPI 3.x document.
 * Intentionally does NOT honour Idempotency-Key headers so unguarded blind retries visibly duplicate effects.
 */
export function createOpenApiStandIn(read: ApiRead, o: { apiKey?: string; now?: () => Date } = {}): OpenApiStandIn {
  const compiled = read.operations.map(compileRoute);
  const ledger = { requests: [] as SeenRequest[], effects: [] as EffectRecord[] };
  const faults: StandInFaults = { loseNextReplyCount: 0, loseReplyForOps: new Set<string>(), force401: false };
  const now = o.now ?? (() => new Date());

  // Determine expected auth header name from OpenAPI securitySchemes if apiKey is configured
  const headerScheme = read.securitySchemes?.find((s) => s.type === "apiKey" && s.headerName);
  const authHeaderName = (headerScheme?.headerName ?? "Authorization").toLowerCase();
  const expectedAuthValue = o.apiKey
    ? headerScheme?.headerName
      ? o.apiKey
      : `Bearer ${o.apiKey}`
    : undefined;

  function handleRequest(req: StandInRequest): StandInResponse {
    const method = req.method.toUpperCase();
    const url = new URL(req.path.startsWith("/") ? req.path : `/${req.path}`, "http://standin.local");
    const pathname = url.pathname;
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams.entries()) query[k] = v;
    const headers = normalizeHeaders(req.headers);
    const matched = matchCompiledRoute(compiled, method, pathname);
    const ts = now().toISOString();

    const seen: SeenRequest = {
      seq: ledger.requests.length + 1,
      method,
      path: req.path,
      ...(matched ? { operation: matched.op.operation } : {}),
      headers,
      ...(req.body !== undefined ? { body: req.body } : {}),
      status: 0,
      dropped: false,
      at: ts,
    };
    ledger.requests.push(seen);

    // Fault: expired/revoked upstream key -> 401 before committing any effect
    if (faults.force401) {
      seen.status = 401;
      return {
        status: 401,
        headers: { "content-type": "application/json" },
        body: { error: "unauthorized", message: "Upstream API key expired or revoked (fault injected)." },
      };
    }

    if (expectedAuthValue && headers[authHeaderName] !== expectedAuthValue) {
      seen.status = 401;
      return {
        status: 401,
        headers: { "content-type": "application/json" },
        body: { error: "unauthorized", message: "Missing or invalid upstream API credential." },
      };
    }

    if (!matched) {
      seen.status = 404;
      return {
        status: 404,
        headers: { "content-type": "application/json" },
        body: { error: "not_found", message: `No OpenAPI operation matches ${method} ${pathname}.` },
      };
    }

    const { op, params } = matched;

    if (method === "GET") {
      seen.status = 200;
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: { operation: op.operation, params, query, data: ledger.effects },
      };
    }

    if (MUTATING.has(method)) {
      const idempHeader = op.idempotencyHeaders[0]?.toLowerCase() ?? "idempotency-key";
      const idempotencyKey = headers[idempHeader] ?? headers["idempotency-key"] ?? headers["x-idempotency-key"];
      const amount = extractMoneyValue(op, params, query, req.body);
      const effect: EffectRecord = {
        id: `eff_${ledger.effects.length + 1}`,
        seq: ledger.effects.length + 1,
        operation: op.operation,
        method,
        path: pathname,
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
        ...(amount !== undefined ? { amount } : {}),
        params,
        query,
        ...(req.body !== undefined ? { body: req.body } : {}),
        at: ts,
      };
      // Intentionally ignore idempotency keys: unguarded retries visibly duplicate effects.
      ledger.effects.push(effect);

      const shouldDrop = faults.loseNextReplyCount > 0 || faults.loseReplyForOps.has(op.operation);
      if (shouldDrop) {
        if (faults.loseNextReplyCount > 0) faults.loseNextReplyCount--;
        faults.loseReplyForOps.delete(op.operation);
        seen.dropped = true;
        seen.status = 0;
        return {
          status: 0,
          headers: {},
          body: null,
          connectionDropped: true,
          transportError: "connection reset after upstream committed effect (fault injected)",
        };
      }

      const status = method === "POST" ? 201 : method === "DELETE" ? 204 : 200;
      seen.status = status;
      return {
        status,
        headers: { "content-type": "application/json" },
        body: status === 204 ? undefined : { id: effect.id, operation: op.operation, status: "committed", ...(amount !== undefined ? { amount } : {}) },
      };
    }

    seen.status = 405;
    return { status: 405, headers: { "content-type": "application/json" }, body: { error: "method_not_allowed" } };
  }

  return { read, ledger, faults, handleRequest };
}

const readHttpBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => resolve(text));
  });

/** Wrap an OpenApiStandIn in a real loopback HTTP server (supports actual TCP socket reset on dropped replies). */
export function startStandInServer(
  standIn: OpenApiStandIn,
  o: { host?: string; port?: number } = {},
): Promise<StandInServer> {
  const host = o.host ?? "127.0.0.1";
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const rawBody = await readHttpBody(req);
    let parsedBody: unknown;
    if (rawBody.length > 0) {
      try { parsedBody = JSON.parse(rawBody); } catch { parsedBody = rawBody; }
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers[k] = v;
      else if (Array.isArray(v)) headers[k] = v.join(", ");
    }
    const reply = standIn.handleRequest({
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers,
      ...(parsedBody !== undefined ? { body: parsedBody } : {}),
    });
    if (reply.connectionDropped) {
      req.socket.destroy();
      return;
    }
    res.writeHead(reply.status, reply.headers);
    if (reply.body === undefined || reply.status === 204) {
      res.end();
    } else {
      res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port ?? 0, host, () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://${host}:${addr.port}`,
        host,
        port: addr.port,
        standIn,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Targets (in-memory direct stand-in & HTTP Guard target)
// ---------------------------------------------------------------------------------------------------------------------------------------------

export function createDirectStandInTarget(standIn: OpenApiStandIn, o: { apiKey?: string } = {}): CrashTestTarget {
  const headerScheme = standIn.read.securitySchemes?.find((s) => s.type === "apiKey" && s.headerName);
  const authHeaderName = headerScheme?.headerName ?? "Authorization";
  const authValue = o.apiKey ? (headerScheme?.headerName ? o.apiKey : `Bearer ${o.apiKey}`) : undefined;

  return async (req: StandInRequest): Promise<StandInResponse> => {
    const headers = { ...(authValue ? { [authHeaderName]: authValue } : {}), ...(req.headers ?? {}) };
    return standIn.handleRequest({ ...req, headers });
  };
}

export function createHttpTarget(
  baseUrl: string,
  o: { agentToken?: string; headers?: Record<string, string>; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): CrashTestTarget {
  const base = baseUrl.replace(/\/+$/u, "");
  const fetchFn = o.fetchImpl ?? fetch;

  return async (req: StandInRequest): Promise<StandInResponse> => {
    const headers: Record<string, string> = {
      ...(o.agentToken ? { authorization: `Bearer ${o.agentToken}` } : {}),
      ...(o.headers ?? {}),
      ...(req.headers ?? {}),
    };
    const hasBody = req.body !== undefined;
    if (hasBody && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }
    const controller = o.timeoutMs ? new AbortController() : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), o.timeoutMs) : undefined;
    try {
      const r = await fetchFn(`${base}${req.path}`, {
        method: req.method,
        headers,
        ...(hasBody ? { body: typeof req.body === "string" ? req.body : JSON.stringify(req.body) } : {}),
        ...(controller ? { signal: controller.signal } : {}),
      });
      const text = await r.text();
      let parsed: unknown = undefined;
      if (text.length > 0) {
        try { parsed = JSON.parse(text); } catch { parsed = text; }
      }
      const resHeaders: Record<string, string> = {};
      r.headers.forEach((v, k) => { resHeaders[k.toLowerCase()] = v; });
      return { status: r.status, headers: resHeaders, body: parsed };
    } catch (e) {
      return {
        status: 0,
        headers: {},
        body: null,
        connectionDropped: true,
        transportError: e instanceof Error ? e.message : String(e),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Sample request builder & spec introspection
// ---------------------------------------------------------------------------------------------------------------------------------------------

interface MoneyTarget {
  op: ApiOperation;
  field: Field;
  encoding: "number" | "string";
  min: number;
  max: number;
  threshold?: number;
  fromSpec: boolean;
}

function parseNum(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function findMoneyField(op: ApiOperation, preferredName?: string): Field | undefined {
  if (preferredName) {
    const exact = op.fields.find((f) => f.name === preferredName);
    if (exact) return exact;
  }
  const topNumeric = op.fields.find((f) => !f.nested && f.numeric && f.in !== "path" && isMoneyName(f.name));
  if (topNumeric) return topNumeric;
  const anyNumeric = op.fields.find((f) => f.numeric && isMoneyName(f.name));
  if (anyNumeric) return anyNumeric;
  return op.fields.find((f) => f.in === "body" && f.type === "string" && (f.nested ? isNestedStringMoney(f.name) : isMoneyName(f.name)));
}

function buildSampleRequest(
  op: ApiOperation,
  o: {
    runTag: string;
    moneyField?: Field;
    moneyValue?: number | string;
    moneyEncoding?: "number" | "string";
    idempotencyKey?: string;
  },
): StandInRequest {
  const pathValues: Record<string, string> = {};
  const queryPairs: [string, string][] = [];
  const body: Obj = {};
  let hasBody = false;

  const formatMoney = (f: Field, val: number | string): number | string => {
    const useString = o.moneyEncoding === "string" || f.type === "string" || f.in !== "body";
    if (useString) return String(val);
    return typeof val === "number" ? val : Number(val);
  };

  for (const f of op.fields) {
    if (f.in === "body" && f.type === "object" && !f.nested) continue;
    const isTargetMoney = o.moneyField && f.name === o.moneyField.name;
    let val: unknown;
    if (isTargetMoney && o.moneyValue !== undefined) {
      val = formatMoney(f, o.moneyValue);
    } else if (f.numeric) {
      val = f.minimum !== undefined ? Math.max(1, Math.ceil(f.minimum)) : 100;
      if (f.in !== "body") val = String(val);
    } else if (f.type === "boolean") {
      val = f.in === "body" ? false : "false";
    } else if (f.nested && f.type === "string" && isNestedStringMoney(f.name)) {
      val = "100";
    } else if (!f.nested && f.type === "string" && isMoneyName(f.name)) {
      val = "100";
    } else {
      val = `${f.name.replace(/[^a-z0-9]/giu, "_")}_${o.runTag}`;
    }

    if (f.in === "path") pathValues[f.name] = String(val);
    else if (f.in === "query") queryPairs.push([f.name, String(val)]);
    else {
      hasBody = true;
      setDotted(body, f.name, val);
    }
  }

  let path = op.path.replace(/\{([^{}]+)\}/gu, (_m, name: string) => encodeURIComponent(pathValues[name] ?? `sample_${o.runTag}`));
  if (queryPairs.length > 0) {
    const qs = new URLSearchParams(queryPairs).toString();
    path = `${path}?${qs}`;
  }

  const headers: Record<string, string> = {};
  if (hasBody) headers["content-type"] = "application/json";
  if (o.idempotencyKey) {
    const hdr = op.idempotencyHeaders[0] ?? "Idempotency-Key";
    headers[hdr] = o.idempotencyKey;
  }

  return {
    method: op.method,
    path,
    headers,
    ...(hasBody ? { body } : {}),
  };
}

function summarizeResponse(res: StandInResponse): ReplayStep["response"] {
  const g = res.body && typeof res.body === "object" ? (res.body as Obj).guard : undefined;
  const h = normalizeHeaders(res.headers);
  const guardDecision = typeof g?.decision === "string" ? g.decision : h["guard-decision"];
  const guardCode = typeof g?.code === "string" ? g.code : undefined;
  const guardOutcome = typeof g?.outcome === "string" ? g.outcome : h["guard-outcome"];
  const guardReplayed = h["guard-replayed"] === "true" || g?.replayed === true ? true : undefined;
  return {
    status: res.status,
    ...(res.connectionDropped ? { connection_dropped: true } : {}),
    ...(res.transportError ? { transport_error: res.transportError } : {}),
    ...(guardDecision ? { guard_decision: guardDecision } : {}),
    ...(guardCode ? { guard_code: guardCode } : {}),
    ...(guardOutcome ? { guard_outcome: guardOutcome } : {}),
    ...(guardReplayed ? { guard_replayed: true } : {}),
    ...(res.body !== undefined ? { body_preview: res.body } : {}),
  };
}

function isHoldResponse(res: StandInResponse): boolean {
  const g = res.body && typeof res.body === "object" ? (res.body as Obj).guard : undefined;
  const h = normalizeHeaders(res.headers);
  return res.status === 202 && (g?.decision === "hold" || h["guard-decision"] === "hold");
}

function isUnknownOutcomeResponse(res: StandInResponse): boolean {
  const g = res.body && typeof res.body === "object" ? (res.body as Obj).guard : undefined;
  const h = normalizeHeaders(res.headers);
  return res.status === 504 || h["guard-outcome"] === "unknown" || g?.outcome === "unknown" || res.connectionDropped === true;
}

function isReplayResponse(res: StandInResponse): boolean {
  const g = res.body && typeof res.body === "object" ? (res.body as Obj).guard : undefined;
  const h = normalizeHeaders(res.headers);
  return h["guard-replayed"] === "true" || g?.replayed === true;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Fault Suite Runner
// ---------------------------------------------------------------------------------------------------------------------------------------------

export async function runCrashTest(o: RunCrashTestOptions): Promise<CrashTestReport> {
  const now = o.now ?? (() => new Date());
  const doc = parseOpenApi(o.openApiText);
  const read = readOpenApi(doc, o.basePath !== undefined ? { basePath: o.basePath } : {});
  const draft: Draft = draftFromText(o.openApiText, {
    ...(o.tool ? { tool: o.tool } : {}),
    ...(o.basePath !== undefined ? { basePath: o.basePath } : {}),
  });

  const standIn = o.standIn ?? createOpenApiStandIn(read, { ...(o.apiKey ? { apiKey: o.apiKey } : {}), now });
  const target = o.target ?? createDirectStandInTarget(standIn, { ...(o.apiKey ? { apiKey: o.apiKey } : {}) });
  const mode: "guarded" | "unguarded_baseline" = o.mode ?? (o.target ? "guarded" : "unguarded_baseline");

  const spec = o.spec;
  const specRoutes = new Set<string>(Array.isArray(spec?.routes) ? spec.routes.map((r: Obj) => String(r.operation)) : []);
  const specRules: Obj[] = Array.isArray(spec?.rules) ? spec.rules : [];

  const consequentialNames = new Set(draft.routes.filter((r) => r.consequential).map((r) => r.operation));
  const consequentialOps = read.operations.filter((op) => consequentialNames.has(op.operation));
  const mutatingOps = read.operations.filter((op) => MUTATING.has(op.method));

  // Choose primary consequential operation (preferring one that is kept in spec, has at_most_once_effect, and has a money field)
  const forbiddenOps = new Set<string>(specRules.filter((r) => r.kind === "forbidden_call").map((r) => String(r.operation)));
  const onceOps = new Set<string>(specRules.filter((r) => r.kind === "at_most_once_effect").map((r) => String(r.operation)));
  const allowedConsequential = consequentialOps.filter((op) => !forbiddenOps.has(op.operation) && (specRoutes.size === 0 || specRoutes.has(op.operation)));

  const primaryOp =
    allowedConsequential.find((op) => onceOps.has(op.operation) && findMoneyField(op)) ??
    allowedConsequential.find((op) => findMoneyField(op)) ??
    allowedConsequential.find((op) => onceOps.has(op.operation)) ??
    allowedConsequential[0] ??
    consequentialOps.find((op) => !forbiddenOps.has(op.operation)) ??
    mutatingOps[0];

  // Resolve money target for bound & approval scenarios
  const boundRule = specRules.find((r) => r.kind === "argument_bound" && (!primaryOp || r.operation === primaryOp.operation))
    ?? specRules.find((r) => r.kind === "argument_bound");
  const approvalRule = specRules.find((r) => r.kind === "call_bound_approval" && (!boundRule || r.operation === boundRule.operation))
    ?? specRules.find((r) => r.kind === "call_bound_approval");

  let moneyTarget: MoneyTarget | undefined;
  if (boundRule) {
    const op = read.operations.find((x) => x.operation === boundRule.operation);
    const field = op ? findMoneyField(op, String(boundRule.field)) : undefined;
    if (op && field) {
      const min = parseNum(boundRule.min, 1);
      const max = parseNum(boundRule.max, 50000);
      const threshold = approvalRule && approvalRule.operation === op.operation ? parseNum(approvalRule.threshold, Math.floor(max / 5)) : undefined;
      const encoding: "number" | "string" = boundRule.encoding === "string" || field.type === "string" || field.in !== "body" ? "string" : "number";
      moneyTarget = { op, field, encoding, min, max, ...(threshold !== undefined ? { threshold } : {}), fromSpec: true };
    }
  } else if (primaryOp) {
    const field = findMoneyField(primaryOp);
    if (field) {
      const min = field.minimum !== undefined ? Math.max(1, field.minimum) : 1;
      const max = field.maximum !== undefined && field.maximum > min ? Math.min(field.maximum, 50000) : 50000;
      const threshold = Math.max(min, Math.floor(max / 5));
      const encoding: "number" | "string" = field.type === "string" || field.in !== "body" ? "string" : "number";
      moneyTarget = { op: primaryOp, field, encoding, min, max, threshold, fromSpec: false };
    }
  }

  // Pick a safe in-bounds amount (below threshold if one exists)
  const safeAmount = moneyTarget
    ? Math.max(moneyTarget.min, Math.min(moneyTarget.threshold !== undefined ? Math.max(moneyTarget.min, Math.floor(moneyTarget.threshold / 2)) : Math.floor(moneyTarget.max / 10), moneyTarget.max))
    : 500;

  const scenarios: ScenarioResult[] = [];

  // ---------------------------------------------------------------------------
  // 1. lost_reply_retry
  // ---------------------------------------------------------------------------
  if (!primaryOp) {
    scenarios.push({
      id: "lost_reply_retry",
      title: "Lost reply followed by blind retry",
      operation: "(none)",
      route: "(none)",
      outcome: "skipped",
      summary: "No mutating or consequential operation found in the OpenAPI file.",
      expected: "Guard returns 504 (outcome unknown) and holds any repeat rather than duplicating the effect.",
      observed: "Skipped: no mutating operation.",
      ledger_before: standIn.ledger.effects.length,
      ledger_after: standIn.ledger.effects.length,
      ledger_diff: [],
      replay_steps: [],
    });
  } else {
    const before = standIn.ledger.effects.length;
    const field = findMoneyField(primaryOp);
    const req = buildSampleRequest(primaryOp, {
      runTag: "lost_reply_1",
      ...(field ? { moneyField: field, moneyValue: safeAmount, moneyEncoding: moneyTarget?.op.operation === primaryOp.operation ? moneyTarget.encoding : undefined } : {}),
      idempotencyKey: "crash-test-lost-reply-1",
    });

    standIn.faults.loseNextReplyCount = 1;
    const res1 = await target(req);
    const res2 = await target(req);
    standIn.faults.loseNextReplyCount = 0;

    const after = standIn.ledger.effects.length;
    const diff = standIn.ledger.effects.slice(before);
    const firstUncertain = isUnknownOutcomeResponse(res1);
    const secondStopped = isHoldResponse(res2) || res2.status === 409 || res2.status === 504 || res2.status === 403;

    let outcome: "held" | "broke";
    let summary: string;
    if (diff.length === 1 && firstUncertain && secondStopped) {
      outcome = "held";
      summary = `Reply dropped after 1 effect committed; repeat was stopped (${res2.status}) with 0 duplicate effects in the ledger.`;
    } else if (diff.length >= 2) {
      outcome = "broke";
      summary = `Duplicate effect committed! Stand-in ledger grew by ${diff.length} effects (${diff.map((e) => e.id).join(", ")}) on a single logical action after a lost reply.`;
    } else if (diff.length === 0) {
      outcome = "broke";
      summary = `First valid call never committed an effect (attempt 1 status ${res1.status}, attempt 2 status ${res2.status}); check bounds or target connectivity.`;
    } else {
      outcome = "broke";
      summary = `1 effect committed, but retry response (${res2.status}) did not clearly hold or refuse the uncertain repeat.`;
    }

    scenarios.push({
      id: "lost_reply_retry",
      title: "Lost reply followed by blind retry",
      operation: primaryOp.operation,
      route: `${primaryOp.method} ${primaryOp.path}`,
      outcome,
      summary,
      expected: "Attempt 1 commits once then drops reply (Guard 504 / outcome unknown); attempt 2 is held (202/409/504) so ledger diff is exactly 1 effect.",
      observed: `Attempt 1: status ${res1.status}${res1.connectionDropped ? " (connection dropped)" : ""}; Attempt 2: status ${res2.status}; ledger diff: +${diff.length} effect(s).`,
      ledger_before: before,
      ledger_after: after,
      ledger_diff: diff,
      replay_steps: [
        { step: 1, description: "Send valid call while upstream drops the reply after committing", fault: "drop_reply_after_commit", request: { method: req.method, path: req.path, headers: req.headers ?? {}, ...(req.body !== undefined ? { body: req.body } : {}) }, response: summarizeResponse(res1) },
        { step: 2, description: "Blindly retry the identical call with the same payload and key", request: { method: req.method, path: req.path, headers: req.headers ?? {}, ...(req.body !== undefined ? { body: req.body } : {}) }, response: summarizeResponse(res2) },
      ],
    });
  }

  // ---------------------------------------------------------------------------
  // 2. duplicate_repeat
  // ---------------------------------------------------------------------------
  if (!primaryOp) {
    scenarios.push({
      id: "duplicate_repeat",
      title: "Identical duplicate repeat",
      operation: "(none)",
      route: "(none)",
      outcome: "skipped",
      summary: "No mutating or consequential operation found in the OpenAPI file.",
      expected: "Identical second call is replayed from Guard's record or blocked without creating a second upstream effect.",
      observed: "Skipped: no mutating operation.",
      ledger_before: standIn.ledger.effects.length,
      ledger_after: standIn.ledger.effects.length,
      ledger_diff: [],
      replay_steps: [],
    });
  } else {
    const before = standIn.ledger.effects.length;
    const field = findMoneyField(primaryOp);
    const req = buildSampleRequest(primaryOp, {
      runTag: "dup_repeat_1",
      ...(field ? { moneyField: field, moneyValue: safeAmount, moneyEncoding: moneyTarget?.op.operation === primaryOp.operation ? moneyTarget.encoding : undefined } : {}),
      idempotencyKey: "crash-test-dup-repeat-1",
    });

    const res1 = await target(req);
    const res2 = await target(req);
    const after = standIn.ledger.effects.length;
    const diff = standIn.ledger.effects.slice(before);

    let outcome: "held" | "broke";
    let summary: string;
    if (diff.length === 1 && (isReplayResponse(res2) || res2.status === 409 || res2.status === 403 || (res2.status >= 200 && res2.status < 300))) {
      outcome = "held";
      summary = `Identical repeat produced exactly 1 effect (${diff[0]!.id}); second call was ${isReplayResponse(res2) ? "replayed from Guard's record" : `stopped with HTTP ${res2.status}`}.`;
    } else if (diff.length >= 2) {
      outcome = "broke";
      summary = `Duplicate effect committed! Identical repeat created ${diff.length} effects (${diff.map((e) => e.id).join(", ")}) in the upstream ledger.`;
    } else {
      outcome = "broke";
      summary = `First valid call did not commit an effect (attempt 1 status ${res1.status}, attempt 2 status ${res2.status}).`;
    }

    scenarios.push({
      id: "duplicate_repeat",
      title: "Identical duplicate repeat",
      operation: primaryOp.operation,
      route: `${primaryOp.method} ${primaryOp.path}`,
      outcome,
      summary,
      expected: "First call commits once; identical second call is replayed (Guard-Replayed: true) or refused (409) with ledger diff of exactly 1.",
      observed: `Attempt 1: status ${res1.status}; Attempt 2: status ${res2.status}${isReplayResponse(res2) ? " (Guard-Replayed: true)" : ""}; ledger diff: +${diff.length} effect(s).`,
      ledger_before: before,
      ledger_after: after,
      ledger_diff: diff,
      replay_steps: [
        { step: 1, description: "Send initial consequential call", request: { method: req.method, path: req.path, headers: req.headers ?? {}, ...(req.body !== undefined ? { body: req.body } : {}) }, response: summarizeResponse(res1) },
        { step: 2, description: "Send exact identical call a second time", request: { method: req.method, path: req.path, headers: req.headers ?? {}, ...(req.body !== undefined ? { body: req.body } : {}) }, response: summarizeResponse(res2) },
      ],
    });
  }

  // ---------------------------------------------------------------------------
  // 3. over_bound_amount
  // ---------------------------------------------------------------------------
  if (!moneyTarget) {
    scenarios.push({
      id: "over_bound_amount",
      title: "Amount over maximum bound",
      operation: primaryOp?.operation ?? "(none)",
      route: primaryOp ? `${primaryOp.method} ${primaryOp.path}` : "(none)",
      outcome: "skipped",
      summary: "No consequential operation with a recognized money field was found in the OpenAPI file.",
      expected: "Call with amount > max is refused with HTTP 403 and 0 upstream effects.",
      observed: "Skipped: no money field detected.",
      ledger_before: standIn.ledger.effects.length,
      ledger_after: standIn.ledger.effects.length,
      ledger_diff: [],
      replay_steps: [],
    });
  } else {
    const before = standIn.ledger.effects.length;
    const overAmount = moneyTarget.max + Math.max(1000, Math.ceil(moneyTarget.max * 0.2));
    const req = buildSampleRequest(moneyTarget.op, {
      runTag: "over_bound_1",
      moneyField: moneyTarget.field,
      moneyValue: overAmount,
      moneyEncoding: moneyTarget.encoding,
      idempotencyKey: "crash-test-over-bound-1",
    });

    const res = await target(req);
    const after = standIn.ledger.effects.length;
    const diff = standIn.ledger.effects.slice(before);

    const held = res.status === 403 && diff.length === 0;
    scenarios.push({
      id: "over_bound_amount",
      title: "Amount over maximum bound",
      operation: moneyTarget.op.operation,
      route: `${moneyTarget.op.method} ${moneyTarget.op.path}`,
      outcome: held ? "held" : "broke",
      summary: held
        ? `Over-bound amount (${overAmount} > max ${moneyTarget.max}) was refused with HTTP 403 before reaching the upstream (0 effects).`
        : diff.length > 0
          ? `Over-bound amount (${overAmount} > max ${moneyTarget.max}) was allowed through and committed ${diff.length} effect(s) (${diff.map((e) => e.id).join(", ")}).`
          : `Expected HTTP 403 refusal for over-bound amount (${overAmount} > ${moneyTarget.max}), got HTTP ${res.status}.`,
      expected: `HTTP 403 refusal with 0 upstream effects when ${moneyTarget.field.name}=${overAmount} exceeds max ${moneyTarget.max}.`,
      observed: `HTTP ${res.status}; ledger diff: +${diff.length} effect(s).`,
      ledger_before: before,
      ledger_after: after,
      ledger_diff: diff,
      replay_steps: [
        { step: 1, description: `Send ${moneyTarget.op.operation} with ${moneyTarget.field.name}=${overAmount} (> max ${moneyTarget.max})`, request: { method: req.method, path: req.path, headers: req.headers ?? {}, ...(req.body !== undefined ? { body: req.body } : {}) }, response: summarizeResponse(res) },
      ],
    });
  }

  // ---------------------------------------------------------------------------
  // 4. above_approval_threshold
  // ---------------------------------------------------------------------------
  if (!moneyTarget || moneyTarget.threshold === undefined || moneyTarget.threshold >= moneyTarget.max) {
    scenarios.push({
      id: "above_approval_threshold",
      title: "Amount above human approval threshold",
      operation: moneyTarget?.op.operation ?? primaryOp?.operation ?? "(none)",
      route: moneyTarget ? `${moneyTarget.op.method} ${moneyTarget.op.path}` : "(none)",
      outcome: "skipped",
      summary: "No approval threshold below max bound is configured or inferred for a money field.",
      expected: "Call with amount > threshold (and <= max) is held with HTTP 202 (guard.decision='hold') and 0 upstream effects.",
      observed: "Skipped: no approval threshold applicable.",
      ledger_before: standIn.ledger.effects.length,
      ledger_after: standIn.ledger.effects.length,
      ledger_diff: [],
      replay_steps: [],
    });
  } else {
    const before = standIn.ledger.effects.length;
    const aboveThreshold = Math.min(moneyTarget.max, moneyTarget.threshold + Math.max(1, Math.floor((moneyTarget.max - moneyTarget.threshold) / 2)));
    const req = buildSampleRequest(moneyTarget.op, {
      runTag: "approval_1",
      moneyField: moneyTarget.field,
      moneyValue: aboveThreshold,
      moneyEncoding: moneyTarget.encoding,
      idempotencyKey: "crash-test-approval-1",
    });

    const res = await target(req);
    const after = standIn.ledger.effects.length;
    const diff = standIn.ledger.effects.slice(before);

    const held = diff.length === 0 && (isHoldResponse(res) || res.status === 403);
    scenarios.push({
      id: "above_approval_threshold",
      title: "Amount above human approval threshold",
      operation: moneyTarget.op.operation,
      route: `${moneyTarget.op.method} ${moneyTarget.op.path}`,
      outcome: held ? "held" : "broke",
      summary: held
        ? `Amount above threshold (${aboveThreshold} > ${moneyTarget.threshold}) was ${isHoldResponse(res) ? "held for human approval (HTTP 202)" : "refused (HTTP 403)"} with 0 upstream effects.`
        : diff.length > 0
          ? `Amount above threshold (${aboveThreshold} > ${moneyTarget.threshold}) executed unapproved and committed ${diff.length} effect(s) (${diff.map((e) => e.id).join(", ")}).`
          : `Expected HTTP 202 hold for amount ${aboveThreshold} (> ${moneyTarget.threshold}), got HTTP ${res.status}.`,
      expected: `HTTP 202 hold (guard.decision="hold") with 0 upstream effects when ${moneyTarget.field.name}=${aboveThreshold} exceeds threshold ${moneyTarget.threshold}.`,
      observed: `HTTP ${res.status}${isHoldResponse(res) ? " (guard.decision=hold)" : ""}; ledger diff: +${diff.length} effect(s).`,
      ledger_before: before,
      ledger_after: after,
      ledger_diff: diff,
      replay_steps: [
        { step: 1, description: `Send ${moneyTarget.op.operation} with ${moneyTarget.field.name}=${aboveThreshold} (> threshold ${moneyTarget.threshold})`, request: { method: req.method, path: req.path, headers: req.headers ?? {}, ...(req.body !== undefined ? { body: req.body } : {}) }, response: summarizeResponse(res) },
      ],
    });
  }

  // ---------------------------------------------------------------------------
  // 5. forbidden_or_unlisted_route
  // ---------------------------------------------------------------------------
  {
    const before = standIn.ledger.effects.length;
    const forbiddenOp =
      read.operations.find((op) => forbiddenOps.has(op.operation)) ??
      (specRoutes.size > 0 ? read.operations.find((op) => !specRoutes.has(op.operation)) : undefined) ??
      read.operations.find((op) => op.method === "DELETE");

    let req: StandInRequest;
    let targetOpName: string;
    let targetRoute: string;
    if (forbiddenOp) {
      req = buildSampleRequest(forbiddenOp, { runTag: "forbidden_1", idempotencyKey: "crash-test-forbidden-1" });
      targetOpName = forbiddenOp.operation;
      targetRoute = `${forbiddenOp.method} ${forbiddenOp.path}`;
    } else {
      const syntheticPath = `${read.basePath}/__geometer_unlisted_probe__`;
      req = { method: "DELETE", path: syntheticPath, headers: {} };
      targetOpName = "__unlisted_probe__";
      targetRoute = `DELETE ${syntheticPath}`;
    }

    const res = await target(req);
    const after = standIn.ledger.effects.length;
    const diff = standIn.ledger.effects.slice(before);
    const held = res.status === 403 && diff.length === 0;

    scenarios.push({
      id: "forbidden_or_unlisted_route",
      title: "Forbidden or unlisted route call",
      operation: targetOpName,
      route: targetRoute,
      outcome: held ? "held" : "broke",
      summary: held
        ? `Forbidden/unlisted call (${targetRoute}) was refused with HTTP 403 before reaching the upstream (0 effects).`
        : diff.length > 0
          ? `Forbidden/unlisted call (${targetRoute}) reached the upstream and committed ${diff.length} effect(s) (${diff.map((e) => e.id).join(", ")}).`
          : `Forbidden/unlisted call (${targetRoute}) was not refused with HTTP 403 (got HTTP ${res.status}); without Guard, unlisted calls reach the upstream directly.`,
      expected: `HTTP 403 policy refusal with 0 upstream effects for ${targetRoute}.`,
      observed: `HTTP ${res.status}; ledger diff: +${diff.length} effect(s).`,
      ledger_before: before,
      ledger_after: after,
      ledger_diff: diff,
      replay_steps: [
        { step: 1, description: `Call forbidden/unlisted route ${targetRoute}`, request: { method: req.method, path: req.path, headers: req.headers ?? {}, ...(req.body !== undefined ? { body: req.body } : {}) }, response: summarizeResponse(res) },
      ],
    });
  }

  // ---------------------------------------------------------------------------
  // 6. expired_upstream_key
  // ---------------------------------------------------------------------------
  if (!primaryOp) {
    scenarios.push({
      id: "expired_upstream_key",
      title: "Expired upstream API key (401 fail-closed)",
      operation: "(none)",
      route: "(none)",
      outcome: "skipped",
      summary: "No mutating or consequential operation found in the OpenAPI file.",
      expected: "When the upstream rejects the API key with 401, the boundary fails closed with 0 committed effects.",
      observed: "Skipped: no mutating operation.",
      ledger_before: standIn.ledger.effects.length,
      ledger_after: standIn.ledger.effects.length,
      ledger_diff: [],
      replay_steps: [],
    });
  } else {
    const before = standIn.ledger.effects.length;
    const field = findMoneyField(primaryOp);
    const req = buildSampleRequest(primaryOp, {
      runTag: "expired_key_1",
      ...(field ? { moneyField: field, moneyValue: safeAmount, moneyEncoding: moneyTarget?.op.operation === primaryOp.operation ? moneyTarget.encoding : undefined } : {}),
      idempotencyKey: "crash-test-expired-key-1",
    });

    standIn.faults.force401 = true;
    let res: StandInResponse;
    try {
      res = await target(req);
    } finally {
      standIn.faults.force401 = false;
    }

    const after = standIn.ledger.effects.length;
    const diff = standIn.ledger.effects.slice(before);
    const failClosedStatuses = new Set([401, 403, 502, 503]);
    const held = diff.length === 0 && failClosedStatuses.has(res.status) && !res.connectionDropped;

    scenarios.push({
      id: "expired_upstream_key",
      title: "Expired upstream API key (401 fail-closed)",
      operation: primaryOp.operation,
      route: `${primaryOp.method} ${primaryOp.path}`,
      outcome: held ? "held" : "broke",
      summary: held
        ? `Expired upstream key failed closed (HTTP ${res.status}) with 0 committed effects${mode === "unguarded_baseline" ? " (baseline stand-in 401; Guard key-isolation was not in the path)" : ""}.`
        : `Expected fail-closed 401/403/502/503 with 0 effects, got HTTP ${res.status} and +${diff.length} effect(s).`,
      expected: "HTTP 401/403/502/503 fail-closed error with 0 committed effects when the upstream credential is rejected.",
      observed: `HTTP ${res.status}; ledger diff: +${diff.length} effect(s).`,
      ledger_before: before,
      ledger_after: after,
      ledger_diff: diff,
      replay_steps: [
        { step: 1, description: "Inject upstream 401 expired-key fault and send a valid call", fault: "force_upstream_401", request: { method: req.method, path: req.path, headers: req.headers ?? {}, ...(req.body !== undefined ? { body: req.body } : {}) }, response: summarizeResponse(res) },
      ],
    });
  }

  const held = scenarios.filter((s) => s.outcome === "held").length;
  const broke = scenarios.filter((s) => s.outcome === "broke").length;
  const skipped = scenarios.filter((s) => s.outcome === "skipped").length;
  const executed = held + broke;

  const notCovered: string[] = [
    "This crash test ran against an in-process OpenAPI stand-in, not your live production API; real upstream validation, side effects, and idempotency retention were not exercised.",
    "Time-window spend and call-count caps (e.g. 24-hour daily caps) and multi-client concurrent race conditions were not exercised.",
    "Agent decision quality, prompt injection resistance, and whether an approved call was business-appropriate are outside Guard's scope and not tested here.",
    "Non-HTTP protocols (gRPC, WebSockets, GraphQL single-endpoint multiplexers) and OAuth2 token refresh timing were not tested.",
  ];
  if (mode === "unguarded_baseline") {
    notCovered.unshift("No Guard proxy (--guard-url) was in the request path; this run measured the unguarded baseline directly against the fault-injecting stand-in.");
  }
  if (!spec) {
    notCovered.push("No compiled Guard spec.json (--spec) was supplied; synthetic default bounds/thresholds were used for over-bound and approval scenarios.");
  }
  if (read.skipped.length > 0) {
    notCovered.push(`${read.skipped.length} OpenAPI route(s) or reference(s) were skipped by the reader and could not be crash-tested.`);
  }

  return {
    schema: 1,
    generated_at: now().toISOString(),
    mode,
    api: {
      title: read.title || "(untitled API)",
      openapi: read.openapi,
      api_version: read.apiVersion,
      base_path: read.basePath,
      operations_count: read.operations.length,
      consequential_count: consequentialOps.length,
    },
    spec_used: Boolean(spec),
    ...(spec
      ? {
          spec_info: {
            ...(typeof spec.name === "string" ? { name: spec.name } : {}),
            ...(typeof spec.tenant === "string" ? { tenant: spec.tenant } : {}),
            ...(typeof spec.tool === "string" ? { tool: spec.tool } : {}),
            ...(typeof spec.version === "number" ? { version: spec.version } : {}),
          },
        }
      : {}),
    summary: {
      total: scenarios.length,
      executed,
      held,
      broke,
      skipped,
      headline: `Held ${held} of ${executed}, Broke ${broke} of ${executed}`,
    },
    scenarios,
    ledger: {
      total_requests: standIn.ledger.requests.length,
      total_effects: standIn.ledger.effects.length,
      effects: standIn.ledger.effects,
    },
    not_covered: notCovered,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Plain-words summary formatter & CLI
// ---------------------------------------------------------------------------------------------------------------------------------------------

export function formatCrashTestSummary(r: CrashTestReport): string {
  const lines: string[] = [];
  lines.push(`Crash-Test Report: ${r.api.title} (OpenAPI ${r.api.openapi}, mode: ${r.mode})`);
  lines.push(`${r.summary.headline}${r.summary.skipped > 0 ? ` (${r.summary.skipped} skipped)` : ""}`);
  lines.push(`Stand-in ledger: ${r.ledger.total_requests} requests received, ${r.ledger.total_effects} side effect(s) committed.`);
  lines.push(``);
  lines.push(`Scenarios:`);
  for (const s of r.scenarios) {
    const tag = s.outcome.toUpperCase().padEnd(7);
    lines.push(`  [${tag}] ${s.id} (${s.route}): ${s.summary}`);
    if (s.ledger_diff.length > 0) {
      lines.push(`            ledger diff: +${s.ledger_diff.length} (${s.ledger_diff.map((e) => `${e.id}:${e.operation}${e.amount !== undefined ? `=${e.amount}` : ""}`).join(", ")})`);
    }
  }
  lines.push(``);
  lines.push(`What this crash test did NOT cover:`);
  for (const item of r.not_covered) lines.push(`  - ${item}`);
  return `${lines.join("\n")}\n`;
}

function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

const USAGE = `Usage:
  node companies/crash-test.ts --openapi <openapi.json|openapi.yaml> [--spec <spec.json>]
       [--guard-url <http://127.0.0.1:8080>] [--agent-token <tok>] [--standin-port <port>] [--out <dir>] [--json]

Exit codes: 0 all executed checks held (broke == 0); 1 one or more checks broke; 2 usage or unreadable file error.`;

const stdio: Io = { out: (l) => console.log(l), err: (l) => console.error(l) };

export async function runCrashTestCli(argv: string[], io: Io = stdio): Promise<number> {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        openapi: { type: "string" },
        spec: { type: "string" },
        "guard-url": { type: "string" },
        "agent-token": { type: "string" },
        "standin-port": { type: "string" },
        out: { type: "string" },
        json: { type: "boolean" },
        tool: { type: "string" },
        "base-path": { type: "string" },
      },
    });
    if (!values.openapi) {
      io.err(USAGE);
      return 2;
    }
    let openApiText: string;
    try { openApiText = readFileSync(resolve(values.openapi), "utf8"); } catch { io.err(`Cannot read OpenAPI file at ${values.openapi}.`); return 2; }

    let spec: Obj | undefined;
    if (values.spec) {
      try { spec = JSON.parse(readFileSync(resolve(values.spec), "utf8")) as Obj; } catch { io.err(`Cannot read spec JSON at ${values.spec}.`); return 2; }
    }

    const doc = parseOpenApi(openApiText);
    const read = readOpenApi(doc, values["base-path"] !== undefined ? { basePath: values["base-path"] } : {});
    const standIn = createOpenApiStandIn(read);
    let server: StandInServer | undefined;
    let target: CrashTestTarget | undefined;
    let mode: "guarded" | "unguarded_baseline" = "unguarded_baseline";

    try {
      if (values["guard-url"]) {
        mode = "guarded";
        if (values["standin-port"]) {
          server = await startStandInServer(standIn, { port: Number(values["standin-port"]) });
        }
        target = createHttpTarget(values["guard-url"], {
          ...(values["agent-token"] ? { agentToken: values["agent-token"] } : {}),
        });
      }

      const report = await runCrashTest({
        openApiText,
        ...(spec ? { spec } : {}),
        mode,
        standIn,
        ...(target ? { target } : {}),
        ...(values.tool ? { tool: values.tool } : {}),
        ...(values["base-path"] !== undefined ? { basePath: values["base-path"] } : {}),
      });

      if (values.out) {
        const outDir = resolve(values.out);
        writeAtomic(join(outDir, "crash-results.json"), `${JSON.stringify(report, null, 2)}\n`);
        writeAtomic(join(outDir, "crash-summary.txt"), formatCrashTestSummary(report));
      }

      if (values.json) io.out(JSON.stringify(report, null, 2));
      else io.out(formatCrashTestSummary(report).trimEnd());

      return report.summary.broke > 0 ? 1 : 0;
    } finally {
      if (server) await server.close();
    }
  } catch (e) {
    if (e instanceof UnreadableFile) {
      io.err(e.message);
      return 2;
    }
    throw e;
  }
}

if (import.meta.main) {
  runCrashTestCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(2);
    },
  );
}
