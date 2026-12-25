/**
 * Cloudflare Worker entrypoint for Geometer's Stateless Streamable HTTP Charter
 * MCP Server (`mcp.geometer.dev/mcp`).
 *
 * Security & privacy posture:
 * - 100% stateless: zero KV/D1/R2 bindings and zero module-level mutable state.
 * - Zero data retention: structured JSON logs record only metadata (`event`,
 *   `method`, `path`, `rpc_method`, `status`) and NEVER log request bodies or
 *   customer charter text.
 * - Bounded request body streaming: enforces a strict 64 KiB cap chunk-by-chunk
 *   while streaming `request.body` (returns `413 Payload Too Large` immediately
 *   without buffering unbounded input).
 */

import {
  DEFAULT_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSIONS,
  SERVER_INFO,
  handleMcpRequest,
} from "./mcp.ts";

/** Hard upper bound for incoming `POST /mcp` request bodies (64 KiB). */
export const MAX_REQUEST_BODY_BYTES = 64 * 1024;

/** CORS headers enabling browser-based and remote MCP clients to connect cleanly. */
const CORS_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Expose-Headers": "MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
});

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Minimal Worker fetch handler signature compatible with Cloudflare Workers
 * `ExportedHandler` (zero bindings required for this stateless Worker) and
 * directly callable from offline Node `node --test` suites.
 */
export interface StatelessWorkerHandler {
  fetch(request: Request): Promise<Response>;
}

/** Structured metadata-only log entry (NEVER includes request bodies or charter text). */
function logEvent(fields: {
  event: string;
  method: string;
  path: string;
  rpc_method?: string;
  status: number;
}): void {
  console.log(JSON.stringify(fields));
}

function jsonResponse(
  payload: Record<string, unknown>,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

type BoundedReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: "too_large" | "invalid_utf8" };

/**
 * Streams a `Request` body chunk-by-chunk while strictly enforcing `maxBytes`.
 * Cancels the stream immediately if the limit is exceeded so oversized payloads
 * are never buffered into Worker memory.
 */
