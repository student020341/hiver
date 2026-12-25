# hiver Roadmap (Working Draft)

## Vision & Core Pillars
- **Genre Blend:** Zerg-inspired colony RTS + extraction loadout risk + RimWorld-style zone directives + incremental roguelite tech tree + Mindustry-style logistics.
- **Soft-Lock Floor:** Always able to spawn at least 1 basic Drone for free, so total wipes never dead-end a save.
- **Physicalized Logistics:**
  - Resources live inside the Hive that collected them (shared automatically across Hives connected by the same creep network).
  - Field Hives can uproot and move slowly (cannot revert to a Drone once holding crystals) and extract with whatever they carry.
  - Overlord haulers lack combat ability, cross any terrain, and ferry bulk resources between disconnected Hives.
- **Faction Salvage:** Conquered enemies leave faction-specific materials harvested by Drones for upgrades (long-term multi-faction potential: Zerg-like, Human-like, Robot-like).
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
  - Basic extraction trigger (units + moving Field Hives depart and bank resources).

### Phase 4 — Hub Scene & Incremental Tech Tree
- Persistent Hive Hub scene where unlocking major tech-tree milestones physically sprouts creep tendrils and organic structures.
- Loadout builder (turn banked resources into a starting squad within Supply Cap; threat scales with deployed army).

### Phase 5 — Tutorial Scenario & Procedural Expeditions
- Small, safe authored tutorial map (crystals to harvest, first Field Hive, extraction loop).
- Procedural expedition selector (peaceful small yield vs. larger high-risk maps).
- Biome ladder: grassy plains (patchy brown/green hub & easy drops) -> icy tundra -> volcanic/lava -> late-game faction strongholds (metal plating, combat-salvage economy).
- First combat encounter (humanoid enemy faction + faction-specific salvage drop).

### Phase 6 — Polish & Expansion
- Additional units, Overlord terrain-ignoring hauling & Drone ferrying across lava/water gaps (plus late tech unlocks: Heavy-Lift Overlords carrying whole Field Hives, living creep bridges, or bio-evac spore pods), VFX shader family (fire, acid spit, muzzle flares, sparks), procedural sound board.
- Evaluate WebGL2 fallback only if lean enough to justify maintaining.
- Keybind / usability polish pass.

## Break-Room Whiteboard
*(empty)*
