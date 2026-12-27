// Pure, DOM-free simulation rules shared by Hub MVP, Mission 0, and Node tests.

import {
  EntityKind,
  EntityFlag,
  EntityState,
  spawnEntity,
  destroyEntity,
  isEntityAlive,
  setEntityTarget,
} from './ecs.js';
import { HEX_RADIUS, hexToWorld, worldToHex, hexKey } from './hex.js';
import { projectPoint } from './math.js';
import { recordTx } from './txlog.js';

export const DRONE_COST = 50;
export const LINGER_COST = 25;
export const HIVE_MORPH_COST = 50;
export const HIVE_STORAGE_CAP = 500;
export const DRONE_SPEED = 2.4;
export const LINGER_SPEED = 3.1;
export const DEER_SPEED = 0.7;
export const HIVE_SPEED = 0.9;
export const DRONE_CARGO_CAP = 20;
export const LINGER_CARGO_CAP = 10;
export const HARVEST_CHUNK = 10;
export const LINGER_HARVEST_CHUNK = 5;
export const HARVEST_INTERVAL = 1.0;
export const LINGER_HARVEST_INTERVAL = 0.7;
export const HARVEST_RANGE = 1.15;
export const ATTACK_RANGE = 0.95;
// STATIC_HIVE_R (0.95) + DRONE_STEER_R (0.30) = 1.25; +0.35 margin triggers cleanly from any side.
export const DEPOSIT_RANGE = 1.60;
export const ABSORB_RANGE = 1.60;

// Base combat stats per entity kind (null means non-combatant).
export const COMBAT_STATS = Object.freeze({
  [EntityKind.DRONE]: { maxHp: 25, dmg: 3, atkInterval: 1.0, cargoCap: DRONE_CARGO_CAP, harvestChunk: HARVEST_CHUNK, harvestInterval: HARVEST_INTERVAL },
  [EntityKind.LINGER]: { maxHp: 35, dmg: 10, atkInterval: 0.65, cargoCap: LINGER_CARGO_CAP, harvestChunk: LINGER_HARVEST_CHUNK, harvestInterval: LINGER_HARVEST_INTERVAL },
  [EntityKind.DEER]: { maxHp: 50, dmg: 0, atkInterval: 0, meatDrop: 60 },
});

// Visual display scale, pick/collision radius, and albedo brightness per entity kind relative to HEX_RADIUS = 1.0.
export const KIND_METRICS = Object.freeze({
  [EntityKind.DRONE]: { name: 'drone', label: 'Drone', scale: 0.34, radius: 0.38, brightness: 1.08 },
  [EntityKind.HIVE]: { name: 'hive', label: 'Hive', scale: 1.15, radius: 1.05, brightness: 0.88 },
  [EntityKind.CRYSTAL]: { name: 'crystal', label: 'Mineral Crystal', scale: 0.42, radius: 0.55, brightness: 1.05 },
  [EntityKind.LINGER]: { name: 'linger', label: 'Linger', scale: 0.30, radius: 0.34, brightness: 1.08 },
  [EntityKind.DEER]: { name: 'deer', label: 'Wild Deer', scale: 0.80, radius: 0.65, brightness: 1.0 },
});

const NAME_TO_KIND = Object.freeze({
  drone: EntityKind.DRONE,
  hive: EntityKind.HIVE,
  crystal: EntityKind.CRYSTAL,
  linger: EntityKind.LINGER,
  deer: EntityKind.DEER,
});

// Convert a map JSON entity kind string into its numeric EntityKind enum value.
export function entityKindFromName(name) {
  return NAME_TO_KIND[name] ?? EntityKind.NONE;
}

// Count alive entities matching the specified EntityKind.
export function countEntitiesByKind(world, kind) {
  let n = 0;
  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 1 && world.kind[i] === kind) n++;
  }
  return n;
}

// Return the mineral cost to spawn the next Drone (0 when below the free-drone floor).
export function getDroneSpawnCost(world, freeDroneFloor = 1) {
  const drones = countEntitiesByKind(world, EntityKind.DRONE);
  return drones < freeDroneFloor ? 0 : DRONE_COST;
}

// Return the mineral cost to morph a Drone into a Field Hive (first Hive is free).
export function getHiveMorphCost(world) {
  return countEntitiesByKind(world, EntityKind.HIVE) === 0 ? 0 : HIVE_MORPH_COST;
}

// Check whether a world coordinate lands on a walkable tile in tileMap.
export function isWalkableWorld(wx, wz, tileMap) {
  const [q, r] = worldToHex(wx, wz, HEX_RADIUS);
  const tile = tileMap.get(hexKey(q, r));
  return Boolean(tile && tile.terrain !== 'water' && tile.terrain !== 'lava' && tile.terrain !== 'rock');
}

