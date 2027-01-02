# Architecture & Core Contracts

Zero dependencies, static native ES modules, no build step. Simulation and math modules under `core/` stay strictly DOM/GPU-free so Node tests import them directly.

## Module Map (`core/`)

| Module | Pure? | Responsibility |
| :--- | :--- | :--- |
| `ecs.js` | Yes | Struct-of-arrays ECS with auto-doubling pools (`team`, generic `EntityFlag`/`EntityState`, `ENTITY_KIND_NONE`), SparseSet attachments, `destroyEntity`, `packInstancesByKind`, and single-pass `packAllInstances(world, buffersByKind, tintSet)`. Re-exports `INSTANCE_FLOATS`. |
| `hex.js` | Yes | Axial hex math (`HEX_RADIUS = 1.0`), `ELEVATION_STEP_Y`, `WATER_SURFACE_Y`, `elevationToY`, `sampleTerrainY`, `hexToWorld`, `worldToHex`, `hexDistance`, `hexLine` (cube-rounded LOS cell traversal), `hexNeighbors`, `hexDisk`, `hexBfs`. Terrain uses snug hexes (`hexFill = 1.0`). |
| `map.js` | Yes | Generic map JSON validation and tile expansion (`validateMap`, `expandMapTiles`, `buildZoneLookup`). Validates kind strings against `/^[a-z0-9_-]+$/i`, optional `team`/`resource`/`stored`/`amount`, `elevation` (`0..4`), generic `economy` object, and expanded `ZONE_KINDS` (`staging`, `extract`, `harvest`, `haul`, `combat`, `spawn`, `loose`, `portal`). |
| `math.js` | Yes | Vectors, `mat4`, ray unprojection, `projectPoint`, `pickVertexScreen`, `pickTriangle`. |
| `model.js` | Yes | Normalized model schema (`+Z` forward, up to 4-hop part hierarchy), primitives/transforms (`getPartBounds`, `setPartSize`, `groundPart`, `centerPartAxis`, `deletePart`, `deleteVertices`, `deleteTriangle`), GPU geometry packers. |
| `camera.js` | Yes | RTS camera state, pan/orbit/zoom, `screenToGround`, view-projection matrices. |
| `picking.js` | Yes | Pure world-space radius picking (`pickEntityAtWorld`), elevated terrain ray picking (`pickElevatedGround`), and screen-space box selection (`selectEntitiesInScreenBox`) with mobile-over-building preference and custom filter callbacks. |
| `procgen.js` | Yes | Deterministic seeded PRNG (`createRng`), normalized 2D value fBm (`fbm2D`), and game-agnostic `generateProceduralMap` (`0..4` elevation, radius-2 start clearing, 1..3 perimeter `portal` zones, 1-hex walkable clearance around resource anchors, and guaranteed `|Δelev| <= 1` connectivity via `hexLine` ramp carving). |
| `steering.js` | Yes | Flat typed-array spatial grid (`createFlatSpatialGrid`), elevation & obstacle-indexed `createNavGrid` (`getElevation`, `canStep` enforcing `|Δelev| <= 1`), LRU-cached hex flow fields with configurable fair per-faction frame-spread builds (`createFlowFieldCache`, `requestField`, `stepBuildBudget`, `setBuildBudget`, `getBuildBudget`, `maxCellsPerFrame`), cliff/water crossing guards, mass-weighted soft separation, corner recovery, waypoint queues, and `assignGroupFlowGoal` shared routing. |
| `txlog.js` | Yes | Lightweight transaction log for debugging economy/harvest flows. |
| `unlocks.js` | Yes | Pure trigger/unlock/highlight/wiki progression engine (`exportState` / `importState`). |
| `input-router.js` | Yes | Mode stack gatekeeper (`world`, `menu`, `wiki`, future `war-board`); stops overlay key fallthrough to world controls. |
| `control-groups.js` | Yes | Slots `1-9` with dead-entity pruning, merge, centroid lookup, and double-tap tracker. |
| `brain-queue.js` | Yes | Per-faction 2-lane decision queue with next-frame overage carry-over, spare-capacity rollover, `bgFloor`, and lane-specific jittered retry (`0.15-0.4s` high / `1.0-2.0s` bg). |
| `zones.js` | Yes | Autonomous vs. draft state, gather/haul/combat marks, persisted per-unit-type priority cards (`priorityEpoch`), partial-cargo rule, `stored` + `incomingReserved` deposit reservations (furthest-first redirect), and Named Waypoints & Patrol Routes (`loop`/`ping-pong`, `unitCap`, leash, `advancePatrolCursor`, `shouldPatrolEngage`, pinned `assignUnitsToPatrol`). |
| `piles.js` | Yes | Budgeted round-robin spatial pile merging (dynamic loose drops & settled corpses, never static nodes) and corpse decay system (cargo-first harvesting, initial grace → proportional decay step → floor grace → auto-expiry spilling intact cargo). |
| `loadouts.js` | Yes | Pure 8-slot Loadout Manager (`6` named presets + `Last Deployed` + `Last Returned`), shortfall evaluation, `freeDebt` soft-lock floor (`1` free unit subsidy), and debt-first vault deposit repayment (`exportState` / `importState`). |
| `compact-sim.js` | Yes | Pure off-screen compact map simulation: O(kinds) cached `computeFactionCombatPower` (HP + DPS weighted by combat role), `computeCoverageRatio`, `1.0s` leave grace window, passive worker gathering, and coverage-driven abstract encounter attrition with `underAttack` alerting. |
| `shader.js` | WGSL | Shared `MODEL_WGSL`, `LINE_WGSL`, `MARKER_WGSL`; exports `INSTANCE_FLOATS = 12`. |
| `renderer.js` | GPU | WebGPU instanced world renderer (hex terrain, scaled model meshes, line/health-arc overlays). |
| `input.js` | DOM | Browser listener wrapper; supports `rightClickOnDown`, `onRawKey` (for modifiers like `Ctrl+1-9`), and `isWorldActive` (freezes camera axes while menus are open). |
| `viewport.js` | DOM/GPU | Reusable RTS viewport harness composing renderer, camera, input router, input controller, control groups, picking, and rAF loop with feature flags (`boxSelect`, `controlGroups`, `orbit`, `zoom`, `rightClickOnDown`) and custom box-drag overrides (`isCustomBoxDrag` / `onCustomBoxEnd`). |
| `db.js` | DOM | Minimal `IndexedDB` key-value wrapper (`StorageDB`). |

