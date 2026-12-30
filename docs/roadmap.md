# Roadmap (Three Horizons)

Consistent view across immediate work, the modular sandbox ladder, and long-term vision.
See [ideas/factions.md](../ideas/factions.md) for faction identity and lore.

---

## 1. Now (Next Session)
Mount the **`proto/logistics`** sandbox (pure core modules are already implemented and Node-tested):
- [x] Pure **`core/brain-queue.js`** + `tests/brain-queue.test.mjs` (2-lane rollover, next-frame overage carry-over, `bgFloor`, jittered retry: `0.15-0.4s` high / `1.0-2.0s` background).
- [x] Pure **`core/zones.js`** + `tests/zones.test.mjs` (autonomous vs. draft, gather/haul/combat marks, persisted per-unit-type `['combat', 'haul', 'gather']` cards + `priorityEpoch`, partial-cargo rule, `stored` + `incomingReserved` furthest-first redirects).
- [ ] Mount **`sandbox/scenarios/proto/logistics.json`** using `assets/proto/scout.json`, `assets/proto/base.json`, and tinted `assets/world/loose.json` (blue = crystal, orange-brown = meat) + minimal `Tab` priority drawer (`Apply Now` button).

---

## 2. Near-Term — Sandbox Scenario Ladder
Every feature begins in an isolated sandbox driving reusable `core/` modules directly into the full game.
Asset layout: `assets/<faction>/<unit>.json` for faction assets; `assets/world/<item>.json` for neutral props/resources.

| # | Sandbox | Status | Models Needed | Reusable Systems Proved |
| :--- | :--- | :--- | :--- | :--- |
| **1** | `test/steering` (`proto/steering`) | **Done** | `proto/scout.json`, `proto/base.json` | Snug hex grid, clearance BFS, soft separation, `core/input-router.js`, `core/control-groups.js` (`Ctrl+1-9`, `1-9`, 2× center). |
| **2** | `proto/logistics` | **Next** | `world/loose.json` *(on disk)*, `world/crystal.json` *(optional)* | Per-instance `tint`, `core/brain-queue.js`, `core/zones.js`, partial friendly offload, capacity-aware drop-off & redirects. |
| **3** | `proto/combat-decay` | Queued | `proto/fighter`, `proto/mob` *(or tinted `proto`)* | Enemy team tinting, HP-threshold flash, combat-mark cargo eject vs. self-defense, carcass loot, periodic **corpse-decay timer**, `freeDebt`. |
| **4** | `proto/hub-loop` | Queued | *0 new models* | True mid-mission session persistence, partial evac buffer + capped return cutscene, 8-slot Loadout Manager (shortfall check), lean tip rework (adaptive cooldown). |
| **5** | `scale/war-board` | Queued | *0 new models* (+ far-zoom quad impostors) | `ally`-flagged non-extractable armies, **Generals** (`base > commander > platoon > group`), activity heat map, stacked loupes, Steam Deck perf pass (`4k-10k+`). |
| **6** | Faction Slices | Later | `phage/*`, `rig/*`, `mono/*` | See Section 3. *(Add lightweight Scale Ratios export to `tools/hangar/` here.)* |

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
