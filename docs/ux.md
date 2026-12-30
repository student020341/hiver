# UX Philosophy, Controls & Gizmos

Design direction captured from demo playtests (`v0.2.1`) and tool-suite iterations.

## Core Philosophy — Sparse-First / Clear Glass
- **Quiet default screen:** Permanent UI starts nearly empty — no tooltip walls, no permanent dashboards.
- **Context on demand:** Leader sequences and concise hotkeys summon minimal, task-specific panels; power users can eventually bind multi-panel layouts to single keys.
- **Mouse + keyboard parity:** Every unlock/menu flow works smoothly with mouse, keyboard, or mixed step-by-step inputs at roughly equal step counts.
- **No accidental key fallthrough:** All overlays route through `core/input-router.js` mode stack (`world`, `menu`, `wiki`, future `war-board`).
- **World-anchored cues:** Prefer outlines, rings, and visual feedback near the cursor/world instead of forcing eyes to screen corners.

## Onboarding & UI Lessons Kept From Demo
- **4-Edge Nub & Master Tray:** Persistent edge nub (top/bottom/left/right anchor + hideable for `Tab`-only); click & `Tab` share identical toggle behavior.
- **Highlight style:** Steady colored outline + fading wave ring (no jitter).
- **Tip hygiene:** Clickable tip opens the System Wiki with the active entry pinned to top and kept highlighted until the task finishes; `~1000ms` cue cooldown prevents accidental double-click skips (configurable shorter for mid-game tips).
- **Auto-close discipline:** Close trays on scene transitions and outside clicks; `X` clears open overlays in `menu` mode without triggering world orders.

## Command Hierarchy (Long-Term Scale Ladder)
- **Current (implemented in `core/control-groups.js`):** `Ctrl+1-9` assign, `1-9` recall (double-tap centers camera), `Shift+1-9` merge, sparse pills showing only assigned groups.
- **Future ladder:** `base > commander > platoon > control group` — fast leader sequences or radial selectors stepping across groups of groups.
- **War Board:** One-key tactical overhead view stepping up from individual units → platoons & **Generals** (rule thresholds: HP peel, reinforce call-in, unit cap, retreat floor + fallback zone) → floored-average **activity heat map**.
- **Stacked Faction Loupes:** Magnifying lenses laid over heat-map hotspots to inspect deeper layers simultaneously without losing macro context.
- **Teaching scale safely:** Late scenarios grant control over **`ally`-flagged (non-extractable)** armies so players learn macro command without risking Hub economy.

## Diegetic Faction Unlock Announcements (Long-Term)
When upgrades/tutorials unlock new UI items:
- **`phage`:** creeping root/vein grows across screen, opens target menu, blooms button like a flower.
- **`rig`:** tiny worker rig rolls in, bolts the new icon into place, leaves a crisp note with keybind.
- **`mono`:** chrome/digital spark streak condenses straight into the UI slot.
All unlocks offer a brief context card (*what it is, where it lives, keybind*) and archive into a tagged **Tip Log / Wiki**.

## Parked UI Ideas (Revisit Once Panel Count Grows)
- **Saved UI Layout Presets (`Tab › U › <key>`):** User-defined panel arrangements recalled via radial/hotkey grid.
- **Window Chaining:** Drag a chain handle between windows so dragging any window moves the linked group together.
- **Directional Sprouting UI Tree (experimental):** Panels grow outward from the nub edge as a scrollable ribbon (`Q`/`E` or drag).

## Tactile "Temporary Perspective" Gizmos (Sandbox Toybox)
- **Living Radial Compass:** cursor-anchored verb flick; dims non-matching targets while aiming.
- **Inspector Loupe:** magnifying ring revealing live unit stats only while active.
- **Patch-Cable Tethering:** drag a glowing thread from unit/squad to valid target sockets.
- **Polyp Floor `+Z` Nose Arrow:** *(shipped in `polyp-v2`)* prevents backwards creatures.
- **Ship's Helm Rotation Dial:** tactile wheel with snap detents and axis levers.
- **Clay Cage / Tuning-Fork Motion Preview:** pullable cage + beat indicator for idle freq/phase.
