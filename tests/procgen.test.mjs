// Contract-first M5a simulation tests for pure core/procgen.js and game/data/procgen-presets.js.
// Verifies deterministic seeding, 0..4 elevation bounds, walkable |dElev| <= 1 connectivity,
// 1-hex resource clearance, Grassy Plains proto presets, and Gen 1-2 anti-bad-RNG branching.

import assert from 'node:assert/strict';
import { HEX_DIRS, hexKey } from '../core/hex.js';
import { validateMap, expandMapTiles } from '../core/map.js';
import { createNavGrid } from '../core/steering.js';
import { createRng, fbm2D, generateProceduralMap } from '../core/procgen.js';
import {
  PROCGEN_SIZES,
  PROCGEN_DIFFICULTIES,
  buildProtoProceduralMap,
  rollExpeditionBranches,
} from '../game/data/procgen-presets.js';

// Run |dElev| <= 1 walkable BFS on tileMap from start [q, r] and return Set of reachable hexKeys.
function reachableWalkableCells(tileMap, startQ, startR) {
  const nav = createNavGrid(tileMap);
  const startKey = hexKey(startQ, startR);
  const visited = new Set();
  if (!nav.isWalkable(startQ, startR)) return visited;
  visited.add(startKey);
  const queue = [[startQ, startR]];
  let head = 0;
  while (head < queue.length) {
    const [cq, cr] = queue[head++];
    for (let i = 0; i < 6; i++) {
      const nq = cq + HEX_DIRS[i][0];
      const nr = cr + HEX_DIRS[i][1];
      const nk = hexKey(nq, nr);
      if (visited.has(nk)) continue;
      if (!nav.canStep(cq, cr, nq, nr)) continue;
      visited.add(nk);
      queue.push([nq, nr]);
    }
  }
  return visited;
}

// ---------------------------------------------------------------------------
// Test 1: Deterministic RNG & 2D fBm noise stability
// ---------------------------------------------------------------------------
{
  const r1 = createRng('hiver-seed-42');
  const r2 = createRng('hiver-seed-42');
  const r3 = createRng('hiver-seed-99');
  const seq1 = Array.from({ length: 12 }, () => r1.next());
  const seq2 = Array.from({ length: 12 }, () => r2.next());
  const seq3 = Array.from({ length: 12 }, () => r3.next());
  assert.deepEqual(seq1, seq2, 'Identical seeds must produce identical RNG sequences');
  assert.notDeepEqual(seq1, seq3, 'Different seeds must diverge');

  for (let i = 0; i < 20; i++) {
    const n1 = fbm2D(i * 0.7, i * -0.4, 1337);
    const n2 = fbm2D(i * 0.7, i * -0.4, 1337);
    assert.equal(n1, n2, 'fbm2D must be deterministic');
    assert.ok(n1 >= 0 && n1 <= 1, `fbm2D must normalize to [0, 1], got ${n1}`);
  }
  console.log('PASS Test 1: Deterministic RNG and normalized fbm2D');
}

// ---------------------------------------------------------------------------
// Test 2: Procedural map schema validity, 0..4 elevation range, and determinism
// ---------------------------------------------------------------------------
{
  const a = generateProceduralMap({ seed: 2027, size: 'medium' });
  const b = generateProceduralMap({ seed: 2027, size: 'medium' });
  assert.deepEqual(a.map, b.map, 'Same seed and size must generate identical map JSON');

  const check = validateMap(a.map);
  assert.equal(check.ok, true, `Generated map must pass validateMap: ${check.errors.join('; ')}`);

  const tileMap = expandMapTiles(a.map);
  assert.ok(tileMap.size >= 300, `Medium map should contain >= 300 tiles, got ${tileMap.size}`);

  const seenElev = new Set();
  for (const tile of tileMap.values()) {
    assert.ok(Number.isInteger(tile.elevation) && tile.elevation >= 0 && tile.elevation <= 4,
      `Tile (${tile.q},${tile.r}) elevation out of 0..4: ${tile.elevation}`);
    if (tile.elevation === 0) {
      assert.ok(tile.terrain === 'water' || tile.terrain === 'lava',
        `Elevation 0 tile must be hazard terrain, got ${tile.terrain}`);
    }
    seenElev.add(tile.elevation);
  }
  assert.ok(seenElev.size >= 3, `Expected varied 0..4 elevations, only saw: ${[...seenElev]}`);
  console.log('PASS Test 2: Schema validity, 0..4 elevation range, and determinism');
}

