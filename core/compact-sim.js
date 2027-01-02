// Pure, DOM/GPU-free off-screen compact map simulation.
// Evaluates faction combat power in O(kinds), spatial coverage ratios, 1.0s leave grace,
// passive worker gathering, and coverage-driven abstract encounter attrition.

import { hexKey } from './hex.js';

// Compute deterministic O(kinds) faction combat power weighted by HP, DPS, and combat role.
export function computeFactionCombatPower(countsByKind, statsByKind) {
  if (!countsByKind || !statsByKind) return 0;
  let total = 0;
  for (const [kind, rawCount] of Object.entries(countsByKind)) {
    const count = Number(rawCount);
    if (!Number.isFinite(count) || count <= 0) continue;
    const st = statsByKind[kind];
    if (!st) continue;
    const maxHp = st.maxHp > 0 ? st.maxHp : 0;
    const dps = st.atkDamage > 0 && st.atkCooldown > 0 ? st.atkDamage / st.atkCooldown : 0;
    const roleWeight = st.isCombat === false ? 0.22 : 1.0;
    total += Math.floor(count) * (maxHp * 0.25 + dps * 4.5) * roleWeight;
  }
  return total;
}

// Compute normalized [0, 1] fraction of walkable hex cells covered within radiusCells of positions.
export function computeCoverageRatio(positions, totalWalkableCells, radiusCells = 2.5) {
  if (!Array.isArray(positions) || positions.length === 0) return 0;
  if (!Number.isFinite(totalWalkableCells) || totalWalkableCells <= 0) return 0;
  const lim = Math.max(0, Math.ceil(radiusCells));
  const covered = new Set();

  for (let i = 0; i < positions.length; i++) {
    const pos = positions[i];
    if (!Array.isArray(pos) || pos.length < 2) continue;
    const cq = pos[0];
    const cr = pos[1];
    for (let dq = -lim; dq <= lim; dq++) {
      for (let dr = -lim; dr <= lim; dr++) {
        const dist = (Math.abs(dq) + Math.abs(dq + dr) + Math.abs(dr)) * 0.5;
        if (dist <= radiusCells) covered.add(hexKey(cq + dq, cr + dr));
      }
    }
  }
  return Math.min(1, covered.size / totalWalkableCells);
}

// Count non-building mobile units in a kind->count dictionary.
function countMobileUnits(counts, statsByKind) {
  if (!counts) return 0;
  let total = 0;
  for (const [k, raw] of Object.entries(counts)) {
    if (statsByKind?.[k]?.isBuilding) continue;
    if (raw > 0) total += raw;
  }
  return total;
}

// Subtract gathered yield proportionally across stored resource nodes so totals stay synchronized.
function trimNodes(nodes, gathered) {
  if (!Array.isArray(nodes) || nodes.length === 0 || gathered <= 0) return;
  let prevTotal = 0;
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i] && nodes[i].amount > 0) prevTotal += nodes[i].amount;
  }
  if (prevTotal <= 0) return;

  let left = gathered;
  for (let i = 0; i < nodes.length && left > 0; i++) {
    const node = nodes[i];
    if (!node || node.amount <= 0) continue;
    const share = i === nodes.length - 1
      ? left
      : Math.min(node.amount, Math.round((node.amount / prevTotal) * gathered));
    const take = Math.min(node.amount, Math.min(left, share));
    node.amount -= take;
    left -= take;
  }
  for (let i = 0; i < nodes.length && left > 0; i++) {
    const node = nodes[i];
    if (!node || node.amount <= 0) continue;
    const take = Math.min(node.amount, left);
    node.amount -= take;
    left -= take;
  }
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (!nodes[i] || nodes[i].amount <= 0) nodes.splice(i, 1);
  }
}

