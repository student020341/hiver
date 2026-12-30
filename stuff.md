# hiver Roadmap (Working Draft)

> Broad lore, unrefined brainstorms, and faction identity notes now live under [`ideas/`](./ideas/):
> - [ideas/factions.md](./ideas/factions.md) — Terrophage, Humans, and Monolith ("One and Many")
> - [ideas/polyp-v2.md](./ideas/polyp-v2.md) — Simplified mutation-driven editor redesign
> - [ideas/balance-sims.md](./ideas/balance-sims.md) — Headless combat & propagation balance simulations

## Current Priority Order (Post-Demo `v0.2.1`)
1. **Polyp v2 — Simplified Mutation Modeler (`tools/polyp-v2/`):** Unified Transform (`G`/`R`/`S` over `Model` / `Part` / `Vertex` / `Brush` / `Face` context), expanded primitives, mutations, `V` vertex snap, `Transform (T)` drawer, and one-button radial menu. *(Complete for now!)*
2. **`proto` Core Sandbox Ladder** (see below) — finish shared controls, ECS tuning, logistics, combat/decay, session persistence, and scale before rolling out faction asymmetry.
3. **Asymmetric Faction Rollout & Bigger Encounters:** **Terrophage (`phage`)**, **The Rigs (`rig`, answering to The Firm)**, and **Monolith (`mono`, "The Endless Form")** — see [ideas/factions.md](./ideas/factions.md). *(Add lightweight Scale Ratios export to `hangar` when faction units start.)*
4. **Headless Balance Sims:** Fast-forward Node simulations on pure `core/` comparing faction matchups, upgrades, and propagation speeds.

## Sandbox Scenario Ladder (Active Mini Roadmap)
Asset layout: `assets/<faction>/<unit>.json` for faction assets; `assets/world/<item>.json` for neutral shared props/drops.

| # | Sandbox | Status | Models Needed | Shared Systems Proved |
| :--- | :--- | :--- | :--- | :--- |
| **1** | `test/steering` (`proto/steering`) | **Done** | `proto/scout.json`, `proto/base.json` | Snug hex grid, clearance BFS, soft separation, `core/input-router.js` mode gatekeeper, `core/control-groups.js` (`Ctrl+1-9`, `1-9`, 2x center). |
| **2** | `proto/logistics` | **Next** | `world/loose.json` *(exists)*, `world/crystal.json` *(optional — can start w/ tinted `loose.json`)* | Per-instance `tint` modulation, `core/brain-queue.js` (2-lane + rollover + jitter), `core/zones.js` (autonomous vs. draft, gather/haul marks, persisted per-unit-type `['combat','haul','gather']` cards + `Apply Now`, `stored` + `incomingReserved` redirects). |
| **3** | `proto/combat-decay` | Queued | `proto/fighter`, `proto/mob` *(or tinted `proto`)* | Enemy team tinting, HP threshold flash, combat-zone cargo eject vs. self-defense, carcass loot, periodic **corpse-decay timer** (deferred here rather than standalone sandbox), `freeDebt`. |
| **4** | `proto/hub-loop` | Queued | *0 new models* | True mid-mission session persistence, partial evac buffer + capped return cutscene, 8-slot Loadout Manager, lean tip rework. |
| **5** | `scale/war-board` | Queued | *0 new models* (+ far-zoom quad dots) | `ally`-flagged non-extractable armies, **Generals** (`base > commander > platoon > group`), overhead activity heat map, stacked loupe, Steam Deck perf pass. |
| **6** | Faction Slices | Later | `phage/*`, `rig/*`, `mono/*` | `phage/creep-bloom` (SDF living terrain, Growth, collective-mind split rules), `rig/industry-hauler` (vehicles moving buildings, fortifications, metals), `mono/mass-pools` (nomadic density bounds, mind-only upgrades, chrome shader). |

*Deferred notes:* `core/corpse-decay.js` waits for step 3 (`proto/combat-decay`). `zones.js` relay zones wait for a post-v1 logistics slice. `polyp-v2` interactive 4-step Relative Placement Wizard waits for `rig` vehicles.

