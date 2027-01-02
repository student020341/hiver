# Roadmap (Three Horizons)

Consistent view across immediate work, the modular sandbox ladder, and long-term vision.
See [ideas/factions.md](../ideas/factions.md) for faction identity and lore.

---

## 1. Now (M5 — Procgen, Elevation & Multi-Map Hub)
**M1, M2, M3, and M4 are complete** on the `proto` branch:
- **M1:** Clean engine split, de-Zergified `core/`, `core/picking.js`, `core/viewport.js`, `game/data/proto.js`.
- **M2:** Cached clearance-aware hex flow fields & flat spatial-grid steering in `core/steering.js` + `test/steering`.
- **M3:** Pure headless `game/logistics.js`, thin `proto/logistics` sandbox (marks, `Tab` priority drawer, redirects, respawn loops, base building), and `tests/logistics.test.mjs`.
- **M4:** Pure `core/hex.js` (`hexLine`), `core/piles.js` (budgeted decay + pile merging), Named Waypoints & Patrol Routes in `core/zones.js`, pure headless `game/combat-sim.js`, horizontal `proto/combat-decay` sandbox (ranged `combatant` + LOS cover, passive/skittish `deer` herds, Red Encampments + Supply Caches on `'red'` brain lane, `Tab` Priorities + Patrols drawer, base training `50C`/`75C`), and `tests/combat-decay.test.mjs`, `tests/patrol.test.mjs`, `tests/piles.test.mjs`.

**M5 (`proto/procgen`, `proto/hub-loop`)** is queued next (brainstorm gate): noise-based `0–4` terrain elevation, cliff flow fields, high-ground LOS, Hub `freeDebt` floor, and multi-map active expeditions.

---

## 2. Near-Term — Milestone Ladder (M1–M7) & 3-Tier Scale
Every feature begins in an isolated sandbox composing `core/viewport.js` + `core/` + `game/`.
Asset layout: `assets/<faction>/<unit>.json` for faction assets; `assets/world/<item>.json` for neutral props/resources.

| # | Milestone | Sandbox / Focus | Status | Reusable Systems & Brainstorm Gate |
| :--- | :--- | :--- | :--- | :--- |
| **M1** | Clean Engine Split | `core/*`, `game/data/proto.js`, `test/steering` | **Done** | De-Zergified `core/`, `core/picking.js`, `core/viewport.js`, single-pass `packAllInstances`, `assets/world/mineral.json`. |
| **M2** | Flow Fields & Steering | `test/steering` (`proto/steering`) | **Done** | Cached clearance-aware flow fields with configurable fair per-faction frame-spread builds (`maxCellsPerFrame`, default `600` in `createSteeringStore`, live budget selector & `Scatter 40 Goals` burst test), mass-weighted separation (`steer.masses`), crowd stress test. |
| **M3** | Proto Logistics | `proto/logistics` | **Done** | Headless `game/logistics.js` + `core/brain-queue.js` + `core/zones.js`, tinted `world/loose.json` + `world/mineral.json`, `Tab` priority drawer (`Apply Now`), custom box-drag mark painting, respawn groups, base building. |
| **M4** | Combat, Decay & Patrols | `proto/combat-decay` | **Done** | Ranged `combatant` + LOS (`hexLine`), neutral passive/skittish `deer`, Red Encampments + Supply Caches (`'red'` brain lane), Named Waypoints & Patrol Routes, `core/piles.js` (budgeted decay + pile merging), Base training (`50C`/`75C`), `Tab` Priorities + Patrols drawer. |
| **M5** | Procgen, Elevation & Multi-Map Hub | `proto/procgen`, `proto/hub-loop` | Queued *(brainstorm gate)* | Noise-based `0–4` terrain elevation (`0`=water/lava, `1`=floor, `2–4`=plateaus) + cliff flow fields + high-ground LOS (playtest height scale before faction traversal); Hub `freeDebt` floor (`1` free scout); multi-map active expeditions (`mapId` incrementing int: `0`=Hub, `1..N`=maps; **Extract/Evac** goes straight to Hub via Evac tile, **Retreat/Fallback** steps back via lowest connected `targetMapId < currentMapId`; 1 natural edge Next-Map tile with 3 persistent rolls + high-cost border-tile reroll action; switch freely between active maps). |
| **M6** | 3-Tier Scale & War Board | `scale/war-board` | Queued *(brainstorm gate)* | Time-sliced multi-frame flow-field builds, user-configurable active cap + reserve/herd spawner pools, multi-map abstract turns, **Generals** (`base > commander > platoon > group`), quad impostors, heat map, Steam Deck perf pass. |
| **M7** | Faction Slices | `phage/*`, `rig/*`, `mono/*` | Later *(brainstorm gate)* | Asymmetric faction mechanics + traversal (Rigs lifts/ramps/bridges, Phage creep-ramps/ferries, Monolith 1-mass/elevation fluid bridges, no flyers) + Scale Ratios export in `tools/hangar/`. |

