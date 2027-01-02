// Contract-first M5a simulation tests for 0..4 terrain elevation across core/hex.js,
// core/steering.js, core/picking.js, and game/combat-sim.js.
// Verifies smooth d1 slopes, impassable d2+ cliffs, cliff-safe flow vectors, elevated ray picking,
// true 3D height-ray LOS, downhill +1/+2 tile range bonus, and dormant portal discovery (<= 3 tiles).

import assert from 'node:assert/strict';
import { createWorld, spawnEntity, EntityFlag } from '../core/ecs.js';
import {
  HEX_RADIUS,
  ELEVATION_STEP_Y,
  WATER_SURFACE_Y,
  elevationToY,
  sampleTerrainY,
  hexKey,
  hexToWorld,
  worldToHex,
} from '../core/hex.js';
import { expandMapTiles } from '../core/map.js';
import { createNavGrid, createFlowFieldCache, createSteeringStore, assignSteeredGoal, tickSteering } from '../core/steering.js';
import { createRtsCamera, getCameraMatrices } from '../core/camera.js';
import { pickElevatedGround } from '../core/picking.js';
import { projectPoint } from '../core/math.js';
import {
  createCombatSim,
  tickCombatSim,
  hasLineOfSight,
  getEffectiveAttackRange,
  orderMoveDrafted,
  tilesToWorld,
} from '../game/combat-sim.js';
import { ProtoKind, PROTO_ARCHETYPES } from '../game/data/proto.js';
import { generateProceduralMap } from '../core/procgen.js';

// Build a clean rectangular tile map with explicit per-cell elevation overrides.
function makeTestMap(width, height, overrides = [], entities = [], zones = []) {
  const tiles = [];
  for (let r = 0; r < height; r++) {
    const qOff = -Math.floor(r / 2);
    for (let col = 0; col < width; col++) {
      tiles.push({ q: col + qOff, r, terrain: 'ground', elevation: 1 });
    }
  }
  return {
    id: 'test/elevation',
    scene: 'proto-combat-decay',
    title: 'Elevation Test',
    biome: 'grassy',
    tiles,
    overrides,
    zones,
    entities,
  };
}

// ---------------------------------------------------------------------------
// Test 1: elevationToY backwards compatibility & smooth d1 slope interpolation
// ---------------------------------------------------------------------------
{
  assert.equal(elevationToY(0), WATER_SURFACE_Y, 'Elevation 0 should map to WATER_SURFACE_Y');
  assert.equal(elevationToY(1), 0.0, 'Elevation 1 must stay at y = 0.0 for backwards compatibility');
  assert.ok(Math.abs(elevationToY(2) - ELEVATION_STEP_Y) < 1e-6);
  assert.ok(Math.abs(elevationToY(4) - 3 * ELEVATION_STEP_Y) < 1e-6);

  // Adjacent d1 tiles (0,0)@elev1 and (1,0)@elev2 should blend smoothly near their shared edge.
  const map = makeTestMap(4, 2, [{ q: 1, r: 0, terrain: 'ground', elevation: 2 }]);
  const tileMap = expandMapTiles(map);
  const [x0, z0] = hexToWorld(0, 0, HEX_RADIUS);
  const [x1, z1] = hexToWorld(1, 0, HEX_RADIUS);
  const yCenter0 = sampleTerrainY(tileMap, x0, z0);
  const yCenter1 = sampleTerrainY(tileMap, x1, z1);
  const yMidBefore = sampleTerrainY(tileMap, x0 + (x1 - x0) * 0.48, z0);
  const yMidAfter = sampleTerrainY(tileMap, x0 + (x1 - x0) * 0.52, z0);
  assert.ok(Math.abs(yCenter0 - 0.0) < 1e-4, `Center of elev 1 tile should be 0, got ${yCenter0}`);
  assert.ok(Math.abs(yCenter1 - ELEVATION_STEP_Y) < 1e-4, `Center of elev 2 tile should be ${ELEVATION_STEP_Y}, got ${yCenter1}`);
  assert.ok(Math.abs(yMidAfter - yMidBefore) < ELEVATION_STEP_Y * 0.25,
    `Crossing a d1 slope border should be smooth (delta=${Math.abs(yMidAfter - yMidBefore).toFixed(3)})`);
  console.log('PASS Test 1: elevationToY and smooth d1 slope interpolation');
}

