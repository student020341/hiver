// Pure Node tests for core/steering.js (flat spatial grid, nav grid, cached flow fields, steering).
// Run with: node tests/steering.test.mjs

import assert from 'node:assert/strict';
import { EntityFlag, createWorld, spawnEntity } from '../core/ecs.js';
import { HEX_RADIUS, hexToWorld } from '../core/hex.js';
import { expandMapTiles } from '../core/map.js';
import {
  createFlatSpatialGrid,
  createNavGrid,
  createFlowFieldCache,
  createSteeringStore,
  assignSteeredGoal,
  assignGroupFlowGoal,
  tickSteering,
} from '../core/steering.js';

function makeDiskMap(radius, overrides = []) {
  return expandMapTiles({
    disk: { radius, terrain: 'ground' },
    tiles: [],
    overrides,
  });
}

// 1. Flow field routes a unit around a 2-obstacle corridor barrier without clipping inside radii.
{
  const tileMap = makeDiskMap(8, [
    { q: -1, r: 0, terrain: 'pad' },
    { q: 1, r: 0, terrain: 'pad' },
    { q: -4, r: 0, terrain: 'rock' },
    { q: -5, r: 0, terrain: 'rock' },
    { q: 4, r: 0, terrain: 'rock' },
    { q: 5, r: 0, terrain: 'rock' },
  ]);
  const world = createWorld(16);
  const steer = createSteeringStore(world, tileMap);
  const obsRadius = 0.95;
  const unitRadius = 0.30;

  const [b1x, b1z] = hexToWorld(-1, 0, HEX_RADIUS);
  const [b2x, b2z] = hexToWorld(1, 0, HEX_RADIUS);
  steer.navGrid.addObstacle('obs-west', b1x, b1z, obsRadius);
  steer.navGrid.addObstacle('obs-east', b2x, b2z, obsRadius);

  // (-2, 4) -> (0, 6.0) south; (2, -4) -> (0, -6.0) north.
  const [sx, sz] = hexToWorld(-2, 4, HEX_RADIUS);
  const [gx, gz] = hexToWorld(2, -4, HEX_RADIUS);
  const id = spawnEntity(world, { flags: EntityFlag.MOBILE, x: sx, y: 0, z: sz, angle: Math.PI });
  steer.radii.set(id, unitRadius);
  steer.masses.set(id, 1.0);
  steer.speeds.set(id, 2.5);
  steer.turnRates.set(id, 11.5);

  const ok = assignSteeredGoal(world, steer, id, gx, gz, { stopRadius: 0.35 });
  assert.equal(ok, true);

  for (let tick = 0; tick < 400; tick++) {
    tickSteering(world, steer, 0.04);
    const x = world.x[id];
    const z = world.z[id];
    assert.ok(Number.isFinite(x) && Number.isFinite(z), 'unit position must stay finite');
    assert.ok(Math.hypot(x - b1x, z - b1z) >= unitRadius + obsRadius - 1e-4, 'must not clip west obstacle');
    assert.ok(Math.hypot(x - b2x, z - b2z) >= unitRadius + obsRadius - 1e-4, 'must not clip east obstacle');
  }

  assert.ok(world.z[id] < -4.5, `expected unit to pass north through corridor, got z=${world.z[id]}`);
}

// 2. Shared flow-field reuse: assignGroupFlowGoal for 100 units builds 1 field and hits >= 99 times.
{
  const tileMap = makeDiskMap(8);
  const world = createWorld(128);
  const steer = createSteeringStore(world, tileMap);
  const ids = [];
  for (let i = 0; i < 100; i++) {
    const col = i % 10;
    const row = Math.floor(i / 10);
    const id = spawnEntity(world, {
      flags: EntityFlag.MOBILE,
      x: -2.2 + col * 0.48,
      y: 0,
      z: 3.0 + row * 0.48,
    });
    steer.radii.set(id, 0.30);
    steer.masses.set(id, 1.0);
    steer.speeds.set(id, 2.5);
    steer.turnRates.set(id, 11.5);
    ids.push(id);
  }

  steer.flowCache.clear();
  const [gx, gz] = hexToWorld(2, -4, HEX_RADIUS);
  const assigned = assignGroupFlowGoal(world, steer, ids, gx, gz, { spread: true });
  assert.equal(assigned, 100);

  const stats = steer.flowCache.getStats();
  assert.equal(stats.misses, 1, `expected 1 cache miss, got ${stats.misses}`);
  assert.ok(stats.hits >= 99, `expected >= 99 cache hits, got ${stats.hits}`);
}

