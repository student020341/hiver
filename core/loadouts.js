// Pure, DOM/GPU-free 8-slot loadout preset manager with soft-lock floor and debt repayment.
// Slots 0..5 are named user presets; slot 6 tracks Last Deployed; slot 7 tracks Last Returned.

export const MAX_PRESET_SLOTS = 6;
export const SLOT_LAST_DEPLOYED = 6;
export const SLOT_LAST_RETURNED = 7;

// Return a clean map containing only positive integer unit counts.
function sanitizeCounts(counts) {
  const out = {};
  if (!counts || typeof counts !== 'object') return out;
  for (const [k, raw] of Object.entries(counts)) {
    const n = Number(raw);
    if (!Number.isFinite(n)) continue;
    const whole = Math.floor(n);
    if (whole > 0) out[k] = whole;
  }
  return out;
}

// Create an 8-slot loadout manager with shortfall checks and free-fallback debt accounting.
export function createLoadoutManager({
  defaultSlots = [],
  unitCosts = {},
  freeFallbackKind = null,
} = {}) {
  const costs = { ...unitCosts };
  const slots = [];

  for (let i = 0; i < MAX_PRESET_SLOTS; i++) {
    const def = Array.isArray(defaultSlots) ? defaultSlots[i] : null;
    slots.push({
      index: i,
      name: (def && typeof def.name === 'string' && def.name.trim()) ? def.name.trim() : `Preset ${i + 1}`,
      kind: 'preset',
      counts: sanitizeCounts(def?.counts),
    });
  }
  slots.push({ index: SLOT_LAST_DEPLOYED, name: 'Last Deployed', kind: 'last-deployed', counts: {} });
  slots.push({ index: SLOT_LAST_RETURNED, name: 'Last Returned', kind: 'last-returned', counts: {} });

  // Return a defensive deep clone of all 8 loadout slots.
  function listSlots() {
    return slots.map((s) => ({
      index: s.index,
      name: s.name,
      kind: s.kind,
      counts: { ...s.counts },
    }));
  }

  // Update a named preset slot (0..5) with sanitized positive integer counts.
  function savePreset(index, name, counts) {
    if (!Number.isInteger(index) || index < 0 || index >= MAX_PRESET_SLOTS) return null;
    const slot = slots[index];
    if (typeof name === 'string' && name.trim()) slot.name = name.trim();
    slot.counts = sanitizeCounts(counts);
    return { index: slot.index, name: slot.name, kind: slot.kind, counts: { ...slot.counts } };
  }

  // Record the most recently deployed composition in slot 6.
  function recordLastDeployed(counts) {
    const slot = slots[SLOT_LAST_DEPLOYED];
    slot.counts = sanitizeCounts(counts);
    return { index: slot.index, name: slot.name, kind: slot.kind, counts: { ...slot.counts } };
  }

  // Record the most recently returned composition in slot 7.
  function recordLastReturned(counts) {
    const slot = slots[SLOT_LAST_RETURNED];
    slot.counts = sanitizeCounts(counts);
    return { index: slot.index, name: slot.name, kind: slot.kind, counts: { ...slot.counts } };
  }

  // Evaluate affordability, shortfall, and the soft-lock free fallback unit grant.
  function evaluateLoadout(counts, vaultBalance, freeDebt = 0) {
    const cleanCounts = sanitizeCounts(counts);
    const balance = Math.max(0, Number.isFinite(vaultBalance) ? vaultBalance : 0);
    let totalCost = 0;
    let totalUnits = 0;

    for (const [k, n] of Object.entries(cleanCounts)) {
      totalUnits += n;
      totalCost += n * (costs[k] || 0);
    }

    const canAfford = totalUnits > 0 && balance >= totalCost;
    const shortfall = Math.max(0, totalCost - balance);
    const minUnitCost = freeFallbackKind ? (costs[freeFallbackKind] || 0) : 0;

    if (freeFallbackKind && !canAfford && balance < minUnitCost) {
      return {
        totalCost,
        shortfall,
        canAfford: false,
        usesFreeFloor: true,
        grantedCounts: { [freeFallbackKind]: 1 },
        addedDebt: minUnitCost,
        effectiveCost: 0,
      };
    }

    return {
      totalCost,
      shortfall,
      canAfford,
      usesFreeFloor: false,
      grantedCounts: cleanCounts,
      addedDebt: 0,
      effectiveCost: canAfford ? totalCost : 0,
    };
  }

  // Deposit positive amount into vault, repaying outstanding freeDebt before crediting balance.
  function applyVaultDeposit(vaultBalance, freeDebt, amount) {
    const curBalance = Math.max(0, Number.isFinite(vaultBalance) ? vaultBalance : 0);
    const curDebt = Math.max(0, Number.isFinite(freeDebt) ? freeDebt : 0);
    const deposit = Math.max(0, Number.isFinite(amount) ? amount : 0);
    const debtPaid = Math.min(curDebt, deposit);
    const netCredited = deposit - debtPaid;

    return {
      vaultBalance: curBalance + netCredited,
      freeDebt: curDebt - debtPaid,
      debtPaid,
      netCredited,
    };
  }

  // Serialize all 8 slots into plain JSON-safe state.
  function exportState() {
    return { slots: listSlots() };
  }

  // Restore saved slot names and counts from plain JSON state.
  function importState(data) {
    if (!data || !Array.isArray(data.slots)) return;
    for (const saved of data.slots) {
      if (!saved || !Number.isInteger(saved.index)) continue;
      if (saved.index < 0 || saved.index >= slots.length) continue;
      const slot = slots[saved.index];
      if (slot.kind === 'preset' && typeof saved.name === 'string' && saved.name.trim()) {
        slot.name = saved.name.trim();
      }
      slot.counts = sanitizeCounts(saved.counts);
    }
  }

  return {
    listSlots,
    savePreset,
    recordLastDeployed,
    recordLastReturned,
    evaluateLoadout,
    applyVaultDeposit,
    exportState,
    importState,
  };
}
