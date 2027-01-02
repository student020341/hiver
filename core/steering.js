// Pure, DOM/GPU-free Tier 1 RTS steering: flat typed-array spatial grid, obstacle-aware
// navigation grid, LRU-cached hex flow fields, and mass-weighted crowd steering.

import { EntityFlag, EntityState, attachSparseSet } from './ecs.js';
import { HEX_RADIUS, HEX_DIRS, hexKey, hexLine, hexToWorld, worldToHex } from './hex.js';

// Precomputed unit world-space direction vectors for each pointy-top hex neighbor (0..5).
// Because axial neighbor offsets are translation-invariant, flow averaging needs zero per-cell trig.
const HEX_DIR_UNIT_X = new Float32Array(6);
const HEX_DIR_UNIT_Z = new Float32Array(6);
for (let i = 0; i < 6; i++) {
  const [wx, wz] = hexToWorld(HEX_DIRS[i][0], HEX_DIRS[i][1], HEX_RADIUS);
  const len = Math.hypot(wx, wz) || 1;
  HEX_DIR_UNIT_X[i] = wx / len;
  HEX_DIR_UNIT_Z[i] = wz / len;
}

// Return the smallest power of two >= n (minimum 16).
function nextPow2(n) {
  let p = 16;
  while (p < n) p *= 2;
  return p;
}

// Read a monotonic millisecond timestamp in both browser and Node environments.
function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

// Grow an Int32Array to newCap while preserving existing entries.
function growInt32(arr, newCap) {
  const next = new Int32Array(newCap);
  next.set(arr);
  return next;
}

// Create an allocation-free open-chained flat typed-array spatial hash on the XZ plane.
// Stores exact integer cell coordinates alongside entries so hash collisions never leak false hits.
export function createFlatSpatialGrid(cellSize = 1.2, tableSize = 4096, initialCap = 256) {
  const invSize = 1 / cellSize;
  const bucketCount = nextPow2(tableSize);
  const mask = bucketCount - 1;
  const heads = new Int32Array(bucketCount).fill(-1);

  let cap = Math.max(16, initialCap);
  let next = new Int32Array(cap);
  let ids = new Int32Array(cap);
  let cellX = new Int32Array(cap);
  let cellZ = new Int32Array(cap);
  let count = 0;

  // Compute the bucket index for integer cell coordinates (cx, cz) across any coordinate range.
  const hashCell = (cx, cz) => ((Math.imul(cx, 73856093) ^ Math.imul(cz, 19349663)) & mask);

  // Double entry storage arrays when the current capacity is exhausted.
  const grow = () => {
    cap *= 2;
    next = growInt32(next, cap);
    ids = growInt32(ids, cap);
    cellX = growInt32(cellX, cap);
    cellZ = growInt32(cellZ, cap);
  };

  return {
    cellSize,

    get count() {
      return count;
    },

    // Reset all bucket heads for the next tick with zero heap allocations.
    clear() {
      heads.fill(-1);
      count = 0;
    },

    // Insert an integer ID at world position (x, z).
    insert(id, x, z) {
      if (count >= cap) grow();
      const cx = Math.floor(x * invSize);
      const cz = Math.floor(z * invSize);
      const h = hashCell(cx, cz);
      const idx = count++;
      ids[idx] = id;
      cellX[idx] = cx;
      cellZ[idx] = cz;
      next[idx] = heads[h];
      heads[h] = idx;
    },

    // Invoke fn(id) for every entry in the 3x3 cell neighborhood around (x, z).
    forEachNeighbor(x, z, fn) {
      const cx = Math.floor(x * invSize);
      const cz = Math.floor(z * invSize);
      for (let ox = -1; ox <= 1; ox++) {
        const tx = cx + ox;
        for (let oz = -1; oz <= 1; oz++) {
          const tz = cz + oz;
          for (let idx = heads[hashCell(tx, tz)]; idx !== -1; idx = next[idx]) {
            if (cellX[idx] === tx && cellZ[idx] === tz) fn(ids[idx]);
          }
        }
      }
    },

    // Invoke fn(id) for every entry inside the square cell range covering [x-r..x+r, z-r..z+r].
    forEachInRadius(x, z, radius, fn) {
      const minCX = Math.floor((x - radius) * invSize);
      const maxCX = Math.floor((x + radius) * invSize);
      const minCZ = Math.floor((z - radius) * invSize);
      const maxCZ = Math.floor((z + radius) * invSize);
      for (let tx = minCX; tx <= maxCX; tx++) {
        for (let tz = minCZ; tz <= maxCZ; tz++) {
          for (let idx = heads[hashCell(tx, tz)]; idx !== -1; idx = next[idx]) {
            if (cellX[idx] === tx && cellZ[idx] === tz) fn(ids[idx]);
          }
        }
      }
    },
  };
}

