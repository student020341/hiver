// Lean, DOM-free Struct-of-Arrays ECS with auto-doubling hot pools and optional SparseSet stores.
// Memory layout stays contiguous for swarm updates and direct WebGPU instance buffer packing.

import { INSTANCE_FLOATS } from './shader.js';
export { INSTANCE_FLOATS };

export const ENTITY_KIND_NONE = 0;

export const EntityFlag = Object.freeze({
  SELECTED: 1 << 0,
  MOBILE: 1 << 1,
  BUILDING: 1 << 2,
  HARVESTABLE: 1 << 3,
  LOOSE: 1 << 4,
  FREE_BASE: 1 << 5,
  FREE_MORPH: 1 << 6,
});

export const EntityState = Object.freeze({
  IDLE: 0,
  MOVE: 1,
  HARVEST: 2,
  RETURN: 3,
  ATTACK: 4,
  OFFLOAD: 5,
  BUILD: 6,
  EVAC: 7,
});

// Resize a TypedArray to newCap while preserving existing contents.
function growTypedArray(arr, newCap) {
  const next = new arr.constructor(newCap);
  next.set(arr);
  return next;
}

// Create a packed SparseSet for optional component data attached dynamically to entity IDs.
// Lookup is O(1) via sparse[entityId] while values stay contiguous in dense arrays for iteration.
export function createSparseSet(initialCap = 256, initialDenseCap = 64, makeDense = (cap) => new Float32Array(cap)) {
  const store = {
    sparse: new Int32Array(initialCap).fill(-1),
    entities: new Int32Array(initialDenseCap),
    values: makeDense(initialDenseCap),
    count: 0,

    // Ensure the sparse lookup array can index entity IDs up to newCap - 1.
    growSparse(newCap) {
      if (newCap <= this.sparse.length) return;
      const next = new Int32Array(newCap).fill(-1);
      next.set(this.sparse);
      this.sparse = next;
    },

    // Check whether entityId currently holds an entry in this set.
    has(id) {
      return id >= 0 && id < this.sparse.length && this.sparse[id] !== -1;
    },

    // Read the stored value for entityId (undefined if absent).
    get(id) {
      const idx = this.has(id) ? this.sparse[id] : -1;
      return idx === -1 ? undefined : this.values[idx];
    },

    // Attach or update a component value for entityId, doubling dense storage when full.
    set(id, value) {
      if (id >= this.sparse.length) {
        let nextCap = this.sparse.length || 64;
        while (nextCap <= id) nextCap *= 2;
        this.growSparse(nextCap);
      }
      const existing = this.sparse[id];
      if (existing !== -1) {
        this.values[existing] = value;
        return existing;
      }
      if (this.count >= this.entities.length) {
        const nextDense = Math.max(16, this.entities.length * 2);
        this.entities = growTypedArray(this.entities, nextDense);
        if (Array.isArray(this.values)) {
          this.values.length = nextDense;
        } else {
          this.values = growTypedArray(this.values, nextDense);
        }
      }
      const idx = this.count++;
      this.entities[idx] = id;
      this.values[idx] = value;
      this.sparse[id] = idx;
      return idx;
    },

    // Detach entityId in O(1) via swap-remove so dense arrays stay tightly packed.
    remove(id) {
      if (!this.has(id)) return false;
      const idx = this.sparse[id];
      const last = --this.count;
      if (idx !== last) {
        const movedId = this.entities[last];
        this.entities[idx] = movedId;
        this.values[idx] = this.values[last];
        this.sparse[movedId] = idx;
      }
      this.sparse[id] = -1;
      return true;
    },

    // Iterate tightly over every active (entityId, value, denseIdx) entry.
    forEach(fn) {
      for (let i = 0; i < this.count; i++) {
        fn(this.entities[i], this.values[i], i);
      }
    },
  };
  return store;
}