## Vision & Core Pillars
- **Genre Blend:** Colony RTS (distinct original factions: **Terrophage**, **Humans**, **Monolith**) + extraction loadout risk + RimWorld-style zone directives + incremental roguelite tech tree + Mindustry-style logistics.
- **Soft-Lock Floor:** Always able to spawn at least 1 basic Drone for free, so total wipes never dead-end a save.
- **Physicalized Logistics:**
  - Resources live inside the Hive that collected them (shared automatically across Hives connected by the same creep network).
  - Field Hives can uproot and move slowly (cannot revert to a Drone once holding crystals) and extract with whatever they carry.
  - Overlord haulers lack combat ability, cross any terrain, and ferry bulk resources between disconnected Hives.
- **Faction Salvage:** Conquered enemies leave faction-specific materials harvested for upgrades — **Terrophage** (meat), **Humans** (wider variety of metals), **Monolith** (converts materials into **smart mass**). See [ideas/factions.md](./ideas/factions.md).
- **Faction-Specific Building Transport:**
  - *Terrophage:* Living buildings uproot and crawl slowly (cannot revert to a Drone once holding crystals).
  - *Humans:* Dedicated transport vehicles load and haul structures instead of flying buildings directly.
  - *Monolith:* Liquid metal mass splits/recombines across bodies; Hub acts as smart mass / data warehouse.
- **Selection & Orders Design Note:** Start with direct unit/Field Hive selection (mobile units beat buildings on normal drag-select; explicit modifier/button grabs moving Hives for extraction). Revisit RimWorld-style non-selectable buildings driven purely by global bills/zones for future stationary structures.
- **Future Logistics Ideas (TBD):**
  - *Hive-to-Hive mineral ferrying / eject:* Allow Drones to pull minerals out of one Hive (or pick up ejected piles) to carry to another when Overlords aren't available.
  - *Biomass re-absorption:* Units re-absorb into a Field Hive so the player can extract (or gamble transporting via Overlord) everything as one living unit.
  - *Auto-bank arrival & saved loadouts:* Returning units march onto the Hub pad (capped visual count) and dissolve into the creep, auto-banking minerals, meat, and paid unit values so loaded Hives can never be accidentally re-deployed into lava. Planned Loadout Manager: **8 slots** (6 named presets + `Last Deployed` + `Last Returned`), with shortfall screen when players can't afford the full preset.
  - *Budgeted per-faction brain / request queue:* At massive scale (`10k–100k+`), units enqueue decisions/requests into per-faction queues capped around `~400` evaluations/frame and `~4,000` queued (with backoff retry), preventing one huge player swarm from starving AI factions' planning budgets.
  - *Follower / legion orders (future):* Optional follow-leader formation behavior (distinct from right-click cargo offload).
  - *Absorbable buildings (future):* Extend unit absorption (`Drone`/`Linger`) to buildings once recovery/partial-refund design is locked.
  - *Late-game Reinforcement Transports:* Faction super-transports hold arbitrary reserve manifests (`{ kind: count }`) and stream units onto the field up to a player-configurable active cap (`4k–10k`), enabling "100k vs 100k" battles at steady FPS.
  - *Balance watch:* Track unpaid freebies via a single `freeDebt` integer (pays down before any absorption refund). Revisit RimWorld-style blueprint Hive construction (`1+` Hives = cost hauled by Drones, 1 Drone final ingredient).
- **Contextual Feature Flags (`map.features`):** Gate both UI and hotkeys per scenario/tutorial/tech unlock (e.g., `workZones`, `morphHive`, `combat`).
- **HUD & Resource Readout Direction:** Vertical resource stack with `tabular-nums` (prevents horizontal jitter) and `k/m/b` abbreviations past 4–5 digits (`50k`, `100m`, `120b`); keep **Available** as default counter, promote hover tooltips (**Available | Invested | Total**) into an expandable on-screen UI panel, and reflect total return on Extract.
- **Loot Drops & Dynamic Haul Zones (TBD):** Destroyed Hives/haulers drop stored cargo as ground loot piles (potentially contested by other/neutral factions); player drags a haul directive over loot — either tagging items directly or creating a temporary haul zone that auto-clears once emptied.
- **Corpse Salvage & Decay (TBD):** Defeated units (friendly, enemy, & neutral Deer kills) become harvestable carcass nodes — carried inventory extracts first, then unit build cost (highest cost/rarity first). A **global periodic corpse timer** ticks every few minutes: skips a grace tick or two for fresh kills, then steps every corpse down by `5–10%` down to a `~10%` floor (cheap and predictable at scale). The shrinking ground ring displays both harvest progress and decay remaining. Death poses bake per-species as separate static meshes (sideways flop + squash for Deer/humans, vertical squash for Zerg) behind an impact white flash.
- **Connected-Creep Build Orders & Rearrangeable Hub (TBD):**
  - Structures connected on the same creep network unlock their unit recipes globally for that network (RimWorld-style unit build menu rather than clicking each building).
  - Player picks a **creep spawn point** where queued units emerge sequentially (pushing older units gently outward); calls for slightly larger creep footprints around Hives/structures.
  - Allow rearranging placed Hub upgrade buildings so players never regret early layouts.
