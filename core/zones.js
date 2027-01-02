// Pure DOM-free autonomy, mark directives, persisted per-unit-type priorities, and deposit reservations.
//
// Core rules:
// - Units default to AUTONOMOUS; any direct player order or draft action switches them to DRAFT
//   (RimWorld style: stays drafted until explicitly released back to autonomous).
// - Uniform starting priority default for every unit type: ['combat', 'haul', 'gather'] (all ON).
//   No separate global fallback list; player tweaks persist across sessions via export/import.
// - Soft `priorityEpoch` updates let finishing auto units adopt new priorities cleanly; explicit
//   "Apply Now" signals callers to enqueue re-evaluation requests for active autonomous units.
// - Combat-mark response ejects cargo to ground drops; self-defense keeps cargo (or ignores if OFF).
// - Deposit bases track `stored` + `incomingReserved`; reservations release immediately on death,
//   draft, or redirect so unfilled marks and base slots never stall.

export const DEFAULT_JOB_ORDER = Object.freeze(['combat', 'haul', 'gather']);

// Advance a patrol cursor ({ index, dir }) along a route in 'loop' or 'ping-pong' mode.
export function advancePatrolCursor(route, cursor) {
  const len = route && Array.isArray(route.waypointIds) ? route.waypointIds.length : 0;
  if (len <= 1) return { index: 0, dir: 1 };

  const curIdx = Math.max(0, Math.min(len - 1, cursor?.index ?? 0));
  let dir = cursor?.dir === -1 ? -1 : 1;

  if (route.mode === 'ping-pong') {
    let next = curIdx + dir;
    if (next >= len) {
      dir = -1;
      next = curIdx - 1;
    } else if (next < 0) {
      dir = 1;
      next = curIdx + 1;
    }
    return { index: next, dir };
  }

  return { index: (curIdx + 1) % len, dir: 1 };
}

// Decide whether a patrolling unit should engage a candidate target under aggro & leash rules.
export function shouldPatrolEngage({
  targetTeam,
  attackerTeam,
  isKillMarked = false,
  attackedByFriendly = false,
  distToTarget = Infinity,
  aggroRadius = 0,
  distFromRoute = 0,
  leashRadius = Infinity,
}) {
  if (distFromRoute > leashRadius) return false;
  if (distToTarget > aggroRadius) return false;
  if (targetTeam === attackerTeam) return false;
  if (targetTeam === 0) return Boolean(isKillMarked || attackedByFriendly);
  return true;
}

// Build a fresh default priority record (uniform across all unit types).
function makeDefaultPriority() {
  return {
    order: [...DEFAULT_JOB_ORDER],
    enabled: { combat: true, haul: true, gather: true },
  };
}