// Create a flat typed-array ECS world starting at initialCap and doubling on overflow.
export function createWorld(initialCap = 1024) {
  const cap = Math.max(16, initialCap);
  const world = {
    cap,
    highWater: 0,
    aliveCount: 0,
    freeList: [],
    optionalSets: [],

    // Identity and categorization pools.
    alive: new Uint8Array(cap),
    gen: new Uint16Array(cap),
    kind: new Uint8Array(cap),
    team: new Uint8Array(cap),
    flags: new Uint16Array(cap),

    // Continuous world transforms (+Y up, +Z forward).
    x: new Float32Array(cap),
    y: new Float32Array(cap),
    z: new Float32Array(cap),
    angle: new Float32Array(cap),

    // Motion and target tracking (targetGen guards against recycled IDs).
    vx: new Float32Array(cap),
    vz: new Float32Array(cap),
    targetX: new Float32Array(cap),
    targetZ: new Float32Array(cap),
    targetId: new Int32Array(cap).fill(-1),
    targetGen: new Uint16Array(cap),

    // Economy and unit state machine fields.
    state: new Uint8Array(cap),
    cargo: new Uint16Array(cap),
    stored: new Uint32Array(cap),
    timer: new Float32Array(cap),

    // Per-instance shader animation channels matching core/shader.js instance layout.
    phase: new Float32Array(cap),
    moveAmt: new Float32Array(cap),
    atkAmt: new Float32Array(cap),
    hurtAmt: new Float32Array(cap),
  };
  return world;
}

// Register an optional SparseSet with the world so it grows and cleans up alongside entities.
export function attachSparseSet(world, makeDense) {
  const set = createSparseSet(world.cap, Math.max(32, world.cap >> 3), makeDense);
  world.optionalSets.push(set);
  return set;
}

// Double all hot typed-array pools and registered SparseSet lookup arrays in place.
export function growWorld(world, minCap = world.cap * 2) {
  let nextCap = world.cap;
  while (nextCap < minCap) nextCap *= 2;
  if (nextCap === world.cap) return world.cap;

  const poolKeys = [
    'alive', 'gen', 'kind', 'team', 'flags',
    'x', 'y', 'z', 'angle',
    'vx', 'vz', 'targetX', 'targetZ', 'targetId', 'targetGen',
    'state', 'cargo', 'stored', 'timer',
    'phase', 'moveAmt', 'atkAmt', 'hurtAmt',
  ];
  for (const key of poolKeys) {
    const prev = world[key];
    const next = growTypedArray(prev, nextCap);
    if (key === 'targetId') next.fill(-1, world.cap);
    world[key] = next;
  }
  for (const set of world.optionalSets) {
    set.growSparse(nextCap);
  }
  world.cap = nextCap;
  return nextCap;
}

// Allocate an entity slot, recycling freed IDs or doubling capacity when full.
export function spawnEntity(world, opts = {}) {
  let id;
  if (world.freeList.length > 0) {
    id = world.freeList.pop();
  } else {
    if (world.highWater >= world.cap) growWorld(world);
    id = world.highWater++;
  }

  world.alive[id] = 1;
  world.aliveCount++;
  world.kind[id] = opts.kind ?? ENTITY_KIND_NONE;
  world.team[id] = opts.team ?? 0;
  world.flags[id] = opts.flags ?? 0;

  world.x[id] = opts.x ?? 0;
  world.y[id] = opts.y ?? 0;
  world.z[id] = opts.z ?? 0;
  world.angle[id] = opts.angle ?? 0;

  world.vx[id] = 0;
  world.vz[id] = 0;
  world.targetX[id] = world.x[id];
  world.targetZ[id] = world.z[id];
  world.targetId[id] = -1;
  world.targetGen[id] = 0;

  world.state[id] = opts.state ?? EntityState.IDLE;
  world.cargo[id] = opts.cargo ?? 0;
  world.stored[id] = opts.stored ?? 0;
  world.timer[id] = 0;

  world.phase[id] = opts.phase ?? ((id * 0.6180339887) % 1) * Math.PI * 2;
  world.moveAmt[id] = 0;
  world.atkAmt[id] = 0;
  world.hurtAmt[id] = 0;

  return id;
}