## Game Data Layer (`game/`)
Game-specific enums, stats, tints, and rules stay strictly outside `core/`:
- `game/data/proto.js` — `ProtoKind` (`SCOUT`, `BASE`, `CRYSTAL`, `LOOSE`, `COMBATANT`, `DEER`, `CORPSE`, `SUPPLY_CACHE`), `ResourceKind`, `RESOURCE_TINTS`, `TEAM_TINTS`, `PROTO_ARCHETYPES`, `getProtoArchetype`, `protoKindFromName`, `getProtoRadius`, `getProtoMass`.
- `game/data/procgen-presets.js` — `PROCGEN_SIZES`, `PROCGEN_DIFFICULTIES`, `GRASSY_PLAINS_BIOME`, `buildProtoProceduralMap`, and `rollExpeditionBranches` (depth-scaled difficulty ladder + Gen 1–2 anti-bad-RNG floor).
- `game/logistics.js` — Pure headless M3 logistics simulation backing `proto/logistics`.
- `game/combat-sim.js` — Pure headless M4/M5a simulation backing `proto/combat-decay`, `proto/procgen`, and `proto/hub-loop`: elevation-aware 3D height-ray LOS (`hexLine`) + downhill `+1/+2` tile range bonus, smooth `sampleTerrainY` vertical movement, dormant perimeter portal discovery (`<= 3` tiles), `despawnEntityCleanly`, 20% HP flash, neutral deer herding/flee/respawn, Red Encampments + Supply Caches on isolated `'red'` brain-queue lane, named & drafted patrols, base training (`50C`/`75C`), corpse decay, and budgeted pile merging.
- `game/expedition.js` — Pure headless M5b Hub & Multi-Map controller: physical Hub (`mapId = 0`), 8-slot Loadout deployment + `freeDebt` floor + free starter Base, branching `1..3` portal tree (`activateDiscoveredPortal`), `Extract / Evac` (`→ Hub 0`) vs `Retreat / Fallback` (`→ lowest < currentMapId`) with physical transit packing, compact-on-leave snapshots (`<= 1` live ECS world), frame-spread off-screen abstract ticks, explicit Map Closeout with Abandon Warning summary, and compact JSON export/import.