// Populate the ECS world from a validated core/map.js map definition.
export function populateWorldFromMap(world, map) {
  const ids = [];
  for (const spec of map.entities) {
    const kind = entityKindFromName(spec.kind);
    if (kind === EntityKind.NONE) continue;
    const [x, z] = hexToWorld(spec.q, spec.r, HEX_RADIUS);
    let flags = 0;
    if (kind === EntityKind.DRONE || kind === EntityKind.LINGER) flags = EntityFlag.MOBILE;
    if (kind === EntityKind.HIVE) flags = EntityFlag.BUILDING;
    if (kind === EntityKind.CRYSTAL) flags = EntityFlag.HARVESTABLE;
    if (kind === EntityKind.DEER) flags = EntityFlag.MOBILE;
    const id = spawnEntity(world, {
      kind,
      flags,
      x,
      y: 0,
      z,
      stored: spec.stored ?? 0,
    });
    ids.push(id);
  }
  return ids;
}

// Find an uncrowded world position inside a named zone (falls back to cell jitter when full).
export function findOpenZonePoint(world, map, zoneKind) {
  const zone = map.zones.find((z) => z.kind === zoneKind);
  if (!zone || zone.cells.length === 0) return [0, 0];

  const droneIdx = countEntitiesByKind(world, EntityKind.DRONE);
  for (let attempt = 0; attempt < zone.cells.length; attempt++) {
    const [q, r] = zone.cells[(droneIdx + attempt) % zone.cells.length];
    const [cx, cz] = hexToWorld(q, r, HEX_RADIUS);
    let occupied = false;
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0 || world.kind[i] !== EntityKind.DRONE) continue;
      if (Math.hypot(world.x[i] - cx, world.z[i] - cz) < 0.55) {
        occupied = true;
        break;
      }
    }
    if (!occupied) return [cx, cz];
  }

  const [q, r] = zone.cells[droneIdx % zone.cells.length];
  const [cx, cz] = hexToWorld(q, r, HEX_RADIUS);
  const angle = droneIdx * 2.39996;
  const dist = 0.25 + (droneIdx % 4) * 0.14;
  return [cx + Math.cos(angle) * dist, cz + Math.sin(angle) * dist];
}

// Format freebie flags succinctly for transaction log lines.
function fmtFlags(world, id) {
  if (id < 0 || world.alive[id] === 0) return '';
  const tags = [];
  if ((world.flags[id] & EntityFlag.FREE_BASE) !== 0) tags.push('FREE_BASE');
  if ((world.flags[id] & EntityFlag.FREE_MORPH) !== 0) tags.push('FREE_MORPH');
  return tags.length > 0 ? `[${tags.join('|')}]` : '[PAID]';
}

// Attempt to spawn a Drone on the staging zone, spending minerals unless covered by the free floor.
export function spawnDroneAtStaging(world, map, hiveId, state, econ = null, txLog = null) {
  const cost = getDroneSpawnCost(world, map.economy.freeDroneFloor);
  const available = hiveId >= 0 ? world.stored[hiveId] : state.bankMinerals;
  if (cost > 0 && available < cost) {
    return { ok: false, reason: `Need ${cost} minerals (have ${available}).`, id: -1, cost };
  }
  if (cost > 0) {
    if (hiveId >= 0) world.stored[hiveId] -= cost;
    else state.bankMinerals -= cost;
  }

  const [x, z] = findOpenZonePoint(world, map, 'staging');
  const flags = EntityFlag.MOBILE | (cost === 0 ? EntityFlag.FREE_BASE : 0);
  const id = spawnEntity(world, {
    kind: EntityKind.DRONE,
    flags,
    x,
    y: 0,
    z,
    angle: Math.PI * 0.5,
  });
  const storedAfter = hiveId >= 0 ? world.stored[hiveId] : state.bankMinerals;
  recordTx(txLog, 'SPAWN_HUB', `drone#${id} ${fmtFlags(world, id)} cost=${cost} stored=${storedAfter}`);
  return { ok: true, id, cost, wasFree: cost === 0 };
}

