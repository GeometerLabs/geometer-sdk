// The draft, the accept step and the build, on the refunds example and on small files of their own. The tests that need the real geo-guard say so and are
// skipped without it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileSpec, verifyBundle } from "../guard-binary.ts";
import { guardToml } from "../guard-config.ts";
import { buildValidatedAccept, parseKeepRuleFlag } from "../accept-draft.ts";
import { Refusal, acceptTemplate, diffOpenApi, draftFromText, main, specFromAccept } from "../openapi-to-spec.ts";
import type { Draft } from "../openapi-to-spec.ts";
import { sha256 } from "../openapi-read.ts";
import { GUARD, captureIo, exampleFile, exampleJson, exampleText, skipWithoutGuard, tempDir, textMoneyApi, textMoneySpec } from "./helpers.ts";

const REGENERATE = "Regenerate the example files (see companies/README.md, 'Regenerating the example').";
const draftText = () => exampleText("draft.json");
const draft = () => JSON.parse(draftText()) as Draft;
const accept = () => exampleJson("accept.json");

/** The reasons the accept step gives for refusing `mutate(accept)`. */
function refusal(mutate: (a: any) => void): string[] {
  const a = accept();
  mutate(a);
  try { specFromAccept(draft(), a, sha256(draftText())); } catch (e) { if (e instanceof Refusal) return e.problems; throw e; }
  assert.fail("expected a refusal");
}
const has = (problems: string[], re: RegExp) => assert.ok(problems.some((p) => re.test(p)), `no problem matches ${re}:\n${problems.join("\n")}`);

// ---- the draft -----------------------------------------------------------------------------------------------------------------------------

test("the checked-in example draft and accept template are what the tool writes today", () => {
  const text = exampleText("refunds-api.openapi.json");
  const fresh = draftFromText(text, { tool: "refunds" });
  assert.equal(`${JSON.stringify(fresh, null, 2)}\n`, draftText(), REGENERATE);
  assert.equal(`${JSON.stringify(acceptTemplate(fresh, sha256(draftText())), null, 2)}\n`, exampleText("accept.template.json"), REGENERATE);
  assert.equal(JSON.stringify(draftFromText(text, { tool: "refunds" })), JSON.stringify(fresh), "the same file gives the same draft");
});

test("a draft is not a Guard spec, says so, and every call and suggestion carries a review note", () => {
  const d = draft();
  assert.equal("schema" in d, false);
  assert.match(d.status, /not a Guard limits spec/u);
  for (const r of d.routes) assert.ok(r.review.length > 20, `${r.operation} has a review note`);
  for (const s of d.suggestions) {
    assert.ok(s.review.length > 20, `${s.id} has a review note`);
    for (const f of s.fill) assert.ok(f.help.length > 5, `${s.id}.${f.name} says what to fill in`);
  }
  assert.deepEqual(d.routes.filter((r) => r.consequential).map((r) => r.operation).sort(), ["cancel_refund", "create_refund", "create_transfer", "delete_customer"]);
  const note = d.routes.find((r) => r.operation === "add_customer_note")!;
  assert.equal(note.consequential, false);
  assert.match(note.review, /Read it yourself/u);
});

