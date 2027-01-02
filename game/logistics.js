// Pure, DOM/GPU-free headless colony logistics simulation for the proto faction.
// Composes core ECS, cached hex flow fields, per-faction budgeted brain queue, and zone/mark/deposit stores.

import {
  EntityState,
  attachSparseSet,
  createWorld,
  spawnEntity,
  destroyEntity,
  isEntityAlive,
  setEntityTarget,
} from '../core/ecs.js';
import { HEX_RADIUS, hexToWorld, worldToHex } from '../core/hex.js';
import { expandMapTiles } from '../core/map.js';
import {
  createSteeringStore,
  assignSteeredGoal,
  assignGroupFlowGoal,
  clearSteeredGoal,
  pickApproachPoint,
  tickSteering,
} from '../core/steering.js';
import { createBrainScheduler } from '../core/brain-queue.js';
import { createZonesStore } from '../core/zones.js';
import {
  ProtoKind,
  ResourceKind,
  RESOURCE_TINTS,
  PROTO_ARCHETYPES,
} from './data/proto.js';

export const FACTION_ID = 'proto';
export const BUILD_BASE_COST = 50;
export const BUILD_BASE_DURATION = 2.5;
export const DEFAULT_RESPAWN_DELAY = 3.0;

const HAUL_ARRIVE_DIST = 0.75;
const GATHER_ARRIVE_DIST = 1.25;
const DEPOSIT_ARRIVE_DIST = 1.65;
const BUILD_ARRIVE_DIST = 1.45;
const WAIT_DEPOSIT_RETRY_SEC = 1.0;

// Sum both resource channels in a { crystal, meat } bag.
export function getTotalBag(bag) {
  if (!bag) return 0;
  return (bag.crystal || 0) + (bag.meat || 0);
}

// Compute planar Euclidean distance between two coordinates.
function dist2D(ax, az, bx, bz) {
  return Math.hypot(ax - bx, az - bz);
}

// Compute planar distance between two entities in world.
function distEntities(world, a, b) {
  return Math.hypot(world.x[a] - world.x[b], world.z[a] - world.z[b]);
}

// Remove a mark from both zones and the mirrored markKinds map.
function removeEntityMark(sim, targetId) {
  sim.markKinds.delete(targetId);
  sim.zones.removeMark(targetId);
}

// Set or replace a mark in both zones and the mirrored markKinds map.
function setEntityMark(sim, targetId, kind) {
  sim.zones.setMark(targetId, kind);
  sim.markKinds.set(targetId, kind);
}

// Clear a scout's active target reference and job phase cleanly.
function resetJobTarget(sim, scoutId, phase = 'idle') {
  const job = sim.jobs.get(scoutId);
  if (!job) return;
  job.phase = phase;
  job.targetId = -1;
  job.targetGen = 0;
  job.harvestTimer = 0;
  sim.world.targetId[scoutId] = -1;
  sim.world.targetGen[scoutId] = 0;
}

// Enqueue an event-driven decision request for scoutId while preventing duplicate queued entries.
function enqueueDecision(sim, scoutId, lane, type) {
  if (!isEntityAlive(sim.world, scoutId)) return false;
  if (sim.world.kind[scoutId] !== ProtoKind.SCOUT) return false;
  if (sim.zones.isDrafted(scoutId) && type !== 'reeval') return false;

  const isHigh = lane === 'high';
  if (isHigh) {
    if (sim.pendingHigh.has(scoutId)) return false;
  } else if (sim.pendingBg.has(scoutId) || sim.pendingHigh.has(scoutId)) {
    return false;
  }

  const res = sim.brain.enqueue(FACTION_ID, isHigh ? 'high' : 'background', { scoutId, type });
  if (res.accepted) {
    sim.retryTimers.delete(scoutId);
    if (isHigh) sim.pendingHigh.add(scoutId);
    else sim.pendingBg.add(scoutId);
    sim.queuedSet.add(scoutId);
    return true;
  }

  sim.retryTimers.set(scoutId, {
    lane: isHigh ? 'high' : 'background',
    type,
    remaining: res.retryDelay,
  });
  return false;
}

// Remove scoutId from queued tracking once its request has been popped by brain.drainFaction.
function finishQueuedFlag(sim, scoutId, priority) {
  if (priority === 'high') sim.pendingHigh.delete(scoutId);
  else sim.pendingBg.delete(scoutId);
  if (!sim.pendingHigh.has(scoutId) && !sim.pendingBg.has(scoutId)) {
    sim.queuedSet.delete(scoutId);
  }
}

// Wake all idle autonomous scouts (for example after new marks are painted).
function nudgeIdleScouts(sim, lane = 'background') {
  for (let i = 0; i < sim.scoutIds.length; i++) {
    const id = sim.scoutIds[i];
    if (!isEntityAlive(sim.world, id) || sim.zones.isDrafted(id)) continue;
    const job = sim.jobs.get(id);
    if (!job || job.buildOrder) continue;
    if (job.phase === 'idle') {
      enqueueDecision(sim, id, lane, 'find-job');
    }
  }
}

// Wake scouts stalled in wait_deposit via the high lane when storage frees up or a base is built.
function wakeWaitingDepositScouts(sim) {
  for (let i = 0; i < sim.scoutIds.length; i++) {
    const id = sim.scoutIds[i];
    if (!isEntityAlive(sim.world, id) || sim.zones.isDrafted(id)) continue;
    const job = sim.jobs.get(id);
    if (!job || job.buildOrder) continue;
    if (job.phase === 'wait_deposit') {
      sim.retryTimers.delete(id);
      job.phase = 'idle';
      enqueueDecision(sim, id, 'high', 'find-job');
    }
  }
}

// Return true if axial cell (q, r) is walkable and clear for a new Base footprint.
export function isValidBuildSite(sim, q, r) {
  const baseArch = PROTO_ARCHETYPES[ProtoKind.BASE];
  return sim.steer.navGrid.isCellClear(q, r, baseArch.steerRadius);
}

