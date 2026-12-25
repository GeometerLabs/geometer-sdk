import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  PLUGINS,
  PLUGIN_COMBOS,
  composePluginBundle,
  getPlugin,
  getPluginCombo,
  previewHandoffDecision,
  renderLineHudHtml,
  resolvePluginSelection,
} from "../src/index.ts";

const FORBIDDEN_WORDS = ["safe", "guarantee", "verified", "fixed", "%"] as const;

function assertHonestText(text: string, label: string): void {
  const lower = text.toLowerCase();
  for (const w of FORBIDDEN_WORDS) {
    assert.ok(!lower.includes(w), `${label}: found forbidden substring "${w}" in:\n${text}`);
  }
}

describe("@geometer/plugins catalog and combined-module composition", () => {
  test("exports all 10 standalone plugins and 4 pre-built combined modules with clean wording", () => {
    assert.equal(PLUGINS.length, 10);
    assert.equal(PLUGIN_COMBOS.length, 4);

    for (const p of PLUGINS) {
      assert.equal(getPlugin(p.id)?.name, p.name);
      assertHonestText(JSON.stringify(p), `plugin ${p.id}`);
    }
    for (const c of PLUGIN_COMBOS) {
      assert.equal(getPluginCombo(c.id)?.name, c.name);
      assert.ok(c.pluginIds.length >= 2);
      assertHonestText(JSON.stringify(c), `combo ${c.id}`);
    }
  });

  test("composes every pre-built combo and custom multi-plugin selection into a valid geometer.charter/1", () => {
    for (const combo of PLUGIN_COMBOS) {
      const bundle = composePluginBundle([combo.id]);
      assert.equal(bundle.charter.spec, "geometer.charter/1");
      assert.match(bundle.charterDigest, /^sha256:[0-9a-f]{64}$/);
      assert.equal(bundle.plugins.length, combo.pluginIds.length);
      assertHonestText(bundle.charterCanonicalJson, `charter ${combo.id}`);
    }

    // Custom combination merging a pre-built combo with an extra standalone plugin deduplicates cleanly.
    const custom = composePluginBundle(["combo.software-factory", "reality-anchor", "legible-handoff"]);
    assert.deepEqual(
      custom.plugins.map((p) => p.id),
      ["pr-assumption-lens", "legible-handoff", "reality-anchor", "intent-collision-radar"],
    );
    assert.match(custom.charterDigest, /^sha256:[0-9a-f]{64}$/);
  });

  test("rejects empty or unknown plugin IDs", () => {
    assert.throws(() => resolvePluginSelection([]), /at least one/);
    assert.throws(() => resolvePluginSelection(["does-not-exist"]), /Unknown plugin or combo ID/);
  });

  test("previewHandoffDecision enforces goes_ahead, waits_for_person, stopped, and flight-check readiness", () => {
    const go = previewHandoffDecision({
      actionSummary: "Tag low-severity alert",
      anchoredFacts: ["alert_id=AL-10"],
    });
    assert.equal(go.place, "goes_ahead");
    assert.equal(go.disposition, "allow");

    const waitUnknown = previewHandoffDecision({
      actionSummary: "Retry refund payout",
      unknowns: ["prior_gateway_ack_missing"],
    });
    assert.equal(waitUnknown.place, "waits_for_person");
    assert.equal(waitUnknown.disposition, "require_human");

    const waitDrill = previewHandoffDecision({
      actionSummary: "Approve production containment",
      pluginIds: ["combo.active-oversight"],
      unaidedDrillsCompleted: 1,
      requiredUnaidedDrills: 3,
      rapidStreakCount: 6,
    });
    assert.equal(waitDrill.place, "waits_for_person");
    assert.equal(waitDrill.consequencePromptRequired, true);

    const stop = previewHandoffDecision({
      actionSummary: "Read production credentials",
      forbiddenReason: "Reading production secrets is disallowed by charter",
    });
    assert.equal(stop.place, "stopped");
    assert.equal(stop.disposition, "deny");
  });

  test("renderLineHudHtml emits self-contained HTML with zero external assets or forbidden words", () => {
    const html = renderLineHudHtml();
    assert.ok(html.startsWith("<!doctype html>"));
    assert.ok(html.includes("combo.active-oversight"));
    assert.ok(!html.includes("https://"));
    assertHonestText(html, "renderLineHudHtml");
  });
});