test("the suggestions for the example: bounds, approvals, once, forbidden, spend and count, with the key and the header guessed", () => {
  const d = draft();
  const kinds = (op: string) => d.suggestions.filter((s) => s.operation === op).map((s) => s.kind).sort();
  assert.deepEqual(kinds("create_refund"), ["argument_bound", "at_most_once_effect", "call_bound_approval", "count", "spend"]);
  assert.deepEqual(kinds("create_transfer"), ["argument_bound", "at_most_once_effect", "call_bound_approval", "count", "forbidden_call", "spend"]);
  assert.deepEqual(kinds("delete_customer"), ["at_most_once_effect", "count", "forbidden_call"]);
  assert.deepEqual(kinds("cancel_refund"), ["at_most_once_effect", "count"]);
  assert.deepEqual(kinds("get_charge"), []);
  const once = d.suggestions.find((s) => s.id === "create_refund-once")!;
  assert.equal(once.idempotency_header, "Idempotency-Key");
  assert.deepEqual(once.fill[0]!.default, ["charge_id"]);
  assert.match(once.review, /Guessed from the body field that look like ids/u);
  assert.match(once.review, /retry_safe/u);
  assert.match(d.suggestions.find((s) => s.id === "create_refund-amount-bound")!.review, /minimum 1, maximum 100000000; that is the API's limit, not yours/u);
  assert.deepEqual(d.suggestions.find((s) => s.id === "create_transfer-once")!.fill[0]!.default, ["from_account_id", "to_account_id"]);
});

test("numbers that are not money get no bound; a string amount in the body gets the text bound only; a nested amount is bounded but not held or counted", () => {
  const body = (props: Record<string, unknown>) => ({ requestBody: { content: { "application/json": { schema: { type: "object", properties: props } } } }, responses: {} });
  const d = draftFromText(JSON.stringify({
    openapi: "3.1.0", info: { title: "Odd API", version: "1" },
    paths: {
      "/orders": { post: { operationId: "createOrder", ...body({ quantity: { type: "integer" }, page_size: { type: "integer" }, fee_rate: { type: "number" }, order_id: { type: "string" }, amount: { type: "string", format: "decimal" } }) } },
      "/charges": { post: { operationId: "createCharge", ...body({ amount: { type: "object", properties: { value: { type: "integer" }, currency: { type: "string" } } } }) } },
      "/prices": { put: { operationId: "setPrice", ...body({ unitPriceCents: { type: ["integer", "null"] } }) } },
    },
  }));
  // (the string `amount` above makes this route look consequential since 10 November 2026: it gets the text bound and nothing else money-related)
  assert.deepEqual(d.suggestions.filter((s) => s.operation === "create_order").map((s) => s.id).filter((id) => !/-(once|count-per-day)$/u.test(id)), ["create_order-amount-bound"], "only the string amount is bounded: not quantity, page_size, fee_rate or an id");
  assert.equal(d.suggestions.find((s) => s.id === "create_order-amount-bound")!.encoding, "string");
  const charge = d.suggestions.filter((s) => s.operation === "create_charge").map((s) => s.id);
  assert.ok(charge.includes("create_charge-amount-value-bound"));
  assert.ok(!charge.includes("create_charge-needs-approval") && !charge.includes("create_charge-spend-per-day"));
  assert.match(d.suggestions.find((s) => s.id === "create_charge-amount-value-bound")!.review, /cannot hold a call on it or count it/u);
  assert.ok(d.suggestions.some((s) => s.id === "set_price-unitPriceCents-bound"), "camelCase and a nullable number are read");
});

test("a money number in the query or the path gets a bound read as text (\"encoding\": \"string\"), with a note that says why; a body amount does not", () => {
  const d = draftFromText(textMoneyApi(), { tool: "refunds" });
  const query = d.suggestions.find((s) => s.id === "create_refund-amount-bound")!;
  assert.equal(query.encoding, "string");
  assert.match(query.review, /"amount" is a query parameter, so it always reaches Guard as text/u);
  assert.match(query.review, /"encoding": "string"/u);
  assert.match(query.review, /every create_refund call would be refused/u);
  // a query amount can still be held and counted: approvals and spend limits read text that spells a number as that number
  assert.ok(d.suggestions.some((s) => s.id === "create_refund-needs-approval"));
  const path = d.suggestions.find((s) => s.id === "create_payout-amount-bound")!;
  assert.equal(path.encoding, "string");
  assert.match(path.review, /a path parameter/u);
  assert.match(path.review, /geo-guard compile refuses such a spec outright\)\. A path value is bounded only/u);
  assert.ok(!d.suggestions.some((s) => s.operation === "create_payout" && (s.kind === "call_bound_approval" || s.kind === "spend")), "a path amount is never held or counted by this draft");
  assert.equal(draft().suggestions.find((s) => s.id === "create_refund-amount-bound")!.encoding, undefined, "a JSON body amount is a JSON number: no encoding");
  // the accept step writes the encoding into the rule
  assert.deepEqual(textMoneySpec().rules.filter((r: any) => r.kind === "argument_bound").map((r: any) => [r.id, r.encoding]).sort(), [["create_payout-amount-bound", "string"], ["create_refund-amount-bound", "string"]]);
});

// ---- the accept step ---------------------------------------------------------------------------------------------------------------------