// Deduct crystal cost from sim.bank first, spilling over to stored bases if needed.
function deductCrystalCost(sim, cost) {
  if (cost <= 0) return true;
  let available = sim.bank.crystal;
  for (const base of sim.bases.values()) {
    available += base.bag.crystal;
  }
  if (available < cost) return false;

  let remaining = cost;
  const fromBank = Math.min(sim.bank.crystal, remaining);
  sim.bank.crystal -= fromBank;
  remaining -= fromBank;

  let freedAny = false;
  if (remaining > 0) {
    for (const base of sim.bases.values()) {
      if (remaining <= 0) break;
      const take = Math.min(base.bag.crystal, remaining);
      if (take <= 0) continue;
      base.bag.crystal -= take;
      remaining -= take;
      const total = getTotalBag(base.bag);
      sim.world.stored[base.id] = total;
      sim.zones.updateDepositStored(base.id, total, (uid) => distEntities(sim.world, uid, base.id));
      freedAny = true;
    }
  }
  if (freedAny) wakeWaitingDepositScouts(sim);
  return true;
}

// Notify a respawn group that one of its live members was collected or depleted.
function decrementRespawnGroup(sim, entityId) {
  const groupId = sim.groupMembership.get(entityId);
  if (!groupId) return;
  const group = sim.respawnGroups.get(groupId);
  if (!group) return;
  group.alive = Math.max(0, group.alive - 1);
  if (group.alive === 0 && group.timer <= 0) {
    group.timer = group.respawnDelay;
  }
}

// Collect walkable clear tiles inside a zone (fallback to all clear map tiles if none).
function getClearCellsForZone(sim, cells, clearance) {
  const out = [];
  if (Array.isArray(cells)) {
    for (const [q, r] of cells) {
      if (sim.steer.navGrid.isCellClear(q, r, clearance)) {
        out.push([q, r]);
      }
    }
  }
  return out;
}

// Populate all entities belonging to a respawn group and optionally auto-mark them.
function populateRespawnGroup(sim, group) {
  const spawned = [];
  if (group.kind === 'loose') {
    const looseArch = PROTO_ARCHETYPES[ProtoKind.LOOSE];
    const pool = getClearCellsForZone(sim, group.cells, looseArch.steerRadius + 0.05);
    const fallback = pool.length > 0 ? pool : group.cells;
    if (!fallback || fallback.length === 0) return spawned;

    for (let i = 0; i < group.count; i++) {
      const cell = fallback[i % fallback.length];
      const [cx, cz] = hexToWorld(cell[0], cell[1], HEX_RADIUS);
      const ring = Math.floor(i / fallback.length);
      const a = i * 2.39996323;
      const jitter = ring === 0 ? 0.16 : Math.min(0.55, 0.24 + ring * 0.14);
      const res = i % 2 === 0 ? ResourceKind.CRYSTAL : ResourceKind.MEAT;
      const id = spawnLooseDrop(sim, cx + Math.cos(a) * jitter, cz + Math.sin(a) * jitter, res, group.amount, group.id);
      spawned.push(id);
    }
    group.alive = spawned.length;
    group.timer = 0;
    if (sim.autoMarkRespawns && group.autoMark) {
      markEntities(sim, spawned, 'haul');
    }
  } else if (group.kind === 'crystal') {
    const targetCells = group.cells.slice(0, group.count);
    for (let i = 0; i < targetCells.length; i++) {
      const [q, r] = targetCells[i];
      if (!sim.steer.navGrid.isWalkable(q, r)) continue;
      const id = spawnCrystalNode(sim, q, r, group.amount, group.id);
      spawned.push(id);
    }
    group.alive = spawned.length;
    group.timer = 0;
    if (sim.autoMarkRespawns && group.autoMark) {
      markEntities(sim, spawned, 'gather');
    }
  }
  return spawned;
}

// Register a respawn group for either loose drops or crystal nodes.
export function registerRespawnGroup(sim, {
  id,
  kind,
  cells,
  count,
  amount = kind === 'crystal' ? 60 : 10,
  respawnDelay = DEFAULT_RESPAWN_DELAY,
  autoMark = true,
  spawnNow = true,
}) {
  const group = {
    id,
    kind,
    cells: cells.map(([q, r]) => [q, r]),
    count,
    amount,
    alive: 0,
    respawnDelay,
    timer: 0,
    autoMark,
  };
  sim.respawnGroups.set(id, group);
  if (spawnNow) {
    populateRespawnGroup(sim, group);
  }
  return group;
}

