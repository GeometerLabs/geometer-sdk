/**
 * Cloudflare Worker entrypoint for `geometer-demo-chat` (`demo-chat.geometer.dev`).
 *
 * Isolated from `mcp.geometer.dev` so the hosted Charter MCP server remains
 * strictly zero-binding and zero-inference.
 *
 * Security & privacy posture:
 * - Zero persistent storage (no KV/D1/R2); session turns enforced via stateless HMAC-SHA256.
 * - Zero prompt logging: structured JSON logs contain only request metadata (`event`,
 *   `status`, `provider`, `turn`, `guard_decision`), NEVER visitor message content.
 * - Bounded chunk-by-chunk body stream reader (16 KiB max) + 500-char message cap.
 * - Enforces Turnstile siteverify + native per-IP rate limiting + 5-turn session cap.
 */

import { resolveConfig, type DemoChatEnv } from "./env.ts";
import {
  executeIntent,
  matchZeroCostFastPath,
  parseActiveCharterYaml,
} from "./engine.ts";
import {
  MAX_BODY_BYTES,
  MAX_MESSAGE_CHARS,
  SESSION_TTL_SECONDS,
  checkPerIpRateLimit,
  corsHeadersFor,
  extractClientIp,
  hashClientIp,
  readBoundedUtf8Body,
  resolveAllowedOrigin,
  signSessionToken,
  verifySessionToken,
  verifyTurnstileToken,
} from "./guardrails.ts";
import { SANDBOX_GUARDRAILS } from "./knowledge.ts";
import { extractIntentWithCascade } from "./llm.ts";
import { CHARTER_TRANSLATION_DOC } from "./translation.ts";

export const SERVICE_INFO = Object.freeze({
  name: "geometer-demo-chat",
  version: "0.2.0",
});

interface ChatRequestBody {
  message?: unknown;
  activeCharterYaml?: unknown;
  sessionToken?: unknown;
  turnstileToken?: unknown;
}

export interface DemoChatHandler {
  fetch(
    request: Request,
    env: DemoChatEnv,
    ctx?: unknown,
    deps?: { fetchImpl?: typeof fetch; nowSeconds?: number },
  ): Promise<Response>;
}

/** Structured metadata-only JSON log (never logs user prompts, YAML, or secrets). */
function logMeta(fields: Record<string, string | number | boolean | undefined>): void {
  console.log(JSON.stringify(fields));
}

