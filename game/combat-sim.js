// Pure, DOM/GPU-free headless M4 simulation: ranged combat with hex LOS, 20% HP flash,
// neutral deer herding/respawn, Red Encampments + Supply Caches, named & drafted patrols,
// corpse decay, and budgeted spatial pile merging.

import {
  EntityFlag,
  EntityState,
  attachSparseSet,
  createWorld,
  spawnEntity,
  destroyEntity,
  isEntityAlive,
  setEntityTarget,
} from '../core/ecs.js';
import {
  HEX_RADIUS,
  ELEVATION_STEP_Y,
  elevationToY,
  sampleTerrainY,
  hexDistance,
  hexKey,
  hexLine,
  hexToWorld,
  worldToHex,
} from '../core/hex.js';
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
import {
  createZonesStore,
  advancePatrolCursor,
  shouldPatrolEngage,
} from '../core/zones.js';
import { createPileSystem } from '../core/piles.js';
import {
  ProtoKind,
  ResourceKind,
  RESOURCE_TINTS,
  TEAM_TINTS,
  PROTO_ARCHETYPES,
} from './data/proto.js';

export const PLAYER_FACTION = 'proto';
export const RED_FACTION = 'red';
const NEUTRAL_FACTION = 'neutral';
export const BUILD_BASE_COST = 50;
export const BUILD_BASE_DURATION = 2.5;
export const HEX_TILE_SIZE = HEX_RADIUS * Math.sqrt(3);

// Convert a hex-tile distance count into world-space XZ units.
export function tilesToWorld(tiles) {
  return tiles * HEX_TILE_SIZE;
}

// Convert a world-space XZ distance into hex tiles.
export function worldToTiles(dist) {
  return dist / HEX_TILE_SIZE;
}

// Map entity team ID to its fair flow-field build queue faction key.
function unitFactionId(sim, id) {
  const t = sim.world.team[id];
  return t === 2 ? RED_FACTION : (t === 0 ? NEUTRAL_FACTION : PLAYER_FACTION);
}

const HAUL_ARRIVE_DIST = 0.85;
const GATHER_ARRIVE_DIST = 1.25;
const DEPOSIT_ARRIVE_DIST = 1.65;
const BUILD_ARRIVE_DIST = 1.45;
const PATROL_WP_ARRIVE_DIST = 1.1;
const DEER_SPOOK_RADIUS = 3.8;
const DEER_MAX_FLEE_SEC = 4.0;
const RED_AGGRO_RANGE = 4.6;
const RED_LEASH_RADIUS = 6.0;
const TRACER_TTL = 0.14;

function dist2D(ax, az, bx, bz) {
  return Math.hypot(ax - bx, az - bz);
}

function distEntities(world, a, b) {
  return Math.hypot(world.x[a] - world.x[b], world.z[a] - world.z[b]);
}

function getTotalBag(bag) {
  if (!bag) return 0;
  return (bag.crystal || 0) + (bag.meat || 0);
}

// Compute planar distance from point (px, pz) to segment (ax, az)->(bx, bz) and return { dist, t }.
function pointToSegmentDist(px, pz, ax, az, bx, bz) {
  const vx = bx - ax;
  const vz = bz - az;
  const lenSq = vx * vx + vz * vz;
  if (lenSq < 1e-8) return { dist: Math.hypot(px - ax, pz - az), t: 0 };
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / lenSq));
  const cx = ax + vx * t;
  const cz = az + vz * t;
  return { dist: Math.hypot(px - cx, pz - cz), t };
}

function buildIgnoreSet(ignoreIds) {
  if (ignoreIds == null) return null;
  if (ignoreIds instanceof Set) return ignoreIds;
  if (Array.isArray(ignoreIds)) return new Set(ignoreIds);
  return new Set([ignoreIds]);
}

// Return exact flat tile surface Y for axial cell (q, r).
function terrainYAtHex(sim, q, r) {
  const tile = sim.tileMap.get(hexKey(q, r));
  return elevationToY(tile ? (tile.elevation ?? 1) : 1);
}

// Return exact flat tile surface Y at world (x, z).
function terrainYAtWorld(sim, x, z) {
  const [q, r] = worldToHex(x, z, HEX_RADIUS);
  return terrainYAtHex(sim, q, r);
}

// Check 3D line of sight along hexLine, blocking on raised terrain, rocks, and buildings.
export function hasLineOfSight(sim, ax, az, bx, bz, ignoreIds = null) {
  const [q0, r0] = worldToHex(ax, az, HEX_RADIUS);
  const [q1, r1] = worldToHex(bx, bz, HEX_RADIUS);
  const startRaw = sim.steer.navGrid.getElevation(q0, r0);
  const endRaw = sim.steer.navGrid.getElevation(q1, r1);
  const startElev = startRaw >= 0 ? startRaw : 1;
  const endElev = endRaw >= 0 ? endRaw : 1;
  const startY = elevationToY(startElev) + 0.45;
  const endY = elevationToY(endElev) + 0.45;

  const cells = hexLine(q0, r0, q1, r1);
  const lastIdx = cells.length - 1;
  for (let i = 1; i < lastIdx; i++) {
    const t = i / lastIdx;
    const rayY = startY + (endY - startY) * t;
    const tile = sim.tileMap.get(hexKey(cells[i][0], cells[i][1]));
    if (!tile) continue;
    const blockerH = elevationToY(tile.elevation ?? 1) + (tile.terrain === 'rock' ? 0.9 : 0.0);
    if (blockerH > rayY + 0.05) return false;
  }

  const ignore = buildIgnoreSet(ignoreIds);
  const obstacles = sim.steer.navGrid.getObstacles();
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i];
    if (ignore && ignore.has(o.id)) continue;
    if (typeof o.id === 'number' && (sim.world.flags[o.id] & EntityFlag.BUILDING) === 0) continue;
    const { dist, t } = pointToSegmentDist(o.x, o.z, ax, az, bx, bz);
    if (t > 0.001 && t < 0.999 && dist < o.r * 0.9) {
      const rayY = startY + (endY - startY) * t;
      const [oq, or] = worldToHex(o.x, o.z, HEX_RADIUS);
      const bRaw = sim.steer.navGrid.getElevation(oq, or);
      const bElev = bRaw >= 0 ? bRaw : 1;
      const buildingTopH = elevationToY(bElev) + 0.95;
      if (buildingTopH > rayY + 0.05) return false;
    }
  }
  return true;
}

// Return effective attack range including +1/+2 tile downhill high-ground bonus.
export function getEffectiveAttackRange(sim, attackerId, targetId) {
  const arch = PROTO_ARCHETYPES[sim.world.kind[attackerId]];
  const baseRange = arch ? (arch.attackRange ?? arch.atkRange ?? 0) : 0;
  if (!isEntityAlive(sim.world, targetId)) return baseRange;
  const [aq, ar] = worldToHex(sim.world.x[attackerId], sim.world.z[attackerId], HEX_RADIUS);
  const [tq, tr] = worldToHex(sim.world.x[targetId], sim.world.z[targetId], HEX_RADIUS);
  const aElev = sim.steer.navGrid.getElevation(aq, ar);
  const tElev = sim.steer.navGrid.getElevation(tq, tr);
  const bonusTiles = (aElev >= 0 && tElev >= 0) ? Math.min(2, Math.max(0, aElev - tElev)) : 0;
  return baseRange + tilesToWorld(bonusTiles);
}

// Remove a mark from both the zones store and mirrored markKinds map.
function removeEntityMark(sim, targetId) {
  sim.markKinds.delete(targetId);
  sim.zones.removeMark(targetId);
}

// Compute per-kind claimant cap for multi-unit mark balancing.
function markMaxClaimants(sim, targetId, kind) {
  if (kind === 'combat' || kind === 'gather') return 12;
  if (kind === 'haul') return Math.max(1, Math.min(12, Math.ceil((sim.world.stored[targetId] || 0) / 15)));
  return 1;
}

// Set or replace a mark in both the zones store and mirrored markKinds map.
function setEntityMark(sim, targetId, kind) {
  sim.zones.setMark(targetId, kind, { maxClaimants: markMaxClaimants(sim, targetId, kind) });
  sim.markKinds.set(targetId, kind);
}

// Rebalance active claimants across marks of kind and immediately re-route reassigned units.
function applyRebalancedMarks(sim, kind) {
  const moved = sim.zones.rebalanceMarks(kind, (uid, tid) => distEntities(sim.world, uid, tid));
  for (let i = 0; i < moved.length; i++) {
    const { unitId, toTargetId } = moved[i];
    if (!isPlayerUnit(sim, unitId) || sim.zones.isDrafted(unitId)) {
      sim.zones.releaseUnitClaim(unitId);
      continue;
    }
    const assigned = assignMarkToUnit(sim, unitId, { targetId: toTargetId, kind }, kind);
    if (!assigned) {
      sim.zones.releaseUnitClaim(unitId);
      enqueueUnitDecision(sim, unitId, 'high', 'reeval');
    }
  }
  return moved.length;
}

function initUnitJob(sim, id) {
  sim.bags.set(id, { crystal: 0, meat: 0 });
  sim.jobs.set(id, {
    phase: 'idle',
    targetId: -1,
    targetGen: 0,
    harvestTimer: 0,
    atkCooldown: 0,
    repathTimer: 0,
    buildQ: 0,
    buildR: 0,
    buildTimer: 0,
    patrolCursor: { index: 0, dir: 1 },
    patrolRouteId: null,
    autoCombatTarget: false,
    pendingEject: false,
    attackMoveGoal: null,
    draftedGatherTarget: null,
  });
}

function resetUnitJob(sim, id, phase = 'idle', clearAttackMove = true, clearDraftedGather = true) {
  const job = sim.jobs.get(id);
  if (!job) return;
  job.phase = phase;
  job.targetId = -1;
  job.targetGen = 0;
  job.harvestTimer = 0;
  job.repathTimer = 0;
  job.autoCombatTarget = false;
  if (clearAttackMove) job.attackMoveGoal = null;
  if (clearDraftedGather) job.draftedGatherTarget = null;
  sim.world.targetId[id] = -1;
  sim.world.targetGen[id] = 0;
}

function isUnitKind(kind) {
  return kind === ProtoKind.SCOUT || kind === ProtoKind.COMBATANT;
}

function isPlayerUnit(sim, id) {
  return isEntityAlive(sim.world, id) && sim.world.team[id] === 1 && isUnitKind(sim.world.kind[id]);
}

// Enqueue an event-driven brain decision for a player or red unit.
function enqueueUnitDecision(sim, unitId, lane, type) {
  if (!isEntityAlive(sim.world, unitId)) return false;
  const team = sim.world.team[unitId];
  if (team !== 1 && team !== 2) return false;
  const faction = team === 2 ? RED_FACTION : PLAYER_FACTION;
  if (team === 1 && sim.zones.isDrafted(unitId) && type !== 'reeval') return false;

  const isHigh = lane === 'high';
  if (isHigh) {
    if (sim.pendingHigh.has(unitId)) return false;
  } else if (sim.pendingBg.has(unitId) || sim.pendingHigh.has(unitId)) {
    return false;
  }

  const res = sim.brain.enqueue(faction, isHigh ? 'high' : 'background', { unitId, type });
  if (res.accepted) {
    sim.retryTimers.delete(unitId);
    if (isHigh) sim.pendingHigh.add(unitId);
    else sim.pendingBg.add(unitId);
    return true;
  }
  sim.retryTimers.set(unitId, { faction, lane: isHigh ? 'high' : 'background', type, remaining: res.retryDelay });
  return false;
}

function clearPendingFlag(sim, unitId, priority) {
  if (priority === 'high') sim.pendingHigh.delete(unitId);
  else sim.pendingBg.delete(unitId);
}

// Spill a unit's entire carried bag onto the ground as loose drop(s).
function ejectBagAsLoose(sim, unitId) {
  const bag = sim.bags.get(unitId);
  if (!bag) return;
  const x = sim.world.x[unitId];
  const z = sim.world.z[unitId];
  let idx = 0;
  if (bag.crystal > 0) {
    const a = idx * 1.9 + unitId * 0.7;
    spawnLooseDrop(sim, x + Math.cos(a) * 0.45, z + Math.sin(a) * 0.45, ResourceKind.CRYSTAL, bag.crystal);
    bag.crystal = 0;
    idx++;
  }
  if (bag.meat > 0) {
    const a = idx * 1.9 + unitId * 0.7;
    spawnLooseDrop(sim, x + Math.cos(a) * 0.45, z + Math.sin(a) * 0.45, ResourceKind.MEAT, bag.meat);
    bag.meat = 0;
  }
  sim.world.cargo[unitId] = 0;
}