## GPU Instance Buffer Layout (`INSTANCE_FLOATS = 12`, 48 bytes)

```wgsl
struct Instance {
  pos: vec3<f32>,   // 0..12B  world translation
  angle: f32,       // 12..16B Y-axis yaw (forward = +Z)
  anim: vec4<f32>,  // 16..32B speed, attackTimer, staggerTimer, phaseOffset
  tint: vec4<f32>,  // 32..48B RGBA multiply modulation (default 1,1,1,1)
};
```

- Exact 16-byte WGSL alignment with zero padding.
- Shared across `core/renderer.js`, `tools/polyp/renderer.js`, `tools/hangar/renderer.js`, `game/`, and `sandbox/`.
- `out.color = in.color * inst.tint` (channel-wise multiply; identical to Godot `modulate`). White base meshes take any tint cleanly; colored meshes use pastel tints to preserve original hues, or a future `mix()` blend for solid washes (e.g. fading any unit to purple before absorption).
- `Part` and `Marker` GPU structs remain 8 floats (32 bytes) each.

## Autonomous Brain & Logistics Contract (`brain-queue.js` & `zones.js`)
- **Decisions only, never continuous physics:** Steering, separation, attack cooldowns, mining ticks, and animation remain in flat ECS loops.
- **Event-driven ask-after-delivery:** Autonomous workers request work when idle or right after delivering (`4,000` workers on a 6s loop ≈ `11` requests/frame at 60 FPS).
- **2-lane per-faction queue + overage:** `high` (player actions, target died, danger/flee, base-full redirects) and `background` (idle job selection, gather/haul routing). Requests past `maxQueued` spill into a bounded **next-frame overage buffer** drained first on the following frame; beyond that, callers receive lane-specific jitter (`high`: `0.15-0.4s`, `background`: `1.0-2.0s`). Unused `high` budget rolls into `background`, with a `bgFloor` guarantee against starvation.
- **Draft vs. Auto:** Units default to `AUTONOMOUS`. Any direct player order or draft action switches them to `DRAFT` (RimWorld style: stays drafted until explicitly freed).
- **Priority cards:** Draggable ordered list **per unit type** (no separate global fallback list). Uniform starting default: `['combat', 'haul', 'gather']` (all ON). Persisted across sessions. Future specificity layers: `local/group override -> unit-type order`.
- **Apply modes:** Soft `priorityEpoch` by default (adopt on finishing current step) + explicit **`Apply Now`** button (optional auto-interrupt setting).
- **Partial cargo rule:** If `Haul > Gather`, deposit first; if `Gather > Haul` and bag has space, top off before depositing.
- **Combat marks vs. self-defense:**
  - Dedicated combat-zone / attack-mark (distinct from drafted RMB orders) → autonomous units with `Combat: ON` **eject cargo** as loose drops and engage.
  - Attacked while working → `Combat: ON` fights back *keeping* cargo; `Combat: OFF` ignores attacker and keeps working.
- **Base reservations ("call down, signal up"):** Deposit bases track `stored` + `incomingReserved`; brain redirects excess en-route haulers via `high` lane. Reservations release immediately on death, draft, or redirect.

## Client Storage Namespaces (GitHub Pages Safe)
Keep keys prefixed per app so sibling projects on the same origin never collide:
- Game DB: `hiver_db` · HUD prefs: `hiver:game:hud`
- Sandbox prefs: `hiver:sandbox:showDev`
- Modeler shared library DB (read-only from `hangar`): `polyp_db`
- Polyp v2 draft state: `polyp-v2:autosave:v1`, `polyp-v2:active-lib-id:v1`

## Asset & Tool Layout
- `assets/<faction>/<unit>.json` — Faction models (`assets/proto/scout.json`, `assets/proto/combatant.json`, `assets/proto/base.json`).
- `assets/world/<item>.json` — Neutral shared props & drops (`assets/world/deer.json`, `assets/world/loose.json`, `assets/world/mineral.json`).
- `tools/polyp-v2/` — Active simplified mutation modeler (`tools/polyp/` kept as v1 reference).
- `tools/hangar/` — Read-only `polyp_db` staging, posing, keyframe timeline, and clip recorder.
- **Note on scale:** Game scale stays in `game/data/*.js` (e.g., `PROTO_ARCHETYPES`) relative to `HEX_RADIUS = 1.0`, not inside `core/`, `polyp`, or `polyp_db`.
