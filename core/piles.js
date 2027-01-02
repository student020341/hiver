// Pure, DOM/GPU-free budgeted corpse decay and spatial pile-merging system.
// Uses createFlatSpatialGrid from ./steering.js so merge scans stay strictly bounded per frame.

import { createFlatSpatialGrid } from './steering.js';

export const DEFAULT_PILE_CONFIG = Object.freeze({
  decayIntervalSec: 10,
  initialGraceTicks: 1,
  decayStepRatio: 0.1,
  floorRatio: 0.1,
  floorGraceTicks: 2,
  corpseSettleTicks: 1,
  looseMergeRadius: 1.2,
  corpseMergeRadius: 1.6,
  maxScanPerFrame: 16,
});

// Reduce a two-channel { crystal, meat } pool by amount, proportionally with exact integer sum.
function subtractSalvage(salvage, amount) {
  const total = salvage.crystal + salvage.meat;
  if (total <= 0 || amount <= 0) return;
  const toRemove = Math.min(amount, total);
  if (salvage.crystal === 0) {
    salvage.meat -= toRemove;
    return;
  }
  if (salvage.meat === 0) {
    salvage.crystal -= toRemove;
    return;
  }
  let takeCrystal = Math.round((toRemove * salvage.crystal) / total);
  if (takeCrystal > salvage.crystal) takeCrystal = salvage.crystal;
  let takeMeat = toRemove - takeCrystal;
  if (takeMeat > salvage.meat) {
    takeMeat = salvage.meat;
    takeCrystal = toRemove - takeMeat;
  }
  salvage.crystal -= takeCrystal;
  salvage.meat -= takeMeat;
}

// Drain up to `need` units from a single channel of `pool`, adding into `taken`.
function pullChannel(pool, taken, key, need) {
  if (need <= 0) return 0;
  const avail = pool[key];
  if (avail <= 0) return 0;
  const amt = Math.min(avail, need);
  pool[key] -= amt;
  taken[key] += amt;
  return amt;
}