// Scatter an integer resource burst as multiple loose drops around (x, z).
function burstLoot(sim, x, z, resource, totalAmount, pieces = 3) {
  if (totalAmount <= 0) return [];
  const count = Math.max(1, Math.min(pieces, totalAmount));
  const baseAmt = Math.floor(totalAmount / count);
  let rem = totalAmount - baseAmt * count;
  const spawned = [];
  for (let i = 0; i < count; i++) {
    const amt = baseAmt + (rem > 0 ? 1 : 0);
    if (rem > 0) rem--;
    const a = (i / count) * Math.PI * 2 + 0.35;
    const rad = 0.55 + (i % 2) * 0.25;
    spawned.push(spawnLooseDrop(sim, x + Math.cos(a) * rad, z + Math.sin(a) * rad, resource, amt));
  }
  return spawned;
}

// Pick a clear hex position nearest to world (x, z).
function clampClearWorld(sim, x, z, radius = 0.35) {
  const [q, r] = worldToHex(x, z, HEX_RADIUS);
  const cell = sim.steer.navGrid.findNearestClearCell(q, r, radius, x, z, 5);
  if (!cell) return [x, z];
  if (cell[0] === q && cell[1] === r && sim.steer.navGrid.isCellClear(q, r, radius)) return [x, z];
  return hexToWorld(cell[0], cell[1], HEX_RADIUS);
}

// ---- Spawning Helpers ----

// Spawn a player or enemy Base (team 1 = player deposit base; team 2 = enemy encampment base).
export function spawnPlayerBase(sim, q, r, opts = {}) {
  const arch = PROTO_ARCHETYPES[ProtoKind.BASE];
  const [x, z] = hexToWorld(q, r, HEX_RADIUS);
  const team = opts.team ?? 1;
  const storageCap = opts.storageCap ?? arch.storageCap;
  const maxHp = opts.maxHp ?? arch.maxHp;

  const id = spawnEntity(sim.world, {
    kind: ProtoKind.BASE,
    team,
    flags: arch.flags,
    x,
    y: terrainYAtHex(sim, q, r),
    z,
    stored: 0,
  });
  sim.steer.radii.set(id, arch.steerRadius);
  sim.steer.masses.set(id, arch.mass);
  sim.steer.navGrid.addObstacle(id, x, z, arch.steerRadius);
  sim.hp.set(id, maxHp);
  sim.maxHp.set(id, maxHp);
  sim.tints.set(id, TEAM_TINTS[team] || TEAM_TINTS[1]);

  if (team === 1) {
    sim.playerBases.add(id);
  }
  return id;
}

// Spawn a mobile unit (Scout or Combatant) at world (x, z).
export function spawnUnit(sim, kind, team, x, z, opts = {}) {
  const arch = PROTO_ARCHETYPES[kind];
  if (!arch) throw new Error(`Unknown unit kind: ${kind}`);
  const [sx, sz] = clampClearWorld(sim, x, z, arch.steerRadius);
  const maxHp = opts.maxHp ?? arch.maxHp;

  const id = spawnEntity(sim.world, {
    kind,
    team,
    flags: arch.flags,
    x: sx,
    y: terrainYAtWorld(sim, sx, sz),
    z: sz,
    angle: opts.angle ?? 0,
  });
  sim.steer.radii.set(id, arch.steerRadius);
  sim.steer.masses.set(id, arch.mass);
  sim.steer.speeds.set(id, opts.speed ?? arch.speed);
  sim.steer.turnRates.set(id, arch.turnRate);
  sim.hp.set(id, maxHp);
  sim.maxHp.set(id, maxHp);
  sim.tints.set(id, TEAM_TINTS[team] || TEAM_TINTS[1]);
  initUnitJob(sim, id);

  if (opts.encampmentId !== undefined) {
    sim.redMeta.set(id, { encampmentId: opts.encampmentId, homeX: sx, homeZ: sz, patrolPhase: Math.random() * Math.PI * 2 });
  }
  if (opts.drafted) {
    sim.zones.setDrafted(id, true);
  }
  return id;
}

// Spawn a static harvestable crystal deposit node at axial (q, r).
export function spawnCrystalNode(sim, q, r, amount = 300) {
  const arch = PROTO_ARCHETYPES[ProtoKind.CRYSTAL];
  const [x, z] = hexToWorld(q, r, HEX_RADIUS);
  const id = spawnEntity(sim.world, {
    kind: ProtoKind.CRYSTAL,
    team: 0,
    flags: arch.flags,
    x,
    y: terrainYAtHex(sim, q, r),
    z,
    stored: amount,
  });
  sim.steer.radii.set(id, arch.steerRadius);
  sim.steer.masses.set(id, arch.mass);
  sim.steer.navGrid.addObstacle(id, x, z, arch.steerRadius);
  sim.resourceKinds.set(id, ResourceKind.CRYSTAL);
  sim.tints.set(id, RESOURCE_TINTS[ResourceKind.CRYSTAL]);
  return id;
}

// Spawn a loose resource drop on the ground and register it with the pile system.
export function spawnLooseDrop(sim, x, z, resource = ResourceKind.CRYSTAL, amount = 10, opts = {}) {
  const arch = PROTO_ARCHETYPES[ProtoKind.LOOSE];
  const id = spawnEntity(sim.world, {
    kind: ProtoKind.LOOSE,
    team: 0,
    flags: arch.flags,
    x,
    y: terrainYAtWorld(sim, x, z),
    z,
    stored: amount,
  });
  sim.steer.radii.set(id, arch.steerRadius);
  sim.steer.masses.set(id, arch.mass);
  sim.resourceKinds.set(id, resource);
  sim.tints.set(id, RESOURCE_TINTS[resource] || RESOURCE_TINTS.crystal);
  sim.piles.registerLoose(id, { x, z, resource, amount, isStatic: Boolean(opts.isStatic) });
  if (opts.autoMark) setEntityMark(sim, id, 'haul');
  return id;
}

// Spawn a harvestable corpse entity registered with the decay & merge pile system.
export function spawnCorpse(sim, x, z, opts = {}) {
  const arch = PROTO_ARCHETYPES[ProtoKind.CORPSE];
  const cargo = {
    crystal: Math.max(0, Math.floor(opts.cargo?.crystal || 0)),
    meat: Math.max(0, Math.floor(opts.cargo?.meat || 0)),
  };
  const salvage = {
    crystal: Math.max(0, Math.floor(opts.salvage?.crystal || 0)),
    meat: Math.max(0, Math.floor(opts.salvage?.meat || 0)),
  };
  const total = cargo.crystal + cargo.meat + salvage.crystal + salvage.meat;
  const id = spawnEntity(sim.world, {
    kind: ProtoKind.CORPSE,
    team: 0,
    flags: arch.flags,
    x,
    y: terrainYAtWorld(sim, x, z),
    z,
    stored: total,
  });
  sim.steer.radii.set(id, arch.radius);
  sim.piles.registerCorpse(id, { x, z, cargo, salvage });
  const dominant = (cargo.meat + salvage.meat) >= (cargo.crystal + salvage.crystal)
    ? ResourceKind.MEAT
    : ResourceKind.CRYSTAL;
  sim.resourceKinds.set(id, dominant);
  sim.tints.set(id, dominant === ResourceKind.MEAT ? [0.78, 0.34, 0.22, 1.0] : [0.42, 0.56, 0.72, 1.0]);

  if (opts.herdId) {
    const herd = sim.deerHerds.get(opts.herdId);
    if (herd) herd.corpseIds.push(id);
    sim.corpseHerds.set(id, opts.herdId);
  }
  if (opts.autoMark ?? sim.autoMarkCorpses) {
    setEntityMark(sim, id, 'gather');
  }
  return id;
}

// Spawn a neutral deer entity at world (x, z).
export function spawnDeer(sim, x, z, opts = {}) {
  const arch = PROTO_ARCHETYPES[ProtoKind.DEER];
  const [sx, sz] = clampClearWorld(sim, x, z, arch.steerRadius);
  const maxHp = opts.maxHp ?? arch.maxHp;
  const id = spawnEntity(sim.world, {
    kind: ProtoKind.DEER,
    team: 0,
    flags: arch.flags,
    x: sx,
    y: terrainYAtWorld(sim, sx, sz),
    z: sz,
    angle: Math.random() * Math.PI * 2,
  });
  sim.steer.radii.set(id, arch.steerRadius);
  sim.steer.masses.set(id, arch.mass);
  sim.steer.speeds.set(id, arch.speed);
  sim.steer.turnRates.set(id, arch.turnRate);
  sim.hp.set(id, maxHp);
  sim.maxHp.set(id, maxHp);
  sim.tints.set(id, opts.skittish ? [1.0, 0.92, 0.76, 1.0] : [0.85, 0.78, 0.68, 1.0]);

  sim.deerState.set(id, {
    herdId: opts.herdId ?? null,
    skittish: Boolean(opts.skittish),
    homeX: opts.homeX ?? sx,
    homeZ: opts.homeZ ?? sz,
    leashRadius: opts.leashRadius ?? 5.0,
    fleeing: false,
    fleeTimer: 0,
    threatX: sx,
    threatZ: sz,
    repathTimer: 0,
    wanderTimer: 1.5 + Math.random() * 2.5,
  });
  return id;
}

// Register a deer herd that tracks live deer + unharvested corpses and respawns once both are cleared.
export function registerDeerHerd(sim, opts = {}) {
  const id = opts.id || `herd-${sim.deerHerds.size + 1}`;
  const cells = Array.isArray(opts.cells) && opts.cells.length > 0 ? opts.cells : [[0, 0]];
  let sumX = 0;
  let sumZ = 0;
  for (const [q, r] of cells) {
    const [wx, wz] = hexToWorld(q, r, HEX_RADIUS);
    sumX += wx;
    sumZ += wz;
  }
  const homeX = sumX / cells.length;
  const homeZ = sumZ / cells.length;

  const herd = {
    id,
    cells,
    count: opts.count ?? 2,
    skittish: Boolean(opts.skittish),
    homeX,
    homeZ,
    leashRadius: opts.leashRadius ?? 5.0,
    respawnDelay: opts.respawnDelay ?? 8.0,
    respawnTimer: 0,
    memberIds: [],
    corpseIds: [],
    get alive() {
      let n = 0;
      for (let i = 0; i < this.memberIds.length; i++) {
        if (isEntityAlive(sim.world, this.memberIds[i])) n++;
      }
      return n;
    },
  };
  sim.deerHerds.set(id, herd);

  if (opts.spawnNow !== false) spawnHerdMembers(sim, herd);
  return herd;
}

function spawnHerdMembers(sim, herd) {
  herd.memberIds.length = 0;
  for (let i = 0; i < herd.count; i++) {
    const [q, r] = herd.cells[i % herd.cells.length];
    const [bx, bz] = hexToWorld(q, r, HEX_RADIUS);
    const a = i * 2.39996323;
    const rad = herd.count === 1 ? 0 : 0.45;
    const deerId = spawnDeer(sim, bx + Math.cos(a) * rad, bz + Math.sin(a) * rad, {
      herdId: herd.id,
      skittish: herd.skittish,
      homeX: herd.homeX,
      homeZ: herd.homeZ,
      leashRadius: herd.leashRadius,
    });
    herd.memberIds.push(deerId);
  }
}

