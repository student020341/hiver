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
  const marks = new Map(); // targetId -> { targetId, kind: 'gather'|'haul'|'combat', claimantId: -1|entityId }
  const claimsByUnit = new Map(); // entityId -> targetId
  const unitPriorities = new Map(); // unitType -> { order: string[], enabled: Record<string, boolean> }
  const localOverrides = new Map(); // scopeKey -> { order, enabled } (future platoon/group overrides)
  const deposits = new Map(); // baseId -> { baseId, capacity, stored, reservations: Map<unitId, amount> }
  const unitDeposit = new Map(); // unitId -> baseId

  let priorityEpoch = 0;

  // ---- Draft vs. Autonomous ----

  function isDrafted(entityId) {
    return draftedSet.has(entityId);
  }

  // Mark a unit as DRAFT and immediately release any autonomous mark/base reservations it held.
  function setDrafted(entityId, drafted = true) {
    if (drafted) {
      draftedSet.add(entityId);
      releaseUnitClaim(entityId);
      releaseDepositReservation(entityId);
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

  function setMark(targetId, kind) {
    const existing = marks.get(targetId);
    if (existing && existing.kind === kind) return existing;
    if (existing && existing.claimantId >= 0) claimsByUnit.delete(existing.claimantId);
    const rec = { targetId, kind, claimantId: -1 };
    marks.set(targetId, rec);
    return rec;
  }

  function removeMark(targetId) {
    const rec = marks.get(targetId);
    if (!rec) return false;
    if (rec.claimantId >= 0) claimsByUnit.delete(rec.claimantId);
    marks.delete(targetId);
    return true;
  }

  function claimMark(unitId, targetId) {
    const rec = marks.get(targetId);
    if (!rec) return false;
    if (rec.claimantId >= 0 && rec.claimantId !== unitId) return false;
    releaseUnitClaim(unitId);
    rec.claimantId = unitId;
    claimsByUnit.set(unitId, targetId);
    return true;
  }

  function releaseUnitClaim(unitId) {
    const targetId = claimsByUnit.get(unitId);
    if (targetId === undefined) return false;
    claimsByUnit.delete(unitId);
    const rec = marks.get(targetId);
    if (rec && rec.claimantId === unitId) rec.claimantId = -1;
    return true;
  }

  function getOpenMarks(kind = null) {
    const out = [];
    for (const rec of marks.values()) {
      if (rec.claimantId >= 0) continue;
      if (kind && rec.kind !== kind) continue;
      out.push(rec);
    }
    return out;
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

  // Clean up all autonomous state when a unit dies or is destroyed.
  function releaseUnitAll(unitId) {
    draftedSet.delete(unitId);
    releaseUnitClaim(unitId);
    releaseDepositReservation(unitId);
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
    pickNextMark,
    registerDeposit,
    getIncomingReserved,
    getFreeSpace,
    reserveDeposit,
    releaseDepositReservation,
    findDepositTarget,
    updateDepositStored,
    releaseUnitAll,
  };
}
