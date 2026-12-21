// Guided & validated `accept-draft` helper for producing accept.json from a draft.json.
// Supports both flag-driven non-interactive generation and interactive terminal Q&A.
// Validates the produced accept.json against `specFromAccept` BEFORE writing so blanks,
// inverted thresholds (threshold >= max), or zero kept rules are caught immediately.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { acceptTemplate, specFromAccept } from "./openapi-to-spec.ts";
import type { Draft, Suggestion } from "./openapi-to-spec.ts";
import { sha256 } from "./openapi-read.ts";

export interface KeepRuleSpec {
  id: string;
  values: Record<string, unknown>;
}

export interface BuildAcceptOptions {
  draft: Draft;
  draftSha256: string;
  tenant: string;
  reviewedBy: string;
  name?: string;
  version?: number;
  approvalTtlSeconds?: number;
  keepRoutes: string[];
  keepRules: KeepRuleSpec[];
  forbid?: string[];
}

/**
 * Parse a `--keep-rule` flag value like:
 *   `create_refund-amount-bound:min=1,max=50000,unit=cents`
 *   `create_refund-once:key_fields=charge_id`
 *   `create_refund-count-per-day:cap=100,window_seconds=86400`
 *   `delete_customer-forbidden`
 */
export function parseKeepRuleFlag(raw: string): KeepRuleSpec {
  const colon = raw.indexOf(":");
  if (colon < 0) return { id: raw.trim(), values: {} };
  const id = raw.slice(0, colon).trim();
  const rest = raw.slice(colon + 1).trim();
  const values: Record<string, unknown> = {};
  if (rest === "") return { id, values };
  // Split on commas not inside [...] or split key=val pairs cleanly
  const receiptDraft: Record<string, unknown> = {};
  for (const part of rest.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "key_fields" || k === "scope") {
      values[k] = v === "" ? [] : v.split("+").map((x) => x.trim()).filter(Boolean);
    } else if (k === "window_seconds" || k === "key_lifetime_seconds") {
      values[k] = Number(v);
    } else if (k === "retry_safe") {
      values[k] = v === "true" ? true : v === "false" ? false : v;
    } else if (k === "receipt_path" || k === "receipt_by_identity") {
      receiptDraft.path = v;
    } else if (k === "receipt_method") {
      receiptDraft.method = v;
    } else if (k === "receipt_match_fields") {
      receiptDraft.match_fields = v === "" ? [] : v.split("+").map((x) => x.trim()).filter(Boolean);
    } else if (k === "receipt_identity_field") {
      receiptDraft.identity_field = v;
    } else if (k === "receipt_identity_arg") {
      receiptDraft.identity_arg = v;
    } else if (k === "receipt_status_field") {
      receiptDraft.status_field = v;
    } else if (k === "receipt_confirmed" || k === "receipt_pending" || k === "receipt_failed") {
      receiptDraft[k.slice("receipt_".length)] = v === "" ? [] : v.split("+").map((x) => x.trim()).filter(Boolean);
    } else {
      values[k] = v;
    }
  }
  if (Object.keys(receiptDraft).length > 0) values.receipt = receiptDraft;
  return { id, values };
}

/** Build and validate an accept.json object from structured selections. Throws Refusal if invalid. */
export function buildValidatedAccept(o: BuildAcceptOptions): { accept: Record<string, unknown>; warnings: string[]; kept: { routes: string[]; rules: string[]; limits: string[] } } {
  const tpl = acceptTemplate(o.draft, o.draftSha256) as Record<string, any>;
  tpl.tenant = o.tenant;
  tpl.reviewed_by = o.reviewedBy;
  if (o.name) tpl.name = o.name;
  if (o.version !== undefined) tpl.version = o.version;
  if (o.approvalTtlSeconds !== undefined) tpl.approval_ttl_seconds = o.approvalTtlSeconds;

  const keptRouteSet = new Set(o.keepRoutes);
  const keepById = new Map(o.keepRules.map((r) => [r.id, r.values]));

  // Automatically keep routes that are referenced by a kept rule or forbid list
  for (const s of o.draft.suggestions) {
    if (keepById.has(s.id)) keptRouteSet.add(s.operation);
  }
  for (const f of o.forbid ?? []) keptRouteSet.add(f);

  for (const op of Object.keys(tpl.routes)) {
    tpl.routes[op] = keptRouteSet.has(op);
  }

  for (const s of o.draft.suggestions) {
    const chosen = keepById.get(s.id);
    if (!chosen) continue;
    const entry = tpl.suggestions[s.id];
    entry.keep = true;
    for (const f of s.fill) {
      if (f.name in chosen) {
        const val = chosen[f.name];
        if (s.kind === "count" && f.name === "cap" && typeof val === "string" && /^\d+$/u.test(val)) {
          entry[f.name] = Number(val);
        } else {
          entry[f.name] = val;
        }
      }
    }
    if (s.kind === "at_most_once_effect") {
      for (const extra of ["retry_safe", "key_lifetime_seconds", "receipt", "idempotency_header"]) {
        if (extra in chosen && chosen[extra] !== undefined) entry[extra] = chosen[extra];
      }
    }
  }
  if (o.forbid && o.forbid.length > 0) {
    tpl.forbid = [...o.forbid];
  }

  // Validate immediately with specFromAccept so nothing invalid is ever emitted!
  const built = specFromAccept(o.draft, tpl, o.draftSha256);
  return { accept: tpl, warnings: built.warnings, kept: built.kept };
}