// Return true if entityId is alive and matches expectedGen (when provided).
export function isEntityAlive(world, id, expectedGen) {
  if (id < 0 || id >= world.highWater || world.alive[id] === 0) return false;
  if (expectedGen !== undefined && world.gen[id] !== expectedGen) return false;
  return true;
}

// Clear a target reference onto an entity safely, storing its current generation token.
export function setEntityTarget(world, id, targetId) {
  if (!isEntityAlive(world, targetId)) {
    world.targetId[id] = -1;
    world.targetGen[id] = 0;
    return false;
  }
  world.targetId[id] = targetId;
  world.targetGen[id] = world.gen[targetId];
  return true;
}

// Free an entity slot, bump its generation counter, and detach any optional SparseSet entries.
export function destroyEntity(world, id) {
  if (id < 0 || id >= world.highWater || world.alive[id] === 0) return false;
  world.alive[id] = 0;
  world.gen[id] = (world.gen[id] + 1) & 0xffff;
  world.kind[id] = ENTITY_KIND_NONE;
  world.team[id] = 0;
  world.flags[id] = 0;
  world.targetId[id] = -1;
  world.targetGen[id] = 0;
  world.aliveCount--;
  for (const set of world.optionalSets) {
    set.remove(id);
  }
  world.freeList.push(id);
  return true;
}

// Write a single entity's 12-float instance record into out at the given instance slot.
function writeInstanceSlot(world, id, out, slot, tintSet) {
  const base = slot * INSTANCE_FLOATS;
  out[base] = world.x[id];
  out[base + 1] = world.y[id];
  out[base + 2] = world.z[id];
  out[base + 3] = world.angle[id];
  out[base + 4] = world.moveAmt[id];
  out[base + 5] = world.atkAmt[id];
  out[base + 6] = world.hurtAmt[id];
  out[base + 7] = world.phase[id];
  const tint = tintSet ? tintSet.get(id) : null;
  if (tint) {
    out[base + 8] = tint[0];
    out[base + 9] = tint[1];
    out[base + 10] = tint[2];
    out[base + 11] = tint[3] ?? 1;
  } else {
    out[base + 8] = 1;
    out[base + 9] = 1;
    out[base + 10] = 1;
    out[base + 11] = 1;
  }
}

// Pack active entities of a given kind into a flat 12-float-per-instance buffer matching core/shader.js:
// [x, y, z, angle, moveAmt, atkAmt, hurtAmt, phase, tintR, tintG, tintB, tintA].
// Optional tintSet maps entity id -> [r, g, b, a] (defaults to white [1, 1, 1, 1]).
export function packInstancesByKind(world, kind, out, tintSet = null) {
  const maxInstances = Math.floor(out.length / INSTANCE_FLOATS);
  let count = 0;
  for (let i = 0; i < world.highWater && count < maxInstances; i++) {
    if (world.alive[i] === 0 || world.kind[i] !== kind) continue;
    writeInstanceSlot(world, i, out, count, tintSet);
    count++;
  }
  return count;
}

// Pack all alive entities into per-kind Float32Array buffers in a single world pass.
// buffersByKind is a Map<kind, Float32Array>; returns a Map<kind, number> of packed counts.
export function packAllInstances(world, buffersByKind, tintSet = null) {
  const counts = new Map();
  const caps = new Map();
  for (const [kind, buf] of buffersByKind) {
    counts.set(kind, 0);
    caps.set(kind, Math.floor(buf.length / INSTANCE_FLOATS));
  }

  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 0) continue;
    const kind = world.kind[i];
    const out = buffersByKind.get(kind);
    if (!out) continue;
    const count = counts.get(kind);
    if (count >= caps.get(kind)) continue;
    writeInstanceSlot(world, i, out, count, tintSet);
    counts.set(kind, count + 1);
  }
  return counts;
}
