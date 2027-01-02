# hiver — Project Wiki

Zero-dependency WebGPU colony RTS / extraction prototype built with plain static ES modules (no bundler, no build step).

## Quick Handoff — Where We Left Off
- **Completed milestones (`M1`, `M2`, `M3`, `M4` on `proto` branch):**
  - **`M1` — Clean Engine Split:** Removed legacy Zerg demo files, generalized `core/` (100% game-agnostic), added `core/picking.js`, `core/viewport.js`, `game/data/proto.js`, and preserved `assets/world/mineral.json` + `assets/world/loose.json`.
  - **`M2` — Cached Flow Fields & Steering:** Upgraded `core/steering.js` to cached clearance-aware hex flow fields with LRU reuse, flat spatial-grid separation, and obstacle-version invalidation; stress-tested in `test/steering`.
  - **`M3` — Proto Logistics & Autonomy:** Added pure headless `game/logistics.js` (flow-field routing, `core/brain-queue.js`, `core/zones.js`, reservations/furthest-first redirects, respawn groups, base building), thin `sandbox/scenes/proto-logistics.js` (`proto/logistics` with custom box-drag mark painting, `Tab` priority drawer persisted in `localStorage` with `Apply Now`, build-site preview & progress arc), and `tests/logistics.test.mjs`.
  - **`M4` — Combat, Decay, Patrols & Encampments:** Added `core/hex.js` (`hexLine`), `core/piles.js` (budgeted corpse decay + spatial pile merging), Named Waypoints & Patrol Routes in `core/zones.js`, pure headless `game/combat-sim.js`, horizontal `proto/combat-decay` scenario + thin `sandbox/scenes/proto-combat-decay.js` (ranged LOS combat, tracers, HP rings, deer herds, Red Encampments + Supply Caches on `'red'` brain lane, `Tab` Priorities + Patrols drawer, base training), and `tests/combat-decay.test.mjs` / `tests/patrol.test.mjs` / `tests/piles.test.mjs`.
- **Assets on disk:**
  - `assets/proto/scout.json`, `assets/proto/combatant.json`, `assets/proto/base.json`.
  - `assets/world/deer.json`, `assets/world/loose.json`, `assets/world/mineral.json`.
- **Immediate next slice (`M5` — brainstorm gate):** **`M5: proto/procgen` & `proto/hub-loop`** (noise-based `0–4` terrain elevation, cliff flow fields, high-ground LOS, Hub `freeDebt` floor, multi-map expeditions).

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
