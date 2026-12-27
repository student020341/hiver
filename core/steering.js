// Pure, DOM-free Tier 1 RTS steering: flat spatial hash separation + clearance-aware hex pathfinding.

import { EntityKind, EntityFlag, EntityState, attachSparseSet } from './ecs.js';
import { HEX_RADIUS, HEX_DIRS, hexKey, unhexKey, hexToWorld, worldToHex } from './hex.js';

// Create a reusable allocation-light uniform spatial hash on the XZ plane.
export function createSpatialHash(cellSize = 1.2) {
  const invSize = 1 / cellSize;
  const buckets = new Map();
  const pool = [];

  const packCell = (cx, cz) => ((cx + 512) << 11) | (cz + 512);

  return {
    cellSize,

    // Recycle all bucket arrays for the new simulation tick.
    clear() {
      for (const arr of buckets.values()) {
        arr.length = 0;
        pool.push(arr);
      }
      buckets.clear();
    },

    // Insert an entity ID at world position (x, z).
    insert(id, x, z) {
      const cx = Math.floor(x * invSize);
      const cz = Math.floor(z * invSize);
      const key = packCell(cx, cz);
      let arr = buckets.get(key);
      if (!arr) {
        arr = pool.length > 0 ? pool.pop() : [];
        buckets.set(key, arr);
      }
      arr.push(id);
    },

    // Invoke fn(otherId) for every entity inside the 3x3 cell neighborhood around (x, z).
    forEachNeighbor(x, z, fn) {
      const cx = Math.floor(x * invSize);
      const cz = Math.floor(z * invSize);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oz = -1; oz <= 1; oz++) {
          const arr = buckets.get(packCell(cx + ox, cz + oz));
          if (!arr) continue;
          for (let i = 0; i < arr.length; i++) fn(arr[i]);
        }
      }
    },
  };
}

// Check if a hex cell is walkable and leaves enough Euclidean clearance from static obstacles.
export function isCellClearForRadius(q, r, unitRadius, tileMap, obstacles) {
  const tile = tileMap.get(hexKey(q, r));
  if (!tile || tile.terrain === 'water' || tile.terrain === 'lava' || tile.terrain === 'rock') {
    return false;
  }
  const [wx, wz] = hexToWorld(q, r, HEX_RADIUS);
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i];
    const minDist = unitRadius + o.r;
    const dx = wx - o.x;
    const dz = wz - o.z;
    if (dx * dx + dz * dz < minDist * minDist) return false;
  }
  return true;
}