// 3. LRU eviction caps cache.size at maxFields and preserves recently used entries.
{
  const tileMap = makeDiskMap(8);
  const nav = createNavGrid(tileMap);
  const maxFields = 4;
  const cache = createFlowFieldCache(nav, { maxFields });

  const goals = [
    [0, 0], [0, 1], [0, 2], [0, 3], [0, 4],
    [0, -1], [0, -2], [0, -3], [0, -4],
  ];
  for (const [q, r] of goals) {
    assert.ok(cache.getField(q, r, 0.30) !== null);
  }

  const statsAfterOverflow = cache.getStats();
  assert.equal(statsAfterOverflow.size, maxFields);
  assert.ok(statsAfterOverflow.evictions >= 5, `expected >= 5 evictions, got ${statsAfterOverflow.evictions}`);

  // Touch oldest surviving entry (0, -1) so (0, -2) becomes LRU and gets evicted instead.
  const missesBeforeTouch = cache.getStats().misses;
  cache.getField(0, -1, 0.30);
  assert.equal(cache.getStats().misses, missesBeforeTouch, 'touching (0, -1) should be a cache hit');

  cache.getField(1, 1, 0.30);
  assert.equal(cache.getStats().size, maxFields);

  const missesBeforeRecheck = cache.getStats().misses;
  cache.getField(0, -1, 0.30);
  assert.equal(cache.getStats().misses, missesBeforeRecheck, 'MRU-refreshed (0, -1) must stay cached');
}

// 4. Adding an obstacle bumps obstacleVersion and forces flow-field recomputation around it.
{
  const tileMap = makeDiskMap(8);
  const nav = createNavGrid(tileMap);
  const cache = createFlowFieldCache(nav, { maxFields: 16 });
  const centerIdx = nav.cellIndex(0, 0);
  const southIdx = nav.cellIndex(-2, 4);

  const f1 = cache.getField(2, -4, 0.30);
  assert.ok(f1 !== null);
  assert.ok(f1.dist[centerIdx] >= 0, 'center cell should initially be reachable');
  assert.ok(f1.dist[southIdx] >= 0, 'south cell should initially be reachable');

  const v0 = nav.obstacleVersion;
  nav.addObstacle('blocker', 0, 0, 0.95);
  assert.ok(nav.obstacleVersion > v0, 'addObstacle must bump obstacleVersion');
  assert.equal(nav.isCellClear(0, 0, 0.30), false);

  const f2 = cache.getField(2, -4, 0.30);
  assert.ok(f2 !== null);
  assert.equal(f2.obstacleVersion, nav.obstacleVersion);
  assert.equal(f2.dist[centerIdx], -1, 'blocked center cell must become unreachable after rebuild');
  assert.ok(f2.dist[southIdx] >= 0, 'south cell must remain reachable by routing around blocker');
  assert.equal(cache.getStats().misses, 2, 'obstacle change must trigger exactly 1 rebuild');
}

// 5. createFlatSpatialGrid works accurately at large coordinates and rejects distant entries.
{
  const grid = createFlatSpatialGrid(1.2, 4096, 64);
  grid.insert(1, 12000, -15000);
  grid.insert(2, 12000.5, -14999.7);
  grid.insert(3, 12050, -15000);
  grid.insert(4, -12000, 15000);

  const found = [];
  grid.forEachNeighbor(12000.1, -14999.9, (id) => found.push(id));
  assert.ok(found.includes(1), 'should find id 1 near (12000, -15000)');
  assert.ok(found.includes(2), 'should find id 2 near (12000, -15000)');
  assert.ok(!found.includes(3), 'should ignore distant id 3');
  assert.ok(!found.includes(4), 'should ignore opposite-quadrant id 4');

  grid.clear();
  assert.equal(grid.count, 0);
  const afterClear = [];
  grid.forEachNeighbor(12000.1, -14999.9, (id) => afterClear.push(id));
  assert.equal(afterClear.length, 0);
}