function jsonResponse(
  payload: Record<string, unknown>,
  status: number,
  corsHeaders: Record<string, string>,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

function handleDiscovery(corsHeaders: Record<string, string>): Response {
  return jsonResponse(
    {
      service: SERVICE_INFO.name,
      version: SERVICE_INFO.version,
      endpoint: "/chat",
      health: "/health",
      translation_guide: "/translation.md",
      stateless: true,
      data_retention: "none",
      guardrails: SANDBOX_GUARDRAILS,
      mcp_handoff: "https://mcp.geometer.dev/mcp",
      docs: "https://docs.geometer.dev/standard/charter/",
    },
    200,
    corsHeaders,
  );
}

function handleHealth(corsHeaders: Record<string, string>): Response {
  return jsonResponse(
    {
      ok: true,
      service: SERVICE_INFO.name,
      version: SERVICE_INFO.version,
      stateless: true,
      data_retention: "none",
    },
    200,
    corsHeaders,
  );
}

async function handleChat(
  request: Request,
  env: DemoChatEnv,
  corsHeaders: Record<string, string>,
  deps?: { fetchImpl?: typeof fetch; nowSeconds?: number },
): Promise<Response> {
  const config = resolveConfig(env);
  const method = request.method.toUpperCase();

  if (method !== "POST") {
    logMeta({ event: "method_not_allowed", method, path: "/chat", status: 405 });
    return jsonResponse(
      { error: "method_not_allowed", message: "Use POST /chat with JSON body." },
      405,
      corsHeaders,
      { Allow: "POST, OPTIONS" },
    );
  }

  // Guardrail #1: Strict origin enforcement for browser calls.
  const originHeader = request.headers.get("Origin");
  if (originHeader && !resolveAllowedOrigin(originHeader, config)) {
    logMeta({ event: "origin_rejected", path: "/chat", status: 403 });
    return jsonResponse(
      { error: "origin_forbidden", message: "Request origin is not permitted for this sandbox." },
      403,
      corsHeaders,
    );
  }

  // Guardrail #1: Chunk-by-chunk bounded body stream read (16 KiB max).
  const bodyRead = await readBoundedUtf8Body(request, MAX_BODY_BYTES);
  if (!bodyRead.ok) {
    const status = bodyRead.reason === "too_large" ? 413 : 400;
    logMeta({ event: "body_rejected", reason: bodyRead.reason, status });
    return jsonResponse(
      {
        error: bodyRead.reason,
        message:
          bodyRead.reason === "too_large"
            ? `Request body exceeds maximum size of ${MAX_BODY_BYTES} bytes (16 KiB).`
            : "Request body is not valid UTF-8.",
      },
      status,
      corsHeaders,
    );
  }

  let parsedBody: ChatRequestBody;
  try {
    const raw: unknown = JSON.parse(bodyRead.text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("not_object");
    }
    parsedBody = raw as ChatRequestBody;
  } catch {
    logMeta({ event: "invalid_json", status: 400 });
    return jsonResponse(
      { error: "invalid_json", message: "Body must be a JSON object." },
      400,
      corsHeaders,
    );
  }

  const message = typeof parsedBody.message === "string" ? parsedBody.message.trim() : "";
  if (message.length === 0) {
    return jsonResponse(
      { error: "empty_message", message: "Message cannot be empty." },
      400,
      corsHeaders,
    );
  }
  // Guardrail #2: Hard 500-character message limit.
  if (message.length > MAX_MESSAGE_CHARS) {
    logMeta({ event: "message_too_long", chars: message.length, status: 400 });
    return jsonResponse(
      {
        error: "message_too_long",
        message: `Input exceeds the ${MAX_MESSAGE_CHARS}-character sandbox limit (received ${message.length}). Trim the prompt or use https://mcp.geometer.dev/mcp in your own Claude/ChatGPT.`,
        limit: MAX_MESSAGE_CHARS,
      },
      400,
      corsHeaders,
    );
  }

  const clientIp = extractClientIp(request);
  const hmacSecret =
    env.SESSION_HMAC_SECRET?.trim() ||
    (config.allowLocalOrigins ? "geometer-local-dev-ephemeral-hmac-key" : "");
  const ipHash = await hashClientIp(clientIp, hmacSecret || "geometer-demo-ip-salt");

  // Guardrail #2: Per-IP edge rate limit (native Cloudflare ratelimits binding).
  const rateCheck = await checkPerIpRateLimit(env, ipHash);
  if (!rateCheck.allowed) {
    logMeta({ event: "rate_limited", path: "/chat", status: 429 });
    return jsonResponse(
      {
        error: "rate_limited",
        message:
          "Per-IP rate limit reached (10 requests/minute). Preset chips and /schema work locally at $0, or wait 60 seconds and retry.",
        retryAfterSeconds: 60,
      },
      429,
      corsHeaders,
      { "Retry-After": "60" },
    );
  }

  const activeCharter = parseActiveCharterYaml(
    typeof parsedBody.activeCharterYaml === "string" ? parsedBody.activeCharterYaml : undefined,
  );
  const nowSeconds = deps?.nowSeconds ?? Math.floor(Date.now() / 1000);
  const sessionTokenIn =
    typeof parsedBody.sessionToken === "string" ? parsedBody.sessionToken : undefined;
  const existingSession = hmacSecret
    ? await verifySessionToken({
        token: sessionTokenIn,
        expectedIpHash: ipHash,
        secret: hmacSecret,
        nowSeconds,
      })
    : null;

  // Guardrail #3: Preset chips, Charter schema docs, and explicit Guard tests bypass LLM ($0).
  const fastPathIntent = matchZeroCostFastPath(message);
  if (fastPathIntent) {
    const result = executeIntent({
      intent: fastPathIntent,
      activeCharter,
      zeroCostFastPath: true,
    });
    const turnsUsed = existingSession?.turns ?? 0;
    logMeta({
      event: "chat_fast_path",
      intent: fastPathIntent.intent,
      provider: "deterministic",
      turns_used: turnsUsed,
      guard_decision: result.guard?.decision,
      status: 200,
    });
    return jsonResponse(
      {
        reply: result.reply,
        charter: result.charter ?? null,
        guard: result.guard ?? null,
        reset: result.reset ?? false,
        sessionToken: sessionTokenIn ?? null,
        telemetry: {
          provider: "deterministic",
          model: "zero-cost-local-rules",
          zeroCostFastPath: true,
          turnsUsed,
          maxTurns: config.maxTurnsPerSession,
          turnsRemaining: Math.max(0, config.maxTurnsPerSession - turnsUsed),
          turnstileVerified: existingSession?.verified ?? false,
        },
      },
      200,
      corsHeaders,
    );
  }

  // For free-text model-assisted turns, enforce Guardrail #2:
  // (a) Verify existing HMAC session OR require a fresh Turnstile human check on Turn 1.
  let verifiedSession = existingSession;
  if (!verifiedSession) {
    const turnstileToken =
      typeof parsedBody.turnstileToken === "string" ? parsedBody.turnstileToken : undefined;
    const verification = await verifyTurnstileToken({
      token: turnstileToken,
      clientIp,
      env,
      config,
      fetchImpl: deps?.fetchImpl,
    });
    if (!verification.ok) {
      logMeta({
        event: "turnstile_failed",
        reason: verification.reason,
        status: 403,
      });
      return jsonResponse(
        {
          error: "turnstile_required",
          reason: verification.reason,
          message:
            "Complete the quick Cloudflare Turnstile check before sending custom chat prompts. Preset chips and /schema remain free with zero check.",
        },
        403,
        corsHeaders,
      );
    }
    verifiedSession = {
      turns: 0,
      ipHash,
      exp: nowSeconds + SESSION_TTL_SECONDS,
      verified: true,
    };
  }

  // (b) Enforce server-signed 5-turn session limit.
  if (verifiedSession.turns >= config.maxTurnsPerSession) {
    logMeta({
      event: "session_turn_cap_reached",
      turns_used: verifiedSession.turns,
      status: 429,
    });
    return jsonResponse(
      {
        error: "turn_limit_reached",
        message: `You have reached the ${config.maxTurnsPerSession}-turn live AI cap for this sandbox session. Copy your Charter YAML, keep testing with $0 /test and /schema commands, or continue unlimited in Claude.ai / ChatGPT via https://mcp.geometer.dev/mcp.`,
        mcpUrl: "https://mcp.geometer.dev/mcp",
        telemetry: {
          provider: "deterministic",
          model: "session-cap-enforced",
          zeroCostFastPath: false,
          turnsUsed: verifiedSession.turns,
          maxTurns: config.maxTurnsPerSession,
          turnsRemaining: 0,
          turnstileVerified: verifiedSession.verified,
        },
      },
      429,
      corsHeaders,
    );
  }

  // Guardrail #4: Free-first cascade (Cloudflare Workers AI -> DeepInfra -> Guided Fallback).
  const extracted = await extractIntentWithCascade({
    message,
    activeCharter,
    env,
    config,
    fetchImpl: deps?.fetchImpl,
  });

  const result = executeIntent({
    intent: extracted.intent,
    activeCharter,
    zeroCostFastPath: false,
  });

  const spentModelTurn =
    extracted.providerUsed === "workers_ai" || extracted.providerUsed === "deepinfra";
  const nextTurns = spentModelTurn ? verifiedSession.turns + 1 : verifiedSession.turns;

  const nextSessionToken = hmacSecret
    ? await signSessionToken(
        {
          turns: nextTurns,
          ipHash,
          exp: nowSeconds + SESSION_TTL_SECONDS,
          verified: verifiedSession.verified,
        },
        hmacSecret,
      )
    : null;

  logMeta({
    event: "chat_completed",
    intent: extracted.intent.intent,
    provider: extracted.providerUsed,
    fallback_reason: extracted.fallbackReason,
    turns_used: nextTurns,
    guard_decision: result.guard?.decision,
    status: 200,
  });

  return jsonResponse(
    {
      reply: result.reply,
      charter: result.charter ?? null,
      guard: result.guard ?? null,
      reset: result.reset ?? false,
      sessionToken: nextSessionToken,
      telemetry: {
        provider: extracted.providerUsed,
        model: extracted.modelUsed,
        fallbackReason: extracted.fallbackReason ?? null,
        zeroCostFastPath: false,
        turnsUsed: nextTurns,
        maxTurns: config.maxTurnsPerSession,
        turnsRemaining: Math.max(0, config.maxTurnsPerSession - nextTurns),
        turnstileVerified: verifiedSession.verified,
      },
    },
    200,
    corsHeaders,
  );
}

/**
 * Default Cloudflare Worker export (zero module-level mutable state).
 */
const worker: DemoChatHandler = {
  async fetch(request, env, _ctx, deps) {
    const config = resolveConfig(env);
    const allowedOrigin = resolveAllowedOrigin(request.headers.get("Origin"), config);
    const corsHeaders = corsHeadersFor(allowedOrigin);
    const method = request.method.toUpperCase();
    let path = "/";

    try {
      path = new URL(request.url).pathname;

      if (method === "OPTIONS") {
        if (request.headers.get("Origin") && !allowedOrigin) {
          return new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });
        }
        return new Response(null, {
          status: 204,
          headers: {
            "Cache-Control": "no-store",
            ...corsHeaders,
          },
        });
      }

      if (path === "/") {
        return handleDiscovery(corsHeaders);
      }
      if (path === "/health") {
        return handleHealth(corsHeaders);
      }
      if (path === "/translation.md") {
        return new Response(CHARTER_TRANSLATION_DOC, {
          status: 200,
          headers: {
            "Content-Type": "text/markdown; charset=utf-8",
            "Cache-Control": "public, max-age=300",
            ...corsHeaders,
          },
        });
      }
      if (path === "/chat") {
        return await handleChat(request, env, corsHeaders, deps);
      }

      return jsonResponse(
        { error: "not_found", message: "Unknown route. Use POST /chat, GET /health, or GET /." },
        404,
        corsHeaders,
      );
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Unexpected error";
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
        { error: "internal_error", message: "Internal sandbox error." },
        500,
        corsHeaders,
      );
    }
  },
};

export default worker;
