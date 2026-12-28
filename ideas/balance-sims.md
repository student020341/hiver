# Headless Balance Simulations

Notes for automated Node-based balance sims built directly on top of pure DOM-free `core/` modules.

## Why
Because `core/` (`ecs.js`, `sim.js`, `steering.js`, `hex.js`, `map.js`) has zero browser/GPU dependencies, we can run thousands of fast-forward combat and economy ticks in Node to tune faction numbers empirically instead of guessing.

## Two Core Sim Types
1. **Combat Matchup Matrix**
   - Pit squads of faction units against each other across upgrade tiers (e.g., equal resource cost, equal supply, 1v1 / 5v5 / 20v20 / mixed comps).
   - Output compact summary tables: winner, HP remaining, TTK, effective cost efficiency, salvage value left behind.
2. **Macro Propagation Benchmark**
   - Give each faction equal access to starting resources and map geometry with simulated walking/hauling speeds.
   - Measure time to expand, unit count curve, resource bank curve, and fortification/footprint coverage over e.g. `1m / 3m / 5m`.

## Faction Tuning Anchors (Initial Intent)
- **Terrophage:** Fastest spread, highest unit count, lower per-unit cost/durability.
- **Humans:** Higher cost, slower expansion, invests into durable defensive fortifications.
- **Monolith:** TBD — fluid mass redistribution/splitting across the map; benchmark both sparse-scout and dense-blob scenarios.

## Open Questions
- Live under `tests/balance/` (manual run via `node scripts/run-balance.js`, separate from quick pass/fail invariant tests so CI/smoke checks stay instant).
- Determinism: fixed timestep (`dt = 1/30` or `1/20`) + seeded PRNG so before/after balance diffs are directly comparable.
