# ADR 0002 — Autonomy, Priorities & Brain Queue

- **Date:** 2026-12-29
- **Status:** Accepted & implemented in `core/brain-queue.js` + `core/zones.js` (scene wiring queued for `proto/logistics`)

## Context
As armies grow past small demos, polling every unit every frame or running rigid RTS loops breaks both performance and player control. At the same time, factions diverge sharply (`proto`/`rig` use logistics hauling, `phage` adapts terrain storage, `mono` skips hauling).

## Decisions
1. **Event-driven decision queue (`core/brain-queue.js`).** Only decisions enter the queue — never continuous steering, separation, mining ticks, or animations. Two priority lanes per faction (`high` and `background`) with a bounded **next-frame overage buffer** (drains first next frame before rejecting), **spare-capacity rollover** (unused `high` budget feeds `background` that frame), a `bgFloor` starvation guard, and lane-specific jitter (`0.15-0.4s` high / `1.0-2.0s` background).
2. **Autonomous default + RimWorld draft.** Units start `AUTONOMOUS`; direct player orders or draft actions switch them to `DRAFT` until explicitly freed (optional auto-undraft timer deferred).
3. **Economy-only marks (`gather`, `haul`) with multi-unit balancing.** Box-drag / select marks valid items/nodes (crystals, corpses, loose drops) as gather/haul targets — never global combat kill marks (which break down with mixed-unit RTS armies at scale). Autonomous workers use *ask-after-delivery* (`4,000` workers on a 6s loop ≈ `11` req/frame at 60 FPS) with balanced multi-unit assignment across open marks. Midpoint **relay zones** wait for a post-v1 slice.
4. **Uniform persisted per-unit-type priorities.** No separate global fallback list. Every unit type starts with `['combat', 'haul', 'gather']` (all ON) and persists player edits across sessions. Future specificity overrides (`local/group`) layer cleanly on top.
5. **Priority updates & partial cargo:** Soft `priorityEpoch` by default + explicit **`Apply Now`** button. On undraft/re-eval with partial cargo: priority order governs cleanly — if `Combat > Haul` and the unit takes a Named Patrol slot, it ejects carried cargo as loose drops; if `Haul > Combat` (or `Haul > Gather`), it deposits carried cargo at Base first; if `Gather > Haul` and bag has room, it tops off before depositing.
6. **Combat = Squads, Capped Patrols & Self-Defense (no global Kill Marks):** Offensive combat is driven by player squads (`Ctrl+1-9`, `RMB` attack, `Attack-Move [F]`, `Draft Patrol [P]`) and later faction-tailored macro scale helpers (`phage` swarm/spread, `mono` fluid merge/split, `rig` logistics/squad tools). Autonomous `Combat: ON` controls joining **Named Patrol Routes** (bounded by `unitCap` and local `leash` in hex tiles, never dogpiling 500 units) plus **self-defense** (keeps cargo when attacked if `Combat: ON`, ignores if `Combat: OFF`). Idle drafted units also auto-engage hostiles in range and retaliate when hit.
7. **Base reservations ("call down, signal up"):** Deposit targets track `stored` + `incomingReserved`; brain redirects excess en-route haulers via `high` lane. Claims release immediately on death, draft, or redirect.

## Consequences
- Factions compose shared modules instead of duplicating engines (`proto` & `rig` full pipeline; `phage` swaps deposit policy; `mono` skips hauling).
- Zero stale orphaned marks and zero dogpiling on nearly full bases.
