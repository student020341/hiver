// Proto faction procedural map presets and expedition branching rules.
// Composes pure core/procgen.js with game-specific archetypes, resources, and depth pacing.

import { HEX_DIRS, hexKey } from '../../core/hex.js';
import { validateMap } from '../../core/map.js';
import { createRng, generateProceduralMap } from '../../core/procgen.js';

export const PROCGEN_SIZES = Object.freeze(['small', 'medium', 'large']);
export const PROCGEN_DIFFICULTIES = Object.freeze(['peaceful', 'skirmish', 'hard', 'stronghold']);

export const GRASSY_PLAINS_BIOME = Object.freeze({
  id: 'grassy',
  label: 'Grassy Plains',
  landTerrain: 'ground',
  waterTerrain: 'water',
  rockTerrain: 'rock',
  padTerrain: 'pad',
  rockChance: 0.04,
});

// Pick up to maxCount walkable neighbor cells around (cq, cr) reachable within |dElev| <= 1.
function pickWalkableRing(tileMap, cq, cr, maxCount, excludeKeys = new Set()) {
  const center = tileMap.get(hexKey(cq, cr));
  const cElev = center ? (center.elevation ?? 1) : 1;
  const out = [];
  for (let i = 0; i < 6 && out.length < maxCount; i++) {
    const nq = cq + HEX_DIRS[i][0];
    const nr = cr + HEX_DIRS[i][1];
    const nk = hexKey(nq, nr);
    if (excludeKeys.has(nk)) continue;
    const tile = tileMap.get(nk);
    if (!tile) continue;
    const nElev = tile.elevation ?? 1;
    if (nElev <= 0 || tile.terrain === 'water' || tile.terrain === 'lava' || tile.terrain === 'rock') continue;
    if (Math.abs(nElev - cElev) > 1) continue;
    out.push([nq, nr]);
  }
  return out;
}