test("the example accept file builds the checked-in spec, and the order of the accept file does not change it", () => {
  const built = specFromAccept(draft(), accept(), sha256(draftText()));
  assert.equal(`${JSON.stringify(built.spec, null, 2)}\n`, exampleText("spec.json"), REGENERATE);
  assert.deepEqual(built.kept.routes, ["get_charge", "list_refunds", "get_refund", "create_refund", "cancel_refund", "create_transfer"].sort((a, b) => draft().routes.findIndex((r) => r.operation === a) - draft().routes.findIndex((r) => r.operation === b)));
  const shuffled = accept();
  shuffled.suggestions = Object.fromEntries(Object.entries(shuffled.suggestions).reverse());
  assert.deepEqual(specFromAccept(draft(), shuffled, sha256(draftText())).spec, built.spec);
  assert.equal(built.spec.reviewed_by, "priya.nair");
});

test("the template, switched on nowhere, is refused for every missing thing at once", () => {
  const template = acceptTemplate(draft(), sha256(draftText()));
  try { specFromAccept(draft(), template, sha256(draftText())); assert.fail("built from a template"); } catch (e) {
    assert.ok(e instanceof Refusal);
    has(e.problems, /"reviewed_by" is empty/u);
    has(e.problems, /"tenant" is empty/u);
    has(e.problems, /No route is kept/u);
    has(e.problems, /No rule is kept/u);
  }
});

test("a blank left in a part you kept stops the build and says which blank and what goes in it", () => {
  has(refusal((a) => { a.suggestions["create_refund-amount-bound"].max = null; }), /create_refund-amount-bound: "max" is blank/u);
  has(refusal((a) => { a.suggestions["create_refund-needs-approval"].threshold = ""; }), /create_refund-needs-approval: "threshold" is blank/u);
  has(refusal((a) => { a.suggestions["create_refund-spend-per-day"].cap = null; }), /create_refund-spend-per-day: "cap" is blank/u);
  has(refusal((a) => { a.suggestions["create_refund-once"].key_fields = null; }), /create_refund-once: "key_fields" is blank/u);
});

test("reviewed_by is never filled in for you", () => {
  has(refusal((a) => { delete a.reviewed_by; }), /"reviewed_by" is empty.*will not choose one for you/u);
  has(refusal((a) => { a.reviewed_by = "has space"; }), /"reviewed_by" is "has space"/u);
});

test("amounts are strings of digits; a float, an exponent or a comma is refused with an example", () => {
  has(refusal((a) => { a.suggestions["create_refund-amount-bound"].max = 12.5; }), /"max" is 12\.5\. Write an amount as a string/u);
  has(refusal((a) => { a.suggestions["create_refund-amount-bound"].max = "1e5"; }), /"max" is "1e5"/u);
  has(refusal((a) => { a.suggestions["create_refund-amount-bound"].max = "50,000"; }), /"max" is "50,000"/u);
  has(refusal((a) => { a.suggestions["create_refund-count-per-day"].cap = "1.5"; }), /whole number above zero/u);
  has(refusal((a) => { a.suggestions["create_refund-count-per-day"].cap = 0; }), /whole number above zero/u);
  has(refusal((a) => { a.suggestions["create_refund-spend-per-day"].cap = "0"; }), /string above zero/u);
  // a whole number written as a number is read as that number
  const ok = accept(); ok.suggestions["create_refund-amount-bound"].max = 50000; ok.suggestions["create_refund-count-per-day"].cap = 100;
  assert.equal(specFromAccept(draft(), ok, sha256(draftText())).spec.rules[0].max, "50000");
});