// Spawn a hostile Red Encampment (base + optional Supply Cache) that spawns garrison on the 'red' brain lane.
export function spawnRedEncampment(sim, opts = {}) {
  const q = opts.q ?? 6;
  const r = opts.r ?? 0;
  const baseId = spawnPlayerBase(sim, q, r, { team: 2, maxHp: opts.baseHp ?? PROTO_ARCHETYPES[ProtoKind.BASE].maxHp });
  const x = sim.world.x[baseId];
  const z = sim.world.z[baseId];

  let cacheId = -1;
  if (opts.cacheQ !== undefined && opts.cacheR !== undefined) {
    const cacheArch = PROTO_ARCHETYPES[ProtoKind.SUPPLY_CACHE];
    const [cx, cz] = hexToWorld(opts.cacheQ, opts.cacheR, HEX_RADIUS);
    cacheId = spawnEntity(sim.world, {
      kind: ProtoKind.SUPPLY_CACHE,
      team: 2,
      flags: cacheArch.flags,
      x: cx,
      y: terrainYAtHex(sim, opts.cacheQ, opts.cacheR),
      z: cz,
    });
    sim.steer.radii.set(cacheId, cacheArch.steerRadius);
    sim.steer.masses.set(cacheId, cacheArch.mass);
    sim.steer.navGrid.addObstacle(cacheId, cx, cz, cacheArch.steerRadius);
    sim.hp.set(cacheId, opts.cacheHp ?? cacheArch.maxHp);
    sim.maxHp.set(cacheId, opts.cacheHp ?? cacheArch.maxHp);
    sim.tints.set(cacheId, [1.0, 0.56, 0.28, 1.0]);
  }

  const encId = sim.encampments.length + 1;
  const enc = {
    id: encId,
    baseId,
    cacheId,
    q,
    r,
    x,
    z,
    garrisonCap: opts.garrisonCap ?? 3,
    spawnInterval: opts.spawnInterval ?? 6.0,
    get effectiveSpawnInterval() {
      const cacheAlive = this.cacheId >= 0 && sim.cacheToEnc.get(this.cacheId) === this && isEntityAlive(sim.world, this.cacheId);
      return cacheAlive ? this.spawnInterval : this.spawnInterval * 2.0;
    },
    lootAmount: opts.lootAmount ?? 80,
    cacheLootAmount: opts.cacheLootAmount ?? 40,
    spawnTimer: opts.spawnInterval ?? 6.0,
    garrisonIds: [],
    destroyed: false,
  };
  sim.encampments.push(enc);
  sim.cacheToEnc.set(cacheId, enc);
  sim.baseToEnc.set(baseId, enc);
  // Ensure the isolated 'red' brain lane exists immediately.
  sim.brain.enqueue(RED_FACTION, 'background', { type: 'enc-init', encampmentId: encId });
  return enc;
}

// ---- Player Orders & Directives ----

// Apply (or clear when kind is null/undefined) an economy mark ('gather' | 'haul') and wake autonomous units.
// Combat is managed via squads, Attack-Move, and capped Named Patrol Routes — not global Kill Marks.
export function markEntities(sim, ids, kind) {
  let count = 0;
  if (!kind) {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (!sim.markKinds.has(id)) continue;
      removeEntityMark(sim, id);
      count++;
    }
    return count;
  }
  if (kind !== 'gather' && kind !== 'haul') return 0;

  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isEntityAlive(sim.world, id)) continue;
    const eKind = sim.world.kind[id];
    if (kind === 'gather' && eKind !== ProtoKind.CRYSTAL && eKind !== ProtoKind.CORPSE) continue;
    if (kind === 'haul' && eKind !== ProtoKind.LOOSE) continue;
    setEntityMark(sim, id, kind);
    count++;
  }
  if (count > 0) {
    // Rebalance already-assigned units evenly across active marks of this kind.
    applyRebalancedMarks(sim, kind);

    // Wake idle autonomous player units (or patrollers whose Haul/Gather outranks Combat) to claim marks.
    for (let id = 0; id < sim.world.highWater; id++) {
      if (!isPlayerUnit(sim, id) || sim.zones.isDrafted(id)) continue;
      const job = sim.jobs.get(id);
      if (!job) continue;
      if (job.phase === 'idle' || job.phase === 'patrol') {
        enqueueUnitDecision(sim, id, 'background', 'idle');
      }
    }
  }
  return count;
}

// Draft player units, canceling active autonomous marks/deposits/patrol slots.
export function draftUnits(sim, ids) {
  let count = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isPlayerUnit(sim, id)) continue;
    sim.zones.setDrafted(id, true);
    sim.draftedPatrols.delete(id);
    resetUnitJob(sim, id, 'idle');
    clearSteeredGoal(sim.world, sim.steer, id);
    count++;
  }
  return count;
}

// Undraft player units back into autonomy and enqueue high-lane re-evaluation.
export function undraftUnits(sim, ids) {
  let count = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isPlayerUnit(sim, id)) continue;
    sim.zones.setDrafted(id, false);
    sim.draftedPatrols.delete(id);
    resetUnitJob(sim, id, 'idle');
    enqueueUnitDecision(sim, id, 'high', 'reeval');
    count++;
  }
  return count;
}

// Issue a direct move order (drafting the units) using shared flow-field group steering.
export function orderMoveDrafted(sim, ids, x, z, opts = {}) {
  const valid = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isPlayerUnit(sim, id)) continue;
    sim.zones.setDrafted(id, true);
    sim.draftedPatrols.delete(id);
    resetUnitJob(sim, id, 'move');
    valid.push(id);
  }
  if (valid.length === 0) return 0;
  return assignGroupFlowGoal(sim.world, sim.steer, valid, x, z, {
    queue: Boolean(opts.queue),
    spread: opts.spread !== false,
    factionId: PLAYER_FACTION,
  });
}

// Issue a StarCraft-style attack-move order: engage hostiles en route, then resume marching to goal.
export function orderAttackMoveDrafted(sim, ids, goalX, goalZ, { queue = false, spread = true } = {}) {
  const valid = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isPlayerUnit(sim, id)) continue;
    sim.zones.setDrafted(id, true);
    sim.draftedPatrols.delete(id);
    resetUnitJob(sim, id, 'attack-move', false);
    const job = sim.jobs.get(id);
    if (job) job.attackMoveGoal = { goalX, goalZ };
    valid.push(id);
  }
  if (valid.length === 0) return 0;
  return assignGroupFlowGoal(sim.world, sim.steer, valid, goalX, goalZ, {
    queue: Boolean(queue),
    spread: spread !== false,
    factionId: PLAYER_FACTION,
  });
}

// Issue a direct attack order against targetId (drafting player units if team 1).
export function orderAttackDrafted(sim, ids, targetId) {
  if (!isEntityAlive(sim.world, targetId)) return 0;
  let count = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isEntityAlive(sim.world, id) || !isUnitKind(sim.world.kind[id])) continue;
    if (sim.world.team[id] === 1) {
      sim.zones.setDrafted(id, true);
      sim.draftedPatrols.delete(id);
    }
    const job = sim.jobs.get(id);
    if (!job) continue;
    resetUnitJob(sim, id, 'attack');
    job.targetId = targetId;
    job.targetGen = sim.world.gen[targetId];
    job.autoCombatTarget = false;
    setEntityTarget(sim.world, id, targetId);
    count++;
  }
  return count;
}

// Order drafted gatherers (e.g. Scouts) into a focused gather-and-deposit loop on a specific crystal or corpse.
export function orderGatherDrafted(sim, ids, targetId) {
  if (!isEntityAlive(sim.world, targetId)) return 0;
  const tKind = sim.world.kind[targetId];
  if (tKind !== ProtoKind.CRYSTAL && tKind !== ProtoKind.CORPSE) return 0;

  let count = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isPlayerUnit(sim, id)) continue;
    const arch = PROTO_ARCHETYPES[sim.world.kind[id]];
    if (!arch || !arch.canGather) continue;

    sim.zones.setDrafted(id, true);
    sim.draftedPatrols.delete(id);
    const job = sim.jobs.get(id);
    if (!job) continue;

    const targetRef = { id: targetId, gen: sim.world.gen[targetId], kind: 'gather' };
    if (getTotalBag(sim.bags.get(id)) >= arch.cargoCap) {
      job.draftedGatherTarget = targetRef;
      if (!startDepositRun(sim, id, { preserveDraftedGather: true })) {
        resetUnitJob(sim, id, 'idle');
      }
      count++;
      continue;
    }

    resetUnitJob(sim, id, 'gather', true, false);
    job.draftedGatherTarget = targetRef;
    job.targetId = targetId;
    job.targetGen = targetRef.gen;
    setEntityTarget(sim.world, id, targetId);
    const [px, pz] = pickApproachPoint(
      sim.world.x[id], sim.world.z[id],
      sim.world.x[targetId], sim.world.z[targetId],
      GATHER_ARRIVE_DIST - 0.25, arch.steerRadius, sim.steer.navGrid, id,
    );
    assignSteeredGoal(sim.world, sim.steer, id, px, pz, { stopRadius: 0.20, factionId: PLAYER_FACTION });
    count++;
  }
  return count;
}

// Order drafted haulers (Scouts or Combatants) to pick up a specific loose pile and deposit it at Base.
export function orderHaulDrafted(sim, ids, targetId) {
  if (!isEntityAlive(sim.world, targetId) || sim.world.kind[targetId] !== ProtoKind.LOOSE) return 0;

  let count = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isPlayerUnit(sim, id)) continue;
    const arch = PROTO_ARCHETYPES[sim.world.kind[id]];
    if (!arch || !arch.canHaul) continue;

    sim.zones.setDrafted(id, true);
    sim.draftedPatrols.delete(id);
    const job = sim.jobs.get(id);
    if (!job) continue;

    const targetRef = { id: targetId, gen: sim.world.gen[targetId], kind: 'haul' };
    if (getTotalBag(sim.bags.get(id)) >= arch.cargoCap) {
      job.draftedGatherTarget = targetRef;
      if (!startDepositRun(sim, id, { preserveDraftedGather: true })) {
        resetUnitJob(sim, id, 'idle');
      }
      count++;
      continue;
    }

    resetUnitJob(sim, id, 'haul', true, false);
    job.draftedGatherTarget = targetRef;
    job.targetId = targetId;
    job.targetGen = targetRef.gen;
    setEntityTarget(sim.world, id, targetId);
    assignSteeredGoal(sim.world, sim.steer, id, sim.world.x[targetId], sim.world.z[targetId], {
      stopRadius: HAUL_ARRIVE_DIST - 0.15,
      factionId: PLAYER_FACTION,
    });
    count++;
  }
  return count;
}

// Order drafted units carrying cargo to deposit directly at a chosen player Base.
export function orderDepositDrafted(sim, ids, baseId) {
  if (!isEntityAlive(sim.world, baseId) || sim.world.kind[baseId] !== ProtoKind.BASE || sim.world.team[baseId] !== 1) return 0;
  let count = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isPlayerUnit(sim, id)) continue;
    if (getTotalBag(sim.bags.get(id)) <= 0) continue;
    sim.zones.setDrafted(id, true);
    sim.draftedPatrols.delete(id);
    if (startDepositRun(sim, id, { baseId })) count++;
  }
  return count;
}

// Order drafted units to patrol an ad-hoc sequence of world [x, z] points without altering named routes.
export function orderDraftedPatrol(sim, ids, points) {
  if (!Array.isArray(points) || points.length === 0) return 0;
  const pts = points.map(([px, pz]) => [px, pz]);
  let count = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (!isPlayerUnit(sim, id)) continue;
    sim.zones.setDrafted(id, true);
    resetUnitJob(sim, id, 'patrol-drafted');
    sim.draftedPatrols.set(id, { points: pts, index: 0, dir: 1 });
    assignSteeredGoal(sim.world, sim.steer, id, pts[0][0], pts[0][1], { stopRadius: PATROL_WP_ARRIVE_DIST, factionId: unitFactionId(sim, id) });
    count++;
  }
  return count;
}

// Check whether axial hex (q, r) is a valid walkable tile clear for a new Base.
export function isValidBuildSite(sim, q, r) {
  if (!sim.tileMap.has(hexKey(q, r))) return false;
  return sim.steer.navGrid.isCellClear(q, r, PROTO_ARCHETYPES[ProtoKind.BASE].steerRadius);
}

// Order capable units (e.g. Scouts) to construct a new player Base at axial (q, r).
export function orderBuildBase(sim, ids, q, r, opts = {}) {
  const free = Boolean(opts.free);
  if (!free && sim.bank.crystal < BUILD_BASE_COST) return { ok: false, reason: 'insufficient' };
  const builderId = ids.find((id) => isPlayerUnit(sim, id) && PROTO_ARCHETYPES[sim.world.kind[id]]?.canBuild);
  if (builderId === undefined) return { ok: false, reason: 'no-builder' };
  const [tx, tz] = hexToWorld(q, r, HEX_RADIUS);
  if (!isValidBuildSite(sim, q, r)) {
    return { ok: false, reason: 'blocked' };
  }
  if (!free) sim.bank.crystal -= BUILD_BASE_COST;
  sim.zones.setDrafted(builderId, true);
  sim.draftedPatrols.delete(builderId);
  resetUnitJob(sim, builderId, 'build');
  const job = sim.jobs.get(builderId);
  job.buildQ = q;
  job.buildR = r;
  job.buildTimer = BUILD_BASE_DURATION;
  assignSteeredGoal(sim.world, sim.steer, builderId, tx, tz, { stopRadius: BUILD_ARRIVE_DIST, factionId: unitFactionId(sim, builderId) });
  return { ok: true, builderId };
}