/** Interactive Q&A prompt helper for guided accept.json creation. */
export async function interactiveAccept(
  draft: Draft,
  draftSha256: string,
  ask: (q: string) => Promise<string>,
  out: (line: string) => void = console.log,
): Promise<{ accept: Record<string, unknown>; warnings: string[]; kept: { routes: string[]; rules: string[]; limits: string[] } }> {
  out(`Guiding accept.json for ${draft.source.title || draft.tool} (${draft.routes.length} routes, ${draft.suggestions.length} suggestions).`);
  const tenant = (await ask("Tenant ID (e.g. acme): ")).trim();
  const reviewedBy = (await ask("Reviewer ID (e.g. alex.reviewer): ")).trim();
  const keepRoutes: string[] = [];
  const forbid: string[] = [];
  const keepRules: KeepRuleSpec[] = [];

  for (const r of draft.routes) {
    const tag = r.consequential ? " [CONSEQUENTIAL]" : "";
    const ans = (await ask(`Keep route ${r.operation} (${r.method} ${r.path})${tag}? [y/N/forbid]: `)).trim().toLowerCase();
    if (ans === "f" || ans === "forbid") {
      keepRoutes.push(r.operation);
      forbid.push(r.operation);
    } else if (ans === "y" || ans === "yes") {
      keepRoutes.push(r.operation);
    }
  }

  const keptSet = new Set(keepRoutes);
  const suggestions = draft.suggestions.filter((s: Suggestion) => keptSet.has(s.operation));
  for (const s of suggestions) {
    out(`\nRule ${s.id} (${s.kind} on ${s.operation}): ${s.review}`);
    const ans = (await ask(`Keep ${s.id}? [y/N]: `)).trim().toLowerCase();
    if (ans !== "y" && ans !== "yes") continue;
    const values: Record<string, unknown> = {};
    for (const f of s.fill) {
      const def = f.default !== undefined ? ` [default: ${JSON.stringify(f.default)}]` : "";
      const v = (await ask(`  ${f.name}${f.required ? " (required)" : " (optional)"}${def} — ${f.help}: `)).trim();
      if (v === "") continue;
      if (f.name === "key_fields" || f.name === "scope") values[f.name] = v.split(/[,\s]+/u).filter(Boolean);
      else if (f.name === "window_seconds" || (s.kind === "count" && f.name === "cap")) values[f.name] = Number(v);
      else values[f.name] = v;
    }
    keepRules.push({ id: s.id, values });
  }

  return buildValidatedAccept({ draft, draftSha256, tenant, reviewedBy, keepRoutes, keepRules, forbid });
}

function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

export async function runAcceptDraftCli(
  argv: string[],
  io: { out(line: string): void; err(line: string): void; ask?: (q: string) => Promise<string> } = { out: console.log, err: console.error },
): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      draft: { type: "string" },
      out: { type: "string" },
      tenant: { type: "string" },
      "reviewed-by": { type: "string" },
      name: { type: "string" },
      version: { type: "string" },
      "approval-ttl": { type: "string" },
      "keep-route": { type: "string", multiple: true },
      "keep-rule": { type: "string", multiple: true },
      forbid: { type: "string", multiple: true },
      interactive: { type: "boolean" },
    },
  });

  if (!values.draft || !values.out) {
    io.err("Usage: node companies/accept-draft.ts --draft draft.json --out accept.json --tenant T --reviewed-by ID --keep-route op1,op2 --keep-rule id:k=v [--forbid op] [--interactive]");
    return 2;
  }

  const draftText = readFileSync(resolve(values.draft), "utf8");
  const draft = JSON.parse(draftText) as Draft;
  if (draft.draft !== 1) {
    io.err(`${values.draft} is not a draft.json written by openapi-to-spec.`);
    return 2;
  }
  const digest = sha256(draftText);

  let built: { accept: Record<string, unknown>; warnings: string[]; kept: { routes: string[]; rules: string[]; limits: string[] } };
  if (values.interactive) {
    if (io.ask) {
      built = await interactiveAccept(draft, digest, io.ask, io.out);
    } else {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        built = await interactiveAccept(draft, digest, (q) => rl.question(q), io.out);
      } finally {
        rl.close();
      }
    }
  } else {
    const keepRoutes = (values["keep-route"] ?? []).flatMap((s) => s.split(",").map((x) => x.trim()).filter(Boolean));
    const forbid = (values.forbid ?? []).flatMap((s) => s.split(",").map((x) => x.trim()).filter(Boolean));
    const keepRules = (values["keep-rule"] ?? []).map(parseKeepRuleFlag);
    built = buildValidatedAccept({
      draft,
      draftSha256: digest,
      tenant: values.tenant ?? "",
      reviewedBy: values["reviewed-by"] ?? "",
      ...(values.name ? { name: values.name } : {}),
      ...(values.version ? { version: Number(values.version) } : {}),
      ...(values["approval-ttl"] ? { approvalTtlSeconds: Number(values["approval-ttl"]) } : {}),
      keepRoutes,
      keepRules,
      forbid,
    });
  }

  const outPath = resolve(values.out);
  writeAtomic(outPath, `${JSON.stringify(built.accept, null, 2)}\n`);
  io.out(`Wrote validated accept file: ${outPath} (${built.kept.routes.length} routes, ${built.kept.rules.length} rules, ${built.kept.limits.length} limits).`);
  for (const w of built.warnings) io.out(`Warning: ${w}`);
  return 0;
}

if (import.meta.main) {
  runAcceptDraftCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    },
  );
}