// ---------------------------------------------------------------------------
// Test 3: Walkable |dElev| <= 1 connectivity & 1-hex clearance across 15 seeds
// ---------------------------------------------------------------------------
{
  const sizes = ['small', 'medium', 'large'];
  for (let s = 0; s < 15; s++) {
    const size = sizes[s % sizes.length];
    const seed = 1000 + s * 73;
    const { map, meta } = generateProceduralMap({
      seed,
      size,
      startResourceCount: 3,
      resourceAnchorCount: 6,
      poiAnchorCount: 2,
      neutralAnchorCount: 2,
    });
    const check = validateMap(map);
    assert.equal(check.ok, true, `Seed ${seed} failed validateMap: ${check.errors.join('; ')}`);

    const tileMap = expandMapTiles(map);
    const nav = createNavGrid(tileMap);
    const [sq, sr] = meta.startCell;
    const reachable = reachableWalkableCells(tileMap, sq, sr);

    // Every generated map must contain genuine sheer |dElev| >= 2 land-to-land cliff edges.
    let sheerLandCliffs = 0;
    for (const tile of tileMap.values()) {
      if (tile.elevation <= 0) continue;
      for (let d = 0; d < 6; d++) {
        const nt = tileMap.get(hexKey(tile.q + HEX_DIRS[d][0], tile.r + HEX_DIRS[d][1]));
        if (nt && nt.elevation >= 1 && tile.elevation - nt.elevation >= 2) sheerLandCliffs++;
      }
    }
    assert.ok(sheerLandCliffs >= 4, `Seed ${seed} (${size}) must produce >= 4 sheer d2+ land cliff edges, got ${sheerLandCliffs}`);

    assert.equal(meta.allAnchorsReachable, true, `Seed ${seed} meta.allAnchorsReachable must be true`);
    assert.ok(meta.portalAnchors.length >= 1 && meta.portalAnchors.length <= 3,
      `Seed ${seed} must place 1..3 portal anchors, got ${meta.portalAnchors.length}`);

    // Every start resource, portal anchor, and POI anchor must be reachable via |dElev| <= 1 steps.
    for (const [rq, rr] of meta.startResourceAnchors) {
      assert.ok(reachable.has(hexKey(rq, rr)), `Seed ${seed}: start resource (${rq},${rr}) unreachable`);
    }
    for (const p of meta.portalAnchors) {
      assert.ok(reachable.has(hexKey(p.q, p.r)), `Seed ${seed}: portal (${p.q},${p.r}) unreachable`);
    }
    for (const [pq, pr] of meta.poiAnchors) {
      assert.ok(reachable.has(hexKey(pq, pr)), `Seed ${seed}: POI (${pq},${pr}) unreachable`);
    }

    // Every resource anchor (start + map-wide) must have 1-hex walkable clearance on all 6 neighbors.
    const allRes = [...meta.startResourceAnchors, ...meta.resourceAnchors];
    const resKeys = new Set(allRes.map(([q, r]) => hexKey(q, r)));
    for (const [rq, rr] of allRes) {
      const centerTile = tileMap.get(hexKey(rq, rr));
      assert.ok(centerTile && centerTile.elevation >= 1 && centerTile.terrain !== 'rock',
        `Seed ${seed}: resource (${rq},${rr}) must sit on walkable land`);
      for (let d = 0; d < 6; d++) {
        const nq = rq + HEX_DIRS[d][0];
        const nr = rr + HEX_DIRS[d][1];
        assert.ok(nav.canStep(rq, rr, nq, nr),
          `Seed ${seed}: resource (${rq},${rr}) neighbor (${nq},${nr}) must be step-walkable (1-hex clearance)`);
        assert.equal(resKeys.has(hexKey(nq, nr)), false,
          `Seed ${seed}: resources at (${rq},${rr}) and (${nq},${nr}) must not be adjacent`);
      }
    }
  }
  console.log('PASS Test 3: Connectivity (|dElev| <= 1) and 1-hex resource clearance across 15 seeds');
}

