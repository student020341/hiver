// Pure pointy-top axial (q, r) hex grid math with packed integer keys and reusable BFS.
// +Y is up and +Z is forward, so hex coordinates map onto the world XZ plane.

export const HEX_RADIUS = 1.0; // Outer diameter 2.0, flat-to-flat width ~1.732.
export const ELEVATION_STEP_Y = 0.55; // World-space vertical step per integer elevation level.
export const WATER_SURFACE_Y = -0.35; // Sunken world-space surface height for elevation 0 water/lava.

const SQRT3 = Math.sqrt(3);
const KEY_BIAS = 1024;
const KEY_STRIDE = 2048;

export const HEX_DIRS = Object.freeze([
  [1, 0],
  [1, -1],
  [0, -1],
  [-1, 0],
  [-1, 1],
  [0, 1],
]);

// Precomputed unit world-space directions toward each pointy-top axial neighbor.
const HEX_DIR_UNIT_XZ = HEX_DIRS.map(([dq, dr]) => {
  const x = SQRT3 * (dq + dr * 0.5);
  const z = 1.5 * dr;
  const len = Math.hypot(x, z) || 1;
  return [x / len, z / len];
});

// Map integer tile elevation (0..4) to world-space Y height; elev 1 stays at 0.0 for flat-map parity.
export function elevationToY(elev) {
  const e = Number.isFinite(elev) ? elev : 1;
  if (e <= 0) return WATER_SURFACE_Y;
  if (e === 1) return 0.0;
  return (e - 1) * ELEVATION_STEP_Y;
}

// Hermite smoothstep clamped to [0, 1].
function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

// Sample smoothly interpolated terrain height at (wx, wz), blending only across walkable d1 slopes.
// Sheer |dElev| >= 2 cliffs and elevation-0 water drops remain crisp and unblended.
export function sampleTerrainY(tileMap, wx, wz, radius = HEX_RADIUS) {
  if (!tileMap) return 0;
  const [q, r] = worldToHex(wx, wz, radius);
  const tile = tileMap.get(hexKey(q, r));
  if (!tile) return 0;

  const centerElev = tile.elevation ?? 1;
  const centerY = elevationToY(centerElev);
  if (centerElev <= 0) return centerY;

  const [cx, cz] = hexToWorld(q, r, radius);
  const dx = wx - cx;
  const dz = wz - cz;
  const halfDist = radius * SQRT3 * 0.5;

  let weightSum = 0;
  let blendedDelta = 0;
  for (let i = 0; i < 6; i++) {
    const nTile = tileMap.get(hexKey(q + HEX_DIRS[i][0], r + HEX_DIRS[i][1]));
    if (!nTile) continue;
    const nElev = nTile.elevation ?? 1;
    if (nElev <= 0 || Math.abs(nElev - centerElev) !== 1) continue;

    const proj = (dx * HEX_DIR_UNIT_XZ[i][0] + dz * HEX_DIR_UNIT_XZ[i][1]) / halfDist;
    if (proj <= 0.35) continue;
    const t = smoothstep(0.35, 1.0, proj);
    const neighborY = elevationToY(nElev);
    weightSum += t;
    blendedDelta += t * (neighborY - centerY);
  }

  if (weightSum <= 0) return centerY;
  // Blend halfway (0.5) at the shared border (t = 1) so adjacent d1 tiles meet cleanly at their midpoint.
  const denom = Math.max(1, weightSum);
  return centerY + 0.5 * (blendedDelta / denom);
}

// Pack axial coordinates in [-1024, 1023] into a single allocation-free integer map key.
export function hexKey(q, r) {
  return (q + KEY_BIAS) * KEY_STRIDE + (r + KEY_BIAS);
}

// Decode a packed hexKey back into [q, r].
export function unhexKey(key) {
  const q = Math.floor(key / KEY_STRIDE) - KEY_BIAS;
  const r = (key - (q + KEY_BIAS) * KEY_STRIDE) - KEY_BIAS;
  return [q, r];
}

// Convert pointy-top axial coordinates (q, r) to world-space [x, z].
export function hexToWorld(q, r, radius = HEX_RADIUS) {
  const x = radius * SQRT3 * (q + r * 0.5);
  const z = radius * 1.5 * r;
  return [x, z];
}

