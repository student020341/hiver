# hiver

Zero-dependency WebGPU colony RTS / extraction prototype built with plain static ES modules — no bundler or build step required.

## Live Demo (GitHub Pages)

- **Project Hub:** https://student020341.github.io/hiver/
- **Game:** https://student020341.github.io/hiver/game/
- **Sandbox:** https://student020341.github.io/hiver/sandbox/
- **Polyp Modeler:** https://student020341.github.io/hiver/tools/polyp/

> Requires WebGPU (enabled by default in Chrome, Edge, and Brave on Windows/macOS; on Linux Chromium/Brave, enable Vulkan and Unsafe WebGPU flags).

## Local Development

```bash
./scripts/dev.sh
```

Serves the repo root over `http://127.0.0.1:8000` with no-cache headers and opens an interactive menu for `game`, `sandbox`, and `polyp`.

## Layout

- `core/` — DOM/GPU-free simulation & math modules (`ecs.js`, `hex.js`, `map.js`, `math.js`, `model.js`, `camera.js`, `sim.js`, `steering.js`, `txlog.js`), plus `shader.js`, `renderer.js`, `input.js`, and `db.js`.
- `game/` — Playable Hub + Missions demo with `IndexedDB` persistence.
- `sandbox/` — Isolated scenario launcher and fixtures (`?scenario=<group>/<name>`). Run `node scripts/build-sandbox-index.js` after adding or editing scenarios.
- `tools/polyp/` — Custom WebGPU low-poly model editor and browser clip recorder.
- `assets/` — Hand-authored JSON models (`drone.json`, `hive.json`, `mineral.json`, `linger.json`, `deer.json`).
- `tests/` — Lean zero-dependency Node invariant and bug-repro tests (`node tests/<name>.test.mjs`).
