// Pure DOM-free RTS control group helpers (slots 1-9) with automatic dead-entity pruning.

export const CONTROL_GROUP_MIN = 1;
export const CONTROL_GROUP_MAX = 9;

// Create an empty control-group store.
export function createControlGroups() {
  return new Map();
}

// Keep only unique, alive entity IDs when a world is provided.
function filterAlive(ids, world) {
  const seen = new Set();
  const out = [];
  for (const id of ids || []) {
    if (!Number.isInteger(id) || id < 0 || seen.has(id)) continue;
    if (world && (id >= world.highWater || world.alive[id] === 0)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

// Assign an entity selection to slot 1-9. Passing an empty list clears the slot.
export function assignControlGroup(groups, slot, ids, world = null) {
  if (slot < CONTROL_GROUP_MIN || slot > CONTROL_GROUP_MAX) return [];
  const alive = filterAlive(ids, world);
  if (alive.length === 0) {
    groups.delete(slot);
    return [];
  }
  groups.set(slot, alive);
  return [...alive];
}

// Recall a control group slot, pruning dead entities and dropping the slot if emptied.
export function recallControlGroup(groups, slot, world = null) {
  const stored = groups.get(slot);
  if (!stored || stored.length === 0) return [];
  const alive = filterAlive(stored, world);
  if (alive.length === 0) {
    groups.delete(slot);
    return [];
  }
  groups.set(slot, alive);
  return [...alive];
}

// Merge a control group's alive entities into an existing selection list.
export function mergeControlGroup(groups, slot, currentIds, world = null) {
  const groupIds = recallControlGroup(groups, slot, world);
  if (groupIds.length === 0) return filterAlive(currentIds, world);
  return filterAlive([...(currentIds || []), ...groupIds], world);
}

// Return [{ slot, count }] sorted by slot for populated groups only.
export function getPopulatedControlGroups(groups, world = null) {
  const list = [];
  for (let slot = CONTROL_GROUP_MIN; slot <= CONTROL_GROUP_MAX; slot++) {
    const alive = recallControlGroup(groups, slot, world);
    if (alive.length > 0) list.push({ slot, count: alive.length });
  }
  return list;
}

// Compute the world [x, z] centroid of a group of alive entities, or null if empty.
export function computeGroupCentroid(world, ids) {
  if (!world || !ids || ids.length === 0) return null;
  let sx = 0;
  let sz = 0;
  let n = 0;
  for (const id of ids) {
    if (id < 0 || id >= world.highWater || world.alive[id] === 0) continue;
    sx += world.x[id];
    sz += world.z[id];
    n++;
  }
  return n > 0 ? [sx / n, sz / n] : null;
}

// Detect whether the same control-group slot was tapped twice within windowMs.
export function createDoubleTapTracker(windowMs = 320) {
  let lastSlot = -1;
  let lastTime = -Infinity;
  return {
    register(slot, nowMs) {
      const hit = slot === lastSlot && nowMs - lastTime <= windowMs;
      lastSlot = hit ? -1 : slot;
      lastTime = hit ? -Infinity : nowMs;
      return hit;
    },
    reset() {
      lastSlot = -1;
      lastTime = -Infinity;
    },
  };
}