- **Master Color Atlas (TBD):** Optional build script (or startup pass) that merges/deduplicates `assets/*.json` palettes into one shared master palette and remaps triangle `colorIdx` refs — enables clean faction-wide palette swaps.
- **Steering & Pathing Foundation (`core/steering.js`):** Clearance-aware hex BFS + spatial-hash mass-weighted soft separation (heavy units part lighter crowds cheaply) + progress-timeout settling (keeps units drafted) + optional player path-preview gizmo & `Shift+RMB` waypoint queuing. Rooted Hives cast a creep-margin ring and stay excluded from normal drags; uprooted Hives gain `MOBILE` and drag-select alongside Drones.
- **Mission Formats:** Both authored scenarios (tutorial/onboarding) and procedural risk-reward expeditions.
- **Controls:** High-level zone/tag directives (any compatible unit fulfills harvest/haul/build orders) plus optional direct unit control.
- **Performance & Tech:** Zero-dependency WebGPU instanced rendering, flat typed-array simulation, low-poly procedural vertex motion. Performance ballpark: **Steam Deck** (4c/8t Zen 2, 8 RDNA2 CUs, 1280x800 — hardware target only, not a controller requirement).

## Build Roadmap

### Phase 1 — Tooling (`tools/polyp/`) [Current]
- [x] WebGPU flat-shaded instanced modeler (`polyp`) with `no-cache` dev script (`scripts/polyp.sh`).
- [x] Slice 1: Drone preset, JSON schema (RGBA + emissive), vertex editing w/ X-mirror, face paint, lighting modes, multi-tab lock.
- [x] Slice 2: Primitives (`Diamond`, `Box`, `Spire`, `Blob`), `+ Vert`/`Dup`/`Del`, `Stitch` face fill, `Flip`/`Del` face, Undo/Redo.
- [x] Slice 3: Named rigid parts, parent hierarchy (4 hops), pivots, generic motion operators (`none`, `sway`, `pulse`, `swing`, `turret`, `recoil`), 3-axis rotate/scale, resizable grid.
- [x] Polish Passes A–C + Precision Pass: Floating windows (`W > ?`, `W > X`), hover/pin rail (`Tab`), Actions Palette (`Space`), `Pick (Q)`, `Snap (V)`, gizmo toggle, `Persp`/`Ortho`, Reference model, `W x H x D`, `Ground`/`Center`, `Dup`, `Align`, `Poke`, `Split Edge`, hover previews, `PrecisionPopover`, IndexedDB Library (`W > L`), Settings & Keybinds (`Ctrl+,`) w/ conflict & prefix-shadow checks, safe delete confirm.
- [ ] **Deferred `polyp` nice-to-haves (on-demand):** Per-part sway/motion direction (`Dir` angle w/ precomputed `cos`/`sin` in `Part`); shader families (organic, mechanical, VFX/particles); 2nd aim channel (`turretAngle2`); Quick Jump (`Ctrl+K`); binary packing; keybind polish.
- [ ] **Author Minimum Asset Cast in `polyp`:**
  1. Drone (1:1 hand-authored parity with the original diamond reference)
  2. Hive / Hatchery (cluster of undulating spires + base)
  3. Mineral Crystal (sharp blue cluster)
  - *Next wave:* Zergling, Overlord hauler, rock, tree, human infantry, tank, VFX particles.