// 6. 1,000-unit stress tick loop keeps all positions finite, separated, and outside obstacles.
{
  const tileMap = makeDiskMap(12);
  const world = createWorld(1024);
  const steer = createSteeringStore(world, tileMap);
  const obsRadius = 0.95;
  const unitRadius = 0.30;

  const [b1x, b1z] = hexToWorld(-1, 0, HEX_RADIUS);
  const [b2x, b2z] = hexToWorld(1, 0, HEX_RADIUS);
  steer.navGrid.addObstacle('b1', b1x, b1z, obsRadius);
  steer.navGrid.addObstacle('b2', b2x, b2z, obsRadius);

  const ids = [];
  // Intentionally overlap the first two units so separation push-out is directly verified.
  for (let i = 0; i < 1000; i++) {
    const x = i < 2 ? 0 : ((i % 40) - 20) * 0.45;
    const z = i < 2 ? 6.0 : 4.0 + Math.floor(i / 40) * 0.45;
    const id = spawnEntity(world, { flags: EntityFlag.MOBILE, x, y: 0, z });
    steer.radii.set(id, unitRadius);
    steer.masses.set(id, 1.0);
    steer.speeds.set(id, 2.5);
    steer.turnRates.set(id, 11.5);
    ids.push(id);
  }

  steer.flowCache.clear();
  assignGroupFlowGoal(world, steer, ids, 0, -6.0, { spread: true });
  const cacheStats = steer.flowCache.getStats();
  assert.equal(cacheStats.misses, 1);
  assert.ok(cacheStats.hits >= 999);

  for (let tick = 0; tick < 10; tick++) {
    tickSteering(world, steer, 0.033);
  }

  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const x = world.x[id];
    const z = world.z[id];
    assert.ok(Number.isFinite(x) && Number.isFinite(z), `unit ${id} position NaN/Inf`);
    assert.ok(Number.isFinite(world.vx[id]) && Number.isFinite(world.vz[id]), `unit ${id} velocity NaN/Inf`);
    assert.ok(Number.isFinite(world.angle[id]), `unit ${id} angle NaN/Inf`);
    assert.ok(Math.hypot(x - b1x, z - b1z) >= unitRadius + obsRadius - 1e-4, `unit ${id} clipped b1`);
    assert.ok(Math.hypot(x - b2x, z - b2z) >= unitRadius + obsRadius - 1e-4, `unit ${id} clipped b2`);
  }

  const sepDist = Math.hypot(world.x[ids[0]] - world.x[ids[1]], world.z[ids[0]] - world.z[ids[1]]);
  assert.ok(sepDist > 0.01, `expected overlapping units to separate, got dist=${sepDist}`);
}

// 7. Regression: 120-degree symmetric obstacle saddle (-3,0 -> 4,0 around obstacle at 0,0) must not stall.
{
  const tileMap = makeDiskMap(6);
  const world = createWorld(16);
  const steer = createSteeringStore(world, tileMap);
  steer.navGrid.addObstacle('center', 0, 0, 0.95);

  const [sx, sz] = hexToWorld(-3, 0, HEX_RADIUS);
  const [gx, gz] = hexToWorld(4, 0, HEX_RADIUS);
  const id = spawnEntity(world, { flags: EntityFlag.MOBILE, x: sx, y: 0, z: sz });
  steer.radii.set(id, 0.30);
  steer.masses.set(id, 1.0);
  steer.speeds.set(id, 2.5);
  steer.turnRates.set(id, 11.5);

  assert.equal(assignSteeredGoal(world, steer, id, gx, gz, { stopRadius: 0.35 }), true);
  for (let tick = 0; tick < 300; tick++) {
    tickSteering(world, steer, 0.05);
  }
  assert.ok(Math.hypot(world.x[id] - gx, world.z[id] - gz) < 0.6, `unit stalled behind center obstacle at (${world.x[id]}, ${world.z[id]})`);
}

// 8. Frame-spread progressive build respects maxCellsPerFrame and matches synchronous output when ready.
{
  const tileMap = makeDiskMap(8, [{ q: -1, r: 0, terrain: 'rock' }, { q: 1, r: 0, terrain: 'rock' }]);
  const nav = createNavGrid(tileMap);
  const syncCache = createFlowFieldCache(nav, { maxFields: 16, maxCellsPerFrame: 0 });
  const spreadCache = createFlowFieldCache(nav, { maxFields: 16, maxCellsPerFrame: 40 });

  const refField = syncCache.getField(0, -5, 0.30);
  assert.equal(refField.ready, true);

  const partial = spreadCache.requestField(0, -5, 0.30, { factionId: 'proto' });
  assert.ok(partial !== null);
  assert.equal(partial.ready, false, '40-cell budget must not finish a 215-cell map in 0 steps');
  assert.equal(spreadCache.getStats().pending, 1);

  let frames = 0;
  while (!partial.ready && frames < 40) {
    const stepRes = spreadCache.stepBuildBudget();
    assert.ok(stepRes.cellsProcessed <= 40, `processed ${stepRes.cellsProcessed} exceeded budget 40`);
    frames++;
  }
  assert.equal(partial.ready, true, 'progressive field must reach ready state');
  assert.ok(frames >= 4, `expected multi-frame build on 40-cell budget, finished in ${frames}`);
  assert.equal(spreadCache.getStats().pending, 0);

  // Completed progressive field must match synchronous dist and flow vectors exactly.
  for (let i = 0; i < nav.size; i++) {
    assert.equal(partial.dist[i], refField.dist[i], `dist mismatch at cell ${i}`);
    assert.ok(Math.abs(partial.dirX[i] - refField.dirX[i]) < 1e-5, `dirX mismatch at cell ${i}`);
    assert.ok(Math.abs(partial.dirZ[i] - refField.dirZ[i]) < 1e-5, `dirZ mismatch at cell ${i}`);
  }
}

