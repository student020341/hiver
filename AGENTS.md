# Repository Engineering Conventions (`hiver`)

- **Zero dependencies & static ES modules:** All browser code under `core/`, `game/`, `sandbox/`, and `tools/polyp/` uses native ES modules with relative imports so everything works on plain static hosting (GitHub Pages / Surge) with no build step.
- **Core purity:** Keep pure simulation and math modules under `core/` (`ecs.js`, `hex.js`, `map.js`, `math.js`, `model.js`, `camera.js`, `picking.js`, `steering.js`, `txlog.js`, `unlocks.js`, `input-router.js`, `control-groups.js`, `brain-queue.js`, `zones.js`) DOM/GPU-free so Node can test them directly.
- **Engine vs. Game boundary:** `core/` must remain 100% game-agnostic (zero faction, unit, or resource names such as Drone, Hive, Zerg, or Proto). Game-specific data tables, archetypes, tints, and rules live strictly under `game/`.
- **No silent deviations:** Never silently downgrade a requested algorithm (e.g., flow fields -> per-unit BFS) or reuse legacy placeholders/enums without explicit user sign-off.
- **Thin sandboxes & headless sim:** Simulation loops belong in pure headless modules; sandboxes compose `core/viewport.js` + `core/` + `game/` (opt out of features via flags rather than copy-pasting boilerplate).
- **Project wiki:** Start at `docs/README.md` for current handoff state, the 3-horizon roadmap (`docs/roadmap.md`), architecture contracts (`docs/architecture.md`), UX notes (`docs/ux.md`), and ADRs (`docs/decisions/`). Broad lore lives in `ideas/`.
- **Comment style ("complexity minus 1"):** Very complex logic gets a medium explanation; medium logic gets a short note; distinct simple functions/blocks get a 1-line goal comment.
- **Testing policy (`tests/`):**
  - Write lean zero-dependency Node tests (`node tests/<name>.test.mjs`) for core invariants, math, and non-trivial bug reproductions (reproduce first when severity warrants it).
  - Skip tests for iterative UI, visual, layout, and feel-tuning sessions tested interactively in `sandbox/`.
  - Keep deterministic core invariant tests long-term; prune redundant or obsolete tests only when initiated manually by the user.
- **Sandbox registry:** Run `node scripts/build-sandbox-index.js` whenever adding or modifying scenarios under `sandbox/scenarios/`.
