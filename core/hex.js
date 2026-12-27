// Pure pointy-top axial (q, r) hex grid math with packed integer keys and reusable BFS.
// +Y is up and +Z is forward, so hex coordinates map onto the world XZ plane.

export const HEX_RADIUS = 1.0; // Outer diameter 2.0, flat-to-flat width ~1.732.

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