async function readBoundedUtf8Body(
  request: Request,
  maxBytes: number,
): Promise<BoundedReadResult> {
  // Fast-path rejection when Content-Length is already above the limit.
  const declaredLen = request.headers.get("Content-Length");
  if (declaredLen !== null && /^\d+$/.test(declaredLen.trim())) {
    if (Number(declaredLen.trim()) > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
  }

  if (request.body === null) {
    return { ok: true, text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("Request body exceeded 64 KiB limit");
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return { ok: true, text: utf8Decoder.decode(combined) };
  } catch {
    return { ok: false, reason: "invalid_utf8" };
  }
}

function handleDiscovery(method: string, path: string): Response {
  if (method !== "GET") {
    const res = jsonResponse(
      {
        error: "method_not_allowed",
        message: "Use GET / for service discovery or POST /mcp for MCP JSON-RPC requests.",
        allowed_methods: ["GET", "OPTIONS"],
      },
      405,
      { Allow: "GET, OPTIONS" },
    );
    logEvent({ event: "http_request", method, path, status: 405 });
    return res;
  }

  const res = jsonResponse(
    {
      service: SERVER_INFO.name,
      version: SERVER_INFO.version,
      description:
        "Stateless Streamable HTTP MCP server for drafting, checking, and explaining geometer.charter/1 specifications.",
      endpoint: "/mcp",
      health: "/health",
      transport: "streamable-http",
      protocol_versions: [...MCP_PROTOCOL_VERSIONS],
      capabilities: {
        prompts: ["setup_charter"],
        tools: [
          "charter_template",
          "charter_validate",
          "charter_explain",
          "plugin_catalog",
          "plugin_compose",
          "handoff_preview",
        ],
        resources: ["ui://geometer/line-hud"],
      },
      stateless: true,
      data_retention: "none",
      privacy:
        "Zero request-body logging and zero server-side storage. Charter content is processed strictly in memory for a single request.",
      docs: "https://docs.geometer.dev/standard/",
    },
    200,
  );
  logEvent({ event: "discovery", method, path, status: 200 });
  return res;
}

function handleHealth(method: string, path: string): Response {
  if (method !== "GET") {
    const res = jsonResponse(
      {
        error: "method_not_allowed",
        message: "Use GET /health to check service readiness.",
        allowed_methods: ["GET", "OPTIONS"],
      },
      405,
      { Allow: "GET, OPTIONS" },
    );
    logEvent({ event: "http_request", method, path, status: 405 });
    return res;
  }

  const res = jsonResponse(
    {
      ok: true,
      service: SERVER_INFO.name,
      version: SERVER_INFO.version,
      stateless: true,
      data_retention: "none",
    },
    200,
  );
  logEvent({ event: "health_check", method, path, status: 200 });
  return res;
}

async function handleMcpEndpoint(request: Request, path: string): Promise<Response> {
  const method = request.method.toUpperCase();

  if (method === "GET") {
    const res = jsonResponse(
      {
        error: "method_not_allowed",
        message:
          "This stateless Streamable HTTP MCP endpoint accepts POST JSON-RPC 2.0 requests only. Server-sent event streams via GET are not enabled.",
        endpoint: "/mcp",
        allowed_methods: ["POST", "OPTIONS"],
      },
      405,
      {
        Allow: "POST, OPTIONS",
        "MCP-Protocol-Version": DEFAULT_PROTOCOL_VERSION,
      },
    );
    logEvent({ event: "mcp_get_rejected", method, path, status: 405 });
    return res;
  }

  if (method !== "POST") {
    const res = jsonResponse(
      {
        error: "method_not_allowed",
        message: "Use POST /mcp with a JSON-RPC 2.0 request body.",
        allowed_methods: ["POST", "OPTIONS"],
      },
      405,
      {
        Allow: "POST, OPTIONS",
        "MCP-Protocol-Version": DEFAULT_PROTOCOL_VERSION,
      },
    );
    logEvent({ event: "mcp_method_rejected", method, path, status: 405 });
    return res;
  }

  const bodyResult = await readBoundedUtf8Body(request, MAX_REQUEST_BODY_BYTES);
  if (!bodyResult.ok) {
    if (bodyResult.reason === "too_large") {
      const res = jsonResponse(
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: `Payload Too Large: request body exceeds maximum size of ${MAX_REQUEST_BODY_BYTES} bytes (64 KiB).`,
          },
        },
        413,
        { "MCP-Protocol-Version": DEFAULT_PROTOCOL_VERSION },
      );
      logEvent({ event: "mcp_payload_too_large", method, path, status: 413 });
      return res;
    }

    const res = jsonResponse(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32700,
          message: "Parse error: request body is not valid UTF-8",
        },
      },
      400,
      { "MCP-Protocol-Version": DEFAULT_PROTOCOL_VERSION },
    );
    logEvent({ event: "mcp_invalid_utf8", method, path, rpc_method: "parse_error", status: 400 });
    return res;
  }

  const outcome = handleMcpRequest(
    bodyResult.text,
    request.headers.get("MCP-Protocol-Version"),
  );

  logEvent({
    event: "mcp_request",
    method,
    path,
    rpc_method: outcome.rpcMethod,
    status: outcome.status,
  });

  if (outcome.body === null) {
    return new Response(null, {
      status: outcome.status,
      headers: {
        "Cache-Control": "no-store",
        "MCP-Protocol-Version": outcome.protocolVersion,
        ...CORS_HEADERS,
      },
    });
  }

  return jsonResponse(outcome.body, outcome.status, {
    "MCP-Protocol-Version": outcome.protocolVersion,
  });
}

/**
 * Default Cloudflare Worker export.
 *
 * Stateless and zero-binding: all per-request state is local to `fetch`.
 */
const worker: StatelessWorkerHandler = {
  async fetch(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    let path = "/";
    try {
      path = new URL(request.url).pathname;

      if (method === "OPTIONS") {
        const res = new Response(null, {
          status: 204,
          headers: {
            "Cache-Control": "no-store",
            ...CORS_HEADERS,
          },
        });
        logEvent({ event: "cors_preflight", method, path, status: 204 });
        return res;
      }

      if (path === "/") {
        return handleDiscovery(method, path);
      }
      if (path === "/health") {
        return handleHealth(method, path);
      }
      if (path === "/mcp") {
        return await handleMcpEndpoint(request, path);
      }

      const res = jsonResponse(
        {
          error: "not_found",
          message: "Unknown route. Use POST /mcp, GET /health, or GET /.",
        },
        404,
      );
      logEvent({ event: "not_found", method, path, status: 404 });
      return res;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Unexpected worker error";
      console.error(
        JSON.stringify({
          event: "worker_error",
          method,
          path,
          status: 500,
          error: errorMessage,
        }),
      );
      return jsonResponse(
        {
          error: "internal_error",
          message: "Internal server error",
        },
        500,
      );
    }
  },
};

export default worker;