// Create a pure headless logistics simulation from a validated map document.
export function createLogisticsSim(map, opts = {}) {
  const world = createWorld(opts.initialCap ?? 256);
  const tileMap = expandMapTiles(map);
  const steer = createSteeringStore(world, tileMap, { maxFields: opts.maxFields ?? 64 });
  const brain = createBrainScheduler(opts.brainConfig || {});
  const zones = createZonesStore();

  if (opts.priorities) {
    zones.importPriorities(opts.priorities);
  }

  const sim = {
    map,
    tileMap,
    world,
    steer,
    brain,
    zones,
    time: 0,
    autoMarkRespawns: opts.autoMarkRespawns !== false,
    bank: {
      crystal: opts.initialCrystal ?? 0,
      meat: opts.initialMeat ?? 0,
    },
    bases: new Map(),
    baseCounter: 0,
    scoutIds: [],
    spawnCounter: 0,
    markKinds: new Map(),
    respawnGroups: new Map(),
    queuedSet: new Set(),
    pendingHigh: new Set(),
    pendingBg: new Set(),
    retryTimers: new Map(),
    stats: {
      redirects: 0,
      harvestedCrystal: 0,
      hauledCrystal: 0,
      hauledMeat: 0,
      depositedCrystal: 0,
      depositedMeat: 0,
    },

    // Optional per-entity SparseSets attached to world for automatic cleanup on destroy.
    tints: attachSparseSet(world, (cap) => new Array(cap)),
    bags: attachSparseSet(world, (cap) => new Array(cap)),
    resources: attachSparseSet(world, (cap) => new Array(cap)),
    jobs: attachSparseSet(world, (cap) => new Array(cap)),
    groupMembership: attachSparseSet(world, (cap) => new Array(cap)),
  };

  // Precompute clear walkable hex cells for generic scattering (spawnScouts / spawnLooseWave).
  const scoutArch = PROTO_ARCHETYPES[ProtoKind.SCOUT];
  sim.clearCells = [];
  for (const tile of tileMap.values()) {
    if (steer.navGrid.isWalkable(tile.q, tile.r)) {
      sim.clearCells.push([tile.q, tile.r]);
    }
  }
  sim.clearCells.sort((a, b) => (Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1])) || (a[1] - b[1]) || (a[0] - b[0]));

  if (opts.populateDefault !== false) {
    const padOverrides = Array.isArray(map.overrides)
      ? map.overrides.filter((o) => o.terrain === 'pad')
      : [];
    const baseCaps = Array.isArray(opts.baseStorageCaps) ? opts.baseStorageCaps : [100, 200];

    for (let i = 0; i < padOverrides.length; i++) {
      const pad = padOverrides[i];
      spawnBase(sim, pad.q, pad.r, {
        storageCap: baseCaps[i] ?? 200,
        label: `Base ${i + 1}`,
      });
    }

    const delay = opts.respawnDelay ?? DEFAULT_RESPAWN_DELAY;
    if (Array.isArray(map.zones)) {
      for (const z of map.zones) {
        if (z.kind === 'loose' && z.cells.length > 0) {
          registerRespawnGroup(sim, {
            id: z.id,
            kind: 'loose',
            cells: z.cells,
            count: opts.looseGroupCount ?? 16,
            amount: 10,
            respawnDelay: delay,
            autoMark: true,
            spawnNow: true,
          });
        } else if (z.kind === 'harvest' && z.cells.length > 0) {
          registerRespawnGroup(sim, {
            id: z.id,
            kind: 'crystal',
            cells: z.cells,
            count: z.cells.length,
            amount: 60,
            respawnDelay: delay,
            autoMark: true,
            spawnNow: true,
          });
        }
      }
    }

    const initialScouts = opts.initialScouts ?? 8;
    if (initialScouts > 0) {
      const firstBase = sim.bases.values().next().value || null;
      const cx = firstBase ? firstBase.x : 0;
      const cz = firstBase ? firstBase.z : 0;
      for (let i = 0; i < initialScouts; i++) {
        const a = (i / Math.max(1, initialScouts)) * Math.PI * 2;
        const r = firstBase ? 2.1 : 1.0 + Math.sqrt(i) * 0.45;
        let sx = cx + Math.cos(a) * r;
        let sz = cz + Math.sin(a) * r;
        const [sq, sr] = worldToHex(sx, sz, HEX_RADIUS);
        const resolved = steer.navGrid.findNearestClearCell(sq, sr, scoutArch.steerRadius, sx, sz, 4);
        if (resolved && !steer.navGrid.isCellClear(sq, sr, scoutArch.steerRadius)) {
          [sx, sz] = hexToWorld(resolved[0], resolved[1], HEX_RADIUS);
        }
        const id = spawnScout(sim, sx, sz, a);
        enqueueDecision(sim, id, 'background', 'find-job');
      }
    }
  }

  return sim;
}

// Spawn a single Scout entity with archetype steering stats, empty bag, and idle autonomous job.
export function spawnScout(sim, x, z, angle = 0, { autoWake = true } = {}) {
  const arch = PROTO_ARCHETYPES[ProtoKind.SCOUT];
  const id = spawnEntity(sim.world, {
    kind: ProtoKind.SCOUT,
    flags: arch.flags,
    team: 1,
    x,
    y: 0,
    z,
    angle,
    cargo: 0,
  });
  sim.steer.radii.set(id, arch.steerRadius);
  sim.steer.masses.set(id, arch.mass);
  sim.steer.speeds.set(id, arch.speed);
  sim.steer.turnRates.set(id, arch.turnRate);
  sim.bags.set(id, { crystal: 0, meat: 0 });
  sim.jobs.set(id, {
    phase: 'idle',
    targetId: -1,
    targetGen: 0,
    harvestTimer: 0,
    buildOrder: null,
  });
  sim.scoutIds.push(id);
  if (autoWake) enqueueDecision(sim, id, 'background', 'find-job');
  return id;
}

// Spawn count Scouts scattered onto clear walkable hexes and enqueue initial job requests.
export function spawnScouts(sim, count = 20) {
  const arch = PROTO_ARCHETYPES[ProtoKind.SCOUT];
  const spawned = [];
  const pool = [];
  for (let i = 0; i < sim.clearCells.length; i++) {
    const [q, r] = sim.clearCells[i];
    if (sim.steer.navGrid.isCellClear(q, r, arch.steerRadius)) pool.push([q, r]);
  }
  const source = pool.length > 0 ? pool : [[0, 0]];

  for (let i = 0; i < count; i++) {
    const cell = source[sim.spawnCounter % source.length];
    const ring = Math.floor(sim.spawnCounter / source.length);
    const a = sim.spawnCounter * 2.39996323;
    const jitter = ring === 0 ? 0.14 : Math.min(0.45, 0.2 + ring * 0.08);
    const [cx, cz] = hexToWorld(cell[0], cell[1], HEX_RADIUS);
    const id = spawnScout(sim, cx + Math.cos(a) * jitter, cz + Math.sin(a) * jitter, a);
    spawned.push(id);
    enqueueDecision(sim, id, 'background', 'find-job');
    sim.spawnCounter++;
  }
  return spawned;
}

// Spawn a Base building at (q, r), register nav obstacle + deposit storage, and init its bag.
export function spawnBase(sim, q, r, { storageCap = 200, label = null } = {}) {
  const arch = PROTO_ARCHETYPES[ProtoKind.BASE];
  const [x, z] = hexToWorld(q, r, HEX_RADIUS);
  const id = spawnEntity(sim.world, {
    kind: ProtoKind.BASE,
    flags: arch.flags,
    team: 1,
    x,
    y: 0,
    z,
    stored: 0,
  });
  sim.baseCounter++;
  const bag = { crystal: 0, meat: 0 };
  const baseRec = {
    id,
    q,
    r,
    x,
    z,
    storageCap,
    label: label || `Base ${sim.baseCounter}`,
    bag,
  };
  sim.bags.set(id, bag);
  sim.bases.set(id, baseRec);
  sim.steer.navGrid.addObstacle(id, x, z, arch.steerRadius);
  sim.zones.registerDeposit(id, storageCap, 0);
  return id;
}