// Spawn a Drone next to a Field Hive, spending from that Hive's local stored minerals.
export function spawnDroneFromHive(world, hiveId, freeDroneFloor = 0, econ = null, txLog = null) {
  if (!isEntityAlive(world, hiveId) || world.kind[hiveId] !== EntityKind.HIVE) {
    return { ok: false, reason: 'Select a Hive to spawn a Drone.', id: -1, cost: 0 };
  }
  const cost = getDroneSpawnCost(world, freeDroneFloor);
  if (cost > 0 && world.stored[hiveId] < cost) {
    return { ok: false, reason: `Hive needs ${cost} minerals (has ${world.stored[hiveId]}).`, id: -1, cost };
  }
  if (cost > 0) world.stored[hiveId] -= cost;

  const idx = countEntitiesByKind(world, EntityKind.DRONE);
  const a = idx * 2.39996;
  const r = 1.25;
  const flags = EntityFlag.MOBILE | (cost === 0 ? EntityFlag.FREE_BASE : 0);
  const id = spawnEntity(world, {
    kind: EntityKind.DRONE,
    flags,
    x: world.x[hiveId] + Math.cos(a) * r,
    y: 0,
    z: world.z[hiveId] + Math.sin(a) * r,
    angle: a,
  });
  recordTx(txLog, 'SPAWN_DRONE', `drone#${id} ${fmtFlags(world, id)} from hive#${hiveId} cost=${cost} stored=${world.stored[hiveId]}`);
  return { ok: true, id, cost, wasFree: cost === 0 };
}

// Morph a Drone into a Field Hive at its current position, carrying FREE_BASE forward
// and tagging FREE_MORPH only when the first-Hive morph itself was free.
export function morphDroneToHive(world, droneId, econ = null, txLog = null) {
  if (!isEntityAlive(world, droneId) || world.kind[droneId] !== EntityKind.DRONE) {
    return { ok: false, reason: 'Select a Drone to morph into a Field Hive.', id: -1, cost: 0 };
  }
  const cost = getHiveMorphCost(world);
  const x = world.x[droneId];
  const z = world.z[droneId];
  const cargo = world.cargo[droneId];
  const carryFreeBase = (world.flags[droneId] & EntityFlag.FREE_BASE) !== 0;

  if (cost > 0) {
    const needFromHive = Math.max(0, cost - cargo);
    const payerHive = needFromHive > 0 ? findNearestHive(world, x, z) : -1;
    const available = cargo + (payerHive >= 0 ? world.stored[payerHive] : 0);
    if (available < cost) {
      return {
        ok: false,
        reason: `2nd+ Field Hive costs ${cost} minerals (have ${available} between Drone & nearest Hive).`,
        id: -1,
        cost,
      };
    }
    if (needFromHive > 0 && payerHive >= 0) {
      world.stored[payerHive] -= needFromHive;
    }
  }

  destroyEntity(world, droneId);
  const leftover = Math.max(0, cargo - cost);
  const flags = EntityFlag.BUILDING
    | (carryFreeBase ? EntityFlag.FREE_BASE : 0)
    | (cost === 0 ? EntityFlag.FREE_MORPH : 0);
  const hiveId = spawnEntity(world, {
    kind: EntityKind.HIVE,
    flags,
    x,
    y: 0,
    z,
    stored: leftover,
  });
  recordTx(txLog, 'MORPH_HIVE', `drone#${droneId}->hive#${hiveId} ${fmtFlags(world, hiveId)} cost=${cost} stored=${leftover}`);
  return { ok: true, id: hiveId, transferred: leftover, cost };
}

// Revert an empty Field Hive back into a Drone, refunding HIVE_MORPH_COST only if FREE_MORPH is not set.
export function revertHiveToDrone(world, hiveId, econ = null, storageCap = HIVE_STORAGE_CAP, txLog = null) {
  if (!isEntityAlive(world, hiveId) || world.kind[hiveId] !== EntityKind.HIVE) {
    return { ok: false, reason: 'Select a Field Hive to revert.', id: -1 };
  }
  if (world.stored[hiveId] > 0) {
    return { ok: false, reason: `Cannot revert while holding ${world.stored[hiveId]} minerals.`, id: -1 };
  }

  const x = world.x[hiveId];
  const z = world.z[hiveId];
  const carryFreeBase = (world.flags[hiveId] & EntityFlag.FREE_BASE) !== 0;
  const isFreeMorph = (world.flags[hiveId] & EntityFlag.FREE_MORPH) !== 0;
  const refund = isFreeMorph ? 0 : HIVE_MORPH_COST;
  const debtPaid = isFreeMorph ? HIVE_MORPH_COST : 0;

  let receiverHive = -1;
  if (refund > 0) {
    receiverHive = findNearestHive(world, x, z, hiveId);
    if (receiverHive < 0) {
      return { ok: false, reason: 'No other Hive available to receive the morph refund.', id: -1 };
    }
    if (world.stored[receiverHive] + refund > storageCap) {
      return { ok: false, reason: `Nearest Hive needs ${refund} free storage for morph refund.`, id: -1 };
    }
  }

  if (receiverHive >= 0 && refund > 0) {
    world.stored[receiverHive] += refund;
  }

  destroyEntity(world, hiveId);
  const droneId = spawnEntity(world, {
    kind: EntityKind.DRONE,
    flags: EntityFlag.MOBILE | (carryFreeBase ? EntityFlag.FREE_BASE : 0),
    x,
    y: 0,
    z,
  });
  recordTx(txLog, 'REVERT_HIVE', `hive#${hiveId}->drone#${droneId} ${fmtFlags(world, droneId)} refund=${refund}${isFreeMorph ? '(free morph)' : ''}`);
  return { ok: true, id: droneId, refund, debtPaid };
}