// Create a pile system managing corpse salvage decay, cargo-first harvesting, and budgeted merges.
export function createPileSystem(opts = {}) {
  const cfg = { ...DEFAULT_PILE_CONFIG, ...opts };
  const corpses = new Map(); // id -> corpse record
  const loose = new Map(); // id -> loose record

  const looseGrid = createFlatSpatialGrid(Math.max(0.5, cfg.looseMergeRadius), 2048, 128);
  const corpseGrid = createFlatSpatialGrid(Math.max(0.5, cfg.corpseMergeRadius), 2048, 128);
  let looseGridDirty = false;
  let corpseGridDirty = false;

  let decayAccum = 0;
  let scanCursor = 0;
  let candidates = []; // Array<{ type: 'loose' | 'corpse', id: number }>
  let candidatesDirty = false;

  // Rebuild the dynamic loose spatial grid when dirty.
  function syncLooseGrid() {
    if (!looseGridDirty) return;
    looseGrid.clear();
    for (const rec of loose.values()) {
      if (!rec.isStatic) looseGrid.insert(rec.id, rec.x, rec.z);
    }
    looseGridDirty = false;
  }

  // Rebuild the settled corpse spatial grid when dirty.
  function syncCorpseGrid() {
    if (!corpseGridDirty) return;
    corpseGrid.clear();
    for (const rec of corpses.values()) {
      if (rec.settled) corpseGrid.insert(rec.id, rec.x, rec.z);
    }
    corpseGridDirty = false;
  }

  // Rebuild the round-robin merge candidate list when dirty.
  function syncCandidates() {
    if (!candidatesDirty) return;
    const next = [];
    for (const rec of loose.values()) {
      if (!rec.isStatic) next.push({ type: 'loose', id: rec.id });
    }
    for (const rec of corpses.values()) {
      if (rec.settled) next.push({ type: 'corpse', id: rec.id });
    }
    candidates = next;
    if (candidates.length === 0) scanCursor = 0;
    else scanCursor %= candidates.length;
    candidatesDirty = false;
  }

  // ---- Corpse Records ----

  function registerCorpse(id, { x = 0, z = 0, cargo = {}, salvage = {} } = {}) {
    const cCrystal = Math.max(0, Math.floor(cargo.crystal || 0));
    const cMeat = Math.max(0, Math.floor(cargo.meat || 0));
    const sCrystal = Math.max(0, Math.floor(salvage.crystal || 0));
    const sMeat = Math.max(0, Math.floor(salvage.meat || 0));
    const initialSalvage = sCrystal + sMeat;
    const settled = cfg.corpseSettleTicks <= 0;
    const rec = {
      id,
      x,
      z,
      cargo: { crystal: cCrystal, meat: cMeat },
      salvage: { crystal: sCrystal, meat: sMeat },
      initialSalvage,
      ticksElapsed: 0,
      atFloorTicks: 0,
      settled,
    };
    corpses.set(id, rec);
    if (settled) {
      corpseGridDirty = true;
      candidatesDirty = true;
    }
    return rec;
  }

  function unregisterCorpse(id) {
    if (!corpses.delete(id)) return false;
    corpseGridDirty = true;
    candidatesDirty = true;
    return true;
  }

  function getCorpse(id) {
    return corpses.get(id) ?? null;
  }

  function getCorpseCount() {
    return corpses.size;
  }

  function listCorpseIds() {
    return [...corpses.keys()];
  }

  // Harvest up to maxAmount from a corpse: non-decaying cargo FIRST, then salvage.
  function harvestCorpse(id, maxAmount) {
    const rec = corpses.get(id);
    if (!rec) {
      return { taken: { crystal: 0, meat: 0 }, totalTaken: 0, depleted: true };
    }
    let rem = Math.max(0, Math.floor(maxAmount));
    const taken = { crystal: 0, meat: 0 };

    rem -= pullChannel(rec.cargo, taken, 'crystal', rem);
    rem -= pullChannel(rec.cargo, taken, 'meat', rem);
    rem -= pullChannel(rec.salvage, taken, 'crystal', rem);
    rem -= pullChannel(rec.salvage, taken, 'meat', rem);

    const totalTaken = taken.crystal + taken.meat;
    const left = rec.cargo.crystal + rec.cargo.meat + rec.salvage.crystal + rec.salvage.meat;
    const depleted = left <= 0;
    if (depleted) {
      unregisterCorpse(id);
    }
    return { taken, totalTaken, depleted };
  }

  // Advance corpse decay timers and emit decayed/expired events (spilling intact cargo on expiry).
  function stepDecay(dt) {
    if (dt > 0) decayAccum += dt;
    let ticksRan = 0;
    const decayedIds = [];
    const expired = [];

    while (decayAccum + 1e-9 >= cfg.decayIntervalSec) {
      decayAccum = Math.max(0, decayAccum - cfg.decayIntervalSec);
      ticksRan++;

      const ids = [...corpses.keys()];
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const rec = corpses.get(id);
        if (!rec) continue;

        rec.ticksElapsed++;
        if (!rec.settled && rec.ticksElapsed >= cfg.corpseSettleTicks) {
          rec.settled = true;
          corpseGridDirty = true;
          candidatesDirty = true;
        }

        if (rec.ticksElapsed <= cfg.initialGraceTicks) continue;

        const floorAmt = rec.initialSalvage === 0 ? 0 : Math.max(1, Math.round(rec.initialSalvage * cfg.floorRatio));
        const curSalvage = rec.salvage.crystal + rec.salvage.meat;
        const stepAmt = rec.initialSalvage === 0 ? 0 : Math.max(1, Math.round(rec.initialSalvage * cfg.decayStepRatio));

        if (curSalvage > floorAmt) {
          subtractSalvage(rec.salvage, Math.min(stepAmt, curSalvage - floorAmt));
          decayedIds.push(id);
        } else {
          rec.atFloorTicks++;
          if (rec.atFloorTicks > cfg.floorGraceTicks) {
            const spillCargo = { crystal: rec.cargo.crystal, meat: rec.cargo.meat };
            corpses.delete(id);
            corpseGridDirty = true;
            candidatesDirty = true;
            expired.push({ id, x: rec.x, z: rec.z, spillCargo });
          }
        }
      }
    }

    return { ticksRan, decayedIds, expired };
  }

  // ---- Loose Records ----

  function registerLoose(id, { x = 0, z = 0, resource = 'crystal', amount = 0, isStatic = false } = {}) {
    const rec = {
      id,
      x,
      z,
      resource,
      amount: Math.max(0, Math.floor(amount)),
      isStatic: Boolean(isStatic),
    };
    loose.set(id, rec);
    if (!rec.isStatic) {
      looseGridDirty = true;
      candidatesDirty = true;
    }
    return rec;
  }

  function updateLooseAmount(id, amount) {
    const rec = loose.get(id);
    if (!rec) return false;
    rec.amount = Math.max(0, Math.floor(amount));
    return true;
  }

  function unregisterLoose(id) {
    if (!loose.delete(id)) return false;
    looseGridDirty = true;
    candidatesDirty = true;
    return true;
  }

  function getLoose(id) {
    return loose.get(id) ?? null;
  }

  function getLooseCount() {
    return loose.size;
  }

  function listLooseIds() {
    return [...loose.keys()];
  }

  // ---- Budgeted Round-Robin Merging ----

  // Merge up to maxScan eligible candidates (dynamic loose drops & settled corpses) per call.
  function stepMergeBudget(maxScan = cfg.maxScanPerFrame) {
    const budget = Math.max(0, Math.floor(maxScan));
    const looseMerges = [];
    const corpseMerges = [];
    let scanned = 0;

    syncCandidates();
    if (budget === 0 || candidates.length === 0) {
      return { scanned: 0, looseMerges, corpseMerges };
    }

    syncLooseGrid();
    syncCorpseGrid();

    const looseRSq = cfg.looseMergeRadius * cfg.looseMergeRadius;
    const corpseRSq = cfg.corpseMergeRadius * cfg.corpseMergeRadius;
    const total = candidates.length;
    const steps = Math.min(budget, total);

    for (let s = 0; s < steps; s++) {
      const idx = (scanCursor + s) % total;
      const cand = candidates[idx];
      scanned++;

      if (cand.type === 'loose') {
        const rec = loose.get(cand.id);
        if (!rec || rec.isStatic) continue;

        let bestDonor = null;
        let bestDSq = looseRSq + 1e-9;
        looseGrid.forEachInRadius(rec.x, rec.z, cfg.looseMergeRadius, (otherId) => {
          if (otherId === rec.id) return;
          const other = loose.get(otherId);
          if (!other || other.isStatic || other.resource !== rec.resource) return;
          const dx = other.x - rec.x;
          const dz = other.z - rec.z;
          const dSq = dx * dx + dz * dz;
          if (dSq <= looseRSq && dSq < bestDSq) {
            bestDSq = dSq;
            bestDonor = other;
          }
        });

        if (bestDonor) {
          rec.amount += bestDonor.amount;
          unregisterLoose(bestDonor.id);
          looseMerges.push({
            intoId: rec.id,
            fromId: bestDonor.id,
            resource: rec.resource,
            amount: rec.amount,
          });
        }
      } else {
        const rec = corpses.get(cand.id);
        if (!rec || !rec.settled) continue;

        let bestDonor = null;
        let bestDSq = corpseRSq + 1e-9;
        corpseGrid.forEachInRadius(rec.x, rec.z, cfg.corpseMergeRadius, (otherId) => {
          if (otherId === rec.id) return;
          const other = corpses.get(otherId);
          if (!other || !other.settled) return;
          const dx = other.x - rec.x;
          const dz = other.z - rec.z;
          const dSq = dx * dx + dz * dz;
          if (dSq <= corpseRSq && dSq < bestDSq) {
            bestDSq = dSq;
            bestDonor = other;
          }
        });

        if (bestDonor) {
          rec.cargo.crystal += bestDonor.cargo.crystal;
          rec.cargo.meat += bestDonor.cargo.meat;
          rec.salvage.crystal += bestDonor.salvage.crystal;
          rec.salvage.meat += bestDonor.salvage.meat;
          rec.initialSalvage += bestDonor.initialSalvage;
          // Preserve the safer (less decayed) decay clock across merged corpses.
          rec.ticksElapsed = Math.min(rec.ticksElapsed, bestDonor.ticksElapsed);
          rec.atFloorTicks = Math.min(rec.atFloorTicks, bestDonor.atFloorTicks);
          unregisterCorpse(bestDonor.id);
          corpseMerges.push({ intoId: rec.id, fromId: bestDonor.id });
        }
      }
    }

    scanCursor = (scanCursor + steps) % total;
    return { scanned, looseMerges, corpseMerges };
  }

  return {
    config: cfg,
    registerCorpse,
    unregisterCorpse,
    getCorpse,
    getCorpseCount,
    listCorpseIds,
    harvestCorpse,
    stepDecay,
    registerLoose,
    updateLooseAmount,
    unregisterLoose,
    getLoose,
    getLooseCount,
    listLooseIds,
    stepMergeBudget,
  };
}