---

## 3. Long-Term — Factions, Content & Expansion

### Asymmetric Faction Vertical Slices
- **`phage` (Terrophage — `phage/creep-bloom`):**
  - 2D SDF metaball living terrain overlay (`creep_radius` per building; rename "creep" TBD).
  - Unified terrain storage exploring collective fungal mind rules when severed (proportional split vs. decay vs. feral NPC vs. scout scatter).
  - Battlefield corpse absorption on living terrain + **Growth** edge-flowers to bridge bases + dynamic meld vulnerability delay.
- **`rig` (The Rigs — `rig/industry-hauler`):**
  - Permanent sites, escalating Factorio-style mining ops, fortifications, and **metals** salvage.
  - Logistics buildings & transport vehicles move structures (late-game cluster copy/pack/lift blueprints).
  - Deadpan worker-vs-executive humor answering to **The Firm**.
  - *Tooling companion:* interactive 4-step Relative Placement Wizard in `tools/polyp-v2/`.
- **`mono` (Monolith — "The Endless Form" — `mono/mass-pools`):**
  - Chrome/liquid-metal nanobot **forms** with min viable concentration and max noise ceiling.
  - Zero permanent base or factories — mind-level upgrades unlock instant morphs anywhere; nomadic satellite banks safeguard mass.
  - Lightweight chrome/metalness material pass in `core/shader.js`.

### Core Pillars & Future Systems
- **Genre Blend:** Colony RTS + extraction loadout risk + zone/mark directives + roguelite tech tree + industrial logistics.
- **Soft-Lock Floor:** Always able to spawn at least 1 free basic worker (unpaid debt tracked via `freeDebt`).
- **Loadout Manager:** 8 slots (6 named presets + `Last Deployed` + `Last Returned`) with shortfall screen.
- **Corpse Salvage & Decay:** Periodic global corpse timer (skip grace tick(s), then step down `5-10%` to `~10%` floor); harvest cargo first, then build cost.
- **Loot Drops & Relay Zones:** Ground loot piles from destroyed bases/haulers; future midpoint relay zones between distant bases.
- **Connected-Terrain Build Orders & Rearrangeable Hub:** Global recipe access on connected networks; sequential spawn point; rearrangeable hub structures.
- **Master Color Atlas (Optional Build Script):** Deduplicate `assets/<faction>/*.json` palettes into a shared master palette.
- **Biome & Mission Ladder:** Authored onboarding + procedural expeditions (plains → tundra → volcanic → faction strongholds).
- **Headless Balance Sims:** Fast-forward Node matchups & propagation runs on pure `core/` ([ideas/balance-sims.md](../ideas/balance-sims.md)).
- **Deferred Tooling:** `tools/polyp-v2/` Monolith shader; procedural sound board; VFX/particle previewer; `tools/hangar/` Scale Ratios exporter; WebGL2 fallback evaluation.
- **Hardware Target:** Steady performance ballpark on **Steam Deck** (4c/8t Zen 2, 8 RDNA2 CUs, 1280×800 — perf target only).
