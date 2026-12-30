# ADR 0001 — Core Rendering, Tinting & Asset Layout

- **Date:** 2026-12-29
- **Status:** Accepted

## Context
We are scaling from the `v0.2.1` demo into a multi-faction RTS targeting crisp, flat-shaded low-poly visuals (Robotron 64 aesthetic) at large unit counts (`4k-10k+` active, Steam Deck ballpark). We needed answers on non-triangle alternatives, color modulation for white placeholder drops / faction tints, and asset directory structure.

## Decisions
1. **Stay on instanced triangles at runtime.** Hardware rasterization vastly outperforms voxels and full-screen SDF raymarching at RTS swarm counts. Save **2D SDFs** for terrain/effect overlays (e.g., `phage` living terrain metaballs) and **quad impostors** for far-zoom War Board LODs. Consider quad-first editing only inside `polyp` (triangulated on upload).
2. **Per-instance RGBA `tint` (`INSTANCE_FLOATS = 12`, 48B).** Added `tint: vec4<f32>` directly to `struct Instance` in `core/shader.js` (`out.color = in.color * inst.tint`). Costs only `+1.6 MB` at `100k` units and enables mixed drops, multi-faction tints, and status fades in **1 draw call**. *(Use pastel tints to preserve hues; add a `mix()` blend later if solid color washes like bright-purple absorb fades are needed.)*
3. **Directory layout:** `assets/<faction>/<unit>.json` for faction models (`assets/proto/scout.json`, `assets/proto/base.json`) and `assets/world/<item>.json` for neutral props/drops (`assets/world/loose.json`). Legacy demo models remain in `assets/*.json` until `game/` migrates.
4. **Scale stays outside modeling tools.** Game display scale remains in `core/sim.js` (`KIND_METRICS`) relative to `HEX_RADIUS = 1.0`. Defer a `hangar` Scale Ratios exporter until faction-specific assets begin.
5. **Defer `core/corpse-decay.js`.** Build it directly inside the `proto/combat-decay` sandbox instead of as a standalone timer sandbox.

## Consequences
- Every renderer and scene shares `INSTANCE_FLOATS` from `core/shader.js` (no hardcoded `8` stride left).
- `assets/<faction>/*.json` makes future palette/model atlassing build scripts straightforward.