// ---------------------------------------------------------------------------
// Test 2: Flow fields route around sheer d2+ cliffs and climb d1 ramps
// ---------------------------------------------------------------------------
{
  // Create a 7x5 map where column 3 is a sheer elev=3 cliff wall EXCEPT at r=4 where (3,4) is elev=2 ramp.
  // Because r=4 has qOff = -2, axial col=3 at r=4 is q=1, r=4.
  const overrides = [];
  for (let r = 0; r < 5; r++) {
    const qOff = -Math.floor(r / 2);
    const wallQ = 3 + qOff;
    overrides.push({
      q: wallQ,
      r,
      terrain: 'ground',
      elevation: r === 4 ? 2 : 3,
    });
    // Right side of wall is elev 3 so (wallQ, r=4)@elev2 connects elev1 (left) -> elev2 (ramp) -> elev3 (right).
    for (let col = 4; col < 7; col++) {
      overrides.push({ q: col + qOff, r, terrain: 'ground', elevation: 3 });
    }
  }
  const map = makeTestMap(7, 5, overrides);
  const tileMap = expandMapTiles(map);
  const nav = createNavGrid(tileMap);

  // Direct crossing at r=0 is elev 1 -> elev 3 (|dElev| = 2): MUST be blocked.
  assert.equal(nav.canStep(2, 0, 3, 0), false, 'Sheer d2 cliff (elev 1 -> 3) must not be step-walkable');
  // Ramp at r=4: col 2 is q=0,r=4 (elev 1), col 3 is q=1,r=4 (elev 2), col 4 is q=2,r=4 (elev 3).
  assert.equal(nav.canStep(0, 4, 1, 4), true, 'Ramp step elev 1 -> 2 must be walkable');
  assert.equal(nav.canStep(1, 4, 2, 4), true, 'Ramp step elev 2 -> 3 must be walkable');

  const cache = createFlowFieldCache(nav, { maxCellsPerFrame: 0 });
  const field = cache.getField(5, 0, 0.3); // High plateau goal at (5,0)@elev3
  assert.ok(field && field.ready, 'Flow field should build');

  // Start cell (1,0)@elev1 must reach (5,0)@elev3 ONLY by routing south through the ramp, so dist > direct hexDistance.
  const startIdx = nav.cellIndex(1, 0);
  assert.ok(field.dist[startIdx] > 4,
    `Flow field must route around sheer cliff via ramp (dist=${field.dist[startIdx]})`);

  // Critically, a cell on the left edge of the sheer cliff (2,0)@elev1 must NOT point straight east into (3,0)@elev3!
  const cliffEdgeIdx = nav.cellIndex(2, 0);
  assert.ok(field.dirZ[cliffEdgeIdx] > 0.3,
    `Flow vector beside sheer cliff must steer south toward ramp, not into cliff (dir=${field.dirX[cliffEdgeIdx].toFixed(2)},${field.dirZ[cliffEdgeIdx].toFixed(2)})`);

  // Actually steer a unit from (1,0) to (5,0) and verify it arrives on the elev 3 plateau without crossing any d2 cliff.
  const world = createWorld(16);
  const steer = createSteeringStore(world, tileMap, { maxCellsPerFrame: 0 });
  const [sx, sz] = hexToWorld(1, 0, HEX_RADIUS);
  const [gx, gz] = hexToWorld(5, 0, HEX_RADIUS);
  const u = spawnEntity(world, {
    kind: 1,
    team: 1,
    flags: EntityFlag.MOBILE,
    x: sx,
    z: sz,
    speed: 4.0,
    radius: 0.3,
    hp: 100,
    maxHp: 100,
  });
  steer.radii.set(u, 0.3);
  steer.speeds.set(u, 4.0);
  assignSteeredGoal(world, steer, u, gx, gz, { stopRadius: 0.4 });
  let prevElev = nav.getElevation(1, 0);
  for (let i = 0; i < 360; i++) {
    tickSteering(world, steer, 1 / 30);
    const [cq, cr] = worldToHex(world.x[u], world.z[u], HEX_RADIUS);
    const curElev = nav.getElevation(cq, cr);
    assert.ok(curElev >= 1, `Unit stepped off land into elev ${curElev}`);
    assert.ok(Math.abs(curElev - prevElev) <= 1, `Unit jumped sheer cliff from elev ${prevElev} to ${curElev}`);
    prevElev = curElev;
  }
  const finalDist = Math.hypot(world.x[u] - gx, world.z[u] - gz);
  assert.ok(finalDist < 1.2, `Unit should climb ramp and reach plateau goal (dist=${finalDist.toFixed(2)})`);
  console.log('PASS Test 2: Flow fields and steering obey d1 ramps and d2+ sheer cliffs');
}

