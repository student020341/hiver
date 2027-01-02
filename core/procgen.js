// Pure, DOM/GPU-free procedural hex map generator with deterministic RNG, 2D fBm noise,
// 0..4 elevation sculpting, 1-hex resource clearance, and guaranteed |dElev| <= 1 connectivity.

import { HEX_DIRS, hexDistance, hexKey, hexLine, unhexKey } from './hex.js';
import { validateMap } from './map.js';

const SIZE_PRESETS = Object.freeze({
  small: Object.freeze({ width: 18, height: 12 }),
  medium: Object.freeze({ width: 26, height: 16 }),
  large: Object.freeze({ width: 34, height: 20 }),
});

// Hash a string or number seed into an unsigned 32-bit integer via FNV-1a / Murmur finalizer.
function hashSeed(seed) {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    let h = (seed | 0) ^ 0x9e3779b9;
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) >>> 0;
  }
  const str = String(seed ?? 0);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Create a deterministic Mulberry32 PRNG seeded from a number or string.
export function createRng(seed = 1337) {
  let state = hashSeed(seed);
  if (state === 0) state = 0x6d2b79f5;

  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  return {
    seed: hashSeed(seed),
    next,

    // Return a uniform integer in [min, max] inclusive.
    int(min, max) {
      const lo = Math.ceil(min);
      const hi = Math.floor(max);
      if (hi <= lo) return lo;
      return lo + Math.floor(next() * (hi - lo + 1));
    },

    // Return a uniform float in [min, max).
    range(min, max) {
      return min + (max - min) * next();
    },

    // Pick a random element from arr, or undefined if empty.
    pick(arr) {
      if (!arr || arr.length === 0) return undefined;
      return arr[Math.floor(next() * arr.length)];
    },

    // Shuffle arr in place with Fisher-Yates and return it.
    shuffle(arr) {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
      }
      return arr;
    },
  };
}