// Build a flat axial navigation grid with terrain walkability and spatially indexed static obstacles.
export function createNavGrid(tileMap) {
  let minQ = Infinity;
  let maxQ = -Infinity;
  let minR = Infinity;
  let maxR = -Infinity;

  for (const tile of tileMap.values()) {
    if (tile.q < minQ) minQ = tile.q;
    if (tile.q > maxQ) maxQ = tile.q;
    if (tile.r < minR) minR = tile.r;
    if (tile.r > maxR) maxR = tile.r;
  }

  let width = 0;
  let height = 0;
  let size = 0;
  if (minQ <= maxQ && minR <= maxR) {
    width = maxQ - minQ + 1;
    height = maxR - minR + 1;
    size = width * height;
  } else {
    minQ = 0;
    maxQ = -1;
    minR = 0;
    maxR = -1;
  }

  const walkable = new Uint8Array(size);
  const elevation = new Uint8Array(size);
  for (const tile of tileMap.values()) {
    const idx = (tile.q - minQ) + (tile.r - minR) * width;
    const t = tile.terrain;
    const elev = (t === 'water' || t === 'lava') ? 0 : (Number.isInteger(tile.elevation) ? tile.elevation : 1);
    elevation[idx] = elev;
    if (t === 'water' || t === 'lava' || t === 'rock' || elev <= 0) continue;
    walkable[idx] = 1;
  }

  // Static obstacles are indexed by dense array slot inside the flat spatial grid so both numeric
  // and string obstacle IDs work with zero Map lookups during hot inner-loop queries.
  const obstacles = new Map();
  const obstacleGrid = createFlatSpatialGrid(2.0, 1024, 64);
  let obstacleList = [];
  let obstacleGridDirty = false;
  let obstacleVersion = 0;
  let maxObstacleRadius = 0;

  // Rebuild the flat obstacle spatial hash and dense snapshot only when obstacles have changed.
  const syncObstacleGrid = () => {
    if (!obstacleGridDirty) return;
    obstacleGrid.clear();
    obstacleList = [];
    maxObstacleRadius = 0;
    let i = 0;
    for (const o of obstacles.values()) {
      obstacleList.push(o);
      obstacleGrid.insert(i++, o.x, o.z);
      if (o.r > maxObstacleRadius) maxObstacleRadius = o.r;
    }
    obstacleGridDirty = false;
  };

  // Return the flat array index for axial cell (q, r), or -1 if outside grid bounds.
  const cellIndex = (q, r) => {
    const dq = q - minQ;
    const dr = r - minR;
    if (dq < 0 || dq >= width || dr < 0 || dr >= height) return -1;
    return dq + dr * width;
  };

  // Decode a flat array index back into axial coordinates [q, r].
  const indexToQR = (idx) => {
    const q = (idx % width) + minQ;
    const r = ((idx / width) | 0) + minR;
    return [q, r];
  };

  // Return true when (q, r) exists in the tile map and is not blocked by impassable terrain.
  const isWalkable = (q, r) => {
    const idx = cellIndex(q, r);
    return idx !== -1 && walkable[idx] === 1;
  };

  // Return integer terrain elevation (0..4) for cell (q, r), or -1 if outside grid bounds.
  const getElevation = (q, r) => {
    const idx = cellIndex(q, r);
    return idx === -1 ? -1 : elevation[idx];
  };

  // Return true when both cells are walkable and differ by at most 1 elevation level (no sheer cliffs).
  const canStep = (q0, r0, q1, r1) => {
    const i0 = cellIndex(q0, r0);
    const i1 = cellIndex(q1, r1);
    if (i0 === -1 || i1 === -1) return false;
    if (walkable[i0] !== 1 || walkable[i1] !== 1) return false;
    return Math.abs(elevation[i0] - elevation[i1]) <= 1;
  };

  // Invoke fn(obstacle) for every static obstacle that could touch a disk of extraRadius at (x, z).
  // Automatically expands past the 3x3 cell range if any registered obstacle is wider than cellSize.
  const forEachNearbyObstacle = (x, z, fn, extraRadius = 0) => {
    if (obstacles.size === 0) return;
    syncObstacleGrid();
    const reach = maxObstacleRadius + Math.max(0, extraRadius);
    if (reach <= obstacleGrid.cellSize) {
      obstacleGrid.forEachNeighbor(x, z, (obsIdx) => fn(obstacleList[obsIdx]));
    } else {
      obstacleGrid.forEachInRadius(x, z, reach, (obsIdx) => fn(obstacleList[obsIdx]));
    }
  };

  // Return true if (q, r) is walkable and leaves Euclidean clearance >= clearanceRadius from all obstacles.
  const isCellClear = (q, r, clearanceRadius = 0) => {
    if (!isWalkable(q, r)) return false;
    if (obstacles.size === 0) return true;
    const [wx, wz] = hexToWorld(q, r, HEX_RADIUS);
    let clear = true;
    forEachNearbyObstacle(wx, wz, (o) => {
      if (!clear) return;
      const minDist = clearanceRadius + o.r;
      const dx = wx - o.x;
      const dz = wz - o.z;
      if (dx * dx + dz * dz < minDist * minDist) clear = false;
    }, clearanceRadius);
    return clear;
  };

  // Find the nearest clear hex to (q, r) via expanding hex rings, biased toward (fromX, fromZ).
  const findNearestClearCell = (q, r, clearanceRadius = 0, fromX = null, fromZ = null, maxRings = 6) => {
    if (isCellClear(q, r, clearanceRadius)) return [q, r];
    const seen = new Set([hexKey(q, r)]);
    let ring = [[q, r]];

    for (let step = 0; step < maxRings && ring.length > 0; step++) {
      const next = [];
      const candidates = [];
      for (let rIdx = 0; rIdx < ring.length; rIdx++) {
        const cq = ring[rIdx][0];
        const cr = ring[rIdx][1];
        for (let i = 0; i < 6; i++) {
          const nq = cq + HEX_DIRS[i][0];
          const nr = cr + HEX_DIRS[i][1];
          const nk = hexKey(nq, nr);
          if (seen.has(nk)) continue;
          seen.add(nk);
          if (isCellClear(nq, nr, clearanceRadius)) {
            candidates.push([nq, nr]);
          } else {
            next.push([nq, nr]);
          }
        }
      }
      if (candidates.length > 0) {
        if (fromX === null || fromZ === null) return candidates[0];
        let best = candidates[0];
        let bestD = Infinity;
        for (let i = 0; i < candidates.length; i++) {
          const c = candidates[i];
          const [cx, cz] = hexToWorld(c[0], c[1], HEX_RADIUS);
          const dx = cx - fromX;
          const dz = cz - fromZ;
          const d = dx * dx + dz * dz;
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
  };

  return {
    minQ,
    maxQ,
    minR,
    maxR,
    width,
    height,
    size,
    walkable,
    elevation,

    get obstacleVersion() {
      return obstacleVersion;
    },

    // Register or replace a static circular obstacle and invalidate cached flow fields.
    addObstacle(id, x, z, r) {
      obstacles.set(id, { id, x, z, r });
      obstacleGridDirty = true;
      obstacleVersion++;
    },

    // Remove a static obstacle by ID and invalidate cached flow fields when present.
    removeObstacle(id) {
      if (!obstacles.delete(id)) return false;
      obstacleGridDirty = true;
      obstacleVersion++;
      return true;
    },

    // Replace the entire static obstacle set and invalidate cached flow fields.
    setObstacles(list) {
      obstacles.clear();
      if (list) {
        for (const o of list) {
          obstacles.set(o.id, { id: o.id, x: o.x, z: o.z, r: o.r });
        }
      }
      obstacleGridDirty = true;
      obstacleVersion++;
    },

    // Return the synced read-only list of active static obstacles (do not mutate).
    getObstacles() {
      syncObstacleGrid();
      return obstacleList;
    },

    cellIndex,
    indexToQR,
    isWalkable,
    getElevation,
    canStep,
    forEachNearbyObstacle,
    isCellClear,
    findNearestClearCell,
  };
}

// Create a fair per-faction frame-spread LRU-cached hex flow field builder bound to navGrid.
// Fields are keyed by resolved goal hex and 0.05 world-unit clearance buckets, and automatically
// invalidated whenever navGrid.obstacleVersion advances.
// maxCellsPerFrame <= 0 or non-finite runs in synchronous (unbounded) mode.
const VECTORS_PER_CELL_OP = 4;

function normalizeBudget(val) {
  if (val === Infinity) return Infinity;
  if (!Number.isFinite(val) || val <= 0) return 0;
  return Math.max(1, Math.floor(val));
}

function isSyncBudget(val) {
  return val <= 0 || !Number.isFinite(val);
}

export function createFlowFieldCache(navGrid, { maxFields = 48, maxCellsPerFrame = 0 } = {}) {
  const capFields = Math.max(1, maxFields);
  const cache = new Map();
  const factionQueues = new Map();
  const pendingKeys = new Set();

  let maxCellsBudget = normalizeBudget(maxCellsPerFrame);
  let rrOffset = 0;
  let hits = 0;
  let misses = 0;
  let evictions = 0;
  let lastBuildMs = 0;
  let lastField = null;
  let mruKey = null;

  // Compute the cache bucket key for a goal cell and clearance radius.
  const makeKey = (goalQ, goalR, clearanceRadius) => {
    const bucket = Math.round(Math.max(0, clearanceRadius) * 20);
    return { key: `${goalQ},${goalR}|${bucket}`, clearance: bucket / 20 };
  };

  // Allocate a progressive flow-field entry seeded with goalQ, goalR for incremental BFS.
  const createPartialField = (goalQ, goalR, clearanceRadius) => {
    const { size } = navGrid;
    const { key, clearance } = makeKey(goalQ, goalR, clearanceRadius);
    const dist = new Int32Array(size).fill(-1);
    const dirX = new Float32Array(size);
    const dirZ = new Float32Array(size);
    const bestDir = new Int8Array(size).fill(-1);
    const borderMask = new Uint8Array(size);
    const goalIdx = navGrid.cellIndex(goalQ, goalR);

    let phase = 'vectors';
    let bfsQueue = null;
    let bfsHead = 0;
    let bfsTail = 0;
    if (goalIdx !== -1 && navGrid.isCellClear(goalQ, goalR, clearance)) {
      dist[goalIdx] = 0;
      bfsQueue = new Int32Array(Math.max(1, size));
      bfsQueue[bfsTail++] = goalIdx;
      phase = 'bfs';
    }

    return {
      key,
      goalQ,
      goalR,
      clearanceRadius: clearance,
      obstacleVersion: navGrid.obstacleVersion,
      dist,
      dirX,
      dirZ,
      bestDir,
      borderMask,
      ready: false,
      buildMs: 0,
      phase,
      bfsQueue,
      bfsHead,
      bfsTail,
      vecCursor: 0,
      startedAt: nowMs(),
    };
  };

  // Advance a single progressive flow field by up to budget cell ops (BFS then smooth vectors).
  // Vector smoothing is a flat dist[] read (no obstacle spatial queries) weighted at 4 cells/op.
  const advanceFieldWork = (field, budget) => {
    if (!field || field.ready || budget <= 0) return 0;
    const { size, width, minQ, minR } = navGrid;
    const unlimited = !Number.isFinite(budget);
    let opsUsed = 0;

    while (!field.ready && (unlimited || opsUsed < budget)) {
      if (field.phase === 'bfs') {
        if (field.bfsHead >= field.bfsTail) {
          field.phase = 'vectors';
          field.vecCursor = 0;
          continue;
        }
        const curIdx = field.bfsQueue[field.bfsHead++];
        const curD = field.dist[curIdx];
        const cq = (curIdx % width) + minQ;
        const cr = ((curIdx / width) | 0) + minR;
        for (let i = 0; i < 6; i++) {
          const nq = cq + HEX_DIRS[i][0];
          const nr = cr + HEX_DIRS[i][1];
          const nIdx = navGrid.cellIndex(nq, nr);
          if (nIdx === -1 || field.dist[nIdx] !== -1) continue;
          if (Math.abs(navGrid.elevation[curIdx] - navGrid.elevation[nIdx]) > 1) continue;
          if (!navGrid.isCellClear(nq, nr, field.clearanceRadius)) continue;
          field.dist[nIdx] = curD + 1;
          field.bfsQueue[field.bfsTail++] = nIdx;
        }
        opsUsed++;
        if (field.bfsHead >= field.bfsTail) {
          field.phase = 'vectors';
          field.vecCursor = 0;
        }
      } else if (field.phase === 'vectors') {
        const remCells = size - field.vecCursor;
        const maxVecCells = unlimited
          ? remCells
          : Math.min(remCells, (budget - opsUsed) * VECTORS_PER_CELL_OP);
        const endIdx = field.vecCursor + maxVecCells;

        // Compute smooth flow vectors by averaging unit vectors toward lowest-distance neighbors.
        for (let idx = field.vecCursor; idx < endIdx; idx++) {
          const d = field.dist[idx];
          if (d <= 0) continue;
          const cq = (idx % width) + minQ;
          const cr = ((idx / width) | 0) + minR;
          const curElev = navGrid.elevation[idx];
          let bestD = d;
          for (let i = 0; i < 6; i++) {
            const nIdx = navGrid.cellIndex(cq + HEX_DIRS[i][0], cr + HEX_DIRS[i][1]);
            if (nIdx === -1) continue;
            if (Math.abs(curElev - navGrid.elevation[nIdx]) > 1) continue;
            const nd = field.dist[nIdx];
            if (nd >= 0 && nd < bestD) bestD = nd;
          }
          if (bestD >= d) continue;

          let bestCount = 0;
          let firstBestDir = -1;
          let secondBestDir = -1;
          let mask = 0;
          for (let i = 0; i < 6; i++) {
            const nIdx = navGrid.cellIndex(cq + HEX_DIRS[i][0], cr + HEX_DIRS[i][1]);
            if (nIdx === -1 || navGrid.walkable[nIdx] === 0 || Math.abs(curElev - navGrid.elevation[nIdx]) > 1) {
              mask |= (1 << i);
              continue;
            }
            if (field.dist[nIdx] === bestD) {
              if (firstBestDir === -1) firstBestDir = i;
              else if (secondBestDir === -1) secondBestDir = i;
              bestCount++;
            }
          }
          if (firstBestDir !== -1) {
            const bq = cq + HEX_DIRS[firstBestDir][0];
            const br = cr + HEX_DIRS[firstBestDir][1];
            const leftDir = (firstBestDir + 1) % 6;
            const rightDir = (firstBestDir + 5) % 6;
            const lq = cq + HEX_DIRS[leftDir][0];
            const lr = cr + HEX_DIRS[leftDir][1];
            const rq = cq + HEX_DIRS[rightDir][0];
            const rr = cr + HEX_DIRS[rightDir][1];
            // Flag cells whose flanking hexes have a sheer cliff/obstacle separating them from bestNext
            // (e.g. elev-2 stepping to elev-1 beside an elev-3 neighbor) so units aim cleanly through the doorway.
            if (!navGrid.canStep(lq, lr, bq, br)) mask |= (1 << leftDir);
            if (!navGrid.canStep(rq, rr, bq, br)) mask |= (1 << rightDir);
          }
          field.bestDir[idx] = firstBestDir;
          field.borderMask[idx] = mask;
          // Only blend two equal-best neighbors when they are adjacent (60 deg apart);
          // blending non-adjacent ties (120/180 deg) points straight into the blocked cell between them.
          const isAdjacentPair = bestCount === 2
            && (((secondBestDir - firstBestDir + 6) % 6) === 1 || ((firstBestDir - secondBestDir + 6) % 6) === 1);
          if (isAdjacentPair) {
            const vx = HEX_DIR_UNIT_X[firstBestDir] + HEX_DIR_UNIT_X[secondBestDir];
            const vz = HEX_DIR_UNIT_Z[firstBestDir] + HEX_DIR_UNIT_Z[secondBestDir];
            const len = Math.hypot(vx, vz) || 1;
            field.dirX[idx] = vx / len;
            field.dirZ[idx] = vz / len;
          } else if (firstBestDir !== -1) {
            field.dirX[idx] = HEX_DIR_UNIT_X[firstBestDir];
            field.dirZ[idx] = HEX_DIR_UNIT_Z[firstBestDir];
          }
        }

        const vecOps = maxVecCells === 0 ? 0 : Math.ceil(maxVecCells / VECTORS_PER_CELL_OP);
        opsUsed += vecOps;
        field.vecCursor = endIdx;
        if (field.vecCursor >= size) {
          field.phase = 'ready';
          field.ready = true;
          field.bfsQueue = null;
          field.buildMs = nowMs() - field.startedAt;
          lastBuildMs = field.buildMs;
          lastField = field;
          pendingKeys.delete(field.key);
        }
      } else {
        field.phase = 'ready';
        field.ready = true;
        field.bfsQueue = null;
        pendingKeys.delete(field.key);
      }
    }

    return opsUsed;
  };

  // Build an integration distance map and smoothed unit flow vectors synchronously from (goalQ, goalR).
  const buildField = (goalQ, goalR, clearanceRadius) => {
    const field = createPartialField(goalQ, goalR, clearanceRadius);
    advanceFieldWork(field, Infinity);
    return field;
  };

  // Shift any evicted, stale-version, or completed keys off the front of a faction queue.
  const peekPendingField = (queue) => {
    while (queue.length > 0) {
      const key = queue[0];
      const field = cache.get(key);
      if (!field || field.ready || field.obstacleVersion !== navGrid.obstacleVersion) {
        if (field && !field.ready && field.obstacleVersion !== navGrid.obstacleVersion) {
          pendingKeys.delete(key);
        }
        queue.shift();
        continue;
      }
      return field;
    }
    return null;
  };

  // Shared lookup/allocation helper; forceSync completes new or pending fields immediately.
  const requestFieldInternal = (goalQ, goalR, clearanceRadius, factionId, fromX, fromZ, forceSync) => {
    const resolved = navGrid.findNearestClearCell(goalQ, goalR, clearanceRadius, fromX, fromZ);
    if (!resolved) return null;
    const [rq, rr] = resolved;
    const { key } = makeKey(rq, rr, clearanceRadius);

    const existing = cache.get(key);
    if (existing && existing.obstacleVersion === navGrid.obstacleVersion) {
      if (mruKey !== key) {
        cache.delete(key);
        cache.set(key, existing);
        mruKey = key;
      }
      hits++;
      if (!existing.ready && forceSync) {
        advanceFieldWork(existing, Infinity);
      }
      if (existing.ready) lastField = existing;
      return existing;
    }

    if (existing) {
      if (!existing.ready) pendingKeys.delete(key);
      cache.delete(key);
      if (mruKey === key) mruKey = null;
    } else if (cache.size >= capFields) {
      const oldestKey = cache.keys().next().value;
      const oldestField = cache.get(oldestKey);
      if (oldestField && !oldestField.ready) pendingKeys.delete(oldestKey);
      cache.delete(oldestKey);
      if (mruKey === oldestKey) mruKey = null;
      evictions++;
    }

    const field = createPartialField(rq, rr, clearanceRadius);
    cache.set(key, field);
    mruKey = key;
    misses++;

    if (forceSync || isSyncBudget(maxCellsBudget)) {
      advanceFieldWork(field, Infinity);
      lastField = field;
      return field;
    }

    pendingKeys.add(key);
    const fid = factionId || 'default';
    let q = factionQueues.get(fid);
    if (!q) {
      q = [];
      factionQueues.set(fid, q);
    }
    q.push(key);
    return field;
  };

  // Request a cached flow field; returns a pending entry (ready: false) when frame-spread is active.
  const requestField = (goalQ, goalR, clearanceRadius = 0, { factionId = 'default', fromX = null, fromZ = null } = {}) => {
    return requestFieldInternal(goalQ, goalR, clearanceRadius, factionId, fromX, fromZ, false);
  };

  // Fetch a ready cached flow field synchronously, completing it immediately if queued or missing.
  const getField = (goalQ, goalR, clearanceRadius = 0, fromX = null, fromZ = null) => {
    return requestFieldInternal(goalQ, goalR, clearanceRadius, 'default', fromX, fromZ, true);
  };

  // Distribute total budget evenly across active factions, rolling unused cells to remaining queues.
  const stepBuildBudget = (budgetOverride = null) => {
    const rawBudget = budgetOverride === null || budgetOverride === undefined
      ? maxCellsBudget
      : normalizeBudget(budgetOverride);
    const unlimited = isSyncBudget(rawBudget);
    const byFaction = {};
    let totalProcessed = 0;
    let completed = 0;

    const active = [];
    for (const [fid, queue] of factionQueues.entries()) {
      if (peekPendingField(queue)) {
        active.push({ fid, queue });
        byFaction[fid] = 0;
      } else if (queue.length === 0) {
        factionQueues.delete(fid);
      }
    }

    if (active.length === 0) {
      return { cellsProcessed: 0, completed: 0, pending: pendingKeys.size, byFaction };
    }

    if (unlimited) {
      for (let i = 0; i < active.length; i++) {
        const { fid, queue } = active[i];
        let field;
        while ((field = peekPendingField(queue)) !== null) {
          const used = advanceFieldWork(field, Infinity);
          byFaction[fid] += used;
          totalProcessed += used;
          if (field.ready) {
            completed++;
            queue.shift();
          }
        }
        if (queue.length === 0) factionQueues.delete(fid);
      }
      return { cellsProcessed: totalProcessed, completed, pending: pendingKeys.size, byFaction };
    }

    let remainingBudget = rawBudget;
    while (remainingBudget > 0 && active.length > 0) {
      const n = active.length;
      const start = rrOffset % n;
      const baseShare = Math.floor(remainingBudget / n);
      const remainder = remainingBudget % n;
      let spentThisRound = 0;

      for (let i = 0; i < n; i++) {
        const slot = (start + i) % n;
        const entry = active[slot];
        let share = baseShare + (i < remainder ? 1 : 0);
        if (share <= 0) continue;

        while (share > 0) {
          const field = peekPendingField(entry.queue);
          if (!field) break;
          const used = advanceFieldWork(field, share);
          share -= used;
          spentThisRound += used;
          byFaction[entry.fid] += used;
          totalProcessed += used;
          if (field.ready) {
            completed++;
            entry.queue.shift();
          }
          if (used === 0 && !field.ready) break;
        }
      }

      rrOffset = (start + remainder) % n;
      remainingBudget -= spentThisRound;

      for (let i = active.length - 1; i >= 0; i--) {
        if (!peekPendingField(active[i].queue)) {
          if (active[i].queue.length === 0) factionQueues.delete(active[i].fid);
          active.splice(i, 1);
        }
      }

      if (spentThisRound === 0) break;
    }

    return { cellsProcessed: totalProcessed, completed, pending: pendingKeys.size, byFaction };
  };

  // Update frame build budget (0 or Infinity = sync; positive integer = frame-spread).
  const setBuildBudget = (cellsPerFrame) => {
    maxCellsBudget = normalizeBudget(cellsPerFrame);
    if (isSyncBudget(maxCellsBudget) && pendingKeys.size > 0) {
      stepBuildBudget(Infinity);
    }
  };

  // Return the current per-frame cell build budget.
  const getBuildBudget = () => maxCellsBudget;

  // Sample the unit flow vector [dirX, dirZ] at world position (x, z), or null if pending/unreachable.
  // In cliff/water-bordered cells, guides units through the shared open doorway to prevent corner snags.
  const sample = (field, x, z) => {
    if (!field || !field.ready) return null;
    const [q, r] = worldToHex(x, z, HEX_RADIUS);
    const idx = navGrid.cellIndex(q, r);
    if (idx === -1) return null;
    const d = field.dist[idx];
    if (d < 0) return null;
    if (d === 0) return [0, 0];

    if (field.borderMask[idx] !== 0 && field.bestDir[idx] >= 0) {
      const dirIdx = field.bestDir[idx];
      const [cx, cz] = hexToWorld(q, r, HEX_RADIUS);
      const [nx, nz] = hexToWorld(q + HEX_DIRS[dirIdx][0], r + HEX_DIRS[dirIdx][1], HEX_RADIUS);
      // Aim through the shared doorway midpoint between cur hex and best next hex (strictly inside cur U next),
      // transitioning smoothly to the next hex center once near the doorway.
      const mx = (cx + nx) * 0.5;
      const mz = (cz + nz) * 0.5;
      const toDoor = Math.hypot(mx - x, mz - z);
      const aimX = toDoor > 0.35 ? mx : nx;
      const aimZ = toDoor > 0.35 ? mz : nz;
      const vx = aimX - x;
      const vz = aimZ - z;
      const len = Math.hypot(vx, vz);
      if (len > 1e-4) return [vx / len, vz / len];
    }

    return [field.dirX[idx], field.dirZ[idx]];
  };

  return {
    advanceFieldWork,
    buildField,
    requestField,
    getField,
    stepBuildBudget,
    setBuildBudget,
    getBuildBudget,
    sample,

    // Clear all cached flow fields, pending queues, and telemetry counters.
    clear() {
      cache.clear();
      factionQueues.clear();
      pendingKeys.clear();
      rrOffset = 0;
      hits = 0;
      misses = 0;
      evictions = 0;
      lastBuildMs = 0;
      lastField = null;
      mruKey = null;
    },

    // Return cache residency, reuse, eviction, pending count, budget, and last build timing telemetry.
    getStats() {
      return {
        size: cache.size,
        maxFields: capFields,
        hits,
        misses,
        evictions,
        pending: pendingKeys.size,
        maxCellsPerFrame: maxCellsBudget,
        lastBuildMs,
      };
    },

    // Return the most recently completed flow field (for debug visualization).
    getLastField() {
      return lastField;
    },
  };
}

// Pick an open approach point on the ring around target (tx, tz) biased toward the unit's side.
export function pickApproachPoint(ux, uz, tx, tz, ringDist, unitRadius, navGrid, slotSeed = 0) {
  const baseAngle = Math.atan2(uz - tz, ux - tx);
  const fanOffset = ((slotSeed % 9) - 4) * 0.24;
  const attempts = [0, 0.45, -0.45, 0.9, -0.9, 1.35, -1.35, 1.85, -1.85, 2.35, -2.35, Math.PI];

  for (let i = 0; i < attempts.length; i++) {
    const a = baseAngle + fanOffset + attempts[i];
    const px = tx + Math.cos(a) * ringDist;
    const pz = tz + Math.sin(a) * ringDist;
    const [q, r] = worldToHex(px, pz, HEX_RADIUS);
    if (!navGrid.isCellClear(q, r, unitRadius)) continue;
    let blocked = false;
    navGrid.forEachNearbyObstacle(px, pz, (o) => {
      if (blocked) return;
      const minD = unitRadius + o.r;
      const dx = px - o.x;
      const dz = pz - o.z;
      if (dx * dx + dz * dz < minD * minD) blocked = true;
    }, unitRadius);
    if (!blocked) return [px, pz];
  }
  return [tx + Math.cos(baseAngle) * ringDist, tz + Math.sin(baseAngle) * ringDist];
}

// Rotate current yaw toward target yaw by at most maxTurn radians along the shortest arc.
export function turnTowardAngle(current, target, maxTurn) {
  let diff = target - current;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  if (Math.abs(diff) <= maxTurn) return target;
  return current + Math.sign(diff) * maxTurn;
}

// Resolve a fair-queue faction key from an explicit override or the entity's team slot.
function resolveFactionId(world, id, factionId) {
  if (factionId !== undefined && factionId !== null && factionId !== '') return String(factionId);
  const t = world.team[id];
  return t ? String(t) : 'default';
}

// Create per-entity steering state, navigation grid, LRU flow cache, and flat spatial grid.
// Frame-spread builds default to 600 cells/frame (1-frame on small maps, smooth multi-frame on bursts).
export function createSteeringStore(world, tileMap, { maxFields = 48, maxCellsPerFrame = 600 } = {}) {
  const navGrid = createNavGrid(tileMap);
  const flowCache = createFlowFieldCache(navGrid, { maxFields, maxCellsPerFrame });
  const hash = createFlatSpatialGrid(1.2, 4096, Math.max(256, world.cap));

  return {
    navGrid,
    flowCache,
    hash,
    goals: attachSparseSet(world, (cap) => new Array(cap)),
    radii: attachSparseSet(world, (cap) => new Float32Array(cap)),
    masses: attachSparseSet(world, (cap) => new Float32Array(cap)),
    speeds: attachSparseSet(world, (cap) => new Float32Array(cap)),
    turnRates: attachSparseSet(world, (cap) => new Float32Array(cap)),
    stuckTimers: attachSparseSet(world, (cap) => new Float32Array(cap)),
    bestDists: attachSparseSet(world, (cap) => new Float32Array(cap)),
  };
}

// Assign (or append when queue=true) a flow-field goal leg to a single entity.
export function assignSteeredGoal(world, steer, id, goalX, goalZ, { queue = false, stopRadius = 0.25, factionId } = {}) {
  const unitR = steer.radii.get(id) ?? 0.34;
  const [gq0, gr0] = worldToHex(goalX, goalZ, HEX_RADIUS);
  const resolved = steer.navGrid.findNearestClearCell(gq0, gr0, unitR, world.x[id], world.z[id]);
  if (!resolved) return false;
  const [gq, gr] = resolved;

  const fid = resolveFactionId(world, id, factionId);
  const field = steer.flowCache.requestField(gq, gr, unitR, { factionId: fid, fromX: world.x[id], fromZ: world.z[id] });
  if (!field) return false;

  const useExact = gq === gq0 && gr === gr0 && steer.navGrid.isCellClear(gq0, gr0, unitR);
  const [fx, fz] = useExact ? [goalX, goalZ] : hexToWorld(gq, gr, HEX_RADIUS);
  const leg = { goalX: fx, goalZ: fz, goalQ: gq, goalR: gr, stopRadius, factionId: fid };

  const existing = queue && world.state[id] === EntityState.MOVE ? steer.goals.get(id) : null;
  if (existing && existing.length > 0) {
    existing.push(leg);
  } else {
    steer.goals.set(id, [leg]);
    steer.stuckTimers.set(id, 0);
    steer.bestDists.set(id, Infinity);
  }
  world.targetX[id] = fx;
  world.targetZ[id] = fz;
  world.state[id] = EntityState.MOVE;
  return true;
}

// Assign a shared flow-field goal to a group of units (1 field build + N-1 cache hits)
// with optional golden-angle spiral arrival spread clamped to clear cells.
export function assignGroupFlowGoal(world, steer, ids, goalX, goalZ, { queue = false, spread = true, stopRadius = 0.3, factionId } = {}) {
  if (!ids || ids.length === 0) return 0;

  let refR = 0.34;
  let refX = null;
  let refZ = null;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (id < 0 || id >= world.highWater || world.alive[id] === 0) continue;
    if ((world.flags[id] & EntityFlag.MOBILE) === 0) continue;
    refR = steer.radii.get(id) ?? 0.34;
    refX = world.x[id];
    refZ = world.z[id];
    break;
  }
  if (refX === null) return 0;

  const [gq0, gr0] = worldToHex(goalX, goalZ, HEX_RADIUS);
  const resolved = steer.navGrid.findNearestClearCell(gq0, gr0, refR, refX, refZ);
  if (!resolved) return 0;
  const [gq, gr] = resolved;
  const [centerX, centerZ] = gq === gq0 && gr === gr0
    ? [goalX, goalZ]
    : hexToWorld(gq, gr, HEX_RADIUS);

  let assigned = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (id < 0 || id >= world.highWater || world.alive[id] === 0) continue;
    if ((world.flags[id] & EntityFlag.MOBILE) === 0) continue;

    const unitR = steer.radii.get(id) ?? 0.34;
    const fid = resolveFactionId(world, id, factionId);
    const field = steer.flowCache.requestField(gq, gr, unitR, { factionId: fid, fromX: refX, fromZ: refZ });
    if (!field) continue;

    let tx = centerX;
    let tz = centerZ;
    if (spread && ids.length > 1) {
      const a = i * 2.39996323;
      const rad = 0.2 + Math.sqrt(i) * 0.28;
      const cx = centerX + Math.cos(a) * rad;
      const cz = centerZ + Math.sin(a) * rad;
      const [tq, tr] = worldToHex(cx, cz, HEX_RADIUS);
      if (steer.navGrid.isCellClear(tq, tr, unitR)) {
        tx = cx;
        tz = cz;
      }
    }

    const leg = { goalX: tx, goalZ: tz, goalQ: gq, goalR: gr, stopRadius, factionId: fid };
    const existing = queue && world.state[id] === EntityState.MOVE ? steer.goals.get(id) : null;
    if (existing && existing.length > 0) {
      existing.push(leg);
    } else {
      steer.goals.set(id, [leg]);
      steer.stuckTimers.set(id, 0);
      steer.bestDists.set(id, Infinity);
    }
    world.targetX[id] = tx;
    world.targetZ[id] = tz;
    world.state[id] = EntityState.MOVE;
    assigned++;
  }
  return assigned;
}

// Cancel an entity's active steering goal queue and return it to IDLE.
export function clearSteeredGoal(world, steer, id) {
  steer.goals.remove(id);
  steer.stuckTimers.set(id, 0);
  steer.bestDists.set(id, Infinity);
  if (id >= 0 && id < world.highWater && world.alive[id] === 1) {
    world.state[id] = EntityState.IDLE;
  }
}

// Recover a unit that drifted onto an unwalkable or obstacle-border cell by nudging it
// toward the lowest-distance reachable neighbor in field (or nearest clear cell fallback).
function computeRecoveryDir(navGrid, field, x, z, unitR) {
  const [q, r] = worldToHex(x, z, HEX_RADIUS);
  const curIdx = navGrid.cellIndex(q, r);
  const curElev = curIdx === -1 ? -1 : navGrid.elevation[curIdx];
  let bestD = Infinity;
  let bestQ = 0;
  let bestR = 0;
  let found = false;

  for (let i = 0; i < 6; i++) {
    const nq = q + HEX_DIRS[i][0];
    const nr = r + HEX_DIRS[i][1];
    const nIdx = navGrid.cellIndex(nq, nr);
    if (nIdx === -1) continue;
    if (curElev !== -1 && Math.abs(curElev - navGrid.elevation[nIdx]) > 1) continue;
    const nd = field.dist[nIdx];
    if (nd >= 0 && nd < bestD) {
      bestD = nd;
      bestQ = nq;
      bestR = nr;
      found = true;
    }
  }

  if (!found) {
    const fallback = navGrid.findNearestClearCell(q, r, unitR, x, z, 3);
    if (!fallback) return null;
    bestQ = fallback[0];
    bestR = fallback[1];
  }

  const [wx, wz] = hexToWorld(bestQ, bestR, HEX_RADIUS);
  const dx = wx - x;
  const dz = wz - z;
  const len = Math.hypot(dx, dz);
  if (len <= 1e-6) return null;
  return [dx / len, dz / len];
}

// Advance all steered entities using cached hex flow fields, flat spatial-grid separation,
// and local obstacle collision push-out.
export function tickSteering(world, steer, dt) {
  const step = Math.min(dt, 0.05);
  const { navGrid, flowCache, hash } = steer;
  const directRange = HEX_RADIUS * 1.15;

  // Advance fair per-faction progressive flow-field builds within the frame budget.
  flowCache.stepBuildBudget();

  hash.clear();
  steer.radii.forEach((id) => {
    if (world.alive[id] === 1) hash.insert(id, world.x[id], world.z[id]);
  });

  steer.radii.forEach((id, unitR) => {
    if (world.alive[id] === 0) return;
    if ((world.flags[id] & EntityFlag.MOBILE) === 0) {
      world.vx[id] = 0;
      world.vz[id] = 0;
      world.moveAmt[id] = Math.max(0, world.moveAmt[id] - step * 4);
      return;
    }

    const speed = steer.speeds.get(id) ?? 2.2;
    const x = world.x[id];
    const z = world.z[id];
    let dx = 0;
    let dz = 0;
    let moving = false;

    if (world.state[id] === EntityState.MOVE) {
      const queue = steer.goals.get(id);
      if (queue && queue.length > 0) {
        const leg = queue[0];
        const toGX = leg.goalX - x;
        const toGZ = leg.goalZ - z;
        const distToGoal = Math.hypot(toGX, toGZ);
        let legField = null;
        let waitingForField = false;

        if (distToGoal <= leg.stopRadius) {
          queue.shift();
          steer.stuckTimers.set(id, 0);
          steer.bestDists.set(id, Infinity);
          if (queue.length === 0) {
            steer.goals.remove(id);
            world.state[id] = EntityState.IDLE;
          } else {
            world.targetX[id] = queue[0].goalX;
            world.targetZ[id] = queue[0].goalZ;
          }
        } else {
          const [curQ, curR] = worldToHex(x, z, HEX_RADIUS);
          const canDirect = distToGoal <= directRange
            && ((curQ === leg.goalQ && curR === leg.goalR) || navGrid.canStep(curQ, curR, leg.goalQ, leg.goalR));
          if (!canDirect) {
            legField = flowCache.requestField(leg.goalQ, leg.goalR, unitR, {
              factionId: leg.factionId ?? resolveFactionId(world, id),
            });
            waitingForField = !legField || !legField.ready;
          }

          // Pause stuck tracking while a progressive field is still building so units don't settle early.
          if (!waitingForField) {
            // Track flow-field graph distance on detours around cliffs so walking away from the straight-line
            // goal toward a ramp never triggers a false mid-path abort.
            const curIdx = navGrid.cellIndex(curQ, curR);
            const curCellDist = (legField && legField.ready && curIdx !== -1) ? legField.dist[curIdx] : -1;
            const progressMetric = curCellDist >= 2
              ? curCellDist * (HEX_RADIUS * 1.732) + Math.min(HEX_RADIUS * 1.5, distToGoal * 0.05)
              : distToGoal;
            const best = steer.bestDists.get(id) ?? Infinity;
            let stuck = steer.stuckTimers.get(id) ?? 0;
            if (progressMetric < best - 0.06) {
              steer.bestDists.set(id, progressMetric);
              stuck = 0;
            } else {
              stuck += step;
            }
            steer.stuckTimers.set(id, stuck);
            const settleLimit = queue.length === 1 && curCellDist <= 1 && distToGoal <= 3.0 ? 0.75 : 2.5;
            if (stuck >= settleLimit) {
              steer.goals.remove(id);
              steer.stuckTimers.set(id, 0);
              steer.bestDists.set(id, Infinity);
              world.state[id] = EntityState.IDLE;
            }
          }
        }

        if (world.state[id] === EntityState.MOVE && queue.length > 0) {
          const active = queue[0];
          const gx = active.goalX - x;
          const gz = active.goalZ - z;
          const gd = Math.hypot(gx, gz);
          const [curQ, curR] = worldToHex(x, z, HEX_RADIUS);
          const canDirectActive = gd <= directRange
            && ((curQ === active.goalQ && curR === active.goalR) || navGrid.canStep(curQ, curR, active.goalQ, active.goalR));
          if (canDirectActive && gd > 1e-6) {
            dx = (gx / gd) * speed;
            dz = (gz / gd) * speed;
            moving = true;
          } else if (gd > 1e-6) {
            const field = active === leg
              ? legField
              : flowCache.requestField(active.goalQ, active.goalR, unitR, {
                factionId: active.factionId ?? resolveFactionId(world, id),
              });
            if (!field || !field.ready) {
              // Steer gently toward the goal while the field finishes building (obstacle push-out prevents clipping).
              dx = (gx / gd) * speed;
              dz = (gz / gd) * speed;
              moving = true;
            } else {
              const flow = flowCache.sample(field, x, z);
              if (flow) {
                if (flow[0] !== 0 || flow[1] !== 0) {
                  dx = flow[0] * speed;
                  dz = flow[1] * speed;
                  moving = true;
                } else {
                  // Inside the goal hex with a slightly offset arrival point: steer straight to it.
                  dx = (gx / gd) * speed;
                  dz = (gz / gd) * speed;
                  moving = true;
                }
              } else {
                // Check whether the unit's current cell is in a disconnected component from this goal.
                const curIdx = navGrid.cellIndex(curQ, curR);
                let hasReachableNeighbor = false;
                if (curIdx !== -1 && field.dist[curIdx] === -1) {
                  for (let ni = 0; ni < 6; ni++) {
                    const nq = curQ + HEX_DIRS[ni][0];
                    const nr = curR + HEX_DIRS[ni][1];
                    const nIdx = navGrid.cellIndex(nq, nr);
                    if (nIdx !== -1 && field.dist[nIdx] >= 0 && navGrid.canStep(curQ, curR, nq, nr)) {
                      hasReachableNeighbor = true;
                      break;
                    }
                  }
                }
                if (curIdx !== -1 && field.dist[curIdx] === -1 && !hasReachableNeighbor && navGrid.isWalkable(curQ, curR)) {
                  // Goal is across an unbridged cliff or water gap: step cleanly to the nearest reachable edge cell,
                  // or settle immediately to IDLE with zero vibration if already at the cliff/shoreline.
                  let edgeQ = curQ;
                  let edgeR = curR;
                  if (!active.unreachableResolved) {
                    const line = hexLine(curQ, curR, active.goalQ, active.goalR);
                    for (let li = 1; li < line.length; li++) {
                      const [lq, lr] = line[li];
                      if (!navGrid.canStep(edgeQ, edgeR, lq, lr) || !navGrid.isCellClear(lq, lr, unitR)) break;
                      edgeQ = lq;
                      edgeR = lr;
                    }
                  }
                  if (edgeQ !== curQ || edgeR !== curR) {
                    const [ex, ez] = hexToWorld(edgeQ, edgeR, HEX_RADIUS);
                    active.goalQ = edgeQ;
                    active.goalR = edgeR;
                    active.goalX = ex;
                    active.goalZ = ez;
                    active.unreachableResolved = true;
                    steer.stuckTimers.set(id, 0);
                    steer.bestDists.set(id, Infinity);
                    world.targetX[id] = ex;
                    world.targetZ[id] = ez;
                  } else {
                    queue.shift();
                    steer.stuckTimers.set(id, 0);
                    steer.bestDists.set(id, Infinity);
                    if (queue.length === 0) {
                      steer.goals.remove(id);
                      world.state[id] = EntityState.IDLE;
                    } else {
                      world.targetX[id] = queue[0].goalX;
                      world.targetZ[id] = queue[0].goalZ;
                    }
                  }
                } else {
                  const rec = computeRecoveryDir(navGrid, field, x, z, unitR);
                  if (rec) {
                    dx = rec[0] * speed;
                    dz = rec[1] * speed;
                    moving = true;
                  } else {
                    dx = (gx / gd) * speed;
                    dz = (gz / gd) * speed;
                    moving = true;
                  }
                }
              }
            }
          }
        }
      } else {
        world.state[id] = EntityState.IDLE;
      }
    }

    // Soft mass-weighted separation across the flat spatial grid's 3x3 neighborhood.
    let sepX = 0;
    let sepZ = 0;
    const selfMass = steer.masses.get(id) ?? ((world.flags[id] & EntityFlag.BUILDING) !== 0 ? 3.0 : 1.0);
    const invSelfMass = 1 / Math.max(0.01, selfMass);
    const sepStrength = moving ? 3.4 : 1.05;

    hash.forEachNeighbor(x, z, (otherId) => {
      if (otherId === id || world.alive[otherId] === 0) return;
      const otherR = steer.radii.get(otherId) ?? 0.34;
      const minSep = unitR + otherR;
      const ox = x - world.x[otherId];
      const oz = z - world.z[otherId];
      const dSq = ox * ox + oz * oz;
      if (dSq >= minSep * minSep) return;

      let nxDir = 0;
      let nzDir = 0;
      let overlap = 1;
      if (dSq < 1e-8) {
        const a = (id * 2.39996323) + (otherId > id ? 0 : Math.PI);
        nxDir = Math.cos(a);
        nzDir = Math.sin(a);
      } else {
        const d = Math.sqrt(dSq);
        nxDir = ox / d;
        nzDir = oz / d;
        overlap = (minSep - d) / minSep;
      }
      const otherMass = steer.masses.get(otherId) ?? ((world.flags[otherId] & EntityFlag.BUILDING) !== 0 ? 1.5 : 1.0);
      const push = overlap * sepStrength * (otherMass * invSelfMass);
      sepX += nxDir * push;
      sepZ += nzDir * push;
    });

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

    let nx = x + vx * step;
    let nz = z + vz * step;

    // Hard clamp against nearby static obstacles via O(1) local spatial lookup.
    navGrid.forEachNearbyObstacle(nx, nz, (o) => {
      if (o.id === id) return;
      const minDist = unitR + o.r;
      const ox = nx - o.x;
      const oz = nz - o.z;
      const dSq = ox * ox + oz * oz;
      if (dSq < minDist * minDist) {
        if (dSq < 1e-8) {
          nx = o.x + minDist;
          nz = o.z;
        } else {
          const d = Math.sqrt(dSq);
          nx = o.x + (ox / d) * minDist;
          nz = o.z + (oz / d) * minDist;
        }
      }
    }, unitR);

    // Prevent crossing sheer |dElev| >= 2 cliffs or stepping into water/unwalkable tiles.
    // Projects blocked motion onto the hex-edge tangent so units glide along angled cliff faces without snagging.
    const [prevQ, prevR] = worldToHex(x, z, HEX_RADIUS);
    const [nextQ, nextR] = worldToHex(nx, nz, HEX_RADIUS);
    if ((nextQ !== prevQ || nextR !== prevR) && navGrid.isWalkable(prevQ, prevR) && !navGrid.canStep(prevQ, prevR, nextQ, nextR)) {
      const [pcx, pcz] = hexToWorld(prevQ, prevR, HEX_RADIUS);
      const [ncx, ncz] = hexToWorld(nextQ, nextR, HEX_RADIUS);
      const edgeX = ncx - pcx;
      const edgeZ = ncz - pcz;
      const edgeLen = Math.hypot(edgeX, edgeZ) || 1;
      const enx = edgeX / edgeLen;
      const enz = edgeZ / edgeLen;
      const dispX = nx - x;
      const dispZ = nz - z;
      const outDot = dispX * enx + dispZ * enz;
      const slideX = x + (outDot > 0 ? dispX - outDot * enx : dispX);
      const slideZ = z + (outDot > 0 ? dispZ - outDot * enz : dispZ);
      const [slQ, slR] = worldToHex(slideX, slideZ, HEX_RADIUS);
      if ((slQ === prevQ && slR === prevR) || navGrid.canStep(prevQ, prevR, slQ, slR)) {
        nx = slideX;
        nz = slideZ;
      } else {
        // Gentle inward nudge toward current hex center so separation cannot pin a unit on a cliff vertex.
        nx = x + (pcx - x) * 0.15;
        nz = z + (pcz - z) * 0.15;
      }
    }

    world.x[id] = nx;
    world.z[id] = nz;
    world.vx[id] = vx;
    world.vz[id] = vz;

    if (moving && vLen > 0.08) {
      const targetAngle = Math.atan2(vx, vz);
      const turnRate = steer.turnRates.get(id) ?? ((world.flags[id] & EntityFlag.BUILDING) !== 0 ? 3.5 : 11.0);
      world.angle[id] = turnTowardAngle(world.angle[id], targetAngle, turnRate * step);
      world.moveAmt[id] = Math.min(1, world.moveAmt[id] + step * 5);
    } else {
      world.moveAmt[id] = Math.max(0, world.moveAmt[id] - step * 4);
    }
  });
}