// Absorb a Drone into a Hive: checks remaining storage capacity and refunds DRONE_COST only if FREE_BASE is not set.
export function absorbDroneIntoHive(world, droneId, hiveId, econ = null, storageCap = HIVE_STORAGE_CAP, txLog = null) {
  if (!isEntityAlive(world, droneId) || world.kind[droneId] !== EntityKind.DRONE) {
    return { ok: false, reason: 'Select a Drone to absorb.' };
  }
  if (!isEntityAlive(world, hiveId) || world.kind[hiveId] !== EntityKind.HIVE) {
    return { ok: false, reason: 'No Hive available to absorb into.' };
  }

  const isFreeDrone = (world.flags[droneId] & EntityFlag.FREE_BASE) !== 0;
  const refund = isFreeDrone ? 0 : DRONE_COST;
  const debtPaid = isFreeDrone ? DRONE_COST : 0;
  const cargo = world.cargo[droneId];
  const gain = cargo + refund;

  if (world.stored[hiveId] + gain > storageCap) {
    return {
      ok: false,
      reason: `Hive storage full (needs ${gain} free, has ${Math.max(0, storageCap - world.stored[hiveId])}).`,
    };
  }

  world.stored[hiveId] += gain;
  destroyEntity(world, droneId);
  recordTx(txLog, 'ABSORB_DRONE', `drone#${droneId}->hive#${hiveId} cargo=${cargo} refund=${refund}${isFreeDrone ? '(free unit)' : ''} stored=${world.stored[hiveId]}`);
  return { ok: true, cargo, refund, debtPaid, totalAdded: gain };
}

// Convert extracted Field Hives into standby Drones plus morph mineral refunds for paid morphs only.
export function settleExtractedHives(extractedHives, econ, txLog = null, paidHiveCount = null) {
  const count = Math.max(0, Math.floor(extractedHives || 0));
  const paidCount = paidHiveCount === null
    ? count
    : Math.max(0, Math.min(count, Math.floor(paidHiveCount)));
  const mineralRefund = paidCount * HIVE_MORPH_COST;
  const debtPaid = (count - paidCount) * HIVE_MORPH_COST;
  recordTx(txLog, 'SETTLE_HIVES', `count=${count} paid=${paidCount} refund=${mineralRefund}`);
  return { standbyDrones: count, mineralRefund, debtPaid };
}

// Absorb a Drone or Linger into a Hive: checks remaining storage capacity (crystal + meat)
// and refunds unit build cost (DRONE_COST or LINGER_COST) unless FREE_BASE is set.
export function absorbUnitIntoHive(world, unitId, hiveId, bagSet = null, storageCap = HIVE_STORAGE_CAP, txLog = null) {
  if (!isEntityAlive(world, unitId)) return { ok: false, reason: 'Invalid unit.' };
  const kind = world.kind[unitId];
  if (kind !== EntityKind.DRONE && kind !== EntityKind.LINGER) {
    return { ok: false, reason: 'Select a Drone or Linger to absorb.' };
  }
  if (!isEntityAlive(world, hiveId) || world.kind[hiveId] !== EntityKind.HIVE) {
    return { ok: false, reason: 'No Hive available to absorb into.' };
  }

  const isFree = kind === EntityKind.DRONE && (world.flags[unitId] & EntityFlag.FREE_BASE) !== 0;
  const refund = isFree ? 0 : (kind === EntityKind.LINGER ? LINGER_COST : DRONE_COST);
  const uBag = bagSet ? getOrCreateBag(bagSet, unitId) : null;
  const hBag = bagSet ? getOrCreateBag(bagSet, hiveId) : null;
  const uCrystal = uBag ? uBag.crystal : world.cargo[unitId];
  const uMeat = uBag ? uBag.meat : 0;
  const hUsed = hBag ? bagTotal(hBag) : world.stored[hiveId];
  const gainTotal = uCrystal + uMeat + refund;

  if (hUsed + gainTotal > storageCap) {
    return {
      ok: false,
      reason: `Hive storage full (needs ${gainTotal} free, has ${Math.max(0, storageCap - hUsed)}).`,
    };
  }

  if (hBag) {
    hBag.crystal += uCrystal + refund;
    hBag.meat += uMeat;
    world.stored[hiveId] = hBag.crystal;
  } else {
    world.stored[hiveId] += uCrystal + refund;
  }
  destroyEntity(world, unitId);
  const label = kind === EntityKind.LINGER ? 'linger' : 'drone';
  recordTx(txLog, 'ABSORB_UNIT', `${label}#${unitId}->hive#${hiveId} +${uCrystal + refund}C/+${uMeat}M${isFree ? '(free)' : ''} stored=${world.stored[hiveId]}C/${hBag ? hBag.meat : 0}M`);
  return { ok: true, kind, crystalAdded: uCrystal + refund, meatAdded: uMeat, refund, totalAdded: gainTotal };
}

