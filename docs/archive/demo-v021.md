# Archive — Demo `v0.2.1` Build Checklists

Completed milestones preserved from the original `stuff.md` working draft so active docs under `docs/` stay lean.

## Phase 1 — `tools/polyp/` (v1)
- [x] WebGPU flat-shaded instanced modeler (`polyp`) with `no-cache` dev script.
- [x] Slice 1: Drone preset, JSON schema (RGBA + emissive), vertex editing w/ X-mirror, face paint, lighting modes, multi-tab lock.
- [x] Slice 2: Primitives (`Diamond`, `Box`, `Spire`, `Blob`), `+ Vert`/`Dup`/`Del`, `Stitch` face fill, `Flip`/`Del` face, Undo/Redo.
- [x] Slice 3: Named rigid parts, parent hierarchy (4 hops), pivots, generic motion operators (`none`, `sway`, `pulse`, `swing`, `turret`, `recoil`), 3-axis rotate/scale, resizable grid.
- [x] Polish Passes A-C + Precision Pass: Floating windows, hover/pin rail (`Tab`), Actions Palette (`Space`), `Pick (Q)`, `Snap (V)`, gizmo toggle, `Persp`/`Ortho`, Reference model, `W x H x D`, `Ground`/`Center`, `Dup`, `Align`, `Poke`, `Split Edge`, hover previews, `PrecisionPopover`, IndexedDB Library, Settings & Keybinds, safe delete confirm.
- [ ] *Superseded by `tools/polyp-v2/` for active modeling.*

## Phase 2-5 — Core, Sandbox & `v0.2.1` Demo Shipped
- [x] Pure DOM/GPU-free `core/` (`ecs.js`, `hex.js`, `map.js`, `math.js`, `model.js`, `camera.js`, `sim.js`, `steering.js`, `txlog.js`, `unlocks.js`).
- [x] Unified Hub ↔ Mission demo (`game/`) with Crystal Drop + Hunting Ground, partial rush-to-pad evacuation, `inFlightSquad` reload safety, `FREE_BASE` conservation fix (`tests/economy-conservation.test.mjs`).
- [x] Sparse-first Guide HUD (`game/ui/guide-hud.js`): 4-edge nub, `Tab`/click Master Tray, System Wiki auto-pin/advance, `X` clear without fallthrough.
- [x] Demo `v0.2.1` published on GitHub Pages with unified `./scripts/dev.sh` launcher.
- [x] Old prototype sandboxes (`hub/mvp`, `loop/smoke`, `mission-0`, `combat-intro`, `scale-check`, `ui-unlocks`) retired after graduating into `game/`, `core/`, and `tools/hangar/`.
- [x] `tools/polyp-v2/` + `tools/hangar/` studio suite built and linked from root `index.html`.