// 9. Per-faction fair budget splits maxCellsPerFrame evenly across active factions without starvation.
{
  const tileMap = makeDiskMap(8);
  const nav = createNavGrid(tileMap);
  const cache = createFlowFieldCache(nav, { maxFields: 32, maxCellsPerFrame: 60 });

  // Flood 'proto' with 6 distinct destinations first, then enqueue 2 for 'red'.
  for (let i = -3; i < 3; i++) {
    cache.requestField(i, -4, 0.30, { factionId: 'proto' });
  }
  cache.requestField(0, 4, 0.30, { factionId: 'red' });
  cache.requestField(1, 4, 0.30, { factionId: 'red' });

  const step1 = cache.stepBuildBudget();
  assert.ok(step1.cellsProcessed <= 60, `exceeded total budget: ${step1.cellsProcessed}`);
  assert.ok(step1.byFaction.proto >= 29 && step1.byFaction.proto <= 31, `expected ~30 cells for proto, got ${step1.byFaction.proto}`);
  assert.ok(step1.byFaction.red >= 29 && step1.byFaction.red <= 31, `expected ~30 cells for red, got ${step1.byFaction.red}`);
}

// 10. setBuildBudget toggles cleanly between sync (0 / Infinity) and frame-spread budgets.
{
  const tileMap = makeDiskMap(8);
  const nav = createNavGrid(tileMap);
  const cache = createFlowFieldCache(nav, { maxFields: 16, maxCellsPerFrame: 50 });

  cache.setBuildBudget(0); // synchronous mode
  const fSync = cache.requestField(2, 2, 0.30, { factionId: 'proto' });
  assert.equal(fSync.ready, true, 'budget 0 must complete synchronously');

  cache.setBuildBudget(30); // back to frame-spread
  const fAsync = cache.requestField(-2, -2, 0.30, { factionId: 'proto' });
  assert.equal(fAsync.ready, false, 'budget 30 must defer completion across frames');
}

// 11. Steering with tight frame-spread budget moves 40 scattered units smoothly without NaN or freeze.
{
  const tileMap = makeDiskMap(8);
  const world = createWorld(64);
  const steer = createSteeringStore(world, tileMap, { maxFields: 48, maxCellsPerFrame: 80 });

  const unitIds = [];
  for (let i = 0; i < 40; i++) {
    const [sx, sz] = hexToWorld((i % 5) - 2, 4, HEX_RADIUS);
    const id = spawnEntity(world, {
      flags: EntityFlag.MOBILE,
      team: (i % 2) + 1,
      x: sx + (i % 3) * 0.2,
      y: 0,
      z: sz + Math.floor(i / 10) * 0.2,
    });
    steer.radii.set(id, 0.30);
    steer.masses.set(id, 1.0);
    steer.speeds.set(id, 2.5);
    steer.turnRates.set(id, 11.5);
    unitIds.push(id);

    const gq = (i % 7) - 3;
    const gr = -4 + (i % 4);
    const [gx, gz] = hexToWorld(gq, gr, HEX_RADIUS);
    assignSteeredGoal(world, steer, id, gx, gz, { factionId: i % 2 === 0 ? 'proto' : 'red' });
  }

  assert.ok(steer.flowCache.getStats().pending > 0, '40 scattered goals should queue pending builds');

  for (let tick = 0; tick < 120; tick++) {
    tickSteering(world, steer, 0.05);
  }

  assert.equal(steer.flowCache.getStats().pending, 0, 'all queued flow fields must finish draining');
  for (let i = 0; i < unitIds.length; i++) {
    const id = unitIds[i];
    assert.ok(Number.isFinite(world.x[id]) && Number.isFinite(world.z[id]), `unit ${id} NaN under frame-spread`);
  }
}

console.log('STEERING & FLOW FIELD TESTS PASSED');