// Spawn a Crystal deposit node at (q, r) and register its static navigation obstacle.
export function spawnCrystalNode(sim, q, r, amount = 60, groupId = null) {
  const arch = PROTO_ARCHETYPES[ProtoKind.CRYSTAL];
  const [x, z] = hexToWorld(q, r, HEX_RADIUS);
  const id = spawnEntity(sim.world, {
    kind: ProtoKind.CRYSTAL,
    flags: arch.flags,
    team: 0,
    x,
    y: 0,
    z,
    stored: amount,
  });
  sim.resources.set(id, ResourceKind.CRYSTAL);
  sim.steer.navGrid.addObstacle(id, x, z, arch.steerRadius);
  if (groupId) sim.groupMembership.set(id, groupId);
  return id;
}

// Spawn a tinted loose resource drop at world (x, z) belonging optionally to a respawn group.
export function spawnLooseDrop(sim, x, z, resource = ResourceKind.CRYSTAL, amount = 10, groupId = null) {
  const arch = PROTO_ARCHETYPES[ProtoKind.LOOSE];
  const id = spawnEntity(sim.world, {
    kind: ProtoKind.LOOSE,
    flags: arch.flags,
    team: 0,
    x,
    y: 0,
    z,
    stored: amount,
  });
  const resKey = resource === ResourceKind.MEAT ? ResourceKind.MEAT : ResourceKind.CRYSTAL;
  sim.resources.set(id, resKey);
  const tint = RESOURCE_TINTS[resKey] || RESOURCE_TINTS.crystal;
  sim.tints.set(id, [tint[0], tint[1], tint[2], tint[3]]);
  if (groupId) sim.groupMembership.set(id, groupId);
  return id;
}

// Scatter count mixed crystal/meat loose drops across clear walkable tiles (great for queue stress).
export function spawnLooseWave(sim, count = 50, { autoMark = true } = {}) {
  const looseArch = PROTO_ARCHETYPES[ProtoKind.LOOSE];
  const pool = [];
  for (let i = 0; i < sim.clearCells.length; i++) {
    const [q, r] = sim.clearCells[i];
    if (sim.steer.navGrid.isCellClear(q, r, looseArch.steerRadius + 0.1)) pool.push([q, r]);
  }
  if (pool.length === 0) return [];

  const spawned = [];
  for (let i = 0; i < count; i++) {
    const idx = Math.floor(i * 1.6180339887 * 7) % pool.length;
    const [q, r] = pool[idx];
    const [cx, cz] = hexToWorld(q, r, HEX_RADIUS);
    const a = (i + sim.spawnCounter) * 2.39996323;
    const rad = 0.18 + ((i % 5) * 0.08);
    const res = i % 2 === 0 ? ResourceKind.CRYSTAL : ResourceKind.MEAT;
    const id = spawnLooseDrop(sim, cx + Math.cos(a) * rad, cz + Math.sin(a) * rad, res, 10, null);
    spawned.push(id);
  }
  if (autoMark) {
    markEntities(sim, spawned, 'haul');
  }
  return spawned;
}

// Paint 'gather' (CRYSTAL), 'haul' (LOOSE), or null (clear) marks and nudge idle scouts.
export function markEntities(sim, ids, markKind) {
  let changed = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isEntityAlive(sim.world, id)) continue;
    const kind = sim.world.kind[id];
    if (markKind === null) {
      if (sim.markKinds.has(id)) {
        removeEntityMark(sim, id);
        changed++;
      }
      continue;
    }
    if (markKind === 'gather' && kind === ProtoKind.CRYSTAL) {
      setEntityMark(sim, id, 'gather');
      changed++;
    } else if (markKind === 'haul' && kind === ProtoKind.LOOSE) {
      setEntityMark(sim, id, 'haul');
      changed++;
    }
  }
  if (changed > 0 && markKind !== null) {
    nudgeIdleScouts(sim, 'background');
  }
  return changed;
}

// Draft units: switch to DRAFT, cancel autonomous job state, and release claims/reservations.
export function draftUnits(sim, ids) {
  let count = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isEntityAlive(sim.world, id) || sim.world.kind[id] !== ProtoKind.SCOUT) continue;
    sim.zones.setDrafted(id, true);
    sim.retryTimers.delete(id);
    const job = sim.jobs.get(id);
    if (job) {
      if (job.buildOrder && job.buildOrder.costPaid > 0) {
        sim.bank.crystal += job.buildOrder.costPaid;
      }
      job.buildOrder = null;
      resetJobTarget(sim, id, 'drafted');
    }
    count++;
  }
  return count;
}

// Undraft units: return to AUTONOMOUS and enqueue high-lane re-eval so partial-cargo rules apply immediately.
export function undraftUnits(sim, ids) {
  let count = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isEntityAlive(sim.world, id) || sim.world.kind[id] !== ProtoKind.SCOUT) continue;
    sim.zones.setDrafted(id, false);
    const job = sim.jobs.get(id);
    if (job) {
      job.buildOrder = null;
      resetJobTarget(sim, id, 'idle');
    }
    clearSteeredGoal(sim.world, sim.steer, id);
    enqueueDecision(sim, id, 'high', 'reeval');
    count++;
  }
  return count;
}

// Draft ids and route them together using a single shared cached flow field.
export function orderMoveDrafted(sim, ids, goalX, goalZ, { queue = false } = {}) {
  const validIds = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isEntityAlive(sim.world, id) || sim.world.kind[id] !== ProtoKind.SCOUT) continue;
    validIds.push(id);
  }
  if (validIds.length === 0) return 0;
  draftUnits(sim, validIds);
  return assignGroupFlowGoal(sim.world, sim.steer, validIds, goalX, goalZ, { queue, spread: true, factionId: FACTION_ID });
}