// Create the zone / directive / priority / reservation state store.
export function createZonesStore() {
  const draftedSet = new Set(); // entityId (absence = AUTONOMOUS)
  const marks = new Map(); // targetId -> { targetId, kind, maxClaimants, claimants: Set, claimantId }
  const claimsByUnit = new Map(); // entityId -> targetId
  const unitPriorities = new Map(); // unitType -> { order: string[], enabled: Record<string, boolean> }
  const localOverrides = new Map(); // scopeKey -> { order, enabled } (future platoon/group overrides)
  const deposits = new Map(); // baseId -> { baseId, capacity, stored, reservations: Map<unitId, amount> }
  const unitDeposit = new Map(); // unitId -> baseId

  const waypoints = new Map(); // wpId -> { id, name, q, r, x, z }
  const patrolRoutes = new Map(); // routeId -> { id, name, waypointIds, mode, unitCap, leashRadius, members: Map<unitId, { pinned }> }
  const unitPatrol = new Map(); // unitId -> routeId
  let nextWaypointId = 1;
  let nextRouteId = 1;

  let priorityEpoch = 0;

  // ---- Draft vs. Autonomous ----

  function isDrafted(entityId) {
    return draftedSet.has(entityId);
  }

  // Mark a unit as DRAFT and immediately release any autonomous mark/base/patrol reservations it held.
  function setDrafted(entityId, drafted = true) {
    if (drafted) {
      draftedSet.add(entityId);
      releaseUnitClaim(entityId);
      releaseDepositReservation(entityId);
      releasePatrolSlot(entityId);
    } else {
      draftedSet.delete(entityId);
    }
    return isDrafted(entityId);
  }

  // ---- Persisted Per-Unit-Type Priorities ----

  function ensurePriorityRecord(unitType) {
    let rec = unitPriorities.get(unitType);
    if (!rec) {
      rec = makeDefaultPriority();
      unitPriorities.set(unitType, rec);
    }
    return rec;
  }

  // Set ordered job cards and optional enabled flags for one unit type, bumping priorityEpoch.
  function setUnitTypePriority(unitType, { order = null, enabled = null } = {}) {
    const rec = ensurePriorityRecord(unitType);
    if (Array.isArray(order)) {
      const valid = order.filter((j) => DEFAULT_JOB_ORDER.includes(j));
      for (const j of DEFAULT_JOB_ORDER) {
        if (!valid.includes(j)) valid.push(j);
      }
      rec.order = valid;
    }
    if (enabled && typeof enabled === 'object') {
      for (const j of DEFAULT_JOB_ORDER) {
        if (typeof enabled[j] === 'boolean') rec.enabled[j] = enabled[j];
      }
    }
    priorityEpoch++;
    return { order: [...rec.order], enabled: { ...rec.enabled }, priorityEpoch };
  }

  function setLocalOverride(scopeKey, record) {
    if (!record) {
      localOverrides.delete(scopeKey);
    } else {
      localOverrides.set(scopeKey, {
        order: Array.isArray(record.order) ? [...record.order] : [...DEFAULT_JOB_ORDER],
        enabled: { combat: true, haul: true, gather: true, ...(record.enabled || {}) },
      });
    }
    priorityEpoch++;
  }

  // Return effective ordered list of ENABLED jobs: localOverride -> persisted per-unit-type order.
  function getEffectiveJobs(unitType, scopeKey = null) {
    const rec = (scopeKey && localOverrides.get(scopeKey)) || ensurePriorityRecord(unitType);
    return rec.order.filter((job) => rec.enabled[job] !== false);
  }

  function isJobEnabled(unitType, job, scopeKey = null) {
    const rec = (scopeKey && localOverrides.get(scopeKey)) || ensurePriorityRecord(unitType);
    return rec.enabled[job] !== false;
  }

  // Decide partial-cargo behavior on undraft / priority re-eval:
  // Haul > Gather -> 'deposit'; Gather > Haul (with bag room) -> 'gather'; otherwise 'deposit' if carrying.
  function decidePartialCargoAction(unitType, cargoAmount, cargoCap, scopeKey = null) {
    if (cargoAmount <= 0) return 'none';
    const jobs = getEffectiveJobs(unitType, scopeKey);
    const haulIdx = jobs.indexOf('haul');
    const gatherIdx = jobs.indexOf('gather');
    const hasRoom = cargoAmount < cargoCap;
    if (gatherIdx >= 0 && hasRoom && (haulIdx < 0 || gatherIdx < haulIdx)) {
      return 'gather';
    }
    return 'deposit';
  }

  // Decide unit combat reaction:
  // - 'combat-mark': autonomous engagement pulls unit and ejects cargo onto the ground.
  // - 'attacked': self-defense keeps cargo if Combat is ON, or ignores attacker if Combat is OFF.
  function decideCombatReaction(unitType, trigger, hasCargo, scopeKey = null) {
    const combatOn = isJobEnabled(unitType, 'combat', scopeKey);
    if (!combatOn) return { engage: false, ejectCargo: false };
    if (trigger === 'combat-mark') return { engage: true, ejectCargo: Boolean(hasCargo) };
    return { engage: true, ejectCargo: false };
  }

  function exportPriorities() {
    const out = {};
    for (const [unitType, rec] of unitPriorities.entries()) {
      out[unitType] = { order: [...rec.order], enabled: { ...rec.enabled } };
    }
    return out;
  }

  function importPriorities(data) {
    if (!data || typeof data !== 'object') return;
    for (const [unitType, rec] of Object.entries(data)) {
      if (rec && typeof rec === 'object') setUnitTypePriority(unitType, rec);
    }
  }

  // ---- Gather / Haul / Combat Marks ----

  // Keep legacy claimantId field synced with the first active member of claimants.
  function syncClaimantId(rec) {
    rec.claimantId = rec.claimants.size > 0 ? rec.claimants.values().next().value : -1;
  }

  function setMark(targetId, kind, opts = {}) {
    const maxClaimants = Math.max(1, Math.floor(opts.maxClaimants ?? 1));
    const existing = marks.get(targetId);
    if (existing && existing.kind === kind) {
      if (opts.maxClaimants !== undefined) existing.maxClaimants = maxClaimants;
      return existing;
    }
    if (existing) {
      for (const uid of existing.claimants) claimsByUnit.delete(uid);
    }
    const rec = { targetId, kind, maxClaimants, claimants: new Set(), claimantId: -1 };
    marks.set(targetId, rec);
    return rec;
  }

  function removeMark(targetId) {
    const rec = marks.get(targetId);
    if (!rec) return false;
    for (const uid of rec.claimants) claimsByUnit.delete(uid);
    marks.delete(targetId);
    return true;
  }

  function claimMark(unitId, targetId) {
    const rec = marks.get(targetId);
    if (!rec) return false;
    if (rec.claimants.has(unitId)) return true;
    if (rec.claimants.size >= rec.maxClaimants) return false;
    releaseUnitClaim(unitId);
    rec.claimants.add(unitId);
    syncClaimantId(rec);
    claimsByUnit.set(unitId, targetId);
    return true;
  }

  function releaseUnitClaim(unitId) {
    const targetId = claimsByUnit.get(unitId);
    if (targetId === undefined) return false;
    claimsByUnit.delete(unitId);
    const rec = marks.get(targetId);
    if (rec && rec.claimants.delete(unitId)) syncClaimantId(rec);
    return true;
  }

  function getMarkClaimants(targetId) {
    const rec = marks.get(targetId);
    return rec ? [...rec.claimants] : [];
  }

  function getOpenMarks(kind = null) {
    const out = [];
    for (const rec of marks.values()) {
      if (rec.claimants.size >= rec.maxClaimants) continue;
      if (kind && rec.kind !== kind) continue;
      out.push(rec);
    }
    return out;
  }

  // Pick an open mark of kind with the fewest claimants (breaking ties by smallest distanceFn(targetId)).
  function pickBalancedMark(kind, distanceFn = null) {
    const open = getOpenMarks(kind);
    if (open.length === 0) return null;
    let best = open[0];
    let bestLoad = best.claimants.size;
    let bestDist = distanceFn ? distanceFn(best.targetId) : 0;
    for (let i = 1; i < open.length; i++) {
      const rec = open[i];
      const load = rec.claimants.size;
      if (load < bestLoad) {
        best = rec;
        bestLoad = load;
        bestDist = distanceFn ? distanceFn(rec.targetId) : 0;
      } else if (load === bestLoad && distanceFn) {
        const d = distanceFn(rec.targetId);
        if (d < bestDist) {
          best = rec;
          bestDist = d;
        }
      }
    }
    return best;
  }

  // Rebalance claimants across marks of kind until maxLoad - minLoad <= 1 (respecting maxClaimants).
  function rebalanceMarks(kind, distanceFn = null) {
    const list = [];
    let totalClaimants = 0;
    for (const rec of marks.values()) {
      if (rec.kind === kind) {
        list.push(rec);
        totalClaimants += rec.claimants.size;
      }
    }
    if (list.length < 2 || totalClaimants === 0) return [];

    const moved = [];
    for (let step = 0; step < totalClaimants; step++) {
      let heaviest = null;
      let lightest = null;
      for (let i = 0; i < list.length; i++) {
        const rec = list[i];
        const sz = rec.claimants.size;
        if (sz > 0 && (!heaviest || sz > heaviest.claimants.size)) heaviest = rec;
        if (sz < rec.maxClaimants && (!lightest || sz < lightest.claimants.size)) lightest = rec;
      }
      if (!heaviest || !lightest || heaviest === lightest) break;
      if (heaviest.claimants.size - lightest.claimants.size <= 1) break;

      let chosenId = -1;
      let bestDist = Infinity;
      for (const uid of heaviest.claimants) {
        if (!distanceFn) {
          chosenId = uid;
          break;
        }
        const d = distanceFn(uid, lightest.targetId);
        if (d < bestDist) {
          bestDist = d;
          chosenId = uid;
        }
      }
      if (chosenId < 0) break;

      heaviest.claimants.delete(chosenId);
      syncClaimantId(heaviest);
      lightest.claimants.add(chosenId);
      syncClaimantId(lightest);
      claimsByUnit.set(chosenId, lightest.targetId);
      moved.push({ unitId: chosenId, fromTargetId: heaviest.targetId, toTargetId: lightest.targetId });
    }
    return moved;
  }

  // Pick the highest-priority open mark matching unitType's enabled job order.
  // Returns { mark, job } or null.
  function pickNextMark(unitType, scopeKey = null, distanceFn = null) {
    const jobs = getEffectiveJobs(unitType, scopeKey);
    for (const job of jobs) {
      const open = getOpenMarks(job);
      if (open.length === 0) continue;
      if (!distanceFn) return { mark: open[0], job };
      let best = open[0];
      let bestD = distanceFn(best.targetId);
      for (let i = 1; i < open.length; i++) {
        const d = distanceFn(open[i].targetId);
        if (d < bestD) { bestD = d; best = open[i]; }
      }
      return { mark: best, job };
    }
    return null;
  }

  // ---- Deposit Base Reservations ("call down, signal up") ----

  function registerDeposit(baseId, capacity, stored = 0) {
    const existing = deposits.get(baseId);
    if (existing) {
      existing.capacity = capacity;
      existing.stored = stored;
      return existing;
    }
    const rec = { baseId, capacity, stored, reservations: new Map() };
    deposits.set(baseId, rec);
    return rec;
  }

  function getIncomingReserved(baseId) {
    const rec = deposits.get(baseId);
    if (!rec) return 0;
    let sum = 0;
    for (const amt of rec.reservations.values()) sum += amt;
    return sum;
  }

  function getFreeSpace(baseId) {
    const rec = deposits.get(baseId);
    if (!rec) return 0;
    return Math.max(0, rec.capacity - rec.stored - getIncomingReserved(baseId));
  }

  function reserveDeposit(unitId, baseId, cargoAmount) {
    const rec = deposits.get(baseId);
    if (!rec || cargoAmount <= 0) return 0;
    releaseDepositReservation(unitId);
    const free = getFreeSpace(baseId);
    if (free <= 0) return 0;
    const reserved = Math.min(cargoAmount, free);
    rec.reservations.set(unitId, reserved);
    unitDeposit.set(unitId, baseId);
    return reserved;
  }

  function releaseDepositReservation(unitId) {
    const baseId = unitDeposit.get(unitId);
    if (baseId === undefined) return false;
    unitDeposit.delete(unitId);
    const rec = deposits.get(baseId);
    if (rec) rec.reservations.delete(unitId);
    return true;
  }

  // Find nearest deposit base with freeSpace > 0 (respecting incoming reservations).
  function findDepositTarget(cargoAmount, distanceFn) {
    if (cargoAmount <= 0) return null;
    let bestId = -1;
    let bestD = Infinity;
    for (const rec of deposits.values()) {
      if (getFreeSpace(rec.baseId) <= 0) continue;
      const d = distanceFn ? distanceFn(rec.baseId) : 0;
      if (d < bestD) { bestD = d; bestId = rec.baseId; }
    }
    return bestId >= 0 ? bestId : null;
  }

  // Apply a direct stored-amount update and return excess en-route unit IDs to redirect (furthest first).
  function updateDepositStored(baseId, nextStored, distanceFn = null) {
    const rec = deposits.get(baseId);
    if (!rec) return [];
    rec.stored = Math.max(0, nextStored);
    const over = rec.stored + getIncomingReserved(baseId) - rec.capacity;
    if (over <= 0) return [];

    const candidates = [];
    for (const [unitId, amount] of rec.reservations.entries()) {
      candidates.push({ unitId, amount, dist: distanceFn ? distanceFn(unitId) : 0 });
    }
    // Redirect furthest haulers first so almost-arrived deliveries finish cleanly.
    candidates.sort((a, b) => b.dist - a.dist);

    const redirected = [];
    let freed = 0;
    for (const c of candidates) {
      if (freed >= over) break;
      rec.reservations.delete(c.unitId);
      unitDeposit.delete(c.unitId);
      redirected.push(c.unitId);
      freed += c.amount;
    }
    return redirected;
  }

  // ---- Named Waypoints & Patrol Routes ----

  function addWaypoint(name, q, r, x, z) {
    const id = nextWaypointId++;
    const wp = { id, name: name || `WP ${id}`, q, r, x, z };
    waypoints.set(id, wp);
    return wp;
  }

  function renameWaypoint(id, name) {
    const wp = waypoints.get(id);
    if (!wp) return false;
    wp.name = name;
    return true;
  }

  // Delete a waypoint and prune it from all patrol routes that reference it.
  function removeWaypoint(id) {
    if (!waypoints.delete(id)) return false;
    for (const route of patrolRoutes.values()) {
      route.waypointIds = route.waypointIds.filter((wpId) => wpId !== id);
    }
    return true;
  }

  function getWaypoint(id) {
    return waypoints.get(id) ?? null;
  }

  function findWaypointAt(q, r) {
    for (const wp of waypoints.values()) {
      if (wp.q === q && wp.r === r) return wp;
    }
    return null;
  }

  function listWaypoints() {
    return [...waypoints.values()];
  }

  function createPatrolRoute({ name, waypointIds = [], mode = 'loop', unitCap = 2, leashRadius = 6, enabled = true } = {}) {
    const id = nextRouteId++;
    const route = {
      id,
      name: name || `Route ${id}`,
      waypointIds: waypointIds.filter((wpId) => waypoints.has(wpId)),
      mode: mode === 'ping-pong' ? 'ping-pong' : 'loop',
      unitCap: Math.max(0, Math.floor(unitCap)),
      leashRadius: Math.max(0.5, leashRadius),
      enabled: enabled !== false,
      members: new Map(),
    };
    patrolRoutes.set(id, route);
    return route;
  }

  function setPatrolRouteEnabled(id, enabled) {
    const route = patrolRoutes.get(id);
    if (!route) return [];
    const next = Boolean(enabled);
    route.enabled = next;
    const released = [];
    if (!next && route.members.size > 0) {
      for (const uid of route.members.keys()) {
        if (unitPatrol.get(uid) === id) unitPatrol.delete(uid);
        released.push(uid);
      }
      route.members.clear();
    }
    return released;
  }

  function updatePatrolRoute(id, patch = {}) {
    const route = patrolRoutes.get(id);
    if (!route) return null;
    if (typeof patch.name === 'string') route.name = patch.name;
    if (Array.isArray(patch.waypointIds)) {
      route.waypointIds = patch.waypointIds.filter((wpId) => waypoints.has(wpId));
    }
    if (patch.mode === 'loop' || patch.mode === 'ping-pong') route.mode = patch.mode;
    if (Number.isFinite(patch.unitCap)) route.unitCap = Math.max(0, Math.floor(patch.unitCap));
    if (Number.isFinite(patch.leashRadius)) route.leashRadius = Math.max(0.5, patch.leashRadius);
    if (typeof patch.enabled === 'boolean') setPatrolRouteEnabled(id, patch.enabled);
    return route;
  }

  function deletePatrolRoute(id) {
    const route = patrolRoutes.get(id);
    if (!route) return false;
    for (const uid of route.members.keys()) {
      if (unitPatrol.get(uid) === id) unitPatrol.delete(uid);
    }
    patrolRoutes.delete(id);
    return true;
  }

  function getPatrolRoute(id) {
    return patrolRoutes.get(id) ?? null;
  }

  function listPatrolRoutes() {
    return [...patrolRoutes.values()];
  }

  function releasePatrolSlot(unitId) {
    const routeId = unitPatrol.get(unitId);
    if (routeId === undefined) return false;
    unitPatrol.delete(unitId);
    const route = patrolRoutes.get(routeId);
    if (route) route.members.delete(unitId);
    return true;
  }

  function getUnitPatrolRoute(unitId) {
    return unitPatrol.get(unitId) ?? null;
  }

  // Fill the first enabled patrol route that has waypoints and an open member slot (non-pinned).
  function claimOpenPatrolSlot(unitId) {
    if (unitPatrol.has(unitId)) return unitPatrol.get(unitId);
    for (const route of patrolRoutes.values()) {
      if (!route.enabled) continue;
      if (route.waypointIds.length === 0) continue;
      if (route.members.size >= route.unitCap) continue;
      route.members.set(unitId, { pinned: false });
      unitPatrol.set(unitId, route.id);
      return route.id;
    }
    return null;
  }

  // Manually assign units (pinned) to a route (auto-enabling it if paused), undrafting and swapping auto-filled first.
  function assignUnitsToPatrol(routeId, unitIds) {
    const route = patrolRoutes.get(routeId);
    if (!route) return { assigned: [], swappedOut: [], newCap: 0 };
    if (!route.enabled) route.enabled = true;

    const assigned = [];
    for (let i = 0; i < unitIds.length; i++) {
      const uid = unitIds[i];
      setDrafted(uid, false);
      releasePatrolSlot(uid);
      route.members.set(uid, { pinned: true });
      unitPatrol.set(uid, routeId);
      assigned.push(uid);
    }

    const swappedOut = [];
    if (route.members.size > route.unitCap) {
      const over = route.members.size - route.unitCap;
      for (const [memberId, meta] of [...route.members.entries()]) {
        if (swappedOut.length >= over) break;
        if (!meta.pinned) {
          route.members.delete(memberId);
          unitPatrol.delete(memberId);
          swappedOut.push(memberId);
        }
      }
      if (route.members.size > route.unitCap) {
        route.unitCap = route.members.size;
      }
    }

    return { assigned, swappedOut, newCap: route.unitCap };
  }

  // Clean up all autonomous state when a unit dies or is destroyed.
  function releaseUnitAll(unitId) {
    draftedSet.delete(unitId);
    releaseUnitClaim(unitId);
    releaseDepositReservation(unitId);
    releasePatrolSlot(unitId);
  }

  return {
    getPriorityEpoch: () => priorityEpoch,
    isDrafted,
    setDrafted,
    setUnitTypePriority,
    setLocalOverride,
    getEffectiveJobs,
    isJobEnabled,
    decidePartialCargoAction,
    decideCombatReaction,
    exportPriorities,
    importPriorities,
    setMark,
    removeMark,
    claimMark,
    releaseUnitClaim,
    getOpenMarks,
    getMarkClaimants,
    pickBalancedMark,
    rebalanceMarks,
    pickNextMark,
    registerDeposit,
    getIncomingReserved,
    getFreeSpace,
    reserveDeposit,
    releaseDepositReservation,
    findDepositTarget,
    updateDepositStored,
    addWaypoint,
    renameWaypoint,
    removeWaypoint,
    getWaypoint,
    findWaypointAt,
    listWaypoints,
    createPatrolRoute,
    setPatrolRouteEnabled,
    updatePatrolRoute,
    deletePatrolRoute,
    getPatrolRoute,
    listPatrolRoutes,
    claimOpenPatrolSlot,
    assignUnitsToPatrol,
    releasePatrolSlot,
    getUnitPatrolRoute,
    releaseUnitAll,
  };
}
