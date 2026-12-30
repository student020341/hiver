# Repository Engineering Conventions (`hiver`)

- **Zero dependencies & static ES modules:** All browser code under `core/`, `game/`, `sandbox/`, and `tools/polyp/` uses native ES modules with relative imports so everything works on plain static hosting (GitHub Pages / Surge) with no build step.
- **Core purity:** Keep simulation and math modules under `core/` (`ecs.js`, `hex.js`, `map.js`, `math.js`, `model.js`, `camera.js`, `sim.js`, `steering.js`, `txlog.js`, `unlocks.js`, `input-router.js`, `control-groups.js`, `brain-queue.js`, `zones.js`) DOM/GPU-free so Node can test them directly.
- **Project wiki:** Start at `docs/README.md` for current handoff state, the 3-horizon roadmap (`docs/roadmap.md`), architecture contracts (`docs/architecture.md`), UX notes (`docs/ux.md`), and ADRs (`docs/decisions/`). Broad lore lives in `ideas/`.
- **Comment style ("complexity minus 1"):** Very complex logic gets a medium explanation; medium logic gets a short note; distinct simple functions/blocks get a 1-line goal comment.
- **Testing policy (`tests/`):**
  - Write lean zero-dependency Node tests (`node tests/<name>.test.mjs`) for core invariants, math, and non-trivial bug reproductions (reproduce first when severity warrants it).
  - Skip tests for iterative UI, visual, layout, and feel-tuning sessions tested interactively in `sandbox/`.
  - Keep deterministic core invariant tests long-term; prune redundant or obsolete tests only when initiated manually by the user.
- **Sandbox registry:** Run `node scripts/build-sandbox-index.js` whenever adding or modifying scenarios under `sandbox/scenarios/`.