// ---------------------------------------------------------------------------
// Test 3: Elevated ground ray picking hits elevated plateau top accurately
// ---------------------------------------------------------------------------
{
  const overrides = [];
  for (let q = -1; q <= 1; q++) {
    for (let r = -1; r <= 1; r++) {
      overrides.push({ q: q + 3, r: r + 2, terrain: 'ground', elevation: 4 });
    }
  }
  const map = makeTestMap(8, 6, overrides);
  const tileMap = expandMapTiles(map);
  const [tx, tz] = hexToWorld(3, 2, HEX_RADIUS);
  const ty = elevationToY(4);

  const cam = createRtsCamera({ target: [tx, 0, tz], yaw: 0.55, pitch: 0.85, dist: 16 });
  const width = 1280;
  const height = 720;
  const { viewProj, invViewProj } = getCameraMatrices(cam, width / height, false);
  const screenPt = projectPoint([tx, ty, tz], viewProj, width, height);
  assert.ok(screenPt, 'Elevated hex center should project onto screen');

  const hit = pickElevatedGround(screenPt.x, screenPt.y, width, height, invViewProj, tileMap);
  assert.ok(hit, 'pickElevatedGround should return a hit point');
  const [hq, hr] = worldToHex(hit[0], hit[2], HEX_RADIUS);
  assert.equal(hq, 3, `Expected elevated click to pick q=3, got q=${hq}`);
  assert.equal(hr, 2, `Expected elevated click to pick r=2, got r=${hr}`);
  assert.ok(Math.abs(hit[1] - ty) < 0.05, `Expected hit y ~ ${ty}, got ${hit[1]}`);
  console.log('PASS Test 3: Elevated ground ray picking hits level-4 plateau accurately');
}

// ---------------------------------------------------------------------------
// Test 4: True 3D height-ray LOS + high-ground downhill range bonus (+1/+2 max)
// ---------------------------------------------------------------------------
{
  // Row r=0: (0,0) shooter, (1,0) & (2,0) & (3,0) middle, (4,0) target.
  // Case A: Flat shooter (0,0)@1 -> target (4,0)@1 with a raised plateau (2,0)@3 in between => BLOCKED.
  const mapA = makeTestMap(8, 3, [
    { q: 2, r: 0, terrain: 'ground', elevation: 3 },
  ]);
  const simA = createCombatSim(mapA);
  const [ax, az] = hexToWorld(0, 0, HEX_RADIUS);
  const [bx, bz] = hexToWorld(4, 0, HEX_RADIUS);
  assert.equal(hasLineOfSight(simA, ax, az, bx, bz), false,
    'Intervening elev-3 plateau must block LOS between two elev-1 units');

  // Case B: High shooter (0,0)@4 -> target (4,0)@1 over a lower mound (2,0)@2 => CLEAR!
  // Linear ray at t=0.5 has y = ((1.65+0.45) + (0.0+0.45))/2 = 1.275 > elev2 (0.55).
  const mapB = makeTestMap(10, 3, [
    { q: 0, r: 0, terrain: 'ground', elevation: 4 },
    { q: 2, r: 0, terrain: 'ground', elevation: 2 },
  ], [
    { kind: 'combatant', q: 0, r: 0, team: 1 },
    { kind: 'combatant', q: 4, r: 0, team: 2 },
  ]);
  const simB = createCombatSim(mapB);
  assert.equal(hasLineOfSight(simB, ax, az, bx, bz), true,
    'High-ground shooter (elev 4) should see over lower elev-2 hill down to elev-1 target');

  // High-ground range bonus: elev 4 shooting down to elev 1 has diff=3 -> capped at +2 tiles.
  const pIds = [];
  const eIds = [];
  for (let i = 0; i < simB.world.highWater; i++) {
    if (!simB.world.alive[i]) continue;
    if (simB.world.team[i] === 1 && simB.world.kind[i] === ProtoKind.COMBATANT) pIds.push(i);
    if (simB.world.team[i] === 2 && simB.world.kind[i] === ProtoKind.COMBATANT) eIds.push(i);
  }
  const baseRange = PROTO_ARCHETYPES[ProtoKind.COMBATANT].attackRange;
  const downRange = getEffectiveAttackRange(simB, pIds[0], eIds[0]);
  const upRange = getEffectiveAttackRange(simB, eIds[0], pIds[0]);
  assert.ok(Math.abs(downRange - (baseRange + tilesToWorld(2))) < 1e-4,
    `Elev 4->1 range should get capped +2 tiles bonus (got ${downRange.toFixed(2)}, expected ${(baseRange + tilesToWorld(2)).toFixed(2)})`);
  assert.ok(Math.abs(upRange - baseRange) < 1e-4,
    `Uphill shooting (elev 1->4) should get 0 range bonus (got ${upRange.toFixed(2)})`);

  // Verify unit Y positions match their starting elevations.
  assert.ok(Math.abs(simB.world.y[pIds[0]] - elevationToY(4)) < 0.05,
    `High-ground unit world.y should match elev 4 (${elevationToY(4)}), got ${simB.world.y[pIds[0]]}`);
  console.log('PASS Test 4: 3D height-ray LOS, downhill +1/+2 range bonus, and unit Y height');
}