// Remove one mobile casualty from counts and trim a matching outer entity snapshot if present.
function removeCasualty(compact, counts, statsByKind, team, preferWorker) {
  if (!counts) return false;
  let chosen = null;

  for (const [k, raw] of Object.entries(counts)) {
    if (raw <= 0 || statsByKind?.[k]?.isBuilding) continue;
    const isWorker = Boolean(statsByKind?.[k]?.isWorker);
    const isCombat = statsByKind?.[k]?.isCombat === true;
    if (preferWorker && isWorker) { chosen = k; break; }
    if (!preferWorker && isCombat) { chosen = k; break; }
    if (chosen === null) chosen = k;
  }
  if (chosen === null) return false;

  counts[chosen] = Math.max(0, (counts[chosen] || 0) - 1);
  if (Array.isArray(compact.entities) && compact.entities.length > 0) {
    for (let i = compact.entities.length - 1; i >= 0; i--) {
      const e = compact.entities[i];
      if (e && e.team === team && e.kind === chosen) {
        compact.entities.splice(i, 1);
        break;
      }
    }
  }
  return true;
}

// Advance one abstract tick on a compacted inactive map snapshot.
// Obeys the 1.0s leave grace period, gathers resources smoothly, and resolves coverage encounters.
export function stepCompactMapAbstractTick(
  compact,
  dt,
  {
    statsByKind = {},
    gatherRatePerWorker = 4.5,
    encounterBaseRate = 0.22,
  } = {},
) {
  if (!compact || dt <= 0) return { ran: false, gathered: 0, encounter: false };

  if (compact.graceRemaining > 0) {
    compact.graceRemaining = Math.max(0, compact.graceRemaining - dt);
    return { ran: false, gathered: 0, encounter: false };
  }

  // Passive worker harvesting when at least one base and remaining deposit yield exist.
  let workers = 0;
  if (compact.playerCounts) {
    for (const [k, raw] of Object.entries(compact.playerCounts)) {
      if (raw > 0 && statsByKind?.[k]?.isWorker) workers += raw;
    }
  }

  let gathered = 0;
  if (workers > 0 && compact.playerBases > 0 && compact.remainingResources > 0) {
    compact.gatherAccum = (compact.gatherAccum || 0) + workers * gatherRatePerWorker * dt;
    const whole = Math.floor(compact.gatherAccum);
    if (whole > 0) {
      gathered = Math.min(compact.remainingResources, whole);
      compact.gatherAccum -= whole;
      compact.remainingResources -= gathered;
      compact.bank = (compact.bank || 0) + gathered;
      trimNodes(compact.nodes, gathered);
    }
  }

  // Coverage-driven encounter cadence with combat-power ratio attrition.
  let encounter = false;
  let pTotal = countMobileUnits(compact.playerCounts, statsByKind);
  let eTotal = countMobileUnits(compact.enemyCounts, statsByKind);
  let pPower = compact.playerCombatPower || 0;
  let ePower = compact.enemyCombatPower || 0;

  if (pTotal > 0 && eTotal > 0 && ePower > 0 && compact.playerCoverage > 0 && compact.enemyCoverage > 0) {
    const rate = encounterBaseRate * compact.playerCoverage * compact.enemyCoverage * 4.0;
    compact.encounterAccum = (compact.encounterAccum || 0) + rate * dt;

    while (compact.encounterAccum >= 1.0 && pTotal > 0 && eTotal > 0 && ePower > 0) {
      compact.encounterAccum -= 1.0;
      encounter = true;
      compact.underAttack = true;

      const ratio = pPower / Math.max(1, pPower + ePower);
      if (ratio < 0.55) {
        const loss = ratio < 0.25 ? 2 : 1;
        const preferWorker = ratio < 0.35;
        for (let i = 0; i < loss; i++) {
          if (!removeCasualty(compact, compact.playerCounts, statsByKind, 1, preferWorker)) break;
        }
      }
      if (ratio > 0.45) {
        const loss = ratio > 0.75 ? 2 : 1;
        for (let i = 0; i < loss; i++) {
          if (!removeCasualty(compact, compact.enemyCounts, statsByKind, 2, false)) break;
        }
      }

      compact.playerCombatPower = computeFactionCombatPower(compact.playerCounts, statsByKind);
      compact.enemyCombatPower = computeFactionCombatPower(compact.enemyCounts, statsByKind);
      pPower = compact.playerCombatPower;
      ePower = compact.enemyCombatPower;
      pTotal = countMobileUnits(compact.playerCounts, statsByKind);
      eTotal = countMobileUnits(compact.enemyCounts, statsByKind);
    }
  }

  return { ran: true, gathered, encounter };
}