// Build a Grassy Plains procedural proto map populated with player start, crystals, deer, and enemies.
export function buildProtoProceduralMap({
  seed = 1337,
  size = 'medium',
  difficulty = 'skirmish',
  exitCount = null,
} = {}) {
  const safeSize = PROCGEN_SIZES.includes(size) ? size : 'medium';
  const safeDiff = PROCGEN_DIFFICULTIES.includes(difficulty) ? difficulty : 'skirmish';
  const rng = createRng(`${seed}:${safeSize}:${safeDiff}:proto`);

  const { map: baseMap, meta } = generateProceduralMap({
    seed,
    size: safeSize,
    exitCount,
    scene: 'proto-procgen',
    title: `Grassy Plains (${safeSize}, ${safeDiff})`,
    biome: GRASSY_PLAINS_BIOME.id,
    landTerrain: GRASSY_PLAINS_BIOME.landTerrain,
    waterTerrain: GRASSY_PLAINS_BIOME.waterTerrain,
    rockTerrain: GRASSY_PLAINS_BIOME.rockTerrain,
    padTerrain: GRASSY_PLAINS_BIOME.padTerrain,
    rockChance: GRASSY_PLAINS_BIOME.rockChance,
    startResourceCount: 3,
    resourceAnchorCount: 5,
    neutralAnchorCount: 2,
    poiAnchorCount: 2,
  });

  const tileMap = new Map();
  for (const t of baseMap.tiles) tileMap.set(hexKey(t.q, t.r), t);

  const entities = [];
  const reserved = new Set();
  const [sq, sr] = meta.startCell;
  reserved.add(hexKey(sq, sr));
  for (const p of meta.portalAnchors) reserved.add(hexKey(p.q, p.r));
  for (const [rq, rr] of meta.startResourceAnchors) reserved.add(hexKey(rq, rr));
  for (const [rq, rr] of meta.resourceAnchors) reserved.add(hexKey(rq, rr));

  // Player Base on an adjacent walkable hex so the Evac pad remains clear.
  const startRing = pickWalkableRing(tileMap, sq, sr, 6, reserved);
  const [baseQ, baseR] = startRing[0] || [sq, sr];
  entities.push({ kind: 'base', q: baseQ, r: baseR, team: 1 });
  reserved.add(hexKey(baseQ, baseR));

  // Player starting squad: 3 Scouts and 3 Combatants placed in the flat Start clearing.
  const squadSlots = [];
  for (const [q, r] of startRing.slice(1)) squadSlots.push([q, r]);
  for (const [q, r] of pickWalkableRing(tileMap, baseQ, baseR, 6, reserved)) {
    if (!squadSlots.some(([eq, er]) => eq === q && er === r)) squadSlots.push([q, r]);
  }
  while (squadSlots.length < 6) squadSlots.push([sq, sr]);

  for (let i = 0; i < 3; i++) {
    const [uq, ur] = squadSlots[i];
    entities.push({ kind: 'scout', q: uq, r: ur, team: 1 });
  }
  for (let i = 0; i < 3; i++) {
    const [uq, ur] = squadSlots[3 + i];
    entities.push({ kind: 'combatant', q: uq, r: ur, team: 1 });
  }

  // High-yield starting crystals and regular map-wide crystals.
  for (const [rq, rr] of meta.startResourceAnchors) {
    entities.push({ kind: 'crystal', q: rq, r: rr, team: 0, resource: 'crystal', amount: 600 });
  }
  for (const [rq, rr] of meta.resourceAnchors) {
    entities.push({ kind: 'crystal', q: rq, r: rr, team: 0, resource: 'crystal', amount: 250 });
  }

  // Neutral Deer herds (2-3 per anchor) around center-left neutral anchors.
  for (const [nq, nr] of meta.neutralAnchors) {
    const deerCount = rng.int(2, 3);
    const deerSlots = [[nq, nr], ...pickWalkableRing(tileMap, nq, nr, 5, reserved)];
    for (let i = 0; i < deerCount; i++) {
      const [dq, dr] = deerSlots[i % deerSlots.length];
      entities.push({ kind: 'deer', q: dq, r: dr, team: 0 });
    }
  }

  // Difficulty-scaled Red encampments at POI anchors (peaceful spawns zero enemy entities).
  if (safeDiff !== 'peaceful') {
    for (const [pq, pr] of meta.poiAnchors) {
      const poiRing = pickWalkableRing(tileMap, pq, pr, 6, reserved);
      const pickSlot = (idx) => poiRing[idx] || [pq, pr];

      entities.push({ kind: 'base', q: pq, r: pr, team: 2 });

      if (safeDiff === 'skirmish') {
        const [cq, cr] = pickSlot(0);
        entities.push({ kind: 'supply_cache', q: cq, r: cr, team: 2, resource: 'crystal', amount: 160 });
        for (let i = 0; i < 2; i++) {
          const [uq, ur] = pickSlot(1 + i);
          entities.push({ kind: 'combatant', q: uq, r: ur, team: 2 });
        }
        const [sq2, sr2] = pickSlot(3);
        entities.push({ kind: 'scout', q: sq2, r: sr2, team: 2 });
      } else if (safeDiff === 'hard') {
        const [cq, cr] = pickSlot(0);
        entities.push({ kind: 'supply_cache', q: cq, r: cr, team: 2, resource: 'crystal', amount: 160 });
        for (let i = 0; i < 4; i++) {
          const [uq, ur] = pickSlot((1 + i) % Math.max(1, poiRing.length));
          entities.push({ kind: 'combatant', q: uq, r: ur, team: 2 });
        }
        for (let i = 0; i < 2; i++) {
          const [sq2, sr2] = pickSlot((5 + i) % Math.max(1, poiRing.length));
          entities.push({ kind: 'scout', q: sq2, r: sr2, team: 2 });
        }
      } else if (safeDiff === 'stronghold') {
        const [c1q, c1r] = pickSlot(0);
        const [c2q, c2r] = pickSlot(1);
        entities.push({ kind: 'supply_cache', q: c1q, r: c1r, team: 2, resource: 'crystal', amount: 160 });
        entities.push({ kind: 'supply_cache', q: c2q, r: c2r, team: 2, resource: 'crystal', amount: 160 });
        for (let i = 0; i < 4; i++) {
          const [uq, ur] = pickSlot((2 + i) % Math.max(1, poiRing.length));
          entities.push({ kind: 'combatant', q: uq, r: ur, team: 2 });
        }
        for (let i = 0; i < 2; i++) {
          const [sq2, sr2] = pickSlot((i * 2) % Math.max(1, poiRing.length));
          entities.push({ kind: 'scout', q: sq2, r: sr2, team: 2 });
        }
      }
    }
  }

  const rawMap = { ...baseMap, entities };
  const validated = validateMap(rawMap);

  return {
    map: validated.ok ? validated.map : rawMap,
    meta,
    difficulty: safeDiff,
    size: safeSize,
    biome: GRASSY_PLAINS_BIOME.id,
  };
}