// Convert world-space [x, z] to the nearest axial hex [q, r] using exact cube rounding.
export function worldToHex(x, z, radius = HEX_RADIUS) {
  const fq = ((SQRT3 / 3) * x - (1 / 3) * z) / radius;
  const fr = ((2 / 3) * z) / radius;
  const fs = -fq - fr;

  let rq = Math.round(fq);
  let rr = Math.round(fr);
  const rs = Math.round(fs);

  const qDiff = Math.abs(rq - fq);
  const rDiff = Math.abs(rr - fr);
  const sDiff = Math.abs(rs - fs);

  if (qDiff > rDiff && qDiff > sDiff) {
    rq = -rr - rs;
  } else if (rDiff > sDiff) {
    rr = -rq - rs;
  }
  return [rq, rr];
}

// Return the axial step distance between two hex coordinates.
export function hexDistance(q1, r1, q2, r2) {
  const dq = q1 - q2;
  const dr = r1 - r2;
  return (Math.abs(dq) + Math.abs(dq + dr) + Math.abs(dr)) * 0.5;
}

// Round fractional cube coordinates (fq, fr, fs) to the nearest valid integer axial hex [q, r].
function cubeRound(fq, fr, fs) {
  let rq = Math.round(fq);
  let rr = Math.round(fr);
  const rs = Math.round(fs);
  const qDiff = Math.abs(rq - fq);
  const rDiff = Math.abs(rr - fr);
  const sDiff = Math.abs(rs - fs);
  if (qDiff > rDiff && qDiff > sDiff) {
    rq = -rr - rs;
  } else if (rDiff > sDiff) {
    rr = -rq - rs;
  }
  return [rq, rr];
}

// Return the ordered array of axial [q, r] hex cells along the segment from (q0, r0) to (q1, r1).
export function hexLine(q0, r0, q1, r1) {
  const n = Math.round(hexDistance(q0, r0, q1, r1));
  if (n === 0) return [[q0, r0]];
  const s0 = -q0 - r0;
  const s1 = -q1 - r1;
  // Tiny epsilon nudges exact edge midpoints consistently onto one side of the hex boundary.
  const epsQ = 1e-6;
  const epsR = 2e-6;
  const epsS = -3e-6;
  const out = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const fq = q0 + epsQ + (q1 - q0) * t;
    const fr = r0 + epsR + (r1 - r0) * t;
    const fs = s0 + epsS + (s1 - s0) * t;
    out[i] = cubeRound(fq, fr, fs);
  }
  return out;
}

// Return the 6 adjacent axial coordinates around (q, r).
export function hexNeighbors(q, r) {
  return HEX_DIRS.map(([dq, dr]) => [q + dq, r + dr]);
}

// Generate all axial hexes within radius maxRadius around (centerQ, centerR).
export function hexDisk(centerQ, centerR, maxRadius) {
  const out = [];
  for (let dq = -maxRadius; dq <= maxRadius; dq++) {
    const rMin = Math.max(-maxRadius, -dq - maxRadius);
    const rMax = Math.min(maxRadius, -dq + maxRadius);
    for (let dr = rMin; dr <= rMax; dr++) {
      out.push([centerQ + dq, centerR + dr]);
    }
  }
  return out;
}

// Run a breadth-first flood from startKeys over cells passing canTraverse(q, r).
// Returns a Map of packed hexKey -> step distance from the nearest start cell.
export function hexBfs(startKeys, canTraverse, maxSteps = Infinity) {
  const visited = new Map();
  const queue = [];
  let head = 0;

  for (const key of startKeys) {
    if (visited.has(key)) continue;
    const [q, r] = unhexKey(key);
    if (!canTraverse(q, r)) continue;
    visited.set(key, 0);
    queue.push(key);
  }

  while (head < queue.length) {
    const curKey = queue[head++];
    const curDist = visited.get(curKey);
    if (curDist >= maxSteps) continue;

    const [q, r] = unhexKey(curKey);
    for (let i = 0; i < 6; i++) {
      const nq = q + HEX_DIRS[i][0];
      const nr = r + HEX_DIRS[i][1];
      const nKey = hexKey(nq, nr);
      if (visited.has(nKey)) continue;
      if (!canTraverse(nq, nr)) continue;
      visited.set(nKey, curDist + 1);
      queue.push(nKey);
    }
  }

  return visited;
}