// Find the closest alive Hive to (x, z) that still has free storage capacity.
export function findNearestHiveWithRoom(world, bagSet, x, z, storageCap = HIVE_STORAGE_CAP, excludeId = -1) {
  let bestId = -1;
  let bestDist = Infinity;
  for (let i = 0; i < world.highWater; i++) {
    if (i === excludeId || world.alive[i] === 0 || world.kind[i] !== EntityKind.HIVE) continue;
    const hBag = bagSet ? bagSet.get(i) : null;
    const used = hBag ? bagTotal(hBag) : world.stored[i];
    if (used >= storageCap) continue;
    const d = Math.hypot(world.x[i] - x, world.z[i] - z);
    if (d < bestDist) {
      bestDist = d;
      bestId = i;
    }
  }
  return bestId;
}

// Transfer as much crystal/meat as fits from srcBag into dstBag up to dstCap. Returns { crystal, meat, total }.
export function transferBag(srcBag, dstBag, dstCap) {
  if (!srcBag || !dstBag) return { crystal: 0, meat: 0, total: 0 };
  let room = Math.max(0, dstCap - bagTotal(dstBag));
  const moveC = Math.min(srcBag.crystal || 0, room);
  dstBag.crystal += moveC;
  srcBag.crystal -= moveC;
  room -= moveC;
  const moveM = Math.min(srcBag.meat || 0, room);
  dstBag.meat += moveM;
  srcBag.meat -= moveM;
  return { crystal: moveC, meat: moveM, total: moveC + moveM };
}

// Find the closest alive Hive to (x, z), optionally skipping excludeId.
export function findNearestHive(world, x, z, excludeId = -1) {
  let bestId = -1;
  let bestDist = Infinity;
  for (let i = 0; i < world.highWater; i++) {
    if (i === excludeId || world.alive[i] === 0 || world.kind[i] !== EntityKind.HIVE) continue;
    const d = Math.hypot(world.x[i] - x, world.z[i] - z);
    if (d < bestDist) {
      bestDist = d;
      bestId = i;
    }
  }
  return bestId;
}

// Order a Drone or Field Hive to move to a world-space point if it lands on a walkable map tile.
export function issueMoveOrder(world, id, wx, wz, tileMap, { allowHives = true } = {}) {
  if (!isEntityAlive(world, id)) return false;
  const kind = world.kind[id];
  const canMove = (world.flags[id] & EntityFlag.MOBILE) !== 0 || (allowHives && kind === EntityKind.HIVE);
  if (!canMove) return false;
  if (!isWalkableWorld(wx, wz, tileMap)) return false;

  world.targetX[id] = wx;
  world.targetZ[id] = wz;
  world.targetId[id] = -1;
  world.targetGen[id] = 0;
  world.state[id] = EntityState.MOVE;
  return true;
}

// Order a group of entities to move toward (wx, wz) with a gentle spiral spread so they don't stack.
export function issueGroupMoveOrder(world, ids, wx, wz, tileMap, opts = {}) {
  if (!ids || ids.length === 0) return 0;
  if (ids.length === 1) {
    return issueMoveOrder(world, ids[0], wx, wz, tileMap, opts) ? 1 : 0;
  }
  let issued = 0;
  for (let i = 0; i < ids.length; i++) {
    const a = i * 2.39996;
    const r = i === 0 ? 0 : 0.45 + Math.sqrt(i) * 0.32;
    const tx = wx + Math.cos(a) * r;
    const tz = wz + Math.sin(a) * r;
    const useX = isWalkableWorld(tx, tz, tileMap) ? tx : wx;
    const useZ = isWalkableWorld(tx, tz, tileMap) ? tz : wz;
    if (issueMoveOrder(world, ids[i], useX, useZ, tileMap, opts)) issued++;
  }
  return issued;
}

// Order a Drone to harvest from a Mineral Crystal node.
export function issueHarvestOrder(world, droneId, crystalId) {
  if (!isEntityAlive(world, droneId) || world.kind[droneId] !== EntityKind.DRONE) return false;
  if (!isEntityAlive(world, crystalId) || world.kind[crystalId] !== EntityKind.CRYSTAL) return false;
  setEntityTarget(world, droneId, crystalId);
  world.targetX[droneId] = world.x[crystalId];
  world.targetZ[droneId] = world.z[crystalId];
  world.state[droneId] = EntityState.HARVEST;
  world.timer[droneId] = 0;
  return true;
}