// Return the nearest clear hex cell to (q, r) for unitRadius via expanding BFS, biased toward (fromX, fromZ).
function findNearestClearCell(q, r, unitRadius, tileMap, obstacles, fromX = null, fromZ = null, maxRings = 4) {
  if (isCellClearForRadius(q, r, unitRadius, tileMap, obstacles)) return [q, r];
  const seen = new Set([hexKey(q, r)]);
  let ring = [[q, r]];
  for (let step = 0; step < maxRings && ring.length > 0; step++) {
    const next = [];
    const candidates = [];
    for (const [cq, cr] of ring) {
      for (let i = 0; i < 6; i++) {
        const nq = cq + HEX_DIRS[i][0];
        const nr = cr + HEX_DIRS[i][1];
        const nk = hexKey(nq, nr);
        if (seen.has(nk)) continue;
        seen.add(nk);
        if (isCellClearForRadius(nq, nr, unitRadius, tileMap, obstacles)) {
          candidates.push([nq, nr]);
        } else {
          next.push([nq, nr]);
        }
      }
    }
    if (candidates.length > 0) {
      if (fromX === null || fromZ === null) return candidates[0];
      // Pick the clear neighbor closest to the approaching unit instead of always index 0.
      let best = candidates[0];
      let bestD = Infinity;
      for (const c of candidates) {
        const [cx, cz] = hexToWorld(c[0], c[1], HEX_RADIUS);
        const d = (cx - fromX) * (cx - fromX) + (cz - fromZ) * (cz - fromZ);
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      return best;
    }
    ring = next;
  }
  return null;
}

// Pick an open approach point on the ring around target (tx, tz) biased toward the unit's side with crowd fan-out.
export function pickApproachPoint(ux, uz, tx, tz, ringDist, unitRadius, tileMap, obstacles, slotSeed = 0) {
  const baseAngle = Math.atan2(uz - tz, ux - tx);
  // Deterministic slight angular offset fans out simultaneous Drones around the target arc.
  const fanOffset = ((slotSeed % 9) - 4) * 0.24;
  const attempts = [0, 0.45, -0.45, 0.9, -0.9, 1.35, -1.35, 1.85, -1.85, 2.35, -2.35, Math.PI];

  for (let i = 0; i < attempts.length; i++) {
    const a = baseAngle + fanOffset + attempts[i];
    const px = tx + Math.cos(a) * ringDist;
    const pz = tz + Math.sin(a) * ringDist;
    const [q, r] = worldToHex(px, pz, HEX_RADIUS);
    if (!isCellClearForRadius(q, r, unitRadius, tileMap, obstacles)) continue;
    let blocked = false;
    for (let j = 0; j < obstacles.length; j++) {
      const o = obstacles[j];
      const minD = unitRadius + o.r;
      const dx = px - o.x;
      const dz = pz - o.z;
      if (dx * dx + dz * dz < minD * minD) { blocked = true; break; }
    }
    if (!blocked) return [px, pz];
  }
  return [tx + Math.cos(baseAngle) * ringDist, tz + Math.sin(baseAngle) * ringDist];
}

// Compute a clearance-aware hex path from startWorld [x,z] to goalWorld [x,z].
// Uses BFS from goal back to start so every step stays strictly clear for unitRadius.
export function computeHexPath(startX, startZ, goalX, goalZ, tileMap, unitRadius, obstacles) {
  const [sq0, sr0] = worldToHex(startX, startZ, HEX_RADIUS);
  const [gq0, gr0] = worldToHex(goalX, goalZ, HEX_RADIUS);
  const goalCell = findNearestClearCell(gq0, gr0, unitRadius, tileMap, obstacles, startX, startZ);
  if (!goalCell) return [];
  const startCell = findNearestClearCell(sq0, sr0, unitRadius, tileMap, obstacles, startX, startZ) || [sq0, sr0];

  const [gq, gr] = goalCell;
  const [sq, sr] = startCell;
  const startKey = hexKey(sq, sr);
  const goalKey = hexKey(gq, gr);
  if (startKey === goalKey) return [[goalX, goalZ]];

  // Flood outward from the goal so each cell stores the next cell closer to the goal.
  const nextTowardGoal = new Map();
  nextTowardGoal.set(goalKey, -1);
  const queue = [goalKey];
  let head = 0;
  let found = false;

  while (head < queue.length) {
    const curKey = queue[head++];
    if (curKey === startKey) {
      found = true;
      break;
    }
    const [cq, cr] = unhexKey(curKey);
    for (let i = 0; i < 6; i++) {
      const nq = cq + HEX_DIRS[i][0];
      const nr = cr + HEX_DIRS[i][1];
      const nk = hexKey(nq, nr);
      if (nextTowardGoal.has(nk)) continue;
      if (nk !== startKey && !isCellClearForRadius(nq, nr, unitRadius, tileMap, obstacles)) continue;
      nextTowardGoal.set(nk, curKey);
      queue.push(nk);
    }
  }

  if (!found) return [];

  const path = [];
  let cur = nextTowardGoal.get(startKey);
  while (cur !== undefined && cur !== -1) {
    const [pq, pr] = unhexKey(cur);
    path.push(hexToWorld(pq, pr, HEX_RADIUS));
    cur = nextTowardGoal.get(cur);
  }
  // Replace exact last center only if the clicked goal point is itself clear.
  if (isCellClearForRadius(gq0, gr0, unitRadius, tileMap, obstacles)) {
    path[path.length - 1] = [goalX, goalZ];
  }
  return path;
}

// Rotate current yaw toward target yaw by at most maxTurn radians along the shortest arc.
export function turnTowardAngle(current, target, maxTurn) {
  let diff = target - current;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  if (Math.abs(diff) <= maxTurn) return target;
  return current + Math.sign(diff) * maxTurn;
}

// Create per-entity steering state backed by world SparseSets (zero bloat for static entities).
export function createSteeringStore(world) {
  return {
    paths: attachSparseSet(world, (cap) => new Array(cap)),
    radii: attachSparseSet(world, (cap) => new Float32Array(cap)),
    speeds: attachSparseSet(world, (cap) => new Float32Array(cap)),
    turnRates: attachSparseSet(world, (cap) => new Float32Array(cap)),
    stuckTimers: attachSparseSet(world, (cap) => new Float32Array(cap)),
    bestDists: attachSparseSet(world, (cap) => new Float32Array(cap)),
    hash: createSpatialHash(1.2),
  };
}

// Assign (or append when queue=true) a clearance-aware path to entity id using its registered radius.
export function assignSteeredGoal(world, steer, id, goalX, goalZ, tileMap, obstacles, { queue = false } = {}) {
  const unitR = steer.radii.get(id) ?? 0.34;
  const existing = queue && world.state[id] === EntityState.MOVE ? steer.paths.get(id) : null;
  const hasQueuedTail = Boolean(existing && existing.length > 0);
  const startPt = hasQueuedTail ? existing[existing.length - 1] : [world.x[id], world.z[id]];

  const leg = computeHexPath(startPt[0], startPt[1], goalX, goalZ, tileMap, unitR, obstacles);
  if (leg.length === 0) return false;

  if (hasQueuedTail) {
    existing.push(...leg);
  } else {
    steer.paths.set(id, leg);
    steer.stuckTimers.set(id, 0);
    steer.bestDists.set(id, Infinity);
  }
  world.targetX[id] = goalX;
  world.targetZ[id] = goalZ;
  world.state[id] = EntityState.MOVE;
  return true;
}

// Advance all steered units using waypoint following, spatial-hash soft separation, and obstacle push-out.
export function tickSteering(world, steer, obstacles, dt) {
  const step = Math.min(dt, 0.05);
  const hash = steer.hash;
  hash.clear();

  // Populate spatial hash with every unit that participates in separation.
  steer.radii.forEach((id) => {
    if (world.alive[id] === 1) hash.insert(id, world.x[id], world.z[id]);
  });

  // Compute desired + separation velocity for every mobile steered entity.
  steer.radii.forEach((id, unitR) => {
    if (world.alive[id] === 0) return;
    if ((world.flags[id] & EntityFlag.MOBILE) === 0) {
      world.vx[id] = 0;
      world.vz[id] = 0;
      world.moveAmt[id] = Math.max(0, world.moveAmt[id] - step * 4);
      return;
    }
    const speed = steer.speeds.get(id) ?? 2.2;
    let dx = 0;
    let dz = 0;
    let moving = false;

    if (world.state[id] === EntityState.MOVE) {
      const path = steer.paths.get(id);
      if (path && path.length > 0) {
        const wp = path[0];
        const wdx = wp[0] - world.x[id];
        const wdz = wp[1] - world.z[id];
        const dist = Math.hypot(wdx, wdz);
        const reach = path.length > 1 ? Math.max(0.45, unitR * 0.85) : 0.14;
        if (dist <= reach) {
          path.shift();
          steer.stuckTimers.set(id, 0);
          steer.bestDists.set(id, Infinity);
          if (path.length === 0) {
            steer.paths.remove(id);
            world.state[id] = EntityState.IDLE;
          }
        } else {
          // Settle cleanly when progress stalls at a crowded goal instead of crawling in place forever.
          const best = steer.bestDists.get(id) ?? Infinity;
          let stuck = steer.stuckTimers.get(id) ?? 0;
          if (dist < best - 0.06) {
            steer.bestDists.set(id, dist);
            stuck = 0;
          } else {
            stuck += step;
          }
          steer.stuckTimers.set(id, stuck);
          const settleLimit = path.length === 1 && dist <= 2.4 ? 0.65 : 2.0;
          if (stuck >= settleLimit) {
            steer.paths.remove(id);
            steer.stuckTimers.set(id, 0);
            steer.bestDists.set(id, Infinity);
            world.state[id] = EntityState.IDLE;
          }
        }
        if (world.state[id] === EntityState.MOVE && path.length > 0) {
          const curWp = path[0];
          const gx = curWp[0] - world.x[id];
          const gz = curWp[1] - world.z[id];
          const gd = Math.hypot(gx, gz) || 1;
          dx = (gx / gd) * speed;
          dz = (gz / gd) * speed;
          moving = true;
        }
      } else {
        world.state[id] = EntityState.IDLE;
      }
    }

    // Soft separation from neighbors (stronger when actively flowing, gentle when idle-settling).
    let sepX = 0;
    let sepZ = 0;
    hash.forEachNeighbor(world.x[id], world.z[id], (otherId) => {
      if (otherId === id || world.alive[otherId] === 0) return;
      const otherR = steer.radii.get(otherId) ?? 0.34;
      const minSep = unitR + otherR;
      const ox = world.x[id] - world.x[otherId];
      const oz = world.z[id] - world.z[otherId];
      const dSq = ox * ox + oz * oz;
      if (dSq >= minSep * minSep) return;
      const d = Math.sqrt(dSq) || 0.001;
      const overlap = (minSep - d) / minSep;
      // Avoid pushing heavy Hive stand-ins around as easily as light Drones.
      const weight = (world.kind[otherId] === EntityKind.HIVE ? 1.5 : 1.0)
        / (world.kind[id] === EntityKind.HIVE ? 3.0 : 1.0);
      const push = overlap * (moving ? 3.4 : 1.05) * weight;
      sepX += (ox / d) * push;
      sepZ += (oz / d) * push;
    });

    // Dead-zone tiny idle separation forces so settled squads sit completely still.
    if (!moving && Math.hypot(sepX, sepZ) < 0.08) {
      sepX = 0;
      sepZ = 0;
    }

    let vx = dx + sepX;
    let vz = dz + sepZ;
    const vLen = Math.hypot(vx, vz);
    const maxV = moving ? speed * 1.15 : speed * 0.65;
    if (vLen > maxV) {
      vx = (vx / vLen) * maxV;
      vz = (vz / vLen) * maxV;
    }

    let nx = world.x[id] + vx * step;
    let nz = world.z[id] + vz * step;

    // Hard clamp against static obstacle disks so nobody ever clips inside a rooted Hive.
    for (let i = 0; i < obstacles.length; i++) {
      const o = obstacles[i];
      if (o.id === id) continue;
      const minDist = unitR + o.r;
      const ox = nx - o.x;
      const oz = nz - o.z;
      const dSq = ox * ox + oz * oz;
      if (dSq < minDist * minDist) {
        const d = Math.sqrt(dSq) || 0.001;
        nx = o.x + (ox / d) * minDist;
        nz = o.z + (oz / d) * minDist;
      }
    }

    world.x[id] = nx;
    world.z[id] = nz;
    world.vx[id] = vx;
    world.vz[id] = vz;
    if (moving && vLen > 0.08) {
      const targetAngle = Math.atan2(vx, vz);
      const turnRate = steer.turnRates.get(id) ?? (world.kind[id] === EntityKind.HIVE ? 3.5 : 11.0);
      world.angle[id] = turnTowardAngle(world.angle[id], targetAngle, turnRate * step);
      world.moveAmt[id] = Math.min(1, world.moveAmt[id] + step * 5);
    } else {
      world.moveAmt[id] = Math.max(0, world.moveAmt[id] - step * 4);
    }
  });
}