### Phase 2 — Core Engine & Data Foundations
- Design and build a lean, custom **ECS** tailored to flat typed arrays (GC-free swarm updates, clean WebGPU upload).
- Extract reusable modules from `tools/polyp/` where useful (`actions.js`, `keyrouter.js`, `windows.js`, `palette.js`, `db.js`, `model.js`, `math.js`, `shader.js`).
- Define **map / mission JSON schema** (shared by authored scenarios and procedural generator), considering a **hex grid** for terrain, creep connectivity, building placement, and macro pathfinding paired with continuous float positions for unit flocking.
- Identify any extra dev tooling needed (map/scenario editor, primitive procedural sound board, VFX/particle previewer).

### Phase 3 — Sandbox Prototype Level
- Build an isolated sandbox scene to iterate on mechanics before locking module boundaries:
  - Hex floor + camera pan/zoom + spawn/render `polyp` JSON assets via WebGPU instancing.
  - Core loop: Drone scouting, crystal harvesting, morphing into Field Hive, creep-linked local storage, spawning additional Drones, RimWorld-style harvest/haul zones.
  - Pathfinding & swarm steering module (spatial hash / flow fields).
  - Creep visual R&D: cheap WebGPU **2D SDF metaball ground overlay** (organic merging shows linked hive storage; updates dynamically and recedes when a crawling Hive leaves a tile or breaks a link).
  - *Creep meld balance:* Offloading/absorbing on creep (rather than directly into a Hive/Overlord) uses a dynamic vulnerability delay — slower cargo unload first, then faster unit meld — preventing `absorb → respawn` macro cheese while creating an interesting guard-the-haulers risk/reward option.
  - Basic extraction trigger (units + moving Field Hives depart and bank resources).

### Phase 4 — Hub Scene & Incremental Tech Tree
- Persistent Hive Hub scene where unlocking major tech-tree milestones physically sprouts creep tendrils and organic structures.
- Loadout builder (turn banked resources into a starting squad within Supply Cap; threat scales with deployed army).
- Movement-speed upgrades advance `world.phase[id]` slightly faster (`phase += speedBoost * dt`) while moving so crawl/leg animations naturally speed up without phase jumps or extra GPU fields.

### Phase 5 — Tutorial Scenario & Procedural Expeditions
- Small, safe authored tutorial map (crystals to harvest, first Field Hive, extraction loop).
- Procedural expedition selector (peaceful small yield vs. larger high-risk maps).
- Biome ladder: grassy plains (patchy brown/green hub & easy drops) -> icy tundra -> volcanic/lava -> late-game faction strongholds (metal plating, combat-salvage economy).
- First combat encounter / **Combat Intro tutorial** (zero-crystal map, neutral mobs → build squad at Hub → hunt → harvest meat/salvage → extract; waits on Zergling + neutral mob models from `polyp`).

### Phase 6 — Polish & Expansion
- Additional units, Overlord terrain-ignoring hauling & Drone ferrying across lava/water gaps (plus late tech unlocks: Heavy-Lift Overlords carrying whole Field Hives, living creep bridges, or bio-evac spore pods), VFX shader family (fire, acid spit, muzzle flares, sparks), procedural sound board.
- Evaluate WebGL2 fallback only if lean enough to justify maintaining.
- Keybind / usability polish pass.

## Break-Room Whiteboard

### 2026-12-27 — Ergonomics, Sparse-First UI & Wild Gizmos
- **Core UX Philosophy — Sparse-First / Clear Glass:**
  - Permanent screen starts basically empty (no tooltip walls, no dashboard clutter unless explicitly summoned).
  - Leader sequences and composable keybinds summon minimal, context-relevant UI clusters; advanced users can bind multi-panel HUD schemas to single presses if they prefer dense layouts.
  - Visual cues live near the cursor/world instead of forcing eyes to corners; deeper details open on demand via summoned panels or pause/reference sheets.
- **Playtest Insight (3 friends on demo):**
  - Core controls clicked once nudged; friction was **discovering what just unlocked** (Lingers & Hunting Ground).
  - Goal: next demo needs zero verbal explanation — clear screen by default, then **one-time spotlight cues** introduce new verbs and archive them so the canvas returns to calm.