test("a threshold at or above the bound's max would never hold anything, so it is refused; so is min above max", () => {
  has(refusal((a) => { a.suggestions["create_refund-needs-approval"].threshold = "50000"; }), /threshold is not below the bound's max/u);
  has(refusal((a) => { a.suggestions["create_refund-needs-approval"].threshold = "60000"; }), /no call could ever wait for a person/u);
  has(refusal((a) => { a.suggestions["create_refund-amount-bound"].min = "60000"; }), /min 60000 is above max 50000/u);
});

test("an accept file made for another draft, with an id the draft lacks, or with a typo is refused", () => {
  has(refusal((a) => { a.draft_sha256 = "sha256:" + "1".repeat(64); }), /made for a different draft/u);
  has(refusal((a) => { a.suggestions["no-such-rule"] = { keep: true }; }), /"no-such-rule", which is not in the draft/u);
  has(refusal((a) => { a.routes.no_such_call = true; }), /"no_such_call", which is not in the draft/u);
  has(refusal((a) => { a.suggestions["create_refund-amount-bound"].mx = "5"; }), /"mx" is not one of its choices/u);
  has(refusal((a) => { a.suggestions["create_refund-amount-bound"].keep = "yes"; }), /"keep": true or false/u);
  has(refusal((a) => { a.reviewer = "x"; }), /does not know: "reviewer"/u);
});

test("a rule on a route you did not keep, key fields the call does not carry, and a scope it does not carry are refused", () => {
  has(refusal((a) => { a.routes.create_refund = false; }), /create_refund-amount-bound is kept, but the route create_refund is not/u);
  has(refusal((a) => { a.suggestions["create_refund-once"].key_fields = ["order_id"]; }), /key_fields names "order_id", which create_refund does not carry/u);
  has(refusal((a) => { a.suggestions["create_refund-count-per-day"].scope = ["customer_id"]; }), /"scope" must be a list of fields create_refund carries/u);
});

test("a kept consequential route with no rule is built, with a warning; a forbidden route with other rules gets one too", () => {
  const a = accept();
  a.routes.delete_customer = true;
  a.suggestions["create_transfer-amount-bound"].keep = true; a.suggestions["create_transfer-amount-bound"].min = "1"; a.suggestions["create_transfer-amount-bound"].max = "5";
  const built = specFromAccept(draft(), a, sha256(draftText()));
  assert.ok(built.warnings.some((w) => /delete_customer .* no rule or limit/u.test(w)));
  assert.ok(built.warnings.some((w) => /create_transfer is forbidden and also has other rules/u.test(w)));
});

test("a call the reviewer marks off by name is forbidden with a rule that names it, whether or not the draft suggested one; it is never written twice", () => {
  const a = accept();
  a.forbid = ["cancel_refund", "create_transfer"]; // the second already has a kept suggestion
  const ids = specFromAccept(draft(), a, sha256(draftText())).spec.rules.map((r: any) => r.id);
  assert.deepEqual(ids.filter((i: string) => i.endsWith("-forbidden")), ["create_transfer-forbidden", "cancel_refund-forbidden"]);
  assert.equal(new Set(ids).size, ids.length);
  has(refusal((x) => { x.forbid = ["delete_customer"]; }), /"delete_customer", but that route is not kept/u);
  has(refusal((x) => { x.forbid = ["no_such"]; }), /"no_such", which is not in the draft/u);
  has(refusal((x) => { x.forbid = "cancel_refund"; }), /"forbid" must be a list/u);
  assert.deepEqual(acceptTemplate(draft(), "sha256:x").forbid, [], "the template offers the list, empty");
});

// ---- the command line ----------------------------------------------------------------------------------------------------------------------

function workFolder() {
  const dir = tempDir();
  for (const f of ["draft.json", "accept.json"]) copyFileSync(exampleFile(f), join(dir, f));
  return dir;
}

test("build without an --accept file writes nothing and says why", () => {
  const dir = workFolder();
  const io = captureIo();
  const code = main(["build", "--draft", join(dir, "draft.json"), "--out", join(dir, "spec.json")], io);
  assert.equal(code, 2);
  assert.match(io.text(), /no --accept file/u);
  assert.equal(existsSync(join(dir, "spec.json")), false);
  assert.equal(main(["build", "--draft", join(dir, "draft.json"), "--accept", join(dir, "missing.json"), "--out", join(dir, "spec.json")], captureIo()), 2);
});

test("the accept template given as the accept file writes nothing", () => {
  const dir = workFolder();
  const d = draft();
  writeFileSync(join(dir, "accept.json"), JSON.stringify(acceptTemplate(d, sha256(draftText()))));
  const io = captureIo();
  assert.equal(main(["build", "--draft", join(dir, "draft.json"), "--accept", join(dir, "accept.json"), "--out", join(dir, "spec.json"), "--no-compile"], io), 1);
  assert.match(io.text(), /Refused\. Nothing was built\./u);
  assert.equal(existsSync(join(dir, "spec.json")), false);
});

test("build --no-compile writes the spec and says it did not compile it", () => {
  const dir = workFolder();
  const io = captureIo();
  assert.equal(main(["build", "--draft", join(dir, "draft.json"), "--accept", join(dir, "accept.json"), "--out", join(dir, "spec.json"), "--no-compile"], io), 0);
  assert.equal(readFileSync(join(dir, "spec.json"), "utf8"), exampleText("spec.json"));
  assert.match(io.text(), /Not compiled/u);
  assert.equal(existsSync(join(dir, "bundle.json")), false);
});

test("draft from the command line writes the draft and the template for JSON and YAML, and refuses unreadable files in plain words", () => {
  const dir = tempDir();
  const io = captureIo();
  assert.equal(main(["draft", exampleFile("refunds-api.openapi.json"), "--out", join(dir, "draft.json"), "--tool", "refunds"], io), 0);
  assert.equal(readFileSync(join(dir, "draft.json"), "utf8"), draftText());
  assert.equal(readFileSync(join(dir, "accept.template.json"), "utf8"), exampleText("accept.template.json"));
  writeFileSync(join(dir, "api.yaml"), "openapi: 3.0.0\ninfo:\n  title: x\n  version: '1'\npaths: {}\n");
  const yaml = captureIo();
  assert.equal(main(["draft", join(dir, "api.yaml"), "--out", join(dir, "y.json")], yaml), 0);
  assert.equal(existsSync(join(dir, "y.json")), true);
  writeFileSync(join(dir, "bad.html"), "<html>not openapi</html>");
  const bad = captureIo();
  assert.equal(main(["draft", join(dir, "bad.html"), "--out", join(dir, "bad.json")], bad), 2);
  assert.match(bad.text(), /not JSON or YAML/u);
  assert.equal(existsSync(join(dir, "bad.json")), false);
});

// ---- with the real geo-guard ---------------------------------------------------------------------------------------------------------------

test("Guard's own compiler accepts the example spec and gives the checked-in bundle; verify-bundle agrees", { skip: skipWithoutGuard }, () => {
  const dir = tempDir();
  const c = compileSpec(GUARD!, exampleFile("spec.json"), join(dir, "bundle.json"));
  assert.ok(c.ok, c.ok ? "" : c.problems.join("\n"));
  if (!c.ok) return;
  assert.equal(c.summary.tripwires.passed, c.summary.tripwires.of);
  assert.equal(readFileSync(join(dir, "bundle.json"), "utf8"), exampleText("bundle.json"), `Guard's compiler gives other bytes than the checked-in bundle.json: ${REGENERATE}`);
  const v = verifyBundle(GUARD!, join(dir, "bundle.json"));
  assert.ok(v.ok, v.ok ? "" : v.problems.join("\n"));
});

test("Guard's compiler takes a query or path bound written with \"encoding\": \"string\", and refuses a path bound without it", { skip: skipWithoutGuard }, () => {
  const dir = tempDir();
  const spec = textMoneySpec();
  writeFileSync(join(dir, "spec.json"), JSON.stringify(spec));
  const c = compileSpec(GUARD!, join(dir, "spec.json"), join(dir, "bundle.json"));
  assert.ok(c.ok, c.ok ? "" : c.problems.join("\n"));
  if (c.ok) assert.equal(c.summary.tripwires.passed, c.summary.tripwires.of, "the bounds bite, written as text, on the Guard's own self-check");
  // a number bound on a path parameter could never pass a call, and the compiler says so (the query case, on a POST, is end-to-end.test.ts)
  const without = structuredClone(spec);
  delete without.rules.find((r: any) => r.id === "create_payout-amount-bound").encoding;
  writeFileSync(join(dir, "without.json"), JSON.stringify(without));
  const refused = compileSpec(GUARD!, join(dir, "without.json"), join(dir, "without.bundle.json"));
  assert.equal(refused.ok, false, "a path bound without its encoding was compiled");
  if (!refused.ok) assert.match(refused.problems.join("\n"), /"string"/u, refused.problems.join("\n"));
});

test("build compiles with the real Guard, prints what it cannot test, and writes a starter guard.toml it then checks the bundle against", { skip: skipWithoutGuard }, () => {
  const dir = workFolder();
  const io = captureIo();
  const args = ["build", "--draft", join(dir, "draft.json"), "--accept", join(dir, "accept.json"), "--out", join(dir, "spec.json"), "--bundle", join(dir, "guard", "bundle.json"), "--guard-toml", join(dir, "guard", "guard.toml"), "--upstream", "refunds.brightside.example:443", "--listen", "127.0.0.1:8080", "--agent-id", "support-bot"];
  assert.equal(main(args, io), 0, io.text());
  const text = io.text();
  // 5, not 4, since Guard's ADR-0060 (8 Nov 2026): each argument_bound has one more tripwire, its edge value written the wrong way ("50000" as text)
  assert.match(text, /Tripwires: passed 5 of 5/u);
  assert.match(text, /rule create_refund-once: whether a repeat is stopped depends on the intent ledger/u);
  assert.match(text, /only the provider's receipt lookup or idempotency key can show whether it happened/u);
  assert.match(text, /checked against guard\.toml/u);
  const toml = readFileSync(join(dir, "guard", "guard.toml"), "utf8");
  assert.match(toml, /bundle_digest = "sha256:[0-9a-f]{64}"/u);
  assert.match(toml, /operations = \["create_refund"\]/u);
  assert.match(toml, /^listen = "127\.0\.0\.1:8080"$/mu, "a sidecar listens on the pod's own loopback");
  assert.match(toml, /\[\[agents\]\]\nid = "support-bot"/u);
  assert.match(toml, /token_sha256 = "0{64}"/u, "no real credential is written");
  // the starter file is not overwritten a second time
  const again = captureIo();
  assert.equal(main(args, again), 2);
  assert.match(again.text(), /Not overwritten/u);
  assert.equal(main([...args, "--force"], captureIo()), 0);
});

test("when Guard's compiler refuses the spec, the lines come back as they are, the exit is 1, and no bundle is written", { skip: skipWithoutGuard }, () => {
  const dir = workFolder();
  // two kept routes that could both match the same request: the compiler calls them ambiguous
  const d = draft();
  d.routes.push({ operation: "get_thing_a", method: "GET", path: "/v1/things/{a}", fields: [], consequential: false, why: "a read", review: "A test route, long enough." }, { operation: "get_thing_b", method: "GET", path: "/v1/things/{b}", fields: [], consequential: false, why: "a read", review: "A test route, long enough." });
  const text = `${JSON.stringify(d, null, 2)}\n`;
  writeFileSync(join(dir, "draft.json"), text);
  const a = accept();
  a.draft_sha256 = sha256(text); a.routes.get_thing_a = true; a.routes.get_thing_b = true;
  writeFileSync(join(dir, "accept.json"), JSON.stringify(a));
  const io = captureIo();
  assert.equal(main(["build", "--draft", join(dir, "draft.json"), "--accept", join(dir, "accept.json"), "--out", join(dir, "spec.json")], io), 1);
  assert.match(io.text(), /Guard's compiler refused the spec/u);
  assert.match(io.text(), /refused: /u);
  assert.equal(existsSync(join(dir, "bundle.json")), false);
});

// ---- Deliverable 1 upgrades: nested string money, securitySchemes, receipt/retry_safe, diff -----------------------------------------------

test("nested string money fields (amount.value, total.amount) get string-encoded bounds and classify the route as consequential", () => {
  const api = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Nested String Money API", version: "1.0" },
    paths: {
      "/v1/settlements": {
        post: {
          operationId: "submitSettlement",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    settlement_id: { type: "string" },
                    amount: { type: "object", properties: { value: { type: "string" }, currency: { type: "string" } } },
                    total: { type: "object", properties: { amount: { type: "string" } } },
                  },
                },
              },
            },
          },
          responses: { "201": { description: "ok" } },
        },
      },
    },
  });
  const d = draftFromText(api, { tool: "settlements" });
  assert.equal(d.routes[0]!.consequential, true);
  const amountBound = d.suggestions.find((s) => s.id === "submit_settlement-amount-value-bound");
  const totalBound = d.suggestions.find((s) => s.id === "submit_settlement-total-amount-bound");
  assert.ok(amountBound);
  assert.equal(amountBound.encoding, "string");
  assert.match(amountBound.review, /inside an object/u);
  assert.ok(totalBound);
  assert.equal(totalBound.encoding, "string");
  // Neither nested string money field produces an approval or spend suggestion
  assert.equal(d.suggestions.some((s) => s.kind === "call_bound_approval" || s.kind === "spend"), false);

  const sha = sha256(`${JSON.stringify(d, null, 2)}\n`);
  const a = acceptTemplate(d, sha);
  a.tenant = "acme";
  a.reviewed_by = "alex.reviewer";
  a.routes.submit_settlement = true;
  Object.assign(a.suggestions["submit_settlement-amount-value-bound"], { keep: true, min: "1.00", max: "5000.00" });
  const built = specFromAccept(d, a, sha);
  assert.deepEqual(built.spec.rules[0], {
    id: "submit_settlement-amount-value-bound",
    kind: "argument_bound",
    operation: "submit_settlement",
    field: "amount.value",
    min: "1.00",
    max: "5000.00",
    encoding: "string",
  });
});