// Train a Scout or Combatant directly from a player base using banked crystal (no freeDebt).
export function trainUnitFromBase(sim, baseId, kind) {
  if (!isEntityAlive(sim.world, baseId) || sim.world.kind[baseId] !== ProtoKind.BASE || sim.world.team[baseId] !== 1) {
    return { ok: false, reason: 'invalid-base' };
  }
  const arch = PROTO_ARCHETYPES[kind];
  if (!arch || !isUnitKind(kind)) return { ok: false, reason: 'invalid-kind' };
  if (sim.bank.crystal < arch.buildCost) return { ok: false, reason: 'insufficient' };

  sim.bank.crystal -= arch.buildCost;
  const bx = sim.world.x[baseId];
  const bz = sim.world.z[baseId];
  const [sx, sz] = pickApproachPoint(bx + 1.5, bz, bx, bz, 1.45, arch.steerRadius, sim.steer.navGrid, sim.world.highWater);
  const id = spawnUnit(sim, kind, 1, sx, sz);
  return { ok: true, id };
}

// Kept as a no-op helper for backwards compatibility now that combat-sim uses a global pool.
export function flushAllBases() {}

// Signal active autonomous player units to immediately re-evaluate priorities.
export function applyPrioritiesNow(sim) {
  let count = 0;
  for (let id = 0; id < sim.world.highWater; id++) {
    if (!isPlayerUnit(sim, id) || sim.zones.isDrafted(id)) continue;
    if (enqueueUnitDecision(sim, id, 'high', 'reeval')) count++;
  }
  return count;
}

// ---- Damage & Death ----

// Apply damage to targetId, triggering hurtAmt flash across 20% HP buckets and handling deaths/loot/corpses.
function applyDamage(sim, targetId, amount, attackerId = -1) {
  if (!isEntityAlive(sim.world, targetId) || amount <= 0) return false;
  const maxHp = sim.maxHp.get(targetId) ?? 1;
  const prevHp = sim.hp.get(targetId) ?? maxHp;
  const nextHp = Math.max(0, prevHp - amount);
  sim.hp.set(targetId, nextHp);

  const prevBucket = Math.floor((prevHp - 1e-5) / (maxHp * 0.2));
  const nextBucket = Math.floor((nextHp - 1e-5) / (maxHp * 0.2));
  if (nextHp <= 0 || nextBucket < prevBucket) {
    sim.world.hurtAmt[targetId] = 1.0;
  }

  if (attackerId >= 0 && isEntityAlive(sim.world, attackerId)) {
    const atkTeam = sim.world.team[attackerId];
    if (atkTeam === 1) sim.attackedByPlayer.add(targetId);

    // Deer flee away from attacker on hit.
    const ds = sim.deerState.get(targetId);
    if (ds) {
      ds.fleeing = true;
      ds.fleeTimer = 0;
      ds.threatX = sim.world.x[attackerId];
      ds.threatZ = sim.world.z[attackerId];
      ds.repathTimer = 0;
    }

    // Autonomous or self-defending player unit reaction.
    if (isPlayerUnit(sim, targetId)) {
      const job = sim.jobs.get(targetId);
      const arch = PROTO_ARCHETYPES[sim.world.kind[targetId]];
      if (sim.zones.isDrafted(targetId)) {
        // Drafted units retaliate immediately when stopped/idle or attack-moving (preserving attackMoveGoal).
        if (job && (job.phase === 'idle' || job.phase === 'attack-move')) {
          resetUnitJob(sim, targetId, 'attack', false);
          job.targetId = attackerId;
          job.targetGen = sim.world.gen[attackerId];
          job.autoCombatTarget = true;
          setEntityTarget(sim.world, targetId, attackerId);
        }
      } else if (job && arch && job.phase !== 'attack') {
        const hasCargo = getTotalBag(sim.bags.get(targetId)) > 0;
        const react = sim.zones.decideCombatReaction(arch.name, 'attacked', hasCargo);
        if (react.engage) {
          resetUnitJob(sim, targetId, 'attack');
          job.targetId = attackerId;
          job.targetGen = sim.world.gen[attackerId];
          job.autoCombatTarget = true;
          setEntityTarget(sim.world, targetId, attackerId);
        }
      }
    }

    // Red unit retaliates when hit directly.
    if (isEntityAlive(sim.world, targetId) && sim.world.team[targetId] === 2 && isUnitKind(sim.world.kind[targetId])) {
      const job = sim.jobs.get(targetId);
      if (job && job.phase !== 'attack') {
        resetUnitJob(sim, targetId, 'attack');
        job.targetId = attackerId;
        job.targetGen = sim.world.gen[attackerId];
        job.autoCombatTarget = true;
        setEntityTarget(sim.world, targetId, attackerId);
      }
    }
  }

  if (nextHp <= 0) {
    handleEntityDeath(sim, targetId);
    return true;
  }
  return false;
}

function handleEntityDeath(sim, id) {
  const kind = sim.world.kind[id];
  const x = sim.world.x[id];
  const z = sim.world.z[id];
  const arch = PROTO_ARCHETYPES[kind];

  removeEntityMark(sim, id);
  sim.zones.releaseUnitAll(id);
  sim.draftedPatrols.delete(id);
  sim.attackedByPlayer.delete(id);

  // Spawn drops/corpses BEFORE destroyEntity so the dying entity's ID is not immediately recycled into its own corpse/loot.
  if (kind === ProtoKind.SUPPLY_CACHE) {
    sim.steer.navGrid.removeObstacle(id);
    const enc = sim.cacheToEnc.get(id);
    if (enc) {
      burstLoot(sim, x, z, ResourceKind.CRYSTAL, enc.cacheLootAmount, 3);
      sim.cacheToEnc.delete(id);
    }
    destroyEntity(sim.world, id);
    return;
  }

  if (kind === ProtoKind.BASE) {
    sim.steer.navGrid.removeObstacle(id);
    sim.playerBases.delete(id);
    const enc = sim.baseToEnc.get(id);
    if (enc) {
      enc.destroyed = true;
      burstLoot(sim, x, z, ResourceKind.CRYSTAL, enc.lootAmount, 4);
      sim.baseToEnc.delete(id);
    }
    destroyEntity(sim.world, id);
    return;
  }

  if (kind === ProtoKind.DEER) {
    const ds = sim.deerState.get(id);
    const herdId = ds?.herdId ?? null;
    sim.deerState.delete(id);
    spawnCorpse(sim, x, z, {
      cargo: { crystal: 0, meat: 0 },
      salvage: { crystal: 0, meat: arch?.salvageMeat ?? 60 },
      herdId,
    });
    destroyEntity(sim.world, id);
    return;
  }

  if (isUnitKind(kind)) {
    const bag = sim.bags.get(id);
    const cargo = bag ? { crystal: bag.crystal, meat: bag.meat } : { crystal: 0, meat: 0 };
    const salvage = {
      crystal: arch?.salvageCrystal ?? 0,
      meat: arch?.salvageMeat ?? 0,
    };
    sim.bags.delete(id);
    sim.jobs.delete(id);
    sim.redMeta.delete(id);
    spawnCorpse(sim, x, z, { cargo, salvage });
    destroyEntity(sim.world, id);
    return;
  }

  destroyEntity(sim.world, id);
}

// Cleanly remove an entity from the live sim without spawning death drops or corpses (for map transit).
export function despawnEntityCleanly(sim, id) {
  if (!isEntityAlive(sim.world, id)) return false;
  const kind = sim.world.kind[id];
  const flags = sim.world.flags[id];

  removeEntityMark(sim, id);
  sim.zones.releaseUnitAll(id);
  sim.draftedPatrols.delete(id);
  sim.attackedByPlayer.delete(id);
  sim.bags.delete(id);
  sim.jobs.delete(id);
  sim.redMeta.delete(id);
  sim.pendingHigh.delete(id);
  sim.pendingBg.delete(id);
  sim.retryTimers.delete(id);
  sim.deerState.delete(id);

  const herdId = sim.corpseHerds.get(id);
  if (herdId) {
    const herd = sim.deerHerds.get(herdId);
    if (herd) herd.corpseIds = herd.corpseIds.filter((c) => c !== id);
    sim.corpseHerds.delete(id);
  }
  if (kind === ProtoKind.LOOSE) {
    sim.piles.unregisterLoose(id);
  }

  clearSteeredGoal(sim.world, sim.steer, id);
  sim.steer.radii.remove(id);

  if ((flags & EntityFlag.BUILDING) !== 0
    || kind === ProtoKind.CRYSTAL
    || kind === ProtoKind.BASE
    || kind === ProtoKind.SUPPLY_CACHE) {
    sim.steer.navGrid.removeObstacle(id);
    sim.playerBases.delete(id);
    sim.cacheToEnc.delete(id);
    sim.baseToEnc.delete(id);
  }

  return destroyEntity(sim.world, id);
}

// ---- Brain Decision Handlers ----

// Find nearest alive player Base for global-pool drop-off (no per-base storage cap).
function findDepositBaseForUnit(sim, unitId) {
  let bestId = -1;
  let bestD = Infinity;
  for (const baseId of sim.playerBases) {
    if (!isEntityAlive(sim.world, baseId)) continue;
    const d = distEntities(sim.world, unitId, baseId);
    if (d < bestD) { bestD = d; bestId = baseId; }
  }
  return bestId;
}

function startDepositRun(sim, unitId, opts = {}) {
  const bag = sim.bags.get(unitId);
  const cargoAmt = getTotalBag(bag);
  if (cargoAmt <= 0) return false;
  const baseId = opts.baseId >= 0 ? opts.baseId : findDepositBaseForUnit(sim, unitId);
  if (baseId < 0) return false;

  const arch = PROTO_ARCHETYPES[sim.world.kind[unitId]];
  const job = sim.jobs.get(unitId);
  resetUnitJob(sim, unitId, 'return', true, !opts.preserveDraftedGather);
  job.targetId = baseId;
  job.targetGen = sim.world.gen[baseId];
  setEntityTarget(sim.world, unitId, baseId);
  const [px, pz] = pickApproachPoint(
    sim.world.x[unitId], sim.world.z[unitId],
    sim.world.x[baseId], sim.world.z[baseId],
    DEPOSIT_ARRIVE_DIST - 0.25, arch.steerRadius, sim.steer.navGrid, unitId,
  );
  assignSteeredGoal(sim.world, sim.steer, unitId, px, pz, { stopRadius: 0.20, factionId: unitFactionId(sim, unitId) });
  return true;
}