// Move entity i toward (tx, tz) at maxSpeed and return remaining distance after moving.
function stepToward(world, i, tx, tz, maxSpeed, step, stopDist = 0.04) {
  const dx = tx - world.x[i];
  const dz = tz - world.z[i];
  const dist = Math.hypot(dx, dz);
  if (dist <= stopDist) {
    world.vx[i] = 0;
    world.vz[i] = 0;
    world.moveAmt[i] = Math.max(0, world.moveAmt[i] - step * 4);
    return dist;
  }
  const move = Math.min(dist, maxSpeed * step);
  const nx = dx / dist;
  const nz = dz / dist;
  world.vx[i] = nx * maxSpeed;
  world.vz[i] = nz * maxSpeed;
  world.x[i] += nx * move;
  world.z[i] += nz * move;
  // +Z is model forward, so yaw toward movement direction via atan2(dx, dz).
  world.angle[i] = Math.atan2(nx, nz);
  world.moveAmt[i] = Math.min(1, world.moveAmt[i] + step * 5);
  return Math.max(0, dist - move);
}

// Advance movement for all mobile units (used by Hub MVP).
export function tickMovement(world, dt) {
  const step = Math.min(dt, 0.1);
  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 0) continue;
    const isMobile = (world.flags[i] & EntityFlag.MOBILE) !== 0;
    const isMovingHive = world.kind[i] === EntityKind.HIVE && world.state[i] === EntityState.MOVE;
    if (!isMobile && !isMovingHive) continue;

    if (world.state[i] === EntityState.MOVE) {
      const speed = world.kind[i] === EntityKind.HIVE ? HIVE_SPEED : DRONE_SPEED;
      const rem = stepToward(world, i, world.targetX[i], world.targetZ[i], speed, step);
      if (rem <= 0.04) {
        world.x[i] = world.targetX[i];
        world.z[i] = world.targetZ[i];
        world.state[i] = EntityState.IDLE;
      }
    } else {
      world.vx[i] = 0;
      world.vz[i] = 0;
      world.moveAmt[i] = Math.max(0, world.moveAmt[i] - step * 4);
    }
  }
}

// Advance full mission loop: movement, harvesting, cargo deposit into local Hives, and crystal depletion.
export function tickMission(world, dt) {
  const step = Math.min(dt, 0.1);
  const toDestroy = [];

  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 0) continue;
    const kind = world.kind[i];
    const state = world.state[i];

    if (kind === EntityKind.HIVE) {
      if (state === EntityState.MOVE) {
        const rem = stepToward(world, i, world.targetX[i], world.targetZ[i], HIVE_SPEED, step);
        if (rem <= 0.04) {
          world.x[i] = world.targetX[i];
          world.z[i] = world.targetZ[i];
          world.state[i] = EntityState.IDLE;
        }
      } else {
        world.moveAmt[i] = Math.max(0, world.moveAmt[i] - step * 4);
      }
      continue;
    }

    if (kind !== EntityKind.DRONE) continue;

    if (state === EntityState.MOVE) {
      const rem = stepToward(world, i, world.targetX[i], world.targetZ[i], DRONE_SPEED, step);
      if (rem <= 0.04) {
        world.x[i] = world.targetX[i];
        world.z[i] = world.targetZ[i];
        world.state[i] = EntityState.IDLE;
      }
    } else if (state === EntityState.HARVEST) {
      const targetId = world.targetId[i];
      if (!isEntityAlive(world, targetId, world.targetGen[i]) || world.kind[targetId] !== EntityKind.CRYSTAL) {
        const hiveId = world.cargo[i] > 0 ? findNearestHive(world, world.x[i], world.z[i]) : -1;
        if (hiveId >= 0) {
          world.state[i] = EntityState.RETURN;
        } else {
          world.state[i] = EntityState.IDLE;
          world.targetId[i] = -1;
        }
        world.atkAmt[i] = Math.max(0, world.atkAmt[i] - step * 4);
        continue;
      }

      const tx = world.x[targetId];
      const tz = world.z[targetId];
      const rem = stepToward(world, i, tx, tz, DRONE_SPEED, step, HARVEST_RANGE);
      if (rem <= HARVEST_RANGE) {
        world.angle[i] = Math.atan2(tx - world.x[i], tz - world.z[i]);
        world.timer[i] += step;
        world.atkAmt[i] = Math.min(1, world.timer[i] / HARVEST_INTERVAL);

        if (world.timer[i] >= HARVEST_INTERVAL) {
          world.timer[i] = 0;
          world.atkAmt[i] = 0;
          const room = Math.max(0, DRONE_CARGO_CAP - world.cargo[i]);
          const take = Math.min(HARVEST_CHUNK, room, world.stored[targetId]);
          if (take > 0) {
            world.cargo[i] += take;
            world.stored[targetId] -= take;
            if (world.stored[targetId] === 0 && !toDestroy.includes(targetId)) {
              toDestroy.push(targetId);
            }
          }
          if (world.cargo[i] >= DRONE_CARGO_CAP || world.stored[targetId] === 0) {
            const hiveId = findNearestHive(world, world.x[i], world.z[i]);
            world.state[i] = hiveId >= 0 ? EntityState.RETURN : EntityState.IDLE;
          }
        }
      } else {
        world.atkAmt[i] = Math.max(0, world.atkAmt[i] - step * 4);
      }
    } else if (state === EntityState.RETURN) {
      const hiveId = findNearestHive(world, world.x[i], world.z[i]);
      if (hiveId < 0) {
        world.state[i] = EntityState.IDLE;
        continue;
      }
      const rem = stepToward(world, i, world.x[hiveId], world.z[hiveId], DRONE_SPEED, step, DEPOSIT_RANGE);
      if (rem <= DEPOSIT_RANGE) {
        world.stored[hiveId] += world.cargo[i];
        world.cargo[i] = 0;
        const crystalId = world.targetId[i];
        if (isEntityAlive(world, crystalId, world.targetGen[i]) && world.kind[crystalId] === EntityKind.CRYSTAL) {
          world.state[i] = EntityState.HARVEST;
          world.timer[i] = 0;
        } else {
          world.state[i] = EntityState.IDLE;
        }
      }
    } else {
      world.vx[i] = 0;
      world.vz[i] = 0;
      world.moveAmt[i] = Math.max(0, world.moveAmt[i] - step * 4);
      world.atkAmt[i] = Math.max(0, world.atkAmt[i] - step * 4);
    }
  }

  for (const id of toDestroy) destroyEntity(world, id);
}