// Deterministic hash mapping integer lattice (ix, iz, seedInt) to [0, 1].
function latticeHash(ix, iz, seedInt) {
  let h = Math.imul(ix | 0, 374761393)
    ^ Math.imul(iz | 0, 668265263)
    ^ Math.imul(seedInt | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// Quintic fade curve for C2-continuous bilinear value noise.
function fade(t) {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

// Single-octave smooth 2D value noise in [0, 1].
function valueNoise2D(x, z, seedInt) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = fade(x - ix);
  const fz = fade(z - iz);

  const v00 = latticeHash(ix, iz, seedInt);
  const v10 = latticeHash(ix + 1, iz, seedInt);
  const v01 = latticeHash(ix, iz + 1, seedInt);
  const v11 = latticeHash(ix + 1, iz + 1, seedInt);

  const i0 = v00 + (v10 - v00) * fx;
  const i1 = v01 + (v11 - v01) * fx;
  return i0 + (i1 - i0) * fz;
}

// Evaluate normalized [0, 1] deterministic 2D fractional Brownian motion value noise.
export function fbm2D(
  x,
  z,
  rngOrSeed = 1337,
  { octaves = 3, frequency = 0.12, lacunarity = 2.0, gain = 0.5 } = {},
) {
  const seedInt = (rngOrSeed && typeof rngOrSeed === 'object' && typeof rngOrSeed.seed === 'number')
    ? rngOrSeed.seed
    : hashSeed(rngOrSeed);

  let sum = 0;
  let amp = 1;
  let normSum = 0;
  let freq = frequency;
  for (let o = 0; o < octaves; o++) {
    sum += valueNoise2D(x * freq, z * freq, (seedInt + o * 1013904223) | 0) * amp;
    normSum += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  if (normSum <= 0) return 0;
  const v = sum / normSum;
  return v < 0 ? 0 : (v > 1 ? 1 : v);
}

// Convert axial (q, r) back to offset column index for an odd-r/even-r rectangular grid.
function axialToCol(q, r) {
  return q + Math.floor(r / 2);
}

// Check if a tile can be walked on (exists, land elevation >= 1, and not rock/water/lava).
function isTileWalkable(tile) {
  if (!tile) return false;
  if (tile.elevation <= 0) return false;
  return tile.terrain !== 'water' && tile.terrain !== 'lava' && tile.terrain !== 'rock';
}

// Check if stepping between two adjacent tiles satisfies walkability and |dElev| <= 1.
function canTileStep(a, b) {
  if (!isTileWalkable(a) || !isTileWalkable(b)) return false;
  return Math.abs(a.elevation - b.elevation) <= 1;
}

// Run |dElev| <= 1 walkable BFS from [startQ, startR] and return Set of reachable packed hexKeys.
function computeReachableSet(tileMap, startQ, startR) {
  const visited = new Set();
  const startKey = hexKey(startQ, startR);
  const startTile = tileMap.get(startKey);
  if (!isTileWalkable(startTile)) return visited;

  visited.add(startKey);
  const queue = [startKey];
  let head = 0;
  while (head < queue.length) {
    const ck = queue[head++];
    const cTile = tileMap.get(ck);
    const [cq, cr] = unhexKey(ck);
    for (let i = 0; i < 6; i++) {
      const nq = cq + HEX_DIRS[i][0];
      const nr = cr + HEX_DIRS[i][1];
      const nk = hexKey(nq, nr);
      if (visited.has(nk)) continue;
      const nTile = tileMap.get(nk);
      if (!canTileStep(cTile, nTile)) continue;
      visited.add(nk);
      queue.push(nk);
    }
  }
  return visited;
}

// Find the closest already-reachable cell to (targetQ, targetR) by axial hexDistance.
function findClosestReachable(reachable, targetQ, targetR) {
  let best = null;
  let bestDist = Infinity;
  for (const key of reachable) {
    const [q, r] = unhexKey(key);
    const d = hexDistance(q, r, targetQ, targetR);
    if (d < bestDist) {
      bestDist = d;
      best = [q, r];
    }
  }
  return best;
}

// Carve a walkable |dElev| <= 1 ramp corridor along hexLine from (fromQ, fromR) to (targetQ, targetR).
function carveRampLine(tileMap, fromQ, fromR, targetQ, targetR, protectedPads, landTerrain) {
  const line = hexLine(fromQ, fromR, targetQ, targetR);
  if (line.length === 0) return;

  const startTile = tileMap.get(hexKey(fromQ, fromR));
  const endTile = tileMap.get(hexKey(targetQ, targetR));
  const startElev = Math.max(1, startTile ? startTile.elevation : 1);
  const endElev = Math.max(1, endTile ? endTile.elevation : 1);

  let prevElev = startElev;
  for (let i = 0; i < line.length; i++) {
    const [q, r] = line[i];
    const k = hexKey(q, r);
    const tile = tileMap.get(k);
    if (!tile) continue;

    if (!protectedPads.has(k) && !isTileWalkable(tile)) {
      tile.terrain = landTerrain;
    }
    if (i === 0) {
      tile.elevation = startElev;
      prevElev = startElev;
      continue;
    }

    const t = i / Math.max(1, line.length - 1);
    const targetLerp = Math.round(startElev + (endElev - startElev) * t);
    let nextElev = Math.max(1, Math.min(4, targetLerp));
    if (Math.abs(nextElev - prevElev) > 1) {
      nextElev = prevElev + (nextElev > prevElev ? 1 : -1);
    }
    // Ensure final tile connects smoothly to target tile elevation.
    if (i === line.length - 1 && Math.abs(endElev - prevElev) <= 1) {
      nextElev = endElev;
    }
    tile.elevation = Math.max(1, Math.min(4, nextElev));
    if (tile.terrain === 'water' || tile.terrain === 'lava' || tile.terrain === 'rock') {
      tile.terrain = landTerrain;
    }
    prevElev = tile.elevation;
  }

  // If the endpoint still differs from endElev by > 1 (steep short span), force endpoint to prevElev.
  if (endTile && Math.abs(endTile.elevation - prevElev) > 1) {
    endTile.elevation = prevElev;
  }
}

// Enforce strict 1-hex walkable clearance around every resource anchor.
// Monotonically lowers the higher tile on any |dElev| > 1 conflict so shared neighbors converge cleanly.
function enforceResourceClearance(tileMap, resourceAnchors, landTerrain) {
  for (let iter = 0; iter < 8; iter++) {
    let changed = false;
    for (const [rq, rr] of resourceAnchors) {
      const cTile = tileMap.get(hexKey(rq, rr));
      if (!cTile) continue;
      if (cTile.terrain !== landTerrain || cTile.elevation < 1) {
        cTile.terrain = landTerrain;
        cTile.elevation = Math.max(1, cTile.elevation);
        changed = true;
      }
      for (let i = 0; i < 6; i++) {
        const nTile = tileMap.get(hexKey(rq + HEX_DIRS[i][0], rr + HEX_DIRS[i][1]));
        if (!nTile) continue;
        if (!isTileWalkable(nTile)) {
          nTile.terrain = landTerrain;
          nTile.elevation = Math.max(1, Math.min(cTile.elevation, nTile.elevation > 0 ? nTile.elevation : cTile.elevation));
          changed = true;
        }
        if (nTile.elevation > cTile.elevation + 1) {
          nTile.elevation = cTile.elevation + 1;
          changed = true;
        } else if (cTile.elevation > nTile.elevation + 1) {
          cTile.elevation = Math.max(1, nTile.elevation + 1);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
}

// Verify that every anchor cell in coords is present in tileMap and has all 6 neighbors in bounds.
function hasAllNeighborsInBounds(tileMap, q, r) {
  for (let i = 0; i < 6; i++) {
    if (!tileMap.has(hexKey(q + HEX_DIRS[i][0], r + HEX_DIRS[i][1]))) return false;
  }
  return true;
}

// Check whether (q, r) is strictly non-adjacent (distance >= minDist) to every cell in list.
function isClearOfList(q, r, list, minDist) {
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const iq = Array.isArray(item) ? item[0] : item.q;
    const ir = Array.isArray(item) ? item[1] : item.r;
    if (hexDistance(q, r, iq, ir) < minDist) return false;
  }
  return true;
}

// Generate a deterministic, game-agnostic procedural hex map with 0..4 elevations,
// 1..3 perimeter portals, guaranteed |dElev| <= 1 connectivity, and 1-hex resource clearance.
export function generateProceduralMap(options = {}) {
  const seed = options.seed ?? 1337;
  const rng = createRng(seed);
  const sizeKey = typeof options.size === 'string' && SIZE_PRESETS[options.size]
    ? options.size
    : 'medium';
  const preset = SIZE_PRESETS[sizeKey];
  const width = Number.isInteger(options.width) && options.width >= 10 ? options.width : preset.width;
  const height = Number.isInteger(options.height) && options.height >= 8 ? options.height : preset.height;

  const landTerrain = options.landTerrain ?? 'ground';
  const waterTerrain = options.waterTerrain ?? 'water';
  const spireTerrain = options.spireTerrain ?? 'stone';
  const padTerrain = options.padTerrain ?? 'pad';
  const rockChance = options.rockChance ?? 0.04;

  const startResourceCount = Math.max(0, options.startResourceCount ?? 3);
  const resourceAnchorCount = Math.max(0, options.resourceAnchorCount ?? 5);
  const neutralAnchorCount = Math.max(0, options.neutralAnchorCount ?? 2);
  const poiAnchorCount = Math.max(0, options.poiAnchorCount ?? 2);

  let portalCount;
  if (Number.isInteger(options.exitCount)) {
    portalCount = Math.max(1, Math.min(3, options.exitCount));
  } else if (Number.isInteger(options.portalCount)) {
    portalCount = Math.max(1, Math.min(3, options.portalCount));
  } else if (sizeKey === 'small') {
    portalCount = rng.int(1, 2);
  } else if (sizeKey === 'large') {
    portalCount = rng.int(2, 3);
  } else {
    portalCount = rng.int(1, 3);
  }

  // Build offset-rectangular axial hex grid with smooth base noise + crisp mesa escarpments (0..4).
  const tileMap = new Map();
  const rawElev = new Map();
  const noiseSeedA = rng.int(1, 1000000000);
  const noiseSeedB = rng.int(1, 1000000000);
  const noiseSeedC = rng.int(1, 1000000000);
  const ridgeFreq = rng.range(0.08, 0.14);
  const mesaThreshold = rng.range(0.57, 0.63);

  for (let r = 0; r < height; r++) {
    const qOff = -Math.floor(r / 2);
    for (let col = 0; col < width; col++) {
      const q = col + qOff;
      const nx = col / Math.max(1, width - 1);
      const nz = r / Math.max(1, height - 1);

      const nBase = fbm2D(col, r, noiseSeedA, { octaves: 3, frequency: 0.13, lacunarity: 2.0, gain: 0.5 });
      const nMacro = fbm2D(col + 17.3, r - 9.1, noiseSeedB, { octaves: 2, frequency: ridgeFreq, lacunarity: 2.0, gain: 0.5 });
      // Subtle basin/ridge bias for rolling water (0), plains (1), and gentle hills (2).
      const eastRidge = (nx - 0.35) * 0.18;
      const edgeRim = Math.abs(nz - 0.5) * 0.10;
      const h = nBase * 0.68 + nMacro * 0.32 + eastRidge - 0.08 + edgeRim;

      let elev;
      if (h < 0.28) elev = 0;
      else if (h < 0.58) elev = 1;
      else if (h < 0.78) elev = 2;
      else elev = 3;

      // Crisp mesa / escarpment uplift: coherent blobs step sharply by +2 to create genuine d2+ cliffs.
      if (elev >= 1 && col >= 5) {
        const nMesa = fbm2D(col * 0.9 + 41.7, r * 0.9 - 23.4, noiseSeedC, {
          octaves: 2,
          frequency: 0.15,
          lacunarity: 2.0,
          gain: 0.45,
        });
        if (nMesa >= mesaThreshold) {
          elev = Math.min(4, elev + 2);
        }
      }

      rawElev.set(hexKey(q, r), elev);
      tileMap.set(hexKey(q, r), { q, r, terrain: landTerrain, elevation: elev });
    }
  }

  // Light single-pass filter removes isolated 1-tile noise spires while preserving coherent d2+ mesa cliffs.
  for (const [k, tile] of tileMap.entries()) {
    const [q, r] = unhexKey(k);
    const selfE = rawElev.get(k);
    let sameOrClose = 0;
    let total = 0;
    let sum = 0;
    const freq = [0, 0, 0, 0, 0];
    for (let i = 0; i < 6; i++) {
      const ne = rawElev.get(hexKey(q + HEX_DIRS[i][0], r + HEX_DIRS[i][1]));
      if (ne === undefined) continue;
      total++;
      sum += ne;
      freq[ne]++;
      if (Math.abs(ne - selfE) <= 1) sameOrClose++;
    }
    if (total >= 3 && sameOrClose === 0) {
      let bestE = Math.round(sum / total);
      let bestC = -1;
      for (let e = 0; e <= 4; e++) {
        if (freq[e] > bestC) { bestC = freq[e]; bestE = e; }
      }
      tile.elevation = bestE;
    }
  }

  // Count sheer land-to-land cliff edges (|dElev| >= 2) to ensure tactical cliffs exist even on small seeds.
  const countLandCliffs = () => {
    let cliffs = 0;
    for (const tile of tileMap.values()) {
      if (tile.elevation <= 0) continue;
      for (let i = 0; i < 6; i++) {
        const nt = tileMap.get(hexKey(tile.q + HEX_DIRS[i][0], tile.r + HEX_DIRS[i][1]));
        if (nt && nt.elevation >= 1 && tile.elevation - nt.elevation >= 2) cliffs++;
      }
    }
    return cliffs;
  };

  // Guarantee varied elevations (water 0, raised plateau >= 3, and coherent sheer d2+ mesa cliffs).
  let minElevSeen = 4;
  let maxElevSeen = 0;
  for (const tile of tileMap.values()) {
    if (tile.elevation < minElevSeen) minElevSeen = tile.elevation;
    if (tile.elevation > maxElevSeen) maxElevSeen = tile.elevation;
  }
  if (minElevSeen > 0) {
    const pondCol = Math.floor(width * 0.45);
    const pondR = rng.next() < 0.5 ? Math.max(1, Math.floor(height * 0.22)) : Math.min(height - 2, Math.floor(height * 0.78));
    const pq = pondCol - Math.floor(pondR / 2);
    const pTile = tileMap.get(hexKey(pq, pondR));
    if (pTile) pTile.elevation = 0;
  }
  if (maxElevSeen < 3 || countLandCliffs() < 6) {
    // Raise a coherent 7-hex mesa plateau in the central/eastern interior with 1 walkable d1 entry ramp.
    const mesaCol = Math.min(width - 4, Math.max(7, Math.floor(width * rng.range(0.48, 0.70))));
    const mesaR = Math.max(2, Math.min(height - 3, Math.floor(height * rng.range(0.28, 0.72))));
    const mq = mesaCol - Math.floor(mesaR / 2);
    for (let dq = -1; dq <= 1; dq++) {
      for (let dr = -1; dr <= 1; dr++) {
        if (Math.abs(dq + dr) > 1) continue;
        const mt = tileMap.get(hexKey(mq + dq, mesaR + dr));
        if (mt) mt.elevation = dq === 0 && dr === 0 ? 4 : 3;
      }
    }
    // Carve a single d1 ramp on the west skirt so units can climb up while other faces stay sheer cliffs.
    const rampTile = tileMap.get(hexKey(mq - 2, mesaR));
    if (rampTile && rampTile.elevation < 2) rampTile.elevation = 2;
  }

  // Add one subtle d1 entry ramp to any isolated high-ground mesa component (elev >= 3) surrounded by d2+ cliffs
  // so players can contest mesas tactically while keeping the rest of each rim an impassable cliff wall.
  {
    const mesaSeen = new Set();
    for (const [k, tile] of tileMap.entries()) {
      if (tile.elevation < 3 || mesaSeen.has(k)) continue;
      const comp = [k];
      mesaSeen.add(k);
      let head = 0;
      let hasRamp = false;
      const cliffSkirts = [];
      while (head < comp.length) {
        const ck = comp[head++];
        const ct = tileMap.get(ck);
        const [cq, cr] = unhexKey(ck);
        for (let i = 0; i < 6; i++) {
          const nq = cq + HEX_DIRS[i][0];
          const nr = cr + HEX_DIRS[i][1];
          const nk = hexKey(nq, nr);
          const nt = tileMap.get(nk);
          if (!nt) continue;
          if (nt.elevation >= 3) {
            if (!mesaSeen.has(nk)) {
              mesaSeen.add(nk);
              comp.push(nk);
            }
          } else if (nt.elevation >= 1) {
            if (ct.elevation - nt.elevation <= 1) {
              hasRamp = true;
            } else {
              cliffSkirts.push({ high: ct, low: nt });
            }
          }
        }
      }
      // Only open a single d1 access step on larger mesas (>= 4 hexes) that have no existing ramp.
      if (!hasRamp && comp.length >= 4 && cliffSkirts.length > 0) {
        const pick = cliffSkirts[rng.int(0, cliffSkirts.length - 1)];
        pick.low.elevation = Math.max(1, pick.high.elevation - 1);
      }
    }
  }

  // Assign water vs land terrain from elevation.
  for (const tile of tileMap.values()) {
    tile.terrain = tile.elevation === 0 ? waterTerrain : landTerrain;
  }

  // Place Start / Evac pad on left side with flat elevation-1 radius-2 clearing.
  const startCol = Math.min(3, Math.max(2, width - 3));
  const startR = Math.floor(height / 2);
  const startQ = startCol - Math.floor(startR / 2);
  const protectedPads = new Set([hexKey(startQ, startR)]);

  for (let dq = -2; dq <= 2; dq++) {
    for (let dr = Math.max(-2, -dq - 2); dr <= Math.min(2, -dq + 2); dr++) {
      const t = tileMap.get(hexKey(startQ + dq, startR + dr));
      if (!t) continue;
      t.terrain = (dq === 0 && dr === 0) ? padTerrain : landTerrain;
      t.elevation = 1;
    }
  }

  // Collect candidate perimeter cells for portal anchors along top, right, and bottom edges.
  const portalCandidates = [];
  for (const tile of tileMap.values()) {
    const col = axialToCol(tile.q, tile.r);
    const onTop = tile.r === 1 && col >= Math.floor(width * 0.35);
    const onBottom = tile.r === height - 2 && col >= Math.floor(width * 0.35);
    const onRight = col === width - 2 && tile.r >= 1 && tile.r <= height - 2;
    if (!onTop && !onBottom && !onRight) continue;
    if (hexDistance(tile.q, tile.r, startQ, startR) < 6) continue;
    portalCandidates.push([tile.q, tile.r]);
  }
  rng.shuffle(portalCandidates);

  const portalAnchors = [];
  const minPortalSpacing = Math.max(5, Math.floor((width + height) * 0.22));
  for (const [pq, pr] of portalCandidates) {
    if (portalAnchors.length >= portalCount) break;
    if (!isClearOfList(pq, pr, portalAnchors, minPortalSpacing)) continue;
    const t = tileMap.get(hexKey(pq, pr));
    if (!t) continue;
    t.terrain = padTerrain;
    t.elevation = Math.max(1, t.elevation);
    protectedPads.add(hexKey(pq, pr));
    portalAnchors.push({ id: `portal-${portalAnchors.length + 1}`, q: pq, r: pr });
  }
  // Relax spacing if the map is tight so portalCount is always honored.
  if (portalAnchors.length < portalCount) {
    for (const [pq, pr] of portalCandidates) {
      if (portalAnchors.length >= portalCount) break;
      if (!isClearOfList(pq, pr, portalAnchors, 3)) continue;
      const t = tileMap.get(hexKey(pq, pr));
      if (!t) continue;
      t.terrain = padTerrain;
      t.elevation = Math.max(1, t.elevation);
      protectedPads.add(hexKey(pq, pr));
      portalAnchors.push({ id: `portal-${portalAnchors.length + 1}`, q: pq, r: pr });
    }
  }

  // Place start resource anchors near Start (distance 2..5) with strict non-adjacency and full neighbor bounds.
  const startResCandidates = [];
  for (const tile of tileMap.values()) {
    const d = hexDistance(tile.q, tile.r, startQ, startR);
    if (d < 2 || d > 5) continue;
    if (!hasAllNeighborsInBounds(tileMap, tile.q, tile.r)) continue;
    startResCandidates.push([tile.q, tile.r]);
  }
  rng.shuffle(startResCandidates);

  const startResourceAnchors = [];
  const allResourceAnchors = [];
  const occupiedAnchors = [[startQ, startR], ...portalAnchors.map((p) => [p.q, p.r])];

  for (const [rq, rr] of startResCandidates) {
    if (startResourceAnchors.length >= startResourceCount) break;
    if (!isClearOfList(rq, rr, occupiedAnchors, 2)) continue;
    if (!isClearOfList(rq, rr, allResourceAnchors, 2)) continue;
    const t = tileMap.get(hexKey(rq, rr));
    if (!t) continue;
    t.terrain = landTerrain;
    t.elevation = Math.max(1, t.elevation);
    startResourceAnchors.push([rq, rr]);
    allResourceAnchors.push([rq, rr]);
  }

  // Place map-wide resource anchors strictly inside interior with non-adjacency to all resources/start/portals.
  const midResCandidates = [];
  for (const tile of tileMap.values()) {
    if (!hasAllNeighborsInBounds(tileMap, tile.q, tile.r)) continue;
    if (hexDistance(tile.q, tile.r, startQ, startR) < 5) continue;
    midResCandidates.push([tile.q, tile.r]);
  }
  rng.shuffle(midResCandidates);

  const resourceAnchors = [];
  for (const [rq, rr] of midResCandidates) {
    if (resourceAnchors.length >= resourceAnchorCount) break;
    if (!isClearOfList(rq, rr, occupiedAnchors, 2)) continue;
    if (!isClearOfList(rq, rr, allResourceAnchors, 3)) continue;
    const t = tileMap.get(hexKey(rq, rr));
    if (!t) continue;
    t.terrain = landTerrain;
    t.elevation = Math.max(1, t.elevation);
    resourceAnchors.push([rq, rr]);
    allResourceAnchors.push([rq, rr]);
  }
  // If spacing 3 left slots unfilled on small maps, allow spacing 2 (strictly non-adjacent).
  if (resourceAnchors.length < resourceAnchorCount) {
    for (const [rq, rr] of midResCandidates) {
      if (resourceAnchors.length >= resourceAnchorCount) break;
      if (!isClearOfList(rq, rr, occupiedAnchors, 2)) continue;
      if (!isClearOfList(rq, rr, allResourceAnchors, 2)) continue;
      const t = tileMap.get(hexKey(rq, rr));
      if (!t) continue;
      t.terrain = landTerrain;
      t.elevation = Math.max(1, t.elevation);
      resourceAnchors.push([rq, rr]);
      allResourceAnchors.push([rq, rr]);
    }
  }

  // Place neutral anchors in center-left zone.
  const neutralCandidates = [];
  for (const tile of tileMap.values()) {
    const col = axialToCol(tile.q, tile.r);
    if (col < Math.floor(width * 0.25) || col > Math.floor(width * 0.62)) continue;
    if (tile.r < 1 || tile.r > height - 2) continue;
    if (!isClearOfList(tile.q, tile.r, occupiedAnchors, 3)) continue;
    if (!isClearOfList(tile.q, tile.r, allResourceAnchors, 2)) continue;
    neutralCandidates.push([tile.q, tile.r]);
  }
  rng.shuffle(neutralCandidates);

  const neutralAnchors = [];
  for (const [nq, nr] of neutralCandidates) {
    if (neutralAnchors.length >= neutralAnchorCount) break;
    if (!isClearOfList(nq, nr, neutralAnchors, 4)) continue;
    const t = tileMap.get(hexKey(nq, nr));
    if (!t) continue;
    t.terrain = landTerrain;
    t.elevation = Math.max(1, t.elevation);
    neutralAnchors.push([nq, nr]);
  }

  // Place POI anchors in the far-right region.
  const poiCandidates = [];
  for (const tile of tileMap.values()) {
    const col = axialToCol(tile.q, tile.r);
    if (col < Math.floor(width * 0.64) || col > width - 3) continue;
    if (tile.r < 2 || tile.r > height - 3) continue;
    if (!isClearOfList(tile.q, tile.r, occupiedAnchors, 3)) continue;
    if (!isClearOfList(tile.q, tile.r, allResourceAnchors, 2)) continue;
    poiCandidates.push([tile.q, tile.r]);
  }
  rng.shuffle(poiCandidates);

  const poiAnchors = [];
  for (const [pq, pr] of poiCandidates) {
    if (poiAnchors.length >= poiAnchorCount) break;
    if (!isClearOfList(pq, pr, poiAnchors, 4)) continue;
    const t = tileMap.get(hexKey(pq, pr));
    if (!t) continue;
    t.terrain = landTerrain;
    t.elevation = Math.max(1, t.elevation);
    poiAnchors.push([pq, pr]);
  }
  if (poiAnchors.length < poiAnchorCount) {
    for (const [pq, pr] of poiCandidates) {
      if (poiAnchors.length >= poiAnchorCount) break;
      if (!isClearOfList(pq, pr, poiAnchors, 2)) continue;
      const t = tileMap.get(hexKey(pq, pr));
      if (!t) continue;
      t.terrain = landTerrain;
      t.elevation = Math.max(1, t.elevation);
      poiAnchors.push([pq, pr]);
    }
  }

  // Build exclusion set for decorative rocks (never block start clearing, portals, or resource rings).
  const noRock = new Set(protectedPads);
  for (let dq = -2; dq <= 2; dq++) {
    for (let dr = Math.max(-2, -dq - 2); dr <= Math.min(2, -dq + 2); dr++) {
      noRock.add(hexKey(startQ + dq, startR + dr));
    }
  }
  for (const [rq, rr] of allResourceAnchors) {
    noRock.add(hexKey(rq, rr));
    for (let i = 0; i < 6; i++) noRock.add(hexKey(rq + HEX_DIRS[i][0], rr + HEX_DIRS[i][1]));
  }
  for (const [aq, ar] of [...neutralAnchors, ...poiAnchors]) {
    noRock.add(hexKey(aq, ar));
    for (let i = 0; i < 6; i++) noRock.add(hexKey(aq + HEX_DIRS[i][0], ar + HEX_DIRS[i][1]));
  }

  if (rockChance > 0) {
    // Place sparse mountain spire clusters (elev 4 peak + 1..2 elev 3 shoulders) outside protected clearings.
    const rockCandidates = [];
    for (const [k, tile] of tileMap.entries()) {
      if (tile.elevation <= 0 || noRock.has(k)) continue;
      rockCandidates.push([tile.q, tile.r]);
    }
    rng.shuffle(rockCandidates);
    const targetClusters = Math.max(2, Math.round(tileMap.size * rockChance * 0.25));
    const rockPeaks = [];
    for (const [pq, pr] of rockCandidates) {
      if (rockPeaks.length >= targetClusters) break;
      if (!isClearOfList(pq, pr, rockPeaks, 4)) continue;
      const peakTile = tileMap.get(hexKey(pq, pr));
      if (!peakTile) continue;
      peakTile.terrain = spireTerrain;
      peakTile.elevation = 4;
      rockPeaks.push([pq, pr]);

      // Attach 1..2 adjacent max-1 (elev 3) stone shoulders so the peak reads as a coherent spire formation.
      const dirs = rng.shuffle([0, 1, 2, 3, 4, 5]);
      const shoulderGoal = rng.int(1, 2);
      let added = 0;
      for (let di = 0; di < dirs.length && added < shoulderGoal; di++) {
        const nq = pq + HEX_DIRS[dirs[di]][0];
        const nr = pr + HEX_DIRS[dirs[di]][1];
        const nk = hexKey(nq, nr);
        if (noRock.has(nk)) continue;
        const nTile = tileMap.get(nk);
        if (!nTile || nTile.elevation <= 0) continue;
        nTile.terrain = spireTerrain;
        nTile.elevation = 3;
        added++;
      }
    }
  }

  // Guarantee walkable |dElev| <= 1 connectivity to every anchor AND 1-hex clearance around every resource.
  const requiredAnchors = [
    ...startResourceAnchors,
    ...resourceAnchors,
    ...portalAnchors.map((p) => [p.q, p.r]),
    ...poiAnchors,
    ...neutralAnchors,
  ];

  let reachable = new Set();
  let allAnchorsReachable = false;
  for (let pass = 0; pass < 4; pass++) {
    enforceResourceClearance(tileMap, allResourceAnchors, landTerrain);
    reachable = computeReachableSet(tileMap, startQ, startR);
    let carvedAny = false;

    for (const [aq, ar] of requiredAnchors) {
      if (reachable.has(hexKey(aq, ar))) continue;
      const from = findClosestReachable(reachable, aq, ar);
      if (!from) continue;
      carveRampLine(tileMap, from[0], from[1], aq, ar, protectedPads, landTerrain);
      carvedAny = true;
      reachable = computeReachableSet(tileMap, startQ, startR);
    }

    enforceResourceClearance(tileMap, allResourceAnchors, landTerrain);
    reachable = computeReachableSet(tileMap, startQ, startR);
    allAnchorsReachable = requiredAnchors.every(([aq, ar]) => reachable.has(hexKey(aq, ar)));
    if (allAnchorsReachable && !carvedAny) break;
    if (allAnchorsReachable) break;
  }

  // Final terrain-elevation invariant sync.
  const elevationCounts = [0, 0, 0, 0, 0];
  const tiles = [];
  for (const tile of tileMap.values()) {
    tile.elevation = Math.max(0, Math.min(4, Math.round(tile.elevation)));
    if (tile.elevation === 0) {
      tile.terrain = waterTerrain;
    } else if (tile.terrain === waterTerrain || tile.terrain === 'lava') {
      tile.terrain = landTerrain;
    }
    elevationCounts[tile.elevation]++;
    tiles.push({ q: tile.q, r: tile.r, terrain: tile.terrain, elevation: tile.elevation });
  }

  const zones = [
    { id: 'evac', kind: 'extract', cells: [[startQ, startR]] },
    ...portalAnchors.map((p) => ({ id: p.id, kind: 'portal', cells: [[p.q, p.r]] })),
  ];

  const rawMap = {
    id: options.id ?? `procgen-${sizeKey}-${hashSeed(seed).toString(16)}`,
    scene: options.scene ?? 'procgen',
    title: options.title ?? `Procedural (${sizeKey}, ${seed})`,
    status: 'generated',
    description: options.description ?? '',
    biome: options.biome ?? 'grassy',
    tiles,
    overrides: [],
    zones,
    entities: [],
  };

  const validated = validateMap(rawMap);
  const map = validated.ok ? validated.map : rawMap;

  return {
    map,
    meta: {
      seed,
      width,
      height,
      size: sizeKey,
      startCell: [startQ, startR],
      startResourceAnchors,
      resourceAnchors,
      neutralAnchors,
      poiAnchors,
      portalAnchors,
      elevationCounts,
      reachableCount: reachable.size,
      allAnchorsReachable,
    },
  };
}
