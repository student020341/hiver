# hiver — Project Wiki

Zero-dependency WebGPU colony RTS / extraction prototype built with plain static ES modules (no bundler, no build step).

## Quick Handoff — Where We Left Off
- **Last completed milestone:**
  - `tools/polyp-v2/` — mutation modeler with `Model / Part / Vert / Brush / Face` (`1-5`), `Shift+Click` face multi-select, `Delete`/`Backspace` (no confirm, undoable), `V` vertex snapping, `New` button, `Box` at 12 tris, and `Transform (T)` drawer with flush stacking.
  - `tools/hangar/` — staging & clip recorder with exact mesh-triangle raycast picking (`hitInstanceMesh`).
  - `sandbox/` — trimmed to `test/steering` running `assets/proto/scout.json` and `assets/proto/base.json` (snug hexes, 2 static bases, 18 mobile scouts).
  - `core/` — added `input-router.js` (mode stack gatekeeper), `control-groups.js` (`Ctrl+1-9`, `1-9`, 2× center), `brain-queue.js` (2-lane + next-frame overage + rollover + lane-specific jitter), `zones.js` (autonomous/draft, marks, persisted per-unit-type priorities, deposit reservations), and per-instance RGBA `tint` (`INSTANCE_FLOATS = 12`) across all renderers and scenes.
- **Assets on disk:**
  - New structure: `assets/proto/scout.json`, `assets/proto/base.json`, `assets/world/loose.json` (white 1×1×1 box, target `0.1` scale).
  - Legacy demo assets kept intact at `assets/*.json` so `game/` stays playable.
- **Immediate next slice:** Mount the **`proto/logistics`** sandbox using the already-implemented & Node-tested `core/brain-queue.js` + `core/zones.js` with `proto/scout`, `proto/base`, and tinted `world/loose.json` (optional `world/crystal.json` can drop in anytime).

## Navigation
- [roadmap.md](./roadmap.md) — Three-horizon roadmap (**Now**, **Near-Term**, **Long-Term**) and the 6-step Sandbox Ladder.
- [architecture.md](./architecture.md) — Pure `core/` module contracts, GPU buffer layouts, and storage namespaces.
- [ux.md](./ux.md) — Sparse-first UI philosophy, control schemes, tactile gizmos, and War Board scale ladder.
- **Architecture Decisions (`decisions/`):**
  - [0001 — Core Rendering, Tinting & Asset Layout](./decisions/0001-core-and-rendering.md)
  - [0002 — Autonomy, Priorities & Brain Queue](./decisions/0002-autonomy-and-scheduler.md)
- **Archive (`archive/`):**
  - [demo-v021.md](./archive/demo-v021.md) — Completed `v0.2.1` demo Phase 1–6 checklists.
- **Lore & Brainstorms (`../ideas/`):**
  - [factions.md](../ideas/factions.md) — `phage` (Terrophage), `rig` (The Rigs / The Firm), `mono` (Monolith — "The Endless Form"), and `proto` (The Prototypes).
  - [polyp-v2.md](../ideas/polyp-v2.md) — Mutation modeler notes & future 4-step Relative Placement Wizard.
  - [balance-sims.md](../ideas/balance-sims.md) — Headless Node matchup & propagation balance simulations.

## Verification Quick Check
```bash
for t in tests/*.test.mjs; do node "$t" || exit 1; done
node scripts/build-sandbox-index.js   # after adding/editing sandbox/scenarios/
./scripts/dev.sh                      # local no-cache static server + menu
```