// Order a scout to move to (q, r) and construct a new Base (cost 50 crystal unless free).
export function orderBuildBase(sim, scoutId, q, r, {
  free = false,
  storageCap = 200,
  cost = BUILD_BASE_COST,
  duration = BUILD_BASE_DURATION,
} = {}) {
  if (!isEntityAlive(sim.world, scoutId) || sim.world.kind[scoutId] !== ProtoKind.SCOUT) {
    return { ok: false, reason: 'Invalid scout.' };
  }
  if (!isValidBuildSite(sim, q, r)) {
    return { ok: false, reason: 'Blocked build site.' };
  }
  const costPaid = free ? 0 : cost;
  if (!free && !deductCrystalCost(sim, cost)) {
    return { ok: false, reason: `Need ${cost} crystal.` };
  }

  draftUnits(sim, [scoutId]);

  const scoutArch = PROTO_ARCHETYPES[ProtoKind.SCOUT];
  const baseArch = PROTO_ARCHETYPES[ProtoKind.BASE];
  const [bx, bz] = hexToWorld(q, r, HEX_RADIUS);
  const ringDist = baseArch.steerRadius + scoutArch.steerRadius + 0.05;
  const [ax, az] = pickApproachPoint(
    sim.world.x[scoutId],
    sim.world.z[scoutId],
    bx,
    bz,
    ringDist,
    scoutArch.steerRadius,
    sim.steer.navGrid,
    scoutId,
  );
  assignSteeredGoal(sim.world, sim.steer, scoutId, ax, az, { stopRadius: 0.14, factionId: FACTION_ID });

  const job = sim.jobs.get(scoutId);
  job.phase = 'to_build';
  job.targetId = -1;
  job.targetGen = 0;
  job.harvestTimer = 0;
  job.buildOrder = { q, r, x: bx, z: bz, storageCap, progress: 0, duration, costPaid };
  return { ok: true, x: bx, z: bz, costPaid };
}

// Flush stored crystal and meat from one Base into sim.bank and wake waiting-deposit scouts.
export function flushBase(sim, baseId) {
  const base = sim.bases.get(baseId);
  if (!base) return { crystal: 0, meat: 0 };
  const moved = { crystal: base.bag.crystal, meat: base.bag.meat };
  if (moved.crystal === 0 && moved.meat === 0) return moved;

  sim.bank.crystal += moved.crystal;
  sim.bank.meat += moved.meat;
  base.bag.crystal = 0;
  base.bag.meat = 0;
  sim.world.stored[baseId] = 0;
  sim.zones.updateDepositStored(baseId, 0, (uid) => distEntities(sim.world, uid, baseId));
  wakeWaitingDepositScouts(sim);
  return moved;
}

// Flush every Base into sim.bank and wake waiting-deposit scouts.
export function flushAllBases(sim) {
  const totals = { crystal: 0, meat: 0 };
  for (const baseId of sim.bases.keys()) {
    const moved = flushBase(sim, baseId);
    totals.crystal += moved.crystal;
    totals.meat += moved.meat;
  }
  return totals;
}

// Directly credit stored resources into a base and redirect any excess en-route haulers (furthest first).
export function addBaseStored(sim, baseId, resource = ResourceKind.CRYSTAL, amount = 0) {
  const base = sim.bases.get(baseId);
  if (!base || amount <= 0) return [];
  const resKey = resource === ResourceKind.MEAT ? ResourceKind.MEAT : ResourceKind.CRYSTAL;
  base.bag[resKey] += amount;
  sim.world.stored[baseId] = getTotalBag(base.bag);

  const redirected = sim.zones.updateDepositStored(
    baseId,
    sim.world.stored[baseId],
    (uid) => distEntities(sim.world, uid, baseId),
  );
  for (let i = 0; i < redirected.length; i++) {
    const uid = redirected[i];
    if (!isEntityAlive(sim.world, uid) || sim.zones.isDrafted(uid)) continue;
    const uJob = sim.jobs.get(uid);
    if (uJob && uJob.phase === 'to_deposit') {
      clearSteeredGoal(sim.world, sim.steer, uid);
      resetJobTarget(sim, uid, 'idle');
    }
    enqueueDecision(sim, uid, 'high', 'redirect-deposit');
  }
  return redirected;
}

// Immediately re-evaluate all autonomous scouts on the high lane so priority changes apply now.
export function applyPrioritiesNow(sim) {
  let count = 0;
  for (let i = 0; i < sim.scoutIds.length; i++) {
    const id = sim.scoutIds[i];
    if (!isEntityAlive(sim.world, id) || sim.zones.isDrafted(id)) continue;
    const job = sim.jobs.get(id);
    if (!job || job.buildOrder) continue;
    sim.zones.releaseUnitClaim(id);
    sim.zones.releaseDepositReservation(id);
    clearSteeredGoal(sim.world, sim.steer, id);
    resetJobTarget(sim, id, 'idle');
    enqueueDecision(sim, id, 'high', 'reeval');
    count++;
  }
  return count;
}

// Pick nearest base with free space, reserve scout's cargo, and steer to an open approach point.
function routeToDeposit(sim, scoutId) {
  const { world, steer, zones } = sim;
  const bag = sim.bags.get(scoutId);
  const totalCargo = getTotalBag(bag);
  if (totalCargo <= 0) {
    resetJobTarget(sim, scoutId, 'idle');
    return false;
  }

  const baseId = zones.findDepositTarget(totalCargo, (bid) => distEntities(world, scoutId, bid));
  if (baseId === null || !isEntityAlive(world, baseId)) {
    clearSteeredGoal(world, steer, scoutId);
    resetJobTarget(sim, scoutId, 'wait_deposit');
    sim.retryTimers.set(scoutId, { lane: 'background', type: 'find-job', remaining: WAIT_DEPOSIT_RETRY_SEC });
    return false;
  }

  const reserved = zones.reserveDeposit(scoutId, baseId, totalCargo);
  if (reserved <= 0) {
    clearSteeredGoal(world, steer, scoutId);
    resetJobTarget(sim, scoutId, 'wait_deposit');
    sim.retryTimers.set(scoutId, { lane: 'background', type: 'find-job', remaining: WAIT_DEPOSIT_RETRY_SEC });
    return false;
  }

  const baseArch = PROTO_ARCHETYPES[ProtoKind.BASE];
  const scoutArch = PROTO_ARCHETYPES[ProtoKind.SCOUT];
  const ringDist = baseArch.steerRadius + scoutArch.steerRadius + 0.20;
  const [ax, az] = pickApproachPoint(
    world.x[scoutId],
    world.z[scoutId],
    world.x[baseId],
    world.z[baseId],
    ringDist,
    scoutArch.steerRadius,
    steer.navGrid,
    scoutId,
  );
  assignSteeredGoal(world, steer, scoutId, ax, az, { stopRadius: 0.2, factionId: FACTION_ID });

  const job = sim.jobs.get(scoutId);
  job.phase = 'to_deposit';
  job.targetId = baseId;
  job.targetGen = world.gen[baseId];
  job.harvestTimer = 0;
  setEntityTarget(world, scoutId, baseId);
  return true;
}