// Return the nearest alive entity whose world-space pick radius contains (wx, wz), or -1.
export function pickEntityAtWorld(world, wx, wz) {
  let bestId = -1;
  let bestDist = Infinity;
  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 0) continue;
    const metrics = KIND_METRICS[world.kind[i]];
    const pickR = metrics ? metrics.radius : 0.6;
    const d = Math.hypot(world.x[i] - wx, world.z[i] - wz);
    if (d <= pickR && d < bestDist) {
      bestDist = d;
      bestId = i;
    }
  }
  return bestId;
}

// Select entities whose projected 2D screen position falls inside box { x0, y0, x1, y1 }.
// Uprooted Hives carry EntityFlag.MOBILE and drag-select alongside Drones.
export function selectEntitiesInScreenBox(world, box, viewProj, width, height, { includeBuildings = false } = {}) {
  const minX = Math.min(box.x0, box.x1);
  const maxX = Math.max(box.x0, box.x1);
  const minY = Math.min(box.y0, box.y1);
  const maxY = Math.max(box.y0, box.y1);
  const mobiles = [];
  const hives = [];

  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 0) continue;
    const kind = world.kind[i];
    if (kind !== EntityKind.DRONE && kind !== EntityKind.LINGER && kind !== EntityKind.HIVE) continue;

    const pt = projectPoint([world.x[i], world.y[i] + 0.3, world.z[i]], viewProj, width, height);
    if (!pt || pt.x < minX || pt.x > maxX || pt.y < minY || pt.y > maxY) continue;

    if ((world.flags[i] & EntityFlag.MOBILE) !== 0 && kind !== EntityKind.DEER) mobiles.push(i);
    else if (kind === EntityKind.HIVE) hives.push(i);
  }

  if (includeBuildings) return [...mobiles, ...hives];
  return mobiles.length > 0 ? mobiles : hives;
}

// Build a clean outbound squad summary for launching into a mission.
export function buildLaunchPayload(world, map, targetMissionId = 'missions/mission-0') {
  const drones = countEntitiesByKind(world, EntityKind.DRONE);
  return {
    from: map.id,
    target: targetMissionId,
    squad: drones > 0 ? [{ kind: 'drone', count: drones }] : [],
    totalUnits: drones,
  };
}

// Ensure a SparseSet cargo bag exists for entity id holding shared { crystal, meat } counts.
export function getOrCreateBag(bagSet, id) {
  let bag = bagSet.get(id);
  if (!bag) {
    bag = { crystal: 0, meat: 0 };
    bagSet.set(id, bag);
  }
  return bag;
}

// Return the total resource units currently carried inside a bag.
export function bagTotal(bag) {
  return bag ? (bag.crystal + bag.meat) : 0;
}

// Add up to amount of resourceKey ('crystal' | 'meat') into bag without exceeding cap; returns amount added.
export function addToBag(bag, resourceKey, amount, cap) {
  const room = Math.max(0, cap - bagTotal(bag));
  const take = Math.max(0, Math.min(amount, room));
  if (take > 0) bag[resourceKey] = (bag[resourceKey] || 0) + take;
  return take;
}