- **Diegetic, Faction-Specific Feature Unlocks:**
  - On completing a tutorial/upgrade, the new UI item announces itself physically inside the UI:
    - *Zerg:* creeping vein/root grows across screen, opens target menu, blooms the button like a flower.
    - *Terran:* tiny SCV rolls in, bolts the new icon into place, leaves a short note with info + keybind.
    - *Protoss:* digital spark streak warps straight into the UI slot.
  - Each unlock offers a quick context card (*"what it is, where it lives, keybind"*) and saves to a **tagged Tip Log / Codex** for later lookup.
  - *Open call:* start with a **faction-neutral base unlock** (reusable stand-in for future factions) or dive straight into goofy Zerg flavor first? Decide after checking how far apart the animations really are.
- **Custom "Temporary Perspective" Gizmos (Sandbox Toybox):**
  - Explore grounded → playful → gloriously weird tactile interfaces in a dedicated gizmo sandbox (inspired by CoD killstreak perspectives / tactile physical tools):
    - *Game — Living Radial Compass:* cursor-anchored verb flick; dims non-matching targets while aiming.
    - *Game — Inspector Loupe:* anti-tooltip magnifying ring revealing live unit stats on its bezel only while active.
    - *Game — Patch-Cable Tethering:* drag a glowing thread from unit/squad to valid target sockets (Hive, crystal, buddy).
    - *Polyp — Floor `+Z` Nose Arrow:* prevent future backwards creatures at a glance.
    - *Polyp — Ship's Helm / Rotation Dial:* tactile spinning wheel with snap detents (`15°`, `45°`, `90°`, `180°`) and axis levers.
    - *Polyp — Clay Cage / Tuning-Fork Motion Preview:* pullable corner cage + visual beat indicator for idle freq/phase.
- **War Board & Multi-Scale Command (Long-Term):**
  - One-key tactical overhead view stepping up the scale ladder: individual units → platoons & **Generals** (rule-based thresholds: HP peel, reinforce call-in, unit cap, retreat floor + fallback zone) → floored-average **activity heat map** across massive hex grids.
  - **Stacked Faction Loupes:** magnifying lenses laid over heat-map hotspots to inspect deeper layers simultaneously without losing macro context.
  - Late scenarios introduce scale safely using **ally-flagged (non-extractable) armies** so Hub economy stays untouched.
  - *Reference to pull later:* sibling neural-network visualizer project (ideas + rendering optimizations for heat-map display).
- **Immediate Next-Session Starting Point:**
  1. Quick continuation of high-level planning if anything else bubbles up.
  2. Exit Break Mode → build a **presentation / unlock sandbox** starting from a totally blank UI (just a Hive on screen as reference) to test clear-first onboarding and first unlock cues before touching the main demo or Polyp overhaul.
- **UI System Ideas Parked After `test/ui-unlocks` (Decide once more panels exist):**
  - *4-Edge Nub & Master Tray:* Bottom / Top / Left / Right anchor + `Hide nub (Tab only)` toggle; click & `Tab` share identical toggle behavior; steady outline + fading wave pulse highlight.
  - *Saved UI Layout Presets (`Tab › U › <key>`):* User-defined arrangements of open panels/HUD complexity summoned via radial or hotkey grid (default presets taught in later missions). High-signal winner for keeping sparse-first while supporting power-user dashboards.
  - *Window Chaining:* Drag a small chain handle between two floating windows so moving any window drags its linked cluster together with preserved relative offsets.
  - *Directional Sprouting UI Tree (experimental):* Panels grow outward from the nub edge toward screen center indefinitely as a scrollable ribbon (`Q`/`E` or drag to step along). Revisit only once we have enough simultaneous panels to judge whether it's cleaner than free-floating clusters.
  - *Context Focus Stack:* Formalize topmost-surface ownership of single-letter keys (e.g., `W` = pan in World context, `W` = Wiki in Tray context) once overlapping surfaces grow.
  - *Single Input Gatekeeper (`core/input-router.js`):* Route all keyboard/pointer events through one mode-aware dispatcher (`world`, `tray`, `wiki`, future `war-board`) instead of letting separate listeners check `isInputBlocked()` or call `stopImmediatePropagation()`.
  - *Adaptive Tip Cooldown:* Start with a `1000ms` grace pause between consecutive tutorial cues (prevents accidental double-click skips); allow shortening to `~500ms` or per-entry `cooldownMs` for mid-game tips.
