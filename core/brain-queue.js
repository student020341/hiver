// Design Guide — Per-Faction Budgeted Brain & Priority Queue (stub — implementation pending alignment).
//
// Core model (aligned so far):
// - Per-faction queues so one massive player swarm can never starve rival AI factions' decision budgets.
// - Two priority lanes per faction:
//   - High priority: urgent combat reactions, direct player actions, evac, base-full redirects.
//   - Background priority: autonomous idle job assignment, gather/haul routing, low-urgency re-checks.
// - Frame budget with spare-capacity rollover:
//   - Example target: pull up to `highBudget` (e.g., 3000) from high lane and `bgBudget` (e.g., 1000)
//     from background lane; any unused high-lane budget rolls straight into the background lane that frame.
//   - Note: tune exact per-frame budgets during Steam Deck / 10k-unit perf benchmarking.
// - Queue-full handling: reject new requests when capped and have units retry after a jittered cooldown
//   so rejected units spread out instead of slamming the queue on the same frame.
//
// What belongs in the queue (vs. flat ECS loops):
// - Decisions only (event-driven): "I just delivered — what next?", "my target died", "base is full —
//   redirect excess haulers", "player changed job priority".
// - NOT continuous frame-by-frame motion, steering separation, mining ticks, or attack cooldowns; those
//   stay directly in flat typed-array ECS loops.
//
// Open questions & next alignment steps:
// - Priority change dispatch (aligned): bump a lightweight `priorityEpoch` so finishing auto units adopt
//   new priorities naturally; explicit "Apply Now" button (or optional auto-interrupt toggle) enqueues
//   re-evaluation requests for currently busy autonomous units.
// - Priority lookup shape: `local/group override -> persisted per-unit-type order` (uniform starting
//   default ['combat', 'haul', 'gather'], all enabled; no separate global fallback list).
// - Should `incomingReserved` live inside the brain's deposit registry or directly as an optional
//   SparseSet on deposit entities?
// - Exact queue caps (e.g., maxQueued per lane), jitter window (e.g., 0.15-0.4s), and starvation guard
//   if high lane stays saturated for multiple consecutive frames (e.g., guaranteed floor for background).

export {};