// Apply damage to targetId inside SparseSets hpSet/maxHpSet.
// Triggers hurtAmt flash only when crossing a 20% maxHP threshold (or on lethal hit).
export function applyThresholdDamage(world, hpSet, maxHpSet, targetId, dmg) {
  if (!isEntityAlive(world, targetId) || !hpSet.has(targetId)) {
    return { hit: false, flashed: false, killed: false, hp: 0 };
  }
  const maxHp = maxHpSet.get(targetId) || 1;
  const prevHp = hpSet.get(targetId);
  const nextHp = Math.max(0, prevHp - dmg);
  const step20 = maxHp * 0.2;
  // Compare integer 20% buckets so small hits flash every few bites while big hits flash every time.
  const crossedThreshold = nextHp === 0 || Math.floor((prevHp - 1e-5) / step20) > Math.floor((nextHp - 1e-5) / step20);
  hpSet.set(targetId, nextHp);
  if (crossedThreshold) world.hurtAmt[targetId] = 1.0;
  return { hit: true, flashed: crossedThreshold, killed: nextHp <= 0, hp: nextHp };
}

// Convert a defeated Deer into a harvestable meat carcass node in place (reuses deer.json mesh sunk low).
export function convertDeerToCarcass(world, deerId, hpSet, meatAmount = 60) {
  if (!isEntityAlive(world, deerId) || world.kind[deerId] !== EntityKind.DEER) return false;
  world.flags[deerId] = EntityFlag.HARVESTABLE;
  world.state[deerId] = EntityState.IDLE;
  world.stored[deerId] = meatAmount;
  world.y[deerId] = -0.14;
  world.moveAmt[deerId] = 0;
  world.hurtAmt[deerId] = 1.0;
  if (hpSet) hpSet.remove(deerId);
  return true;
}

// Check whether an entity's world position sits inside any cell of the specified zone.
export function isInZone(world, id, map, zoneKind) {
  const zone = map.zones.find((z) => z.kind === zoneKind);
  if (!zone || !isEntityAlive(world, id)) return false;
  const [q, r] = worldToHex(world.x[id], world.z[id], HEX_RADIUS);
  return zone.cells.some(([zq, zr]) => zq === q && zr === r);
}

// Compute what would be extracted vs left behind from the extract zone right now.
export function buildExtractPayload(world, map, bagSet = null) {
  let dronesOut = 0;
  let lingersOut = 0;
  let freeDronesOut = 0;
  let hivesOut = 0;
  let paidHivesOut = 0;
  let mineralsExtracted = 0;
  let meatExtracted = 0;
  let dronesLeft = 0;
  let lingersLeft = 0;
  let hivesLeft = 0;
  let mineralsLeft = 0;
  let meatLeft = 0;

  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 0) continue;
    const kind = world.kind[i];
    if (kind !== EntityKind.DRONE && kind !== EntityKind.LINGER && kind !== EntityKind.HIVE) continue;

    const inside = isInZone(world, i, map, 'extract');
    const bag = bagSet ? bagSet.get(i) : null;
    const unitCrystal = bag ? bag.crystal : (kind === EntityKind.DRONE ? world.cargo[i] : world.stored[i]);
    const unitMeat = bag ? bag.meat : 0;

    if (inside) {
      if (kind === EntityKind.DRONE) {
        dronesOut++;
        if ((world.flags[i] & EntityFlag.FREE_BASE) !== 0) freeDronesOut++;
      } else if (kind === EntityKind.LINGER) {
        lingersOut++;
      } else {
        hivesOut++;
        if ((world.flags[i] & EntityFlag.FREE_MORPH) === 0) paidHivesOut++;
        if ((world.flags[i] & EntityFlag.FREE_BASE) !== 0) freeDronesOut++;
      }
      mineralsExtracted += unitCrystal;
      meatExtracted += unitMeat;
    } else {
      if (kind === EntityKind.DRONE) dronesLeft++;
      else if (kind === EntityKind.LINGER) lingersLeft++;
      else hivesLeft++;
      mineralsLeft += unitCrystal;
      meatLeft += unitMeat;
    }
  }

  return {
    from: map.id,
    extracted: {
      drones: dronesOut,
      lingers: lingersOut,
      hives: hivesOut,
      paidHives: paidHivesOut,
      freeDrones: freeDronesOut,
      minerals: mineralsExtracted,
      meat: meatExtracted,
    },
    leftBehind: {
      drones: dronesLeft,
      lingers: lingersLeft,
      hives: hivesLeft,
      minerals: mineralsLeft,
      meat: meatLeft,
    },
  };
}