// ---------------------------------------------------------------------------
// Test 4: Proto Grassy Plains presets (peaceful vs skirmish vs heavy)
// ---------------------------------------------------------------------------
{
  assert.ok(PROCGEN_SIZES.includes('small') && PROCGEN_SIZES.includes('medium') && PROCGEN_SIZES.includes('large'));
  assert.ok(PROCGEN_DIFFICULTIES.includes('peaceful') && PROCGEN_DIFFICULTIES.includes('skirmish'));

  const peaceful = buildProtoProceduralMap({ seed: 505, size: 'medium', difficulty: 'peaceful' });
  const skirmish = buildProtoProceduralMap({ seed: 505, size: 'medium', difficulty: 'skirmish' });

  assert.equal(validateMap(peaceful.map).ok, true, 'Peaceful proto map must pass validateMap');
  assert.equal(validateMap(skirmish.map).ok, true, 'Skirmish proto map must pass validateMap');

  const peacefulEnemies = peaceful.map.entities.filter((e) => e.team === 2);
  const skirmishEnemies = skirmish.map.entities.filter((e) => e.team === 2);
  const peacefulPlayer = peaceful.map.entities.filter((e) => e.team === 1);
  const peacefulDeer = peaceful.map.entities.filter((e) => e.kind === 'deer');
  const peacefulPortals = peaceful.map.zones.filter((z) => z.kind === 'portal');

  assert.equal(peacefulEnemies.length, 0, 'Peaceful difficulty must spawn 0 enemy entities');
  assert.ok(skirmishEnemies.length >= 4, `Skirmish difficulty must spawn Red encampment(s), got ${skirmishEnemies.length}`);
  assert.ok(peacefulPlayer.some((e) => e.kind === 'base'), 'Player must start with a Base');
  assert.ok(peacefulPlayer.filter((e) => e.kind === 'scout').length >= 3, 'Player must start with >= 3 Scouts');
  assert.ok(peacefulDeer.length >= 2, 'Grassy Plains should spawn neutral Deer');
  assert.ok(peacefulPortals.length >= 1 && peacefulPortals.length <= 3, 'Map must declare 1..3 portal zones');
  console.log('PASS Test 4: Proto Grassy Plains peaceful and skirmish presets');
}

// ---------------------------------------------------------------------------
// Test 5: Branching depth tree & Gen 1-2 anti-bad-RNG guarantee
// ---------------------------------------------------------------------------
{
  // Large expeditions should branch wider on average than small expeditions.
  let smallSum = 0;
  let largeSum = 0;
  for (let i = 0; i < 40; i++) {
    smallSum += rollExpeditionBranches({ seed: 700 + i, depth: 1, expeditionSize: 'small' }).length;
    largeSum += rollExpeditionBranches({ seed: 700 + i, depth: 1, expeditionSize: 'large' }).length;
  }
  assert.ok(largeSum > smallSum, `Large expeditions (${largeSum}) should produce more exits than small (${smallSum})`);

  // Anti-bad-RNG: if Gen 1 rolled only 1 exit and 0 easy exits so far, Gen 2 must compensate
  // with multiple exits including easy/medium safety options.
  const gen2Rescue = rollExpeditionBranches({
    seed: 999,
    depth: 2,
    expeditionSize: 'small',
    prevExitCount: 1,
    earlyEasyCount: 0,
    earlyMediumCount: 1,
  });
  assert.ok(gen2Rescue.length >= 2, `Gen 2 after a 1-exit Gen 1 must boost exits (>= 2), got ${gen2Rescue.length}`);
  assert.ok(gen2Rescue.some((b) => b.difficulty === 'peaceful'),
    `Gen 2 anti-bad-RNG must guarantee at least one easy/peaceful branch when earlyEasyCount === 0`);

  // Depth escalation: Gen 3 introduces heavy/hard; Gen 4+ reaches stronghold while allowing multiple branches.
  const gen3 = rollExpeditionBranches({ seed: 123, depth: 3, expeditionSize: 'large' });
  const gen4 = rollExpeditionBranches({ seed: 123, depth: 4, expeditionSize: 'large' });
  assert.ok(gen3.some((b) => b.difficulty === 'hard' || b.difficulty === 'skirmish'),
    'Gen 3 must contain medium/hard options');
  assert.ok(gen4.some((b) => b.difficulty === 'stronghold'),
    'Gen 4+ must unlock stronghold (faction base) raid options');
  console.log('PASS Test 5: Branching depth scaling and Gen 1-2 anti-bad-RNG guarantee');
}

console.log('ALL PROCGEN TESTS PASSED');