function assignMarkToUnit(sim, unitId, mark, jobKind) {
  const arch = PROTO_ARCHETYPES[sim.world.kind[unitId]];
  const job = sim.jobs.get(unitId);
  if (!job || !arch) return false;

  const targetId = mark.targetId;
  if (!isEntityAlive(sim.world, targetId)) {
    removeEntityMark(sim, targetId);
    return false;
  }

  if (jobKind === 'combat') {
    const hasCargo = getTotalBag(sim.bags.get(unitId)) > 0;
    const react = sim.zones.decideCombatReaction(arch.name, 'combat-mark', hasCargo);
    if (!react.engage) return false;
    if (!sim.zones.claimMark(unitId, targetId)) return false;
    if (react.ejectCargo) ejectBagAsLoose(sim, unitId);
    resetUnitJob(sim, unitId, 'attack');
    job.targetId = targetId;
    job.targetGen = sim.world.gen[targetId];
    job.autoCombatTarget = true;
    setEntityTarget(sim.world, unitId, targetId);
    return true;
  }

  if (jobKind === 'gather') {
    if (!arch.canGather) return false;
    const tKind = sim.world.kind[targetId];
    if (tKind !== ProtoKind.CRYSTAL && tKind !== ProtoKind.CORPSE) return false;
    if (!sim.zones.claimMark(unitId, targetId)) return false;
    resetUnitJob(sim, unitId, 'gather');
    job.targetId = targetId;
    job.targetGen = sim.world.gen[targetId];
    setEntityTarget(sim.world, unitId, targetId);
    const [px, pz] = pickApproachPoint(
      sim.world.x[unitId], sim.world.z[unitId],
      sim.world.x[targetId], sim.world.z[targetId],
      GATHER_ARRIVE_DIST - 0.25, arch.steerRadius, sim.steer.navGrid, unitId,
    );
    assignSteeredGoal(sim.world, sim.steer, unitId, px, pz, { stopRadius: 0.20, factionId: unitFactionId(sim, unitId) });
    return true;
  }

  if (jobKind === 'haul') {
    if (!arch.canHaul) return false;
    if (sim.world.kind[targetId] !== ProtoKind.LOOSE) return false;
    if (!sim.zones.claimMark(unitId, targetId)) return false;
    resetUnitJob(sim, unitId, 'haul');
    job.targetId = targetId;
    job.targetGen = sim.world.gen[targetId];
    setEntityTarget(sim.world, unitId, targetId);
    assignSteeredGoal(sim.world, sim.steer, unitId, sim.world.x[targetId], sim.world.z[targetId], { stopRadius: HAUL_ARRIVE_DIST - 0.15, factionId: unitFactionId(sim, unitId) });
    return true;
  }

  return false;
}

function handlePlayerDecision(sim, req) {
  const unitId = req.unitId;
  if (!isPlayerUnit(sim, unitId) || sim.zones.isDrafted(unitId)) return;
  const arch = PROTO_ARCHETYPES[sim.world.kind[unitId]];
  const job = sim.jobs.get(unitId);
  if (!arch || !job) return;

  // Release any previous mark/deposit/ad-hoc patrol before picking fresh work on re-eval.
  if (req.type === 'reeval') {
    sim.draftedPatrols.delete(unitId);
    sim.zones.releaseUnitClaim(unitId);
    sim.zones.releaseDepositReservation(unitId);
  }

  // Patrol is strictly a Combat role: immediately release any held slot if Combat is OFF.
  if (!sim.zones.isJobEnabled(arch.name, 'combat')) {
    sim.zones.releasePatrolSlot(unitId);
  }

  const distFn = (tid) => distEntities(sim.world, unitId, tid);
  const bag = sim.bags.get(unitId);
  const cargoAmt = getTotalBag(bag);
  const hasRoom = cargoAmt < arch.cargoCap;
  const enabledJobs = sim.zones.getEffectiveJobs(arch.name);

  // Walk enabled jobs in exact player priority order so Combat > Haul ejects cargo
  // for Named Patrols, while Haul > Combat deposits carried cargo first.
  for (let j = 0; j < enabledJobs.length; j++) {
    const jobKind = enabledJobs[j];

    if (jobKind === 'combat') {
      // Join an open (or already-held) enabled Named Patrol Route, ejecting cargo since Combat won priority.
      const routeId = sim.zones.getUnitPatrolRoute(unitId) ?? sim.zones.claimOpenPatrolSlot(unitId);
      if (routeId !== null) {
        const route = sim.zones.getPatrolRoute(routeId);
        if (route && route.enabled && route.waypointIds.length > 0) {
          if (getTotalBag(bag) > 0) ejectBagAsLoose(sim, unitId);
          resetUnitJob(sim, unitId, 'patrol');
          job.patrolRouteId = routeId;
          const wpId = route.waypointIds[Math.min(job.patrolCursor.index, route.waypointIds.length - 1)];
          const wp = sim.zones.getWaypoint(wpId);
          if (wp) assignSteeredGoal(sim.world, sim.steer, unitId, wp.x, wp.z, { stopRadius: PATROL_WP_ARRIVE_DIST, factionId: PLAYER_FACTION });
          return;
        }
      }
      continue;
    }

    if (jobKind === 'haul') {
      if (cargoAmt > 0 && startDepositRun(sim, unitId)) return;
      if (!arch.canHaul || !hasRoom) continue;
      while (true) {
        const mark = sim.zones.pickBalancedMark('haul', distFn);
        if (!mark) break;
        if (!isEntityAlive(sim.world, mark.targetId)) {
          removeEntityMark(sim, mark.targetId);
          continue;
        }
        if (assignMarkToUnit(sim, unitId, mark, 'haul')) return;
        break;
      }
      continue;
    }

    if (jobKind === 'gather') {
      if (!arch.canGather || !hasRoom) continue;
      while (true) {
        const mark = sim.zones.pickBalancedMark('gather', distFn);
        if (!mark) break;
        if (!isEntityAlive(sim.world, mark.targetId)) {
          removeEntityMark(sim, mark.targetId);
          continue;
        }
        if (assignMarkToUnit(sim, unitId, mark, 'gather')) return;
        break;
      }
    }
  }

  // Fallback: deposit any remaining partial cargo if no earlier job claimed the unit.
  if (cargoAmt > 0 && startDepositRun(sim, unitId)) return;

  resetUnitJob(sim, unitId, 'idle');
}

function handleRedDecision(sim, req) {
  if (req.type === 'enc-init') return;
  const unitId = req.unitId;
  if (!isEntityAlive(sim.world, unitId) || sim.world.team[unitId] !== 2) return;
  const meta = sim.redMeta.get(unitId);
  const job = sim.jobs.get(unitId);
  if (!meta || !job) return;
  if (job.phase === 'attack' && isEntityAlive(sim.world, job.targetId, job.targetGen)) return;

  // Scan for closest player target within RED_AGGRO_RANGE and within leash of encampment home.
  let bestTarget = -1;
  let bestDist = RED_AGGRO_RANGE;
  for (let tid = 0; tid < sim.world.highWater; tid++) {
    if (sim.world.alive[tid] === 0 || sim.world.team[tid] !== 1) continue;
    const dToTarget = distEntities(sim.world, unitId, tid);
    if (dToTarget > bestDist) continue;
    const dFromHome = dist2D(sim.world.x[tid], sim.world.z[tid], meta.homeX, meta.homeZ);
    if (dFromHome > RED_LEASH_RADIUS) continue;
    bestDist = dToTarget;
    bestTarget = tid;
  }

  if (bestTarget >= 0) {
    resetUnitJob(sim, unitId, 'attack');
    job.targetId = bestTarget;
    job.targetGen = sim.world.gen[bestTarget];
    job.autoCombatTarget = true;
    setEntityTarget(sim.world, unitId, bestTarget);
    return;
  }

  // Return to patrol ring around encampment home.
  if (sim.world.state[unitId] === EntityState.IDLE) {
    meta.patrolPhase += 1.4;
    const px = meta.homeX + Math.cos(meta.patrolPhase) * 1.4;
    const pz = meta.homeZ + Math.sin(meta.patrolPhase) * 1.4;
    const [tx, tz] = clampClearWorld(sim, px, pz, 0.36);
    assignSteeredGoal(sim.world, sim.steer, unitId, tx, tz, { stopRadius: 0.5, factionId: RED_FACTION });
    job.phase = 'patrol';
  }
}

// ---- Per-Frame Subsystems ----

function stepTracers(sim, dt) {
  for (let i = sim.tracers.length - 1; i >= 0; i--) {
    sim.tracers[i].ttl -= dt;
    if (sim.tracers[i].ttl <= 0) sim.tracers.splice(i, 1);
  }
}

function stepEncampments(sim, dt) {
  for (let i = 0; i < sim.encampments.length; i++) {
    const enc = sim.encampments[i];
    if (enc.destroyed || !isEntityAlive(sim.world, enc.baseId)) {
      enc.destroyed = true;
      continue;
    }

    // Prune dead garrison entries cleanly.
    for (let g = enc.garrisonIds.length - 1; g >= 0; g--) {
      if (!isEntityAlive(sim.world, enc.garrisonIds[g])) enc.garrisonIds.splice(g, 1);
    }

    const interval = enc.effectiveSpawnInterval;
    if (enc.garrisonIds.length < enc.garrisonCap) {
      enc.spawnTimer -= dt;
      if (enc.spawnTimer <= 0) {
        enc.spawnTimer = interval;
        const arch = PROTO_ARCHETYPES[ProtoKind.COMBATANT];
        const a = enc.garrisonIds.length * 1.2 + 0.4;
        const [sx, sz] = pickApproachPoint(
          enc.x + 1.2, enc.z + Math.sin(a),
          enc.x, enc.z,
          1.35, arch.steerRadius, sim.steer.navGrid, enc.id + enc.garrisonIds.length,
        );
        const uid = spawnUnit(sim, ProtoKind.COMBATANT, 2, sx, sz, { encampmentId: enc.id });
        enc.garrisonIds.push(uid);
        enqueueUnitDecision(sim, uid, 'background', 'red-patrol');
      }
    }

    // Periodically evaluate red garrison patrol/aggro via the isolated 'red' brain lane.
    for (let g = 0; g < enc.garrisonIds.length; g++) {
      const uid = enc.garrisonIds[g];
      const job = sim.jobs.get(uid);
      if (job && job.phase !== 'attack') {
        enqueueUnitDecision(sim, uid, 'background', 'red-patrol');
      }
    }
  }
}

function stepDeerAndHerds(sim, dt) {
  sim.deerState.forEach((ds, id) => {
    if (!isEntityAlive(sim.world, id)) {
      sim.deerState.delete(id);
      return;
    }

    const x = sim.world.x[id];
    const z = sim.world.z[id];

    // Skittish deer flee when any mobile unit enters DEER_SPOOK_RADIUS.
    if (ds.skittish && !ds.fleeing) {
      let nearestThreat = -1;
      let bestD = DEER_SPOOK_RADIUS;
      for (let uid = 0; uid < sim.world.highWater; uid++) {
        if (sim.world.alive[uid] === 0) continue;
        const t = sim.world.team[uid];
        if (t !== 1 && t !== 2) continue;
        if (!isUnitKind(sim.world.kind[uid])) continue;
        const d = distEntities(sim.world, id, uid);
        if (d < bestD) { bestD = d; nearestThreat = uid; }
      }
      if (nearestThreat >= 0) {
        ds.fleeing = true;
        ds.fleeTimer = 0;
        ds.threatX = sim.world.x[nearestThreat];
        ds.threatZ = sim.world.z[nearestThreat];
        ds.repathTimer = 0;
      }
    }

    if (ds.fleeing) {
      ds.fleeTimer += dt;
      ds.repathTimer -= dt;
      const distHome = dist2D(x, z, ds.homeX, ds.homeZ);

      if (ds.fleeTimer >= DEER_MAX_FLEE_SEC) {
        ds.fleeing = false;
        ds.fleeTimer = 0;
        clearSteeredGoal(sim.world, sim.steer, id);
        return;
      }

      if (ds.repathTimer <= 0) {
        ds.repathTimer = 0.35;
        let dx = x - ds.threatX;
        let dz = z - ds.threatZ;
        const dLen = Math.hypot(dx, dz) || 1;
        dx /= dLen;
        dz /= dLen;

        // Bend flee vector tangentially/inward near leash edge so deer stay within herd leash.
        if (distHome >= ds.leashRadius * 0.72) {
          const hx = (ds.homeX - x) / (distHome || 1);
          const hz = (ds.homeZ - z) / (distHome || 1);
          const tx = -hz;
          const tz = hx;
          const pull = distHome >= ds.leashRadius * 0.9 ? 1.4 : 0.75;
          dx = dx * 0.35 + hx * pull + tx * 0.65;
          dz = dz * 0.35 + hz * pull + tz * 0.65;
          const nLen = Math.hypot(dx, dz) || 1;
          dx /= nLen;
          dz /= nLen;
        }

        let gx = x + dx * 2.2;
        let gz = z + dz * 2.2;
        const gDist = dist2D(gx, gz, ds.homeX, ds.homeZ);
        if (gDist > ds.leashRadius * 0.92) {
          const scale = (ds.leashRadius * 0.92) / gDist;
          gx = ds.homeX + (gx - ds.homeX) * scale;
          gz = ds.homeZ + (gz - ds.homeZ) * scale;
        }
        const [cx, cz] = clampClearWorld(sim, gx, gz, 0.38);
        assignSteeredGoal(sim.world, sim.steer, id, cx, cz, { stopRadius: 0.35, factionId: NEUTRAL_FACTION });
      }
      return;
    }

    // Gentle idle wander inside leash.
    ds.wanderTimer -= dt;
    if (ds.wanderTimer <= 0 && sim.world.state[id] === EntityState.IDLE) {
      ds.wanderTimer = 3.0 + Math.random() * 3.0;
      const a = Math.random() * Math.PI * 2;
      const rad = Math.random() * Math.min(1.6, ds.leashRadius * 0.4);
      const [cx, cz] = clampClearWorld(sim, ds.homeX + Math.cos(a) * rad, ds.homeZ + Math.sin(a) * rad, 0.38);
      assignSteeredGoal(sim.world, sim.steer, id, cx, cz, { stopRadius: 0.4, factionId: NEUTRAL_FACTION });
    }
  });

  // Respawn herds once all live deer AND all their corpses are cleared.
  for (const herd of sim.deerHerds.values()) {
    for (let i = herd.corpseIds.length - 1; i >= 0; i--) {
      const cid = herd.corpseIds[i];
      if (!sim.piles.getCorpse(cid)) herd.corpseIds.splice(i, 1);
    }
    if (herd.alive === 0 && herd.corpseIds.length === 0) {
      herd.respawnTimer += dt;
      if (herd.respawnTimer >= herd.respawnDelay) {
        herd.respawnTimer = 0;
        spawnHerdMembers(sim, herd);
      }
    } else {
      herd.respawnTimer = 0;
    }
  }
}

