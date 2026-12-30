# Architecture & Core Contracts

Zero dependencies, static native ES modules, no build step. Simulation and math modules under `core/` stay strictly DOM/GPU-free so Node tests import them directly.

## Module Map (`core/`)

| Module | Pure? | Responsibility |
| :--- | :--- | :--- |
| `ecs.js` | Yes | Struct-of-arrays ECS with auto-doubling pools, SparseSet attachments, `destroyEntity`, and `packInstancesByKind(world, kind, out, tintSet)`. Re-exports `INSTANCE_FLOATS`. |
| `hex.js` | Yes | Axial hex math (`HEX_RADIUS = 1.0`), `hexToWorld`, `worldToHex`. Terrain uses snug hexes (`hexFill = 1.0`). |
| `map.js` | Yes | Map JSON validation and tile expansion (`validateMap`, `expandMapTiles`). |
| `math.js` | Yes | Vectors, `mat4`, ray unprojection, `projectPoint`, `pickVertexScreen`, `pickTriangle`. |
| `model.js` | Yes | Normalized model schema (`+Z` forward, up to 4-hop part hierarchy), primitives/transforms (`getPartBounds`, `setPartSize`, `groundPart`, `centerPartAxis`, `deletePart`, `deleteVertices`, `deleteTriangle`), GPU geometry packers. |
| `camera.js` | Yes | RTS camera state, pan/orbit/zoom, `screenToGround`, view-projection matrices. |
| `sim.js` | Yes | Gameplay constants (`KIND_METRICS`, `COMBAT_STATS`), bags, threshold damage, carcass conversion, extract/launch payload builders. |
| `steering.js` | Yes | Clearance-aware hex BFS, spatial-hash mass-weighted soft separation, waypoint queues, progress-timeout settling. |
| `txlog.js` | Yes | Lightweight transaction log for debugging economy/harvest flows. |
| `unlocks.js` | Yes | Pure trigger/unlock/highlight/wiki progression engine (`exportState` / `importState`). |
| `input-router.js` | Yes | Mode stack gatekeeper (`world`, `menu`, `wiki`, future `war-board`); stops overlay key fallthrough to world controls. |
| `control-groups.js` | Yes | Slots `1-9` with dead-entity pruning, merge, centroid lookup, and double-tap tracker. |
| `brain-queue.js` | Yes | Per-faction 2-lane decision queue with next-frame overage carry-over, spare-capacity rollover, `bgFloor`, and lane-specific jittered retry (`0.15-0.4s` high / `1.0-2.0s` bg). |
| `zones.js` | Yes | Autonomous vs. draft state, gather/haul/combat marks, persisted per-unit-type priority cards (`priorityEpoch`), partial-cargo rule, and `stored` + `incomingReserved` deposit reservations (furthest-first redirect). |
| `shader.js` | WGSL | Shared `MODEL_WGSL`, `LINE_WGSL`, `MARKER_WGSL`; exports `INSTANCE_FLOATS = 12`. |
| `renderer.js` | GPU | WebGPU instanced world renderer (hex terrain, scaled model meshes, line/health-arc overlays). |
| `input.js` | DOM | Browser listener wrapper; supports `rightClickOnDown`, `onRawKey` (for modifiers like `Ctrl+1-9`), and `isWorldActive` (freezes camera axes while menus are open). |
| `db.js` | DOM | Minimal `IndexedDB` key-value wrapper (`StorageDB`). |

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
- `assets/<faction>/<unit>.json` — Faction models (starting with `assets/proto/scout.json`, `assets/proto/base.json`).
- `assets/world/<item>.json` — Neutral shared props & drops (`assets/world/loose.json`).
- `assets/*.json` — Legacy demo models retained so `game/` stays playable.
- `tools/polyp-v2/` — Active simplified mutation modeler (`tools/polyp/` kept as v1 reference).
- `tools/hangar/` — Read-only `polyp_db` staging, posing, keyframe timeline, and clip recorder.
- **Note on scale:** Game scale stays in `core/sim.js` (`KIND_METRICS`) relative to `HEX_RADIUS = 1.0`, not inside `polyp` or `polyp_db`.
