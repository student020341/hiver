// Design Guide — RimWorld-style Directives, Zones, and Hauling (stub — implementation pending alignment).
//
// Core model (aligned so far):
// - Default state: Units start AUTONOMOUS.
// - Draft transition: Issuing a direct player action (order, draft button, or hotkey) switches a unit
//   into DRAFT mode.
// - Draft lifetime (v1): RimWorld style — drafted units stay drafted indefinitely until explicitly
//   released back to autonomous mode (revisit optional configurable auto-undraft idle timer later).
//
// Haul & Gather Directives:
// - Prefer RimWorld-style marked targets over persistent "haul zones": box-drag / select marks valid
//   ground items (e.g., loose drops) or resource nodes (e.g., crystals) as gather/haul targets.
// - Autonomous mode: Event-driven "ask-after-delivery" — unit gathers -> asks brain where to deliver ->
//   delivers -> asks brain for its next eligible task (lets global priority changes steer workers naturally
//   without locking them into a rigid RTS loop).
// - Draft mode: Explicit gather/haul orders can run the classic dedicated haul cycle until re-ordered or freed.
//
// Future Slices (deferred):
// - Relay zones: Midpoint drop-off zones between distant bases so short-range haulers hand off to
//   long-range shuttles instead of crossing the whole map.
// - Base reservation coordination ("call down, signal up"): Deposit targets report capacity and incoming
//   reserved cargo to the brain so excess en-route haulers get redirected when a base nears full.
//
// Priority & Combat Rules (aligned):
// - Draggable ordered job list per unit type; uniform starting default for all unit types is
//   ['combat', 'haul', 'gather'] (all enabled; collect existing drops before creating new gather runs).
//   No separate global fallback list — players tweak once per unit type and preferences persist across
//   sessions (future local/group overrides layer cleanly on top when forward bases/platoons arrive).
// - Priority change apply mode: soft `priorityEpoch` by default (auto units adopt new order on finishing
//   current step) + explicit "Apply Now" action (and optional auto-interrupt setting) to reassign active units.
// - Partial cargo on undraft / re-eval: if Haul > Gather, deposit first; if Gather > Haul and cargo space
//   remains, resume gathering until full before depositing.
// - Reservation release: immediately release target/base reservations on unit death, draft, or redirect
//   so unfilled marks re-enter the open pool with zero polling.
// - Autonomous Combat vs. Drafted Attack:
//   - Player-designated combat zones / attack-marks are DISTINCT from drafted right-click orders so
//     micro never accidentally pulls combat-capable workers away from base.
//   - Responding to a combat zone / attack-mark: autonomous unit EJECTS cargo to the ground as loose
//     drops (world/loose.json) before engaging, leaving it for haulers.
//   - Self-defense (attacked while working): if Combat is ON, fight back while KEEPING cargo; if Combat
//     is OFF, ignore the attacker and continue the job until killed or rescued.
//
// Faction reuse:
// - proto & rig share this full pipeline; phage reuses marks/queue with terrain-deposit policy;
//   mono skips hauling entirely (policy composition instead of 4x duplicated code).
//
// Remaining open questions:
// - On target reservation cancellation (unit killed, drafted away, or redirected), how eagerly should
//   unfilled harvest/haul marks re-enter the open job pool?

export {};