// Weighted exit-count roll shaped by overall expedition size.
function rollExitCount(rng, expeditionSize) {
  const r = rng.next();
  if (expeditionSize === 'small') {
    return r < 0.5 ? 1 : 2;
  }
  if (expeditionSize === 'large') {
    return r < 0.35 ? 2 : 3;
  }
  if (r < 0.25) return 1;
  if (r < 0.75) return 2;
  return 3;
}

// Roll deterministic next-depth expedition branch options with Gen 1-2 anti-bad-RNG protection.
export function rollExpeditionBranches({
  seed = 1337,
  depth = 1,
  expeditionSize = 'medium',
  prevExitCount = null,
  earlyEasyCount = 0,
  earlyMediumCount = 0,
} = {}) {
  const safeSize = PROCGEN_SIZES.includes(expeditionSize) ? expeditionSize : 'medium';
  const safeDepth = Math.max(1, Math.floor(depth));
  const rng = createRng(`${seed}:branches:${safeDepth}:${safeSize}`);

  let count = rollExitCount(rng, safeSize);
  // Anti-bad-RNG: a 1-exit Gen 1 forces Gen 2 to widen to >= 2 exits (strongly weighted to 3).
  if (safeDepth === 2 && prevExitCount === 1 && count < 2) {
    count = rng.next() < 0.7 ? 3 : 2;
  }

  let pool;
  if (safeDepth === 1) {
    pool = ['peaceful', 'peaceful', 'skirmish'];
  } else if (safeDepth === 2) {
    pool = ['peaceful', 'skirmish', 'skirmish'];
  } else if (safeDepth === 3) {
    pool = ['skirmish', 'skirmish', 'hard'];
  } else {
    pool = ['hard', 'stronghold', 'stronghold'];
  }

  const branches = [];
  for (let i = 0; i < count; i++) {
    branches.push({
      id: `branch-${safeDepth + 1}-${i + 1}`,
      seed: rng.int(1, 0x7fffffff),
      depth: safeDepth + 1,
      difficulty: rng.pick(pool),
      size: safeSize,
    });
  }

  // Guarantee early safety options across Gens 1-2.
  let easySlot = -1;
  if (safeDepth <= 2 && earlyEasyCount === 0 && !branches.some((b) => b.difficulty === 'peaceful')) {
    easySlot = 0;
    branches[easySlot].difficulty = 'peaceful';
  }
  if (safeDepth === 2 && earlyMediumCount === 0 && count >= 2 && !branches.some((b) => b.difficulty === 'skirmish')) {
    const medSlot = easySlot === 0 ? 1 : 0;
    branches[medSlot].difficulty = 'skirmish';
  }

  // Ensure Gen 3 surfaces hard/skirmish and Gen 4+ always offers at least one stronghold raid.
  if (safeDepth === 3 && !branches.some((b) => b.difficulty === 'hard' || b.difficulty === 'skirmish')) {
    branches[0].difficulty = 'hard';
  }
  if (safeDepth >= 4 && !branches.some((b) => b.difficulty === 'stronghold')) {
    branches[branches.length - 1].difficulty = 'stronghold';
  }

  return branches;
}