test("securitySchemes wire custom apiKey header name and OAuth2 refresher hints into guardToml", () => {
  const api = JSON.stringify({
    openapi: "3.0.3",
    info: { title: "Secured API", version: "1" },
    paths: { "/v1/refunds": { post: { operationId: "createRefund", responses: { "201": { description: "ok" } } } } },
    components: {
      securitySchemes: {
        KeyHeader: { type: "apiKey", in: "header", name: "X-Company-Key" },
        OAuth: { type: "oauth2", flows: { clientCredentials: { tokenUrl: "https://idp.example.test/token", scopes: {} } } },
      },
    },
  });
  const d = draftFromText(api, { tool: "secured" });
  assert.equal(d.security_schemes?.length, 2);
  const toml = guardToml({
    tenant: "acme",
    tool: "secured",
    deployment: "acme-secured",
    upstream: "api.example.test:443",
    tls: true,
    agents: [{ id: "bot", sha256: "0".repeat(64) }],
    securitySchemes: d.security_schemes,
  });
  assert.match(toml, /X-Company-Key = "\$\{file:\/run\/secrets\/api_authorization\}"/u);
  assert.match(toml, /oauth-refresher\.ts/u);
  assert.match(toml, /https:\/\/idp\.example\.test\/token/u);
});

test("receipt lookup, retry_safe, and key_lifetime_seconds emit valid Guard intents and refuse invalid configurations", () => {
  const d = draft();
  const sha = sha256(draftText());

  // 1. Shorthand receipt + retry_safe + key_lifetime_seconds on suggestion
  const a1 = accept();
  a1.suggestions["create_refund-once"].retry_safe = true;
  a1.suggestions["create_refund-once"].key_lifetime_seconds = 86400;
  a1.suggestions["create_refund-once"].receipt = {
    method: "GET",
    path: "/v1/charges/{charge_id}/refunds",
    match_fields: ["charge_id"],
    status_field: "status",
    confirmed: ["succeeded"],
    pending: ["pending"],
  };
  const built1 = specFromAccept(d, a1, sha);
  assert.deepEqual(built1.spec.intents[0], {
    operation: "create_refund",
    key_fields: ["charge_id"],
    idempotency_header: "Idempotency-Key",
    derive_key: true,
    retry_safe: true,
    key_lifetime_seconds: 86400,
    receipt: {
      v: 1,
      by_identity: "/v1/charges/{charge_id}/refunds",
      identity_field: "charge_id",
      identity_arg: "charge_id",
      status_field: "status",
      confirmed: ["succeeded"],
      pending: ["pending"],
    },
  });

  // 2. Per-route object config on routes.create_refund also works
  const a2 = accept();
  a2.routes.create_refund = {
    keep: true,
    retry_safe: true,
    key_lifetime_seconds: 3600,
    receipt: { v: 1, by_identity: "/v1/charges/{charge_id}/refunds", identity_field: "charge_id", identity_arg: "charge_id" },
  };
  const built2 = specFromAccept(d, a2, sha);
  assert.equal(built2.spec.intents[0].retry_safe, true);
  assert.equal(built2.spec.intents[0].key_lifetime_seconds, 3600);
  assert.equal(built2.spec.intents[0].receipt.by_identity, "/v1/charges/{charge_id}/refunds");

  // 3. accept-draft flag parser supports retry_safe, key_lifetime_seconds, and receipt_* flags
  const parsed = parseKeepRuleFlag("create_refund-once:key_fields=charge_id,retry_safe=true,key_lifetime_seconds=43200,receipt_method=GET,receipt_path=/v1/charges/{charge_id}/refunds,receipt_match_fields=charge_id");
  const validated = buildValidatedAccept({
    draft: d,
    draftSha256: sha,
    tenant: "brightside",
    reviewedBy: "priya.nair",
    keepRoutes: ["create_refund"],
    keepRules: [parsed],
  });
  const built3 = specFromAccept(d, validated.accept, sha);
  assert.equal(built3.spec.intents[0].retry_safe, true);
  assert.equal(built3.spec.intents[0].key_lifetime_seconds, 43200);
  assert.equal(built3.spec.intents[0].receipt.by_identity, "/v1/charges/{charge_id}/refunds");

  // 4. Invalid receipt method, missing idempotency_header with retry_safe, or zero lifetime are refused
  has(refusal((x) => { x.suggestions["create_refund-once"].receipt = { method: "POST", path: "/v1/r", match_fields: ["charge_id"] }; }), /must be "GET"/u);
  has(refusal((x) => { x.suggestions["create_refund-once"].key_lifetime_seconds = 0; }), /whole number above zero/u);
  has(refusal((x) => {
    x.suggestions["cancel_refund-once"].keep = true;
    x.suggestions["cancel_refund-once"].key_fields = ["refund_id"];
    x.suggestions["cancel_refund-once"].retry_safe = true;
  }), /require an idempotency_header/u);
});