// ---------------------------------------------------------------------------
// Test 5: Dormant portal discovery within 3 hex tiles
// ---------------------------------------------------------------------------
{
  const map = makeTestMap(10, 3, [], [
    { kind: 'scout', q: 1, r: 1, team: 1 },
  ], [
    { id: 'portal-1', kind: 'portal', cells: [[8, 1]] },
  ]);
  const sim = createCombatSim(map);
  assert.equal(sim.portals.length, 1, 'Sim should track portal zones');
  assert.equal(sim.portals[0].discovered, false, 'Portal > 3 tiles from player must start dormant');

  const scoutId = 0;
  // Move scout within 3 tiles of (8, 1) -> (6, 1) is distance 2.
  const [tx, tz] = hexToWorld(6, 1, HEX_RADIUS);
  orderMoveDrafted(sim, [scoutId], tx, tz);
  for (let i = 0; i < 180; i++) tickCombatSim(sim, 1 / 30);

  assert.equal(sim.portals[0].discovered, true, 'Portal must activate once a friendly unit enters <= 3 tiles');
  console.log('PASS Test 5: Dormant portal beacon activates within 3 hex tiles');
}

// ---------------------------------------------------------------------------
// Test 6: Long detour around U-shaped sheer cliff (Euclidean dist increases > 3s)
// ---------------------------------------------------------------------------
{
  // Build a 14x9 map with a tall vertical sheer cliff barrier at col=6 spanning r=0..7 (elev=3),
  // open only at the far bottom r=8 (elev=1) AND a horizontal hook at r=1, col=3..6 so the unit
  // starting at col=5,r=2 must walk WEST (away from goal at col=7,r=2!) then SOUTH around r=8 then NORTH.
  const overrides = [];
  for (let r = 0; r <= 7; r++) {
    const qOff = -Math.floor(r / 2);
    overrides.push({ q: 6 + qOff, r, terrain: 'ground', elevation: 3 });
  }
  for (let col = 2; col <= 6; col++) {
    const qOff = -Math.floor(0 / 2);
    overrides.push({ q: col + qOff, r: 0, terrain: 'ground', elevation: 3 });
  }
  const map = makeTestMap(14, 9, overrides);
  const tileMap = expandMapTiles(map);
  const world = createWorld(16);
  const steer = createSteeringStore(world, tileMap, { maxCellsPerFrame: 0 });
  const nav = steer.navGrid;

  const startQ = 5 - Math.floor(1 / 2);
  const goalQ = 8 - Math.floor(1 / 2);
  const [sx, sz] = hexToWorld(startQ, 1, HEX_RADIUS);
  const [gx, gz] = hexToWorld(goalQ, 1, HEX_RADIUS);
  const u = spawnEntity(world, {
    kind: 1, team: 1, flags: EntityFlag.MOBILE, x: sx, z: sz, hp: 100, maxHp: 100,
  });
  steer.radii.set(u, 0.34);
  steer.speeds.set(u, 2.8);
  assignSteeredGoal(world, steer, u, gx, gz, { stopRadius: 0.45 });

  let prevElev = nav.getElevation(startQ, 1);
  for (let i = 0; i < 600; i++) {
    tickSteering(world, steer, 1 / 30);
    const [cq, cr] = worldToHex(world.x[u], world.z[u], HEX_RADIUS);
    const curElev = nav.getElevation(cq, cr);
    assert.ok(curElev >= 1 && Math.abs(curElev - prevElev) <= 1,
      `Detour unit jumped illegal cliff ${prevElev}->${curElev}`);
    prevElev = curElev;
  }
  const dist = Math.hypot(world.x[u] - gx, world.z[u] - gz);
  assert.ok(dist < 1.0, `Unit aborted/stalled on long cliff detour (remaining dist=${dist.toFixed(2)})`);
  console.log('PASS Test 6: Long detour around sheer cliff does not abort mid-path');
}