// Run autonomous job selection for one scout (partial cargo rule -> open marks -> deposit fallback).
function assignNextAutonomousJob(sim, scoutId) {
  const { world, steer, zones } = sim;
  const scoutArch = PROTO_ARCHETYPES[ProtoKind.SCOUT];
  const bag = sim.bags.get(scoutId);
  const totalCargo = getTotalBag(bag);

  const partialAction = zones.decidePartialCargoAction('scout', totalCargo, scoutArch.cargoCap);
  if (partialAction === 'deposit') {
    routeToDeposit(sim, scoutId);
    return;
  }

  // Try picking an open mark matching priority order, pruning any dead references encountered.
  let pick = null;
  for (let tries = 0; tries < 8; tries++) {
    const candidate = zones.pickNextMark('scout', null, (tid) => {
      if (!isEntityAlive(world, tid)) return Infinity;
      return distEntities(world, scoutId, tid);
    });
    if (!candidate) break;
    const tid = candidate.mark.targetId;
    if (!isEntityAlive(world, tid) || world.stored[tid] === 0) {
      removeEntityMark(sim, tid);
      continue;
    }
    pick = candidate;
    break;
  }

  if (!pick) {
    // If holding partial cargo (Gather > Haul) with no gather/haul marks left, deposit so cargo isn't stranded.
    if (totalCargo > 0) {
      routeToDeposit(sim, scoutId);
      return;
    }
    clearSteeredGoal(world, steer, scoutId);
    resetJobTarget(sim, scoutId, 'idle');
    return;
  }

  const targetId = pick.mark.targetId;
  if (!zones.claimMark(scoutId, targetId)) {
    resetJobTarget(sim, scoutId, 'idle');
    enqueueDecision(sim, scoutId, 'background', 'find-job');
    return;
  }

  const job = sim.jobs.get(scoutId);
  job.targetId = targetId;
  job.targetGen = world.gen[targetId];
  job.harvestTimer = 0;
  setEntityTarget(world, scoutId, targetId);

  if (pick.job === 'haul' && world.kind[targetId] === ProtoKind.LOOSE) {
    job.phase = 'to_haul';
    assignSteeredGoal(world, steer, scoutId, world.x[targetId], world.z[targetId], { stopRadius: 0.45, factionId: FACTION_ID });
  } else if (pick.job === 'gather' && world.kind[targetId] === ProtoKind.CRYSTAL) {
    const crystalArch = PROTO_ARCHETYPES[ProtoKind.CRYSTAL];
    const ringDist = crystalArch.steerRadius + scoutArch.steerRadius + 0.16;
    const [ax, az] = pickApproachPoint(
      world.x[scoutId],
      world.z[scoutId],
      world.x[targetId],
      world.z[targetId],
      ringDist,
      scoutArch.steerRadius,
      steer.navGrid,
      scoutId,
    );
    job.phase = 'to_gather';
    assignSteeredGoal(world, steer, scoutId, ax, az, { stopRadius: 0.25, factionId: FACTION_ID });
  } else {
    zones.releaseUnitClaim(scoutId);
    resetJobTarget(sim, scoutId, 'idle');
  }
}

// Handle a popped request from the faction's budgeted brain queue.
function handleBrainRequest(sim, req, priority) {
  const { scoutId, type } = req;
  finishQueuedFlag(sim, scoutId, priority);

  if (!isEntityAlive(sim.world, scoutId)) return;
  if (sim.world.kind[scoutId] !== ProtoKind.SCOUT) return;
  if (sim.zones.isDrafted(scoutId)) return;

  const job = sim.jobs.get(scoutId);
  if (!job || job.buildOrder) return;

  if (type === 'reeval') {
    sim.zones.releaseUnitClaim(scoutId);
    sim.zones.releaseDepositReservation(scoutId);
    clearSteeredGoal(sim.world, sim.steer, scoutId);
    resetJobTarget(sim, scoutId, 'idle');
    assignNextAutonomousJob(sim, scoutId);
    return;
  }

  if (type === 'redirect-deposit') {
    sim.zones.releaseDepositReservation(scoutId);
    clearSteeredGoal(sim.world, sim.steer, scoutId);
    resetJobTarget(sim, scoutId, 'idle');
    const bag = sim.bags.get(scoutId);
    if (getTotalBag(bag) <= 0) {
      assignNextAutonomousJob(sim, scoutId);
      return;
    }
    sim.stats.redirects++;
    routeToDeposit(sim, scoutId);
    return;
  }

  // 'find-job': ignore stale background requests if a high-lane decision already gave this scout a job.
  if (priority === 'background' && job.phase !== 'idle' && job.phase !== 'wait_deposit') {
    return;
  }
  assignNextAutonomousJob(sim, scoutId);
}

// Deposit a scout's bag into baseId up to free capacity and redirect any excess en-route haulers.
function performDeposit(sim, scoutId, baseId) {
  const { world, steer, zones } = sim;
  const base = sim.bases.get(baseId);
  const bag = sim.bags.get(scoutId);
  if (!base || !bag) {
    zones.releaseDepositReservation(scoutId);
    resetJobTarget(sim, scoutId, 'idle');
    enqueueDecision(sim, scoutId, 'high', 'find-job');
    return;
  }

  let free = Math.max(0, base.storageCap - getTotalBag(base.bag));
  const moveC = Math.min(bag.crystal, free);
  bag.crystal -= moveC;
  base.bag.crystal += moveC;
  free -= moveC;

  const moveM = Math.min(bag.meat, free);
  bag.meat -= moveM;
  base.bag.meat += moveM;

  sim.stats.depositedCrystal += moveC;
  sim.stats.depositedMeat += moveM;
  world.cargo[scoutId] = getTotalBag(bag);
  world.stored[baseId] = getTotalBag(base.bag);

  zones.releaseDepositReservation(scoutId);
  const redirected = zones.updateDepositStored(baseId, world.stored[baseId], (uid) => distEntities(world, uid, baseId));
  for (let i = 0; i < redirected.length; i++) {
    const uid = redirected[i];
    if (!isEntityAlive(world, uid) || zones.isDrafted(uid)) continue;
    const uJob = sim.jobs.get(uid);
    if (uJob && uJob.phase === 'to_deposit') {
      clearSteeredGoal(world, steer, uid);
      resetJobTarget(sim, uid, 'idle');
    }
    enqueueDecision(sim, uid, 'high', 'redirect-deposit');
  }

  clearSteeredGoal(world, steer, scoutId);
  resetJobTarget(sim, scoutId, 'idle');

  if (getTotalBag(bag) > 0) {
    enqueueDecision(sim, scoutId, 'high', 'redirect-deposit');
  } else {
    enqueueDecision(sim, scoutId, 'background', 'find-job');
  }
}