// Find nearest hostile (team 2) within maxRange (never unmarked neutral deer).
function findNearestHostileInRange(sim, unitId, maxRange) {
  let bestTid = -1;
  let bestDist = maxRange;
  for (let tid = 0; tid < sim.world.highWater; tid++) {
    if (sim.world.alive[tid] === 0 || sim.world.team[tid] !== 2) continue;
    const d = distEntities(sim.world, unitId, tid);
    if (d <= bestDist) {
      bestDist = d;
      bestTid = tid;
    }
  }
  return bestTid;
}

function stepUnits(sim, dt) {
  for (let id = 0; id < sim.world.highWater; id++) {
    if (sim.world.alive[id] === 0) continue;
    const kind = sim.world.kind[id];
    if (!isUnitKind(kind)) continue;
    const arch = PROTO_ARCHETYPES[kind];
    const job = sim.jobs.get(id);
    if (!job) continue;

    if (job.atkCooldown > 0) job.atkCooldown = Math.max(0, job.atkCooldown - dt);

    // Transition finished direct moves to idle so drafted auto-engage activates once stopped.
    if (job.phase === 'move' && sim.world.state[id] === EntityState.IDLE) {
      resetUnitJob(sim, id, 'idle');
    }

    // ---- Drafted Attack-Move ----
    if (job.phase === 'attack-move') {
      const goal = job.attackMoveGoal;
      if (!goal) {
        resetUnitJob(sim, id, 'idle');
        continue;
      }
      const distGoal = dist2D(sim.world.x[id], sim.world.z[id], goal.goalX, goal.goalZ);
      if (distGoal <= 0.8 || (sim.world.state[id] === EntityState.IDLE && distGoal <= 1.25)) {
        resetUnitJob(sim, id, 'idle');
        clearSteeredGoal(sim.world, sim.steer, id);
        continue;
      }

      const hostileId = findNearestHostileInRange(sim, id, arch.aggroRange);
      if (hostileId >= 0) {
        resetUnitJob(sim, id, 'attack', false);
        job.targetId = hostileId;
        job.targetGen = sim.world.gen[hostileId];
        job.autoCombatTarget = true;
        setEntityTarget(sim.world, id, hostileId);
        continue;
      }

      if (sim.world.state[id] === EntityState.IDLE) {
        assignSteeredGoal(sim.world, sim.steer, id, goal.goalX, goal.goalZ, { stopRadius: 0.75, factionId: PLAYER_FACTION });
      }
      continue;
    }

    // ---- Drafted ad-hoc patrol ----
    if (job.phase === 'patrol-drafted') {
      const dp = sim.draftedPatrols.get(id);
      if (!dp) { resetUnitJob(sim, id, 'idle'); continue; }
      const pt = dp.points[dp.index];
      if (dist2D(sim.world.x[id], sim.world.z[id], pt[0], pt[1]) <= PATROL_WP_ARRIVE_DIST + 0.15) {
        dp.index = (dp.index + 1) % dp.points.length;
        const nextPt = dp.points[dp.index];
        assignSteeredGoal(sim.world, sim.steer, id, nextPt[0], nextPt[1], { stopRadius: PATROL_WP_ARRIVE_DIST, factionId: unitFactionId(sim, id) });
      }
      continue;
    }

    // ---- Named autonomous patrol ----
    if (job.phase === 'patrol' && sim.world.team[id] === 1) {
      if (!sim.zones.isJobEnabled(arch.name, 'combat')) {
        sim.zones.releasePatrolSlot(id);
        resetUnitJob(sim, id, 'idle');
        enqueueUnitDecision(sim, id, 'background', 'idle');
        continue;
      }
      const routeId = sim.zones.getUnitPatrolRoute(id);
      const route = routeId !== null ? sim.zones.getPatrolRoute(routeId) : null;
      if (!route || !route.enabled || route.waypointIds.length === 0) {
        sim.zones.releasePatrolSlot(id);
        resetUnitJob(sim, id, 'idle');
        enqueueUnitDecision(sim, id, 'background', 'idle');
        continue;
      }

      const wpId = route.waypointIds[Math.min(job.patrolCursor.index, route.waypointIds.length - 1)];
      const wp = sim.zones.getWaypoint(wpId);
      if (wp && dist2D(sim.world.x[id], sim.world.z[id], wp.x, wp.z) <= PATROL_WP_ARRIVE_DIST + 0.15) {
        job.patrolCursor = advancePatrolCursor(route, job.patrolCursor);
        const nextWp = sim.zones.getWaypoint(route.waypointIds[job.patrolCursor.index]);
        if (nextWp) assignSteeredGoal(sim.world, sim.steer, id, nextWp.x, nextWp.z, { stopRadius: PATROL_WP_ARRIVE_DIST, factionId: unitFactionId(sim, id) });
      }

      // Check patrol aggro within route leash.
      if (wp && sim.zones.isJobEnabled(arch.name, 'combat')) {
        const distFromRoute = dist2D(sim.world.x[id], sim.world.z[id], wp.x, wp.z);
        for (let tid = 0; tid < sim.world.highWater; tid++) {
          if (sim.world.alive[tid] === 0 || tid === id) continue;
          const tTeam = sim.world.team[tid];
          if (tTeam === 1) continue;
          const isKillMarked = sim.markKinds.get(tid) === 'combat';
          const engage = shouldPatrolEngage({
            targetTeam: tTeam,
            attackerTeam: 1,
            isKillMarked,
            attackedByFriendly: sim.attackedByPlayer.has(tid),
            distToTarget: distEntities(sim.world, id, tid),
            aggroRadius: arch.aggroRange,
            distFromRoute,
            leashRadius: route.leashRadius,
          });
          if (engage) {
            resetUnitJob(sim, id, 'attack');
            job.targetId = tid;
            job.targetGen = sim.world.gen[tid];
            job.autoCombatTarget = true;
            setEntityTarget(sim.world, id, tid);
            break;
          }
        }
      }
      continue;
    }

    // ---- Combat Attack Phase ----
    if (job.phase === 'attack') {
      const targetId = job.targetId;
      if (!isEntityAlive(sim.world, targetId, job.targetGen)) {
        if (sim.world.team[id] === 1 && sim.zones.isDrafted(id) && job.attackMoveGoal) {
          const goal = job.attackMoveGoal;
          resetUnitJob(sim, id, 'attack-move', false);
          assignSteeredGoal(sim.world, sim.steer, id, goal.goalX, goal.goalZ, { stopRadius: 0.75, factionId: PLAYER_FACTION });
          continue;
        }
        resetUnitJob(sim, id, 'idle');
        clearSteeredGoal(sim.world, sim.steer, id);
        if (sim.world.team[id] === 1 && !sim.zones.isDrafted(id)) {
          enqueueUnitDecision(sim, id, 'high', 'target-died');
        }
        continue;
      }

      const tx = sim.world.x[targetId];
      const tz = sim.world.z[targetId];
      const d = distEntities(sim.world, id, targetId);
      const targetR = sim.steer.radii.get(targetId) ?? 0.35;
      const effRange = getEffectiveAttackRange(sim, id, targetId);
      const inRange = d <= effRange + (arch.ranged ? 0 : targetR);
      const losOk = !arch.ranged || hasLineOfSight(sim, sim.world.x[id], sim.world.z[id], tx, tz, [id, targetId]);

      if (inRange && losOk) {
        clearSteeredGoal(sim.world, sim.steer, id);
        const targetAngle = Math.atan2(tx - sim.world.x[id], tz - sim.world.z[id]);
        sim.world.angle[id] = targetAngle;
        if (job.atkCooldown <= 0) {
          job.atkCooldown = arch.atkInterval;
          sim.world.atkAmt[id] = 1.0;
          if (arch.ranged) {
            sim.tracers.push({
              x0: sim.world.x[id],
              y0: sim.world.y[id] + 0.35,
              z0: sim.world.z[id],
              x1: tx,
              y1: sim.world.y[targetId] + 0.35,
              z1: tz,
              team: sim.world.team[id],
              ttl: TRACER_TTL,
            });
          }
          applyDamage(sim, targetId, arch.dmg, id);
        }
      } else {
        job.repathTimer -= dt;
        if (job.repathTimer <= 0 || sim.world.state[id] === EntityState.IDLE) {
          job.repathTimer = 0.25;
          assignSteeredGoal(sim.world, sim.steer, id, tx, tz, { stopRadius: Math.max(0.55, effRange * 0.65), factionId: unitFactionId(sim, id) });
        }
      }
      continue;
    }

    // ---- Build Base Phase ----
    if (job.phase === 'build') {
      const [bx, bz] = hexToWorld(job.buildQ, job.buildR, HEX_RADIUS);
      if (dist2D(sim.world.x[id], sim.world.z[id], bx, bz) <= BUILD_ARRIVE_DIST + 0.2) {
        clearSteeredGoal(sim.world, sim.steer, id);
        job.buildTimer -= dt;
        if (job.buildTimer <= 0) {
          spawnPlayerBase(sim, job.buildQ, job.buildR);
          resetUnitJob(sim, id, 'idle');
          sim.zones.setDrafted(id, false);
          enqueueUnitDecision(sim, id, 'background', 'idle');
        }
      }
      continue;
    }

    // ---- Gather Crystal / Corpse Phase ----
    if (job.phase === 'gather') {
      const targetId = job.targetId;
      if (!isEntityAlive(sim.world, targetId, job.targetGen)) {
        sim.zones.releaseUnitClaim(id);
        resetUnitJob(sim, id, 'idle');
        if (!startDepositRun(sim, id)) enqueueUnitDecision(sim, id, 'high', 'target-died');
        continue;
      }

      const d = distEntities(sim.world, id, targetId);
      if (d <= GATHER_ARRIVE_DIST + 0.3) {
        clearSteeredGoal(sim.world, sim.steer, id);
        job.harvestTimer += dt;
        if (job.harvestTimer >= arch.harvestInterval) {
          job.harvestTimer -= arch.harvestInterval;
          const bag = sim.bags.get(id);
          const room = Math.max(0, arch.cargoCap - getTotalBag(bag));
          const chunk = Math.min(arch.harvestChunk, room);
          const tKind = sim.world.kind[targetId];

          if (chunk > 0 && tKind === ProtoKind.CORPSE) {
            const res = sim.piles.harvestCorpse(targetId, chunk);
            bag.crystal += res.taken.crystal;
            bag.meat += res.taken.meat;
            sim.world.cargo[id] = getTotalBag(bag);
            const leftRec = sim.piles.getCorpse(targetId);
            sim.world.stored[targetId] = leftRec
              ? leftRec.cargo.crystal + leftRec.cargo.meat + leftRec.salvage.crystal + leftRec.salvage.meat
              : 0;
            if (res.depleted) {
              removeEntityMark(sim, targetId);
              const herdId = sim.corpseHerds.get(targetId);
              if (herdId) {
                const herd = sim.deerHerds.get(herdId);
                if (herd) herd.corpseIds = herd.corpseIds.filter((c) => c !== targetId);
                sim.corpseHerds.delete(targetId);
              }
              destroyEntity(sim.world, targetId);
            }
          } else if (chunk > 0 && tKind === ProtoKind.CRYSTAL) {
            const avail = sim.world.stored[targetId];
            const take = Math.min(chunk, avail);
            sim.world.stored[targetId] = avail - take;
            bag.crystal += take;
            sim.world.cargo[id] = getTotalBag(bag);
            if (sim.world.stored[targetId] <= 0) {
              removeEntityMark(sim, targetId);
              sim.steer.navGrid.removeObstacle(targetId);
              destroyEntity(sim.world, targetId);
            }
          }

          if (getTotalBag(bag) >= arch.cargoCap || !isEntityAlive(sim.world, targetId)) {
            sim.zones.releaseUnitClaim(id);
            const keepLoop = sim.zones.isDrafted(id) && isEntityAlive(sim.world, targetId);
            if (!startDepositRun(sim, id, { preserveDraftedGather: keepLoop })) {
              resetUnitJob(sim, id, 'idle');
              if (!sim.zones.isDrafted(id)) enqueueUnitDecision(sim, id, 'background', 'idle');
            }
          }
        }
      } else if (sim.world.state[id] === EntityState.IDLE) {
        const [px, pz] = pickApproachPoint(
          sim.world.x[id], sim.world.z[id],
          sim.world.x[targetId], sim.world.z[targetId],
          GATHER_ARRIVE_DIST - 0.25, arch.steerRadius, sim.steer.navGrid, id,
        );
        assignSteeredGoal(sim.world, sim.steer, id, px, pz, { stopRadius: 0.20, factionId: unitFactionId(sim, id) });
      }
      continue;
    }

    // ---- Haul Loose Drop Phase ----
    if (job.phase === 'haul') {
      const targetId = job.targetId;
      if (!isEntityAlive(sim.world, targetId, job.targetGen)) {
        sim.zones.releaseUnitClaim(id);
        resetUnitJob(sim, id, 'idle');
        if (!startDepositRun(sim, id)) enqueueUnitDecision(sim, id, 'high', 'target-died');
        continue;
      }

      if (distEntities(sim.world, id, targetId) <= HAUL_ARRIVE_DIST + 0.25) {
        const bag = sim.bags.get(id);
        const room = Math.max(0, arch.cargoCap - getTotalBag(bag));
        const resKind = sim.resourceKinds.get(targetId) || ResourceKind.CRYSTAL;
        const avail = sim.world.stored[targetId];
        const take = Math.min(room, avail);
        if (take > 0) {
          bag[resKind] = (bag[resKind] || 0) + take;
          sim.world.cargo[id] = getTotalBag(bag);
          const left = avail - take;
          sim.world.stored[targetId] = left;
          if (left <= 0) {
            removeEntityMark(sim, targetId);
            sim.piles.unregisterLoose(targetId);
            destroyEntity(sim.world, targetId);
          } else {
            sim.piles.updateLooseAmount(targetId, left);
          }
        }
        sim.zones.releaseUnitClaim(id);
        const keepLoop = sim.zones.isDrafted(id) && isEntityAlive(sim.world, targetId);
        if (!startDepositRun(sim, id, { preserveDraftedGather: keepLoop })) {
          resetUnitJob(sim, id, 'idle');
          if (!sim.zones.isDrafted(id)) enqueueUnitDecision(sim, id, 'background', 'idle');
        }
      } else if (sim.world.state[id] === EntityState.IDLE) {
        assignSteeredGoal(sim.world, sim.steer, id, sim.world.x[targetId], sim.world.z[targetId], {
          stopRadius: 0.20,
          factionId: unitFactionId(sim, id),
        });
      }
      continue;
    }

    // ---- Return to Deposit Base Phase ----
    if (job.phase === 'return') {
      const baseId = job.targetId;
      if (!isEntityAlive(sim.world, baseId, job.targetGen)) {
        if (!startDepositRun(sim, id, { preserveDraftedGather: sim.zones.isDrafted(id) })) {
          resetUnitJob(sim, id, 'idle');
          if (!sim.zones.isDrafted(id)) enqueueUnitDecision(sim, id, 'high', 'target-died');
        }
        continue;
      }

      if (distEntities(sim.world, id, baseId) <= DEPOSIT_ARRIVE_DIST + 0.25) {
        const bag = sim.bags.get(id);
        const amt = getTotalBag(bag);
        if (amt > 0) {
          sim.bank.crystal += bag.crystal || 0;
          sim.bank.meat += bag.meat || 0;
          bag.crystal = 0;
          bag.meat = 0;
          sim.world.cargo[id] = 0;
        }

        // Drafted gather/haul loops return directly to their assigned crystal, corpse, or loose pile.
        const loopTarget = sim.zones.isDrafted(id) ? job.draftedGatherTarget : null;
        if (loopTarget && isEntityAlive(sim.world, loopTarget.id, loopTarget.gen)) {
          if (loopTarget.kind === 'gather') orderGatherDrafted(sim, [id], loopTarget.id);
          else orderHaulDrafted(sim, [id], loopTarget.id);
          continue;
        }

        resetUnitJob(sim, id, 'idle');
        if (!sim.zones.isDrafted(id)) enqueueUnitDecision(sim, id, 'background', 'idle');
      } else if (sim.world.state[id] === EntityState.IDLE) {
        const [px, pz] = pickApproachPoint(
          sim.world.x[id], sim.world.z[id],
          sim.world.x[baseId], sim.world.z[baseId],
          DEPOSIT_ARRIVE_DIST - 0.25, arch.steerRadius, sim.steer.navGrid, id,
        );
        assignSteeredGoal(sim.world, sim.steer, id, px, pz, { stopRadius: 0.20, factionId: unitFactionId(sim, id) });
      }
      continue;
    }

    // ---- Idle Drafted Auto-Engage & Autonomous Wakeup ----
    if (job.phase === 'idle' && sim.world.team[id] === 1) {
      if (sim.zones.isDrafted(id)) {
        if (sim.world.state[id] === EntityState.IDLE) {
          const hostileId = findNearestHostileInRange(sim, id, arch.aggroRange);
          if (hostileId >= 0) {
            resetUnitJob(sim, id, 'attack');
            job.targetId = hostileId;
            job.targetGen = sim.world.gen[hostileId];
            job.autoCombatTarget = true;
            setEntityTarget(sim.world, id, hostileId);
          }
        }
      } else if (sim.zones.getOpenMarks().length > 0 || sim.zones.listPatrolRoutes().length > 0) {
        enqueueUnitDecision(sim, id, 'background', 'idle');
      }
    }
  }
}