// ---------------------------------------------------------------------------
// Test 7: Narrow cliff-flanked 1-hex corridor with corner turn & off-center start
// ---------------------------------------------------------------------------
{
  // 1-hex zig-zag corridor flanked by sheer elev=3 cliffs on both sides and a d1 hill step at the bend.
  const overrides = [];
  for (let r = 0; r < 7; r++) {
    const qOff = -Math.floor(r / 2);
    for (let col = 0; col < 9; col++) {
      // Fill everything with elev 3 sheer cliffs except a winding 1-hex path.
      overrides.push({ q: col + qOff, r, terrain: 'ground', elevation: 3 });
    }
  }
  const corridor = [
    [1, 1, 1], [2, 1, 1], [3, 1, 1], [4, 1, 1],
    [4, 2, 1], [4, 3, 1], [5, 3, 1], [6, 3, 2], [7, 3, 2], [7, 4, 2],
  ];
  for (const [col, r, elev] of corridor) {
    const q = col - Math.floor(r / 2);
    overrides.push({ q, r, terrain: 'ground', elevation: elev });
  }
  const map = makeTestMap(9, 7, overrides);
  const tileMap = expandMapTiles(map);
  const world = createWorld(16);
  const steer = createSteeringStore(world, tileMap, { maxCellsPerFrame: 0 });
  const nav = steer.navGrid;

  const sQ = 1 - Math.floor(1 / 2);
  const gQ = 7 - Math.floor(4 / 2);
  const [sx, sz] = hexToWorld(sQ, 1, HEX_RADIUS);
  const [gx, gz] = hexToWorld(gQ, 4, HEX_RADIUS);
  // Start deliberately off-center toward the cliff corner!
  const u = spawnEntity(world, {
    kind: 1, team: 1, flags: EntityFlag.MOBILE, x: sx + 0.35, z: sz - 0.35, hp: 100, maxHp: 100,
  });
  steer.radii.set(u, 0.34);
  steer.speeds.set(u, 3.0);
  assignSteeredGoal(world, steer, u, gx, gz, { stopRadius: 0.45 });

  let prevElev = nav.getElevation(sQ, 1);
  for (let i = 0; i < 450; i++) {
    tickSteering(world, steer, 1 / 30);
    const [cq, cr] = worldToHex(world.x[u], world.z[u], HEX_RADIUS);
    const curElev = nav.getElevation(cq, cr);
    assert.ok(Math.abs(curElev - prevElev) <= 1, `Corridor unit clipped cliff ${prevElev}->${curElev}`);
    prevElev = curElev;
  }
  const dist = Math.hypot(world.x[u] - gx, world.z[u] - gz);
  assert.ok(dist < 1.0, `Unit snagged on narrow cliff corner (remaining dist=${dist.toFixed(2)})`);
  console.log('PASS Test 7: Narrow cliff-flanked corner and d1 step traversed without snagging');
}