// Advance one scout's autonomous haul, gather, deposit, or build state machine.
function tickScoutJob(sim, scoutId, dt) {
  const { world, steer, zones } = sim;
  const scoutArch = PROTO_ARCHETYPES[ProtoKind.SCOUT];
  const job = sim.jobs.get(scoutId);
  if (!job) return;

  // Build orders run even though the builder scout is drafted.
  if (job.buildOrder) {
    const order = job.buildOrder;
    if (job.phase === 'to_build') {
      if (!isValidBuildSite(sim, order.q, order.r)) {
        sim.bank.crystal += order.costPaid;
        job.buildOrder = null;
        resetJobTarget(sim, scoutId, 'idle');
        undraftUnits(sim, [scoutId]);
        return;
      }
      const d = dist2D(world.x[scoutId], world.z[scoutId], order.x, order.z);
      if (d <= BUILD_ARRIVE_DIST) {
        clearSteeredGoal(world, steer, scoutId);
        job.phase = 'building';
        order.progress = 0;
      } else if (world.state[scoutId] === EntityState.IDLE) {
        const baseArch = PROTO_ARCHETYPES[ProtoKind.BASE];
        const ringDist = baseArch.steerRadius + scoutArch.steerRadius + 0.05;
        const [ax, az] = pickApproachPoint(
          world.x[scoutId], world.z[scoutId], order.x, order.z,
          ringDist, scoutArch.steerRadius, steer.navGrid, scoutId,
        );
        assignSteeredGoal(world, steer, scoutId, ax, az, { stopRadius: 0.14, factionId: FACTION_ID });
      }
    } else if (job.phase === 'building') {
      order.progress += dt;
      if (order.progress >= order.duration) {
        if (isValidBuildSite(sim, order.q, order.r)) {
          spawnBase(sim, order.q, order.r, { storageCap: order.storageCap });
          const baseArch = PROTO_ARCHETYPES[ProtoKind.BASE];
          const safeDist = baseArch.steerRadius + scoutArch.steerRadius + 0.15;
          let ox = world.x[scoutId] - order.x;
          let oz = world.z[scoutId] - order.z;
          const len = Math.hypot(ox, oz);
          if (len > 1e-6) { ox /= len; oz /= len; } else { ox = 1; oz = 0; }
          world.x[scoutId] = order.x + ox * safeDist;
          world.z[scoutId] = order.z + oz * safeDist;
        } else {
          sim.bank.crystal += order.costPaid;
        }
        job.buildOrder = null;
        resetJobTarget(sim, scoutId, 'idle');
        undraftUnits(sim, [scoutId]);
        wakeWaitingDepositScouts(sim);
      }
    }
    return;
  }

  if (zones.isDrafted(scoutId)) return;

  if (job.phase === 'to_haul') {
    const tid = job.targetId;
    if (!isEntityAlive(world, tid, job.targetGen) || world.stored[tid] === 0 || !sim.markKinds.has(tid)) {
      zones.releaseUnitClaim(scoutId);
      clearSteeredGoal(world, steer, scoutId);
      resetJobTarget(sim, scoutId, 'idle');
      enqueueDecision(sim, scoutId, 'high', 'find-job');
      return;
    }
    const d = distEntities(world, scoutId, tid);
    if (d <= HAUL_ARRIVE_DIST) {
      const bag = sim.bags.get(scoutId);
      const room = Math.max(0, scoutArch.cargoCap - getTotalBag(bag));
      const take = Math.min(room, world.stored[tid]);
      const res = sim.resources.get(tid) === ResourceKind.MEAT ? ResourceKind.MEAT : ResourceKind.CRYSTAL;
      if (take > 0) {
        bag[res] += take;
        world.stored[tid] -= take;
        world.cargo[scoutId] = getTotalBag(bag);
        if (res === ResourceKind.MEAT) sim.stats.hauledMeat += take;
        else sim.stats.hauledCrystal += take;
      }
      if (world.stored[tid] === 0) {
        decrementRespawnGroup(sim, tid);
        removeEntityMark(sim, tid);
        destroyEntity(world, tid);
      } else {
        zones.releaseUnitClaim(scoutId);
      }
      clearSteeredGoal(world, steer, scoutId);
      resetJobTarget(sim, scoutId, 'idle');
      enqueueDecision(sim, scoutId, 'background', 'find-job');
    } else if (world.state[scoutId] === EntityState.IDLE) {
      assignSteeredGoal(world, steer, scoutId, world.x[tid], world.z[tid], { stopRadius: 0.45, factionId: FACTION_ID });
    }
    return;
  }

  if (job.phase === 'to_gather') {
    const tid = job.targetId;
    if (!isEntityAlive(world, tid, job.targetGen) || world.stored[tid] === 0 || !sim.markKinds.has(tid)) {
      zones.releaseUnitClaim(scoutId);
      clearSteeredGoal(world, steer, scoutId);
      resetJobTarget(sim, scoutId, 'idle');
      enqueueDecision(sim, scoutId, 'high', 'find-job');
      return;
    }
    const d = distEntities(world, scoutId, tid);
    if (d <= GATHER_ARRIVE_DIST) {
      clearSteeredGoal(world, steer, scoutId);
      job.phase = 'mining';
      job.harvestTimer = 0;
    } else if (world.state[scoutId] === EntityState.IDLE) {
      const crystalArch = PROTO_ARCHETYPES[ProtoKind.CRYSTAL];
      const ringDist = crystalArch.steerRadius + scoutArch.steerRadius + 0.16;
      const [ax, az] = pickApproachPoint(
        world.x[scoutId], world.z[scoutId], world.x[tid], world.z[tid],
        ringDist, scoutArch.steerRadius, steer.navGrid, scoutId,
      );
      assignSteeredGoal(world, steer, scoutId, ax, az, { stopRadius: 0.25, factionId: FACTION_ID });
    }
    return;
  }

  if (job.phase === 'mining') {
    const tid = job.targetId;
    if (!isEntityAlive(world, tid, job.targetGen) || world.stored[tid] === 0 || !sim.markKinds.has(tid)) {
      world.atkAmt[scoutId] = 0;
      zones.releaseUnitClaim(scoutId);
      resetJobTarget(sim, scoutId, 'idle');
      enqueueDecision(sim, scoutId, 'high', 'find-job');
      return;
    }
    world.angle[scoutId] = Math.atan2(world.x[tid] - world.x[scoutId], world.z[tid] - world.z[scoutId]);
    job.harvestTimer += dt;
    world.atkAmt[scoutId] = Math.min(1, job.harvestTimer / scoutArch.harvestInterval);
    if (job.harvestTimer < scoutArch.harvestInterval) return;
    job.harvestTimer -= scoutArch.harvestInterval;
    world.atkAmt[scoutId] = 0;

    const bag = sim.bags.get(scoutId);
    const room = Math.max(0, scoutArch.cargoCap - getTotalBag(bag));
    const take = Math.min(scoutArch.harvestChunk, room, world.stored[tid]);
    if (take > 0) {
      bag.crystal += take;
      world.stored[tid] -= take;
      world.cargo[scoutId] = getTotalBag(bag);
      sim.stats.harvestedCrystal += take;
    }

    let depleted = false;
    if (world.stored[tid] === 0) {
      depleted = true;
      decrementRespawnGroup(sim, tid);
      steer.navGrid.removeObstacle(tid);
      removeEntityMark(sim, tid);
      destroyEntity(world, tid);
    }

    if (depleted || getTotalBag(bag) >= scoutArch.cargoCap) {
      zones.releaseUnitClaim(scoutId);
      resetJobTarget(sim, scoutId, 'idle');
      enqueueDecision(sim, scoutId, 'background', 'find-job');
    }
    return;
  }

  if (job.phase === 'to_deposit') {
    const baseId = job.targetId;
    if (!isEntityAlive(world, baseId, job.targetGen) || !sim.bases.has(baseId)) {
      zones.releaseDepositReservation(scoutId);
      clearSteeredGoal(world, steer, scoutId);
      resetJobTarget(sim, scoutId, 'idle');
      enqueueDecision(sim, scoutId, 'high', 'redirect-deposit');
      return;
    }
    const d = distEntities(world, scoutId, baseId);
    if (d <= DEPOSIT_ARRIVE_DIST) {
      performDeposit(sim, scoutId, baseId);
    } else if (world.state[scoutId] === EntityState.IDLE) {
      const baseArch = PROTO_ARCHETYPES[ProtoKind.BASE];
      const ringDist = baseArch.steerRadius + scoutArch.steerRadius + 0.20;
      const [ax, az] = pickApproachPoint(
        world.x[scoutId], world.z[scoutId], world.x[baseId], world.z[baseId],
        ringDist, scoutArch.steerRadius, steer.navGrid, scoutId,
      );
      assignSteeredGoal(world, steer, scoutId, ax, az, { stopRadius: 0.2, factionId: FACTION_ID });
    }
  }
}

