# Geometer Composable Plugins & Combined Modules (`@geometer/plugins`)

Zero-dependency TypeScript / Node 24+ registry, Charter bundle composer, three-place handoff evaluator, and MCP App HTML HUD (`ui://geometer/line-hud`) for Geometer's **10 Legible Agency plugins** and **4 pre-built combined modules ("plugin combos")**.

A step has one of three outcomes: it goes ahead (`goes_ahead`), needs approval (`waits_for_person`) or is blocked (`stopped`).

Licensed under **Apache-2.0**.

---

## Pre-Built Combined Modules (`PLUGIN_COMBOS`)

| Combo ID | Name | Included Plugins |
| --- | --- | --- |
| `combo.active-oversight` | **Active Human Oversight** | `legible-handoff` + `calm-oncall` + `operator-flight-check` |
| `combo.software-factory` | **Bounded Software Factory** | `pr-assumption-lens` + `intent-collision-radar` + `legible-handoff` |
| `combo.traceable-truth` | **Traceable Product & Clinical Truth** | `bracket-research` + `reality-anchor` + `sovereign-second-brain` |
| `combo.embodied-service` | **Embodied & Voice Service Envelope** | `voice-tempo-guard` + `proxemic-affordance-sim` + `legible-handoff` |

Teams can install any pre-built combo or combine arbitrary standalone plugins via `npx @geometer/init plugins`:

```sh
npx @geometer/init plugins list
npx @geometer/init plugins combos
npx @geometer/init plugins install combo.active-oversight --out ./.geometer-plugins
npx @geometer/init plugins install pr-assumption-lens reality-anchor --out ./.geometer-plugins
```

---

## Testing

```sh
cd plugins && npm test
```