// ---------------------------------------------------------------------------
// Test 8: Unreachable plateau click settles cleanly with zero vibration
// ---------------------------------------------------------------------------
{
  // Isolated elev=4 island at col=6..7, r=2..3 surrounded completely by elev=1 floor (all edges d3 sheer cliffs).
  const overrides = [];
  for (let r = 2; r <= 3; r++) {
    const qOff = -Math.floor(r / 2);
    for (let col = 6; col <= 7; col++) {
      overrides.push({ q: col + qOff, r, terrain: 'ground', elevation: 4 });
    }
  }
  const map = makeTestMap(10, 6, overrides);
  const tileMap = expandMapTiles(map);
  const world = createWorld(16);
  const steer = createSteeringStore(world, tileMap, { maxCellsPerFrame: 0 });

  const sQ = 2 - Math.floor(2 / 2);
  const gQ = 6 - Math.floor(2 / 2);
  const [sx, sz] = hexToWorld(sQ, 2, HEX_RADIUS);
  const [gx, gz] = hexToWorld(gQ, 2, HEX_RADIUS);
  const u = spawnEntity(world, {
    kind: 1, team: 1, flags: EntityFlag.MOBILE, x: sx, z: sz, hp: 100, maxHp: 100,
  });
  steer.radii.set(u, 0.34);
  steer.speeds.set(u, 3.0);
  assignSteeredGoal(world, steer, u, gx, gz, { stopRadius: 0.4 });

  // Run 180 ticks to let unit walk up to cliff edge (or settle), then check the final 60 ticks for vibration!
  for (let i = 0; i < 180; i++) tickSteering(world, steer, 1 / 30);

  let reversals = 0;
  let lastVx = 0;
  let lastVz = 0;
  let lateTravel = 0;
  for (let i = 0; i < 60; i++) {
    const px = world.x[u];
    const pz = world.z[u];
    tickSteering(world, steer, 1 / 30);
    const mv = Math.hypot(world.x[u] - px, world.z[u] - pz);
    lateTravel += mv;
    const vx = world.vx[u];
    const vz = world.vz[u];
    if (Math.hypot(vx, vz) > 0.1 && Math.hypot(lastVx, lastVz) > 0.1) {
      if (vx * lastVx + vz * lastVz < 0) reversals++;
    }
    if (Math.hypot(vx, vz) > 0.1) {
      lastVx = vx;
      lastVz = vz;
    }
  }
  assert.equal(world.state[u], 0, `Unreachable order must settle to IDLE (state=${world.state[u]})`);
  assert.equal(reversals, 0, `Unreachable order caused direction vibration (reversals=${reversals})`);
  assert.ok(lateTravel < 0.05, `Unreachable unit kept jiggling after settling (lateTravel=${lateTravel.toFixed(3)})`);
  console.log('PASS Test 8: Unreachable plateau settles cleanly without vibrating');
}

// ---------------------------------------------------------------------------
// Test 9: Real procgen multi-seed traversal stress test across generated mesas
// ---------------------------------------------------------------------------
{
  const seeds = [101, 202, 505, 707, 2027];
  for (const seed of seeds) {
    const { map, meta } = generateProceduralMap({ seed, size: 'medium' });
    const tileMap = expandMapTiles(map);
    const world = createWorld(16);
    const steer = createSteeringStore(world, tileMap, { maxCellsPerFrame: 0 });
    const nav = steer.navGrid;

    const [sq, sr] = meta.startCell;
    const [sx, sz] = hexToWorld(sq, sr, HEX_RADIUS);
    const u = spawnEntity(world, {
      kind: 1, team: 1, flags: EntityFlag.MOBILE, x: sx, z: sz, hp: 100, maxHp: 100,
    });
    steer.radii.set(u, 0.34);
    steer.speeds.set(u, 3.2);

    const targets = [
      ...meta.startResourceAnchors.slice(0, 2),
      ...meta.resourceAnchors.slice(0, 2),
      ...meta.portalAnchors.map((p) => [p.q, p.r]),
    ];

    for (const [tq, tr] of targets) {
      world.x[u] = sx;
      world.z[u] = sz;
      const [gx, gz] = hexToWorld(tq, tr, HEX_RADIUS);
      assignSteeredGoal(world, steer, u, gx, gz, { stopRadius: 0.55 });
      let prevElev = nav.getElevation(sq, sr);
      for (let step = 0; step < 600; step++) {
        tickSteering(world, steer, 1 / 30);
        const [cq, cr] = worldToHex(world.x[u], world.z[u], HEX_RADIUS);
        const curElev = nav.getElevation(cq, cr);
        assert.ok(curElev >= 1 && Math.abs(curElev - prevElev) <= 1,
          `Seed ${seed} -> (${tq},${tr}): jumped cliff ${prevElev}->${curElev}`);
        prevElev = curElev;
        if (Math.hypot(world.x[u] - gx, world.z[u] - gz) <= 0.65) break;
      }
      const rem = Math.hypot(world.x[u] - gx, world.z[u] - gz);
      assert.ok(rem <= 0.85,
        `Seed ${seed}: scout failed to reach anchor (${tq},${tr}) across procgen terrain (rem=${rem.toFixed(2)})`);
    }
  }
  console.log('PASS Test 9: Multi-seed procgen traversal reaches all resources and portals without snagging');
}

console.log('ALL ELEVATION TESTS PASSED');