function stepPiles(sim, dt) {
  const decayEv = sim.piles.stepDecay(dt * sim.decaySpeedMultiplier);
  for (let i = 0; i < decayEv.expired.length; i++) {
    const exp = decayEv.expired[i];
    removeEntityMark(sim, exp.id);
    const herdId = sim.corpseHerds.get(exp.id);
    if (herdId) {
      const herd = sim.deerHerds.get(herdId);
      if (herd) herd.corpseIds = herd.corpseIds.filter((c) => c !== exp.id);
      sim.corpseHerds.delete(exp.id);
    }
    if (exp.spillCargo.crystal > 0) spawnLooseDrop(sim, exp.x, exp.z, ResourceKind.CRYSTAL, exp.spillCargo.crystal);
    if (exp.spillCargo.meat > 0) spawnLooseDrop(sim, exp.x + 0.3, exp.z, ResourceKind.MEAT, exp.spillCargo.meat);
    if (isEntityAlive(sim.world, exp.id)) destroyEntity(sim.world, exp.id);
  }

  const mergeEv = sim.piles.stepMergeBudget();
  sim.mergeCounts.loose += mergeEv.looseMerges.length;
  sim.mergeCounts.corpse += mergeEv.corpseMerges.length;
  for (let i = 0; i < mergeEv.looseMerges.length; i++) {
    const m = mergeEv.looseMerges[i];
    if (isEntityAlive(sim.world, m.intoId)) {
      sim.world.stored[m.intoId] = m.amount;
      if (sim.markKinds.get(m.intoId) === 'haul') setEntityMark(sim, m.intoId, 'haul');
    }
    removeEntityMark(sim, m.fromId);
    if (isEntityAlive(sim.world, m.fromId)) destroyEntity(sim.world, m.fromId);
  }
  for (let i = 0; i < mergeEv.corpseMerges.length; i++) {
    const m = mergeEv.corpseMerges[i];
    const rec = sim.piles.getCorpse(m.intoId);
    if (rec && isEntityAlive(sim.world, m.intoId)) {
      sim.world.stored[m.intoId] = rec.cargo.crystal + rec.cargo.meat + rec.salvage.crystal + rec.salvage.meat;
    }
    const donorHerdId = sim.corpseHerds.get(m.fromId);
    if (donorHerdId) {
      const herd = sim.deerHerds.get(donorHerdId);
      if (herd) {
        herd.corpseIds = herd.corpseIds.filter((c) => c !== m.fromId);
        if (!herd.corpseIds.includes(m.intoId)) herd.corpseIds.push(m.intoId);
      }
      sim.corpseHerds.delete(m.fromId);
      sim.corpseHerds.set(m.intoId, donorHerdId);
    }
    removeEntityMark(sim, m.fromId);
    if (isEntityAlive(sim.world, m.fromId)) destroyEntity(sim.world, m.fromId);
  }
}

function stepAnimDecay(sim, dt) {
  for (let id = 0; id < sim.world.highWater; id++) {
    if (sim.world.alive[id] === 0) continue;
    if (sim.world.atkAmt[id] > 0) sim.world.atkAmt[id] = Math.max(0, sim.world.atkAmt[id] - dt * 3.8);
    if (sim.world.hurtAmt[id] > 0) sim.world.hurtAmt[id] = Math.max(0, sim.world.hurtAmt[id] - dt * 3.2);
  }
}

// ---- Simulation Construction & Tick ----