// Advance simulation by dt seconds: timers, budgeted brain queue, steering, and scout state machines.
export function tickLogistics(sim, dt) {
  const step = Math.max(0, dt);
  sim.time += step;

  // 1a. Advance respawn group timers and respawn depleted groups cleanly.
  for (const group of sim.respawnGroups.values()) {
    if (group.alive > 0 || group.timer <= 0) continue;
    group.timer -= step;
    if (group.timer <= 0) {
      group.timer = 0;
      populateRespawnGroup(sim, group);
    }
  }

  // 1b. Tick jittered retry / wait_deposit timers and re-enqueue expired scouts.
  if (sim.retryTimers.size > 0) {
    const due = [];
    for (const [scoutId, entry] of sim.retryTimers.entries()) {
      entry.remaining -= step;
      if (entry.remaining <= 0) {
        due.push([scoutId, entry]);
      }
    }
    for (let i = 0; i < due.length; i++) {
      const [scoutId, entry] = due[i];
      sim.retryTimers.delete(scoutId);
      if (isEntityAlive(sim.world, scoutId) && !sim.zones.isDrafted(scoutId)) {
        enqueueDecision(sim, scoutId, entry.lane, entry.type);
      }
    }
  }

  // 2. Drain the proto faction's budgeted 2-lane decision queue.
  sim.brain.drainFaction(FACTION_ID, (req, priority) => handleBrainRequest(sim, req, priority));

  // 3. Advance continuous flow-field steering and mass-weighted separation.
  tickSteering(sim.world, sim.steer, step);

  // 4. Advance individual scout haul / gather / deposit / build state machines.
  for (let i = 0; i < sim.scoutIds.length; i++) {
    const id = sim.scoutIds[i];
    if (!isEntityAlive(sim.world, id)) continue;
    tickScoutJob(sim, id, step);
  }
}

// Build a compact read-only telemetry summary for HUDs and invariant assertions.
export function getLogisticsSummary(sim) {
  const bases = [];
  for (const b of sim.bases.values()) {
    const stored = getTotalBag(b.bag);
    bases.push({
      id: b.id,
      q: b.q,
      r: b.r,
      x: b.x,
      z: b.z,
      label: b.label,
      storageCap: b.storageCap,
      stored,
      crystal: b.bag.crystal,
      meat: b.bag.meat,
      reserved: sim.zones.getIncomingReserved(b.id),
      free: sim.zones.getFreeSpace(b.id),
    });
  }

  const respawnGroups = [];
  for (const g of sim.respawnGroups.values()) {
    respawnGroups.push({
      id: g.id,
      kind: g.kind,
      alive: g.alive,
      total: g.count,
      timer: g.timer,
      respawnDelay: g.respawnDelay,
    });
  }

  let scoutCount = 0;
  let draftedCount = 0;
  for (let i = 0; i < sim.scoutIds.length; i++) {
    const id = sim.scoutIds[i];
    if (!isEntityAlive(sim.world, id)) continue;
    scoutCount++;
    if (sim.zones.isDrafted(id)) draftedCount++;
  }

  return {
    bank: { crystal: sim.bank.crystal, meat: sim.bank.meat },
    bases,
    respawnGroups,
    brainStats: sim.brain.getStats(FACTION_ID),
    redirects: sim.stats.redirects,
    scoutCount,
    draftedCount,
    activeMarks: sim.markKinds.size,
  };
}