test("openapi-to-spec diff detects consequential drift, money type/encoding changes, idempotency changes, and draft hash invalidation", () => {
  const baseText = exampleText("refunds-api.openapi.json");
  const baseObj = JSON.parse(baseText);

  // Non-consequential change (only description + new GET route) -> exit 0, no consequential drift
  const benignObj = structuredClone(baseObj);
  benignObj.info.description = "Updated description";
  benignObj.paths["/v1/health"] = { get: { operationId: "getHealth", responses: { "200": { description: "ok" } } } };
  const benignDiff = diffOpenApi(baseText, JSON.stringify(benignObj), { tool: "refunds", accept: accept() });
  assert.equal(benignDiff.consequential_drift, false);
  assert.equal(benignDiff.added_routes.length, 1);
  assert.equal(benignDiff.added_consequential_routes.length, 0);
  assert.equal(benignDiff.draft_hash_invalidated, true);
  assert.equal(benignDiff.accept_invalidated, true);

  // Consequential drift: add POST /v1/payouts, remove DELETE /v1/customers/{customer_id}, change refund amount integer -> string, remove Idempotency-Key
  const driftObj = structuredClone(baseObj);
  driftObj.paths["/v1/payouts"] = {
    post: {
      operationId: "createPayout",
      requestBody: { content: { "application/json": { schema: { type: "object", properties: { amount: { type: "integer" } } } } } },
      responses: { "201": { description: "ok" } },
    },
  };
  delete driftObj.paths["/v1/customers/{customer_id}"].delete;
  driftObj.components.schemas.NewRefund.properties.amount = { type: "string" };
  driftObj.paths["/v1/refunds"].post.parameters = [];

  const dir = tempDir();
  const oldPath = join(dir, "old.json");
  const benignPath = join(dir, "benign.json");
  const driftPath = join(dir, "drift.json");
  const acceptPath = join(dir, "accept.json");
  writeFileSync(oldPath, baseText);
  writeFileSync(benignPath, JSON.stringify(benignObj));
  writeFileSync(driftPath, JSON.stringify(driftObj));
  copyFileSync(exampleFile("accept.json"), acceptPath);

  const okIo = captureIo();
  assert.equal(main(["diff", oldPath, benignPath, "--tool", "refunds", "--accept", acceptPath], okIo), 0);
  assert.match(okIo.text(), /Consequential drift: NO/u);

  const driftIo = captureIo();
  assert.equal(main(["diff", oldPath, driftPath, "--tool", "refunds", "--accept", acceptPath, "--json"], driftIo), 2);
  const parsed = JSON.parse(driftIo.out_.join("\n"));
  assert.equal(parsed.consequential_drift, true);
  assert.equal(parsed.accept_invalidated, true);
  assert.deepEqual(parsed.added_consequential_routes.map((r: any) => r.operation), ["create_payout"]);
  assert.deepEqual(parsed.removed_routes.map((r: any) => r.operation), ["delete_customer"]);
  assert.equal(parsed.changed_money_fields.length, 1);
  assert.equal(parsed.changed_money_fields[0].old.encoding, "number");
  assert.equal(parsed.changed_money_fields[0].new.encoding, "string");
  assert.equal(parsed.changed_idempotency_headers.length, 1);
  assert.deepEqual(parsed.changed_idempotency_headers[0].old_headers, ["Idempotency-Key"]);
  assert.deepEqual(parsed.changed_idempotency_headers[0].new_headers, []);
});