// Populate a horizontal M4 battlefield aligned with scenario JSON pads/zones (or fallback coordinates).
function populateDefaultBattlefield(sim) {
  let minCol = Infinity;
  let maxCol = -Infinity;
  for (const t of sim.tileMap.values()) {
    const col = t.q + t.r * 0.5;
    if (col < minCol) minCol = col;
    if (col > maxCol) maxCol = col;
  }
  const span = Math.max(12, maxCol - minCol);
  const leftQ = Math.round(minCol + span * 0.16);
  const midQ = Math.round(minCol + span * 0.45);
  const rightQ = Math.round(minCol + span * 0.82);

  const zonesById = new Map();
  if (Array.isArray(sim.map?.zones)) {
    for (const z of sim.map.zones) zonesById.set(z.id, z);
  }
  const pads = Array.isArray(sim.map?.overrides)
    ? sim.map.overrides.filter((o) => o.terrain === 'pad')
    : [];
  const leftPad = pads.find((o) => o.q + o.r * 0.5 < 0);
  const rightPads = pads
    .filter((o) => o.q + o.r * 0.5 > 0)
    .sort((a, b) => a.r - b.r);

  const [baseQ, baseR] = leftPad ? [leftPad.q, leftPad.r] : [leftQ, 0];
  spawnPlayerBase(sim, baseQ, baseR, { storageCap: 300 });
  const [bx, bz] = hexToWorld(baseQ, baseR, HEX_RADIUS);

  for (let i = 0; i < 3; i++) {
    spawnUnit(sim, ProtoKind.SCOUT, 1, bx + 1.4, bz + (i - 1) * 1.1);
  }
  for (let i = 0; i < 3; i++) {
    spawnUnit(sim, ProtoKind.COMBATANT, 1, bx + 2.8, bz + (i - 1) * 1.1);
  }

  // Player high-yield crystals + mid-field crystals + starter loose drops.
  const playerCrystalCells = zonesById.get('player-crystals')?.cells
    || [[baseQ - 2, baseR - 2], [baseQ - 2, baseR], [baseQ - 1, baseR + 2]];
  for (const [q, r] of playerCrystalCells) {
    spawnCrystalNode(sim, q, r, 300);
  }

  const midCrystalCells = zonesById.get('mid-crystals')?.cells
    || [[midQ, -2], [midQ, 2]];
  for (const [q, r] of midCrystalCells) {
    spawnCrystalNode(sim, q, r, 220);
  }

  const midLooseCells = zonesById.get('mid-loose')?.cells || [];
  midLooseCells.forEach(([q, r], idx) => {
    const [lx, lz] = hexToWorld(q, r, HEX_RADIUS);
    const res = idx % 3 === 0 ? ResourceKind.MEAT : ResourceKind.CRYSTAL;
    spawnLooseDrop(sim, lx, lz, res, 15, { isStatic: false });
  });

  // Two Deer herds center-left (3 passive, 3 skittish).
  const passiveCells = zonesById.get('deer-passive')?.cells
    || [[midQ - 2, -1], [midQ - 1, -2]];
  const skittishCells = zonesById.get('deer-skittish')?.cells
    || [[midQ - 2, 2], [midQ - 1, 2]];

  registerDeerHerd(sim, {
    id: 'herd-passive',
    cells: passiveCells,
    count: 3,
    skittish: false,
    leashRadius: 4.5,
    respawnDelay: 10.0,
    spawnNow: true,
  });
  registerDeerHerd(sim, {
    id: 'herd-skittish',
    cells: skittishCells,
    count: 3,
    skittish: true,
    leashRadius: 4.8,
    respawnDelay: 10.0,
    spawnNow: true,
  });

  // Two Red Encampments on the far right edge, each with a destructible Supply Cache 2 hexes west.
  const encCoords = rightPads.length >= 2
    ? rightPads.slice(0, 2).map((o) => [o.q, o.r])
    : [[rightQ, -4], [rightQ, 4]];
  for (const [eq, er] of encCoords) {
    spawnRedEncampment(sim, {
      q: eq,
      r: er,
      cacheQ: eq - 2,
      cacheR: er,
      garrisonCap: 4,
      spawnInterval: 6.0,
      lootAmount: 80,
      cacheLootAmount: 40,
    });
  }

  // Pre-seed 1 sample Named Patrol Route on the center-left frontier.
  const northRow = -3;
  const southRow = 3;
  const frontierCol = Math.round(minCol + span * 0.33);
  const northQ = frontierCol - Math.floor(northRow / 2);
  const southQ = frontierCol - Math.floor(southRow / 2);
  const [nwx, nwz] = clampClearWorld(sim, ...hexToWorld(northQ, northRow, HEX_RADIUS), 0.36);
  const [swx, swz] = clampClearWorld(sim, ...hexToWorld(southQ, southRow, HEX_RADIUS), 0.36);
  const [nq, nr] = worldToHex(nwx, nwz, HEX_RADIUS);
  const [sq, sr] = worldToHex(swx, swz, HEX_RADIUS);
  const wpNorth = sim.zones.addWaypoint('North Post', nq, nr, nwx, nwz);
  const wpSouth = sim.zones.addWaypoint('South Post', sq, sr, swx, swz);
  sim.zones.createPatrolRoute({
    name: 'Mid Watch',
    waypointIds: [wpNorth.id, wpSouth.id],
    mode: 'ping-pong',
    unitCap: 2,
    leashRadius: tilesToWorld(4),
  });
}

// Spawn declarative map.entities onto their specified hex cells with exact elevation Y heights.
function populateFromMapEntities(sim, entities) {
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    if (!e || typeof e.kind !== 'string') continue;
    const team = e.team ?? 0;
    const [wx, wz] = hexToWorld(e.q, e.r, HEX_RADIUS);
    if (e.kind === 'base') {
      spawnPlayerBase(sim, e.q, e.r, { team: team || 1 });
    } else if (e.kind === 'scout') {
      spawnUnit(sim, ProtoKind.SCOUT, team || 1, wx, wz);
    } else if (e.kind === 'combatant') {
      spawnUnit(sim, ProtoKind.COMBATANT, team || 1, wx, wz);
    } else if (e.kind === 'crystal') {
      spawnCrystalNode(sim, e.q, e.r, e.amount || 300);
    } else if (e.kind === 'loose') {
      spawnLooseDrop(sim, wx, wz, e.resource || ResourceKind.CRYSTAL, e.amount || 10);
    } else if (e.kind === 'deer') {
      spawnDeer(sim, wx, wz);
    } else if (e.kind === 'corpse') {
      spawnCorpse(sim, wx, wz, { salvage: { crystal: 0, meat: e.amount || 30 } });
    } else if (e.kind === 'supply_cache') {
      const cacheArch = PROTO_ARCHETYPES[ProtoKind.SUPPLY_CACHE];
      const cacheId = spawnEntity(sim.world, {
        kind: ProtoKind.SUPPLY_CACHE,
        team: team || 2,
        flags: cacheArch.flags,
        x: wx,
        y: terrainYAtHex(sim, e.q, e.r),
        z: wz,
      });
      sim.steer.radii.set(cacheId, cacheArch.steerRadius);
      sim.steer.masses.set(cacheId, cacheArch.mass);
      sim.steer.navGrid.addObstacle(cacheId, wx, wz, cacheArch.steerRadius);
      sim.hp.set(cacheId, cacheArch.maxHp);
      sim.maxHp.set(cacheId, cacheArch.maxHp);
      sim.tints.set(cacheId, [1.0, 0.56, 0.28, 1.0]);
    }
  }
}

// Mark dormant portal beacons as discovered once any friendly mobile unit enters <= 3 hex tiles.
function updatePortalDiscovery(sim) {
  if (!sim.portals || sim.portals.length === 0) return;
  for (let i = 0; i < sim.portals.length; i++) {
    const p = sim.portals[i];
    if (p.discovered) continue;
    for (let id = 0; id < sim.world.highWater; id++) {
      if (sim.world.alive[id] === 0 || sim.world.team[id] !== 1) continue;
      if ((sim.world.flags[id] & EntityFlag.MOBILE) === 0) continue;
      const [uq, ur] = worldToHex(sim.world.x[id], sim.world.z[id], HEX_RADIUS);
      if (hexDistance(uq, ur, p.q, p.r) <= 3) {
        p.discovered = true;
        break;
      }
    }
  }
}

// Create a pure headless M4 combat, herding, encampment, decay & merge simulation.
export function createCombatSim(map, opts = {}) {
  const tileMap = expandMapTiles(map);
  const world = createWorld(512);
  const steer = createSteeringStore(world, tileMap, { maxFields: 64 });
  const brain = createBrainScheduler(opts.brainConfig);
  const zones = createZonesStore();
  const piles = createPileSystem(opts.pileConfig);

  const portals = [];
  if (Array.isArray(map?.zones)) {
    for (const z of map.zones) {
      if (z.kind !== 'portal' || !Array.isArray(z.cells) || z.cells.length === 0) continue;
      portals.push({
        id: z.id,
        q: z.cells[0][0],
        r: z.cells[0][1],
        discovered: false,
      });
    }
  }

  const sim = {
    map,
    tileMap,
    world,
    steer,
    brain,
    zones,
    piles,
    portals,
    bank: { crystal: opts.initialCrystal ?? 150, meat: opts.initialMeat ?? 0 },
    hp: attachSparseSet(world, (cap) => new Float32Array(cap)),
    maxHp: attachSparseSet(world, (cap) => new Float32Array(cap)),
    tints: attachSparseSet(world, (cap) => new Array(cap)),
    resourceKinds: attachSparseSet(world, (cap) => new Array(cap)),
    bags: new Map(),
    jobs: new Map(),
    markKinds: new Map(),
    playerBases: new Set(),
    redMeta: new Map(),
    deerState: new Map(),
    deerHerds: new Map(),
    corpseHerds: new Map(),
    draftedPatrols: new Map(),
    attackedByPlayer: new Set(),
    encampments: [],
    cacheToEnc: new Map(),
    baseToEnc: new Map(),
    tracers: [],
    pendingHigh: new Set(),
    pendingBg: new Set(),
    retryTimers: new Map(),
    autoMarkCorpses: opts.autoMarkCorpses ?? false,
    decaySpeedMultiplier: opts.decaySpeedMultiplier ?? 1,
    mergeCounts: { loose: 0, corpse: 0 },
    elapsed: 0,
  };

  if (opts.populateDefault === true) {
    populateDefaultBattlefield(sim);
  } else if (opts.populateDefault !== false && opts.spawnMapEntities !== false) {
    if (Array.isArray(map?.entities) && map.entities.length > 0) {
      populateFromMapEntities(sim, map.entities);
    } else {
      populateDefaultBattlefield(sim);
    }
  }
  updatePortalDiscovery(sim);
  return sim;
}

// Advance the headless M4 simulation by dt seconds.
export function tickCombatSim(sim, dt) {
  const step = Math.min(Math.max(0, dt), 0.1);
  sim.elapsed += step;

  stepAnimDecay(sim, step);
  stepTracers(sim, step);

  // Flush jittered retry timers back into brain queues.
  for (const [unitId, retry] of [...sim.retryTimers.entries()]) {
    retry.remaining -= step;
    if (retry.remaining <= 0) {
      sim.retryTimers.delete(unitId);
      enqueueUnitDecision(sim, unitId, retry.lane, retry.type);
    }
  }

  stepEncampments(sim, step);
  stepUnits(sim, step);
  stepDeerAndHerds(sim, step);

  // Drain both isolated faction brain lanes independently.
  sim.brain.drainAll((factionId, req, prio) => {
    if (req.unitId !== undefined) clearPendingFlag(sim, req.unitId, prio);
    if (factionId === PLAYER_FACTION) handlePlayerDecision(sim, req);
    else if (factionId === RED_FACTION) handleRedDecision(sim, req);
  });

  tickSteering(sim.world, sim.steer, step);

  // Smoothly seat mobile entities onto interpolated terrain elevation (flat d0/d1 ramps stay crisp on d2+ cliffs).
  for (let id = 0; id < sim.world.highWater; id++) {
    if (sim.world.alive[id] === 0) continue;
    if ((sim.world.flags[id] & EntityFlag.MOBILE) === 0) continue;
    sim.world.y[id] = sampleTerrainY(sim.tileMap, sim.world.x[id], sim.world.z[id], HEX_RADIUS);
  }

  updatePortalDiscovery(sim);
  stepPiles(sim, step);
}

// Return a compact diagnostic summary of active player/red/neutral entities and economy.
export function getCombatSummary(sim) {
  const playerBases = [];
  let scoutCount = 0;
  let combatantCount = 0;
  let draftedCount = 0;
  let redUnitCount = 0;
  let deerCount = 0;
  let stored = 0;
  let cap = 0;

  for (let id = 0; id < sim.world.highWater; id++) {
    if (sim.world.alive[id] === 0) continue;
    const kind = sim.world.kind[id];
    const team = sim.world.team[id];
    if (kind === ProtoKind.BASE && team === 1) {
      playerBases.push(id);
      stored += sim.world.stored[id];
      cap += Math.max(0, sim.zones.getFreeSpace(id) + sim.zones.getIncomingReserved(id) + sim.world.stored[id]);
    } else if (kind === ProtoKind.SCOUT && team === 1) {
      scoutCount++;
      if (sim.zones.isDrafted(id)) draftedCount++;
    } else if (kind === ProtoKind.COMBATANT && team === 1) {
      combatantCount++;
      if (sim.zones.isDrafted(id)) draftedCount++;
    } else if (kind === ProtoKind.COMBATANT && team === 2) {
      redUnitCount++;
    } else if (kind === ProtoKind.DEER) {
      deerCount++;
    }
  }

  let encampmentGarrison = 0;
  let encampmentsAlive = 0;
  for (let i = 0; i < sim.encampments.length; i++) {
    const enc = sim.encampments[i];
    if (enc.destroyed) continue;
    encampmentsAlive++;
    encampmentGarrison += enc.garrisonIds.length;
  }

  return {
    bank: { ...sim.bank },
    playerBases,
    baseStorage: { stored, cap },
    scoutCount,
    combatantCount,
    draftedCount,
    redUnitCount,
    deerCount,
    corpseCount: sim.piles.getCorpseCount(),
    looseCount: sim.piles.getLooseCount(),
    encampmentsAlive,
    encampmentGarrison,
    mergeCounts: { ...sim.mergeCounts },
    brainStats: {
      proto: sim.brain.getStats(PLAYER_FACTION),
      red: sim.brain.getStats(RED_FACTION),
    },
    elapsed: sim.elapsed,
  };
}
