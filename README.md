# hiver

Zero-dependency WebGPU colony RTS / extraction prototype built with plain static ES modules — no bundler or build step required.

## Live Demo (GitHub Pages)

- **Project Hub:** https://student020341.github.io/hiver/
- **Game:** https://student020341.github.io/hiver/game/
- **Sandbox:** https://student020341.github.io/hiver/sandbox/
- **Polyp v2:** https://student020341.github.io/hiver/tools/polyp-v2/
- **Hangar:** https://student020341.github.io/hiver/tools/hangar/

> Requires WebGPU (enabled by default in Chrome, Edge, and Brave on Windows/macOS; on Linux Chromium/Brave, enable Vulkan and Unsafe WebGPU flags).

## Local Development

```bash
./scripts/dev.sh
```

Serves the repo root over `http://127.0.0.1:8000` with no-cache headers and opens an interactive menu for `game`, `sandbox`, `polyp`, `polyp-v2`, and `hangar`.

## Layout

- `docs/` — File-based project wiki (start at [`docs/README.md`](./docs/README.md) for current handoff, 3-horizon roadmap, architecture contracts, UX notes, and ADRs).
- `core/` — DOM/GPU-free simulation & math modules (`ecs.js`, `hex.js`, `map.js`, `math.js`, `model.js`, `camera.js`, `sim.js`, `steering.js`, `txlog.js`, `unlocks.js`, `input-router.js`, `control-groups.js`), plus `shader.js`, `renderer.js`, `input.js`, `db.js`, and design stubs (`brain-queue.js`, `zones.js`).
- `game/` — Playable Hub + Missions demo with `IndexedDB` persistence and Guide HUD.
- `sandbox/` — Isolated scenario launcher and fixtures (`?scenario=<group>/<name>`). Run `node scripts/build-sandbox-index.js` after adding or editing scenarios.
- `tools/polyp-v2/` — Simplified WebGPU mutation modeler with soft-grab brush, `Face` context, `V` vertex snap, `Transform (T)` drawer, Wiki, and interactive tutorials (`tools/polyp/` kept as v1).
- `tools/hangar/` — Read-only `polyp_db` staging tool with mesh raycast picking, per-instance motion controls, keyframe timeline, and clip recorder.
- `ideas/` — Broad lore, faction identity, and future system notes.
- `assets/` — JSON models organized as `assets/<faction>/` (`proto/scout.json`, `proto/base.json`), `assets/world/` (`loose.json`), plus legacy demo models (`*.json`).
- `tests/` — Lean zero-dependency Node invariant and bug-repro tests (`node tests/<name>.test.mjs`).
