# hiver Roadmap (Working Draft)

## Vision & Core Pillars
- **Genre Blend:** Zerg-inspired colony RTS + extraction loadout risk + RimWorld-style zone directives + incremental roguelite tech tree + Mindustry-style logistics.
- **Soft-Lock Floor:** Always able to spawn at least 1 basic Drone for free, so total wipes never dead-end a save.
- **Physicalized Logistics:**
  - Resources live inside the Hive that collected them (shared automatically across Hives connected by the same creep network).
  - Field Hives can uproot and move slowly (cannot revert to a Drone once holding crystals) and extract with whatever they carry.
  - Overlord haulers lack combat ability, cross any terrain, and ferry bulk resources between disconnected Hives.
- **Faction Salvage:** Conquered enemies leave faction-specific materials harvested by Drones for upgrades (long-term multi-faction potential: Zerg-like, Human-like, Robot-like).
- **Faction-Specific Building Transport:**
  - *Zerg-like:* Living buildings uproot and crawl slowly (cannot revert to a Drone once holding crystals).
  - *Human-like:* Dedicated transport vehicles load and haul structures instead of flying buildings directly.
  - *Robot/Protoss-like (TBD):* Drones digitize buildings to carry their contents, or factories transform into mobile robot forms.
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
*(empty)*
