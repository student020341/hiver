// Pure Node tests for headless game/logistics.js invariants.
// Run with: node tests/logistics.test.mjs

import assert from 'node:assert/strict';
import { HEX_RADIUS, hexToWorld } from '../core/hex.js';
import { ProtoKind, PROTO_ARCHETYPES } from '../game/data/proto.js';
import {
  BUILD_BASE_COST,
  createLogisticsSim,
  tickLogistics,
  spawnScout,
  spawnBase,
  spawnCrystalNode,
  spawnLooseDrop,
  registerRespawnGroup,
  markEntities,
  draftUnits,
  undraftUnits,
  orderBuildBase,
  flushAllBases,
  addBaseStored,
  getTotalBag,
} from '../game/logistics.js';

const TEST_MAP = {
  id: 'test/logistics',
  scene: 'proto-logistics',
  disk: { radius: 6, terrain: 'ground' },
  overrides: [],
  zones: [],
  entities: [],
};

// Sum every crystal and meat unit across bank, nodes, loose drops, scouts, and bases.
function totalWorldResources(sim) {
  let sum = sim.bank.crystal + sim.bank.meat;
  const { world } = sim;
  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 0) continue;
    const kind = world.kind[i];
    if (kind === ProtoKind.CRYSTAL || kind === ProtoKind.LOOSE) {
      sum += world.stored[i];
    } else if (kind === ProtoKind.SCOUT || kind === ProtoKind.BASE) {
      sum += getTotalBag(sim.bags.get(i));
    }
  }
  return sum;
}

// Advance simulation in fixed steps.
function runTicks(sim, seconds, dt = 0.05, onStep = null) {
  const steps = Math.round(seconds / dt);
  for (let i = 0; i < steps; i++) {
    tickLogistics(sim, dt);
    if (onStep) onStep(sim, i);
  }
}

// 1. Resource conservation across harvesting crystals, hauling loose items, depositing, and flushing bases.
{
  const sim = createLogisticsSim(TEST_MAP, { populateDefault: false });
  spawnBase(sim, 0, 0, { storageCap: 200, label: 'Base 1' });
  const cNode = spawnCrystalNode(sim, 2, 0, 30);
  const [lx1, lz1] = hexToWorld(-2, 0, HEX_RADIUS);
  const [lx2, lz2] = hexToWorld(-2, 1, HEX_RADIUS);
  const l1 = spawnLooseDrop(sim, lx1, lz1, 'crystal', 10);
  const l2 = spawnLooseDrop(sim, lx2, lz2, 'meat', 10);

  const [sx1, sz1] = hexToWorld(0, 1, HEX_RADIUS);
  const [sx2, sz2] = hexToWorld(-1, 1, HEX_RADIUS);
  spawnScout(sim, sx1, sz1, 0);
  spawnScout(sim, sx2, sz2, 0);

  const expectedTotal = 50;
  assert.equal(totalWorldResources(sim), expectedTotal);

  markEntities(sim, [cNode], 'gather');
  markEntities(sim, [l1, l2], 'haul');

  runTicks(sim, 25, 0.05, () => {
    assert.equal(totalWorldResources(sim), expectedTotal);
  });

  flushAllBases(sim);
  assert.equal(sim.bank.crystal, 40);
  assert.equal(sim.bank.meat, 10);
  assert.equal(totalWorldResources(sim), expectedTotal);
  assert.equal(sim.world.alive[cNode], 0);
  assert.equal(sim.world.alive[l1], 0);
  assert.equal(sim.world.alive[l2], 0);
}

// 2. Base capacity reservation & furthest-first redirect when Base A fills while haulers are en route.
{
  const sim = createLogisticsSim(TEST_MAP, { populateDefault: false });
  const baseA = spawnBase(sim, 0, 0, { storageCap: 20, label: 'Base A' });
  const baseB = spawnBase(sim, 4, 0, { storageCap: 100, label: 'Base B' });

  const [s1x, s1z] = hexToWorld(0, 2, HEX_RADIUS); // ~3.46 from A, ~6.00 from B
  const [s2x, s2z] = hexToWorld(-3, 0, HEX_RADIUS); // ~5.20 from A, ~12.12 from B
  const s1 = spawnScout(sim, s1x, s1z, 0);
  const s2 = spawnScout(sim, s2x, s2z, 0);

  sim.bags.get(s1).crystal = 10;
  sim.world.cargo[s1] = 10;
  sim.bags.get(s2).crystal = 10;
  sim.world.cargo[s2] = 10;

  undraftUnits(sim, [s1, s2]);
  tickLogistics(sim, 0.05);

  assert.equal(sim.jobs.get(s1).phase, 'to_deposit');
  assert.equal(sim.jobs.get(s1).targetId, baseA);
  assert.equal(sim.jobs.get(s2).phase, 'to_deposit');
  assert.equal(sim.jobs.get(s2).targetId, baseA);
  assert.equal(sim.zones.getIncomingReserved(baseA), 20);
  assert.equal(sim.zones.getFreeSpace(baseA), 0);

  // External drop adds 10 into Base A -> over capacity by 10 -> redirects furthest hauler (s2) only.
  const redirected = addBaseStored(sim, baseA, 'crystal', 10);
  assert.deepEqual(redirected, [s2]);

  // Next tick processes high-lane redirect so s2 switches to Base B.
  tickLogistics(sim, 0.05);
  assert.ok(sim.stats.redirects >= 1);
  assert.equal(sim.jobs.get(s1).targetId, baseA);
  assert.equal(sim.jobs.get(s2).phase, 'to_deposit');
  assert.equal(sim.jobs.get(s2).targetId, baseB);

  runTicks(sim, 15, 0.05);
  assert.equal(sim.bases.get(baseA).bag.crystal, 20);
  assert.equal(sim.bases.get(baseB).bag.crystal, 10);
  assert.equal(sim.zones.getIncomingReserved(baseA), 0);
  assert.equal(sim.zones.getIncomingReserved(baseB), 0);
  assert.equal(totalWorldResources(sim), 30);
}

// 3. Drafting releases mark claim & deposit reservation; undrafting obeys partial-cargo rule.
{
  const sim = createLogisticsSim(TEST_MAP, { populateDefault: false });
  const baseId = spawnBase(sim, 0, 0, { storageCap: 100 });
  const [lx, lz] = hexToWorld(3, 0, HEX_RADIUS);
  const looseId = spawnLooseDrop(sim, lx, lz, 'crystal', 10);
  const crystalId = spawnCrystalNode(sim, -2, 0, 60);
  const [sx, sz] = hexToWorld(0, 2, HEX_RADIUS);
  const s1 = spawnScout(sim, sx, sz, 0);

  markEntities(sim, [looseId], 'haul');
  tickLogistics(sim, 0.05);
  assert.equal(sim.zones.getOpenMarks('haul').length, 0);

  draftUnits(sim, [s1]);
  assert.equal(sim.zones.isDrafted(s1), true);
  assert.equal(sim.zones.getOpenMarks('haul').length, 1);

  // Deposit reservation released immediately on draft.
  sim.bags.get(s1).crystal = 10;
  sim.world.cargo[s1] = 10;
  undraftUnits(sim, [s1]);
  tickLogistics(sim, 0.05);
  assert.equal(sim.jobs.get(s1).phase, 'to_deposit');
  assert.equal(sim.zones.getIncomingReserved(baseId), 10);

  draftUnits(sim, [s1]);
  assert.equal(sim.zones.getIncomingReserved(baseId), 0);

  // Clear haul mark, expose gather mark; partial cargo (10/20) obeys Haul>Gather vs Gather>Haul.
  markEntities(sim, [looseId], null);
  markEntities(sim, [crystalId], 'gather');

  undraftUnits(sim, [s1]);
  tickLogistics(sim, 0.05);
  assert.equal(sim.jobs.get(s1).phase, 'to_deposit');

  draftUnits(sim, [s1]);
  sim.zones.setUnitTypePriority('scout', { order: ['gather', 'haul', 'combat'] });
  undraftUnits(sim, [s1]);
  tickLogistics(sim, 0.05);
  assert.equal(sim.jobs.get(s1).phase, 'to_gather');
  assert.equal(sim.jobs.get(s1).targetId, crystalId);
}

// 4. Group depletion -> 3.0s delay -> clean respawn for both loose drops and crystal nodes.
{
  const sim = createLogisticsSim(TEST_MAP, { populateDefault: false, autoMarkRespawns: true });
  spawnBase(sim, 0, 0, { storageCap: 200 });

  const looseGroup = registerRespawnGroup(sim, {
    id: 'test-loose',
    kind: 'loose',
    cells: [[-2, 0]],
    count: 2,
    amount: 10,
    respawnDelay: 3.0,
    autoMark: true,
    spawnNow: true,
  });
  const crystalGroup = registerRespawnGroup(sim, {
    id: 'test-crystal',
    kind: 'crystal',
    cells: [[2, 0]],
    count: 1,
    amount: 20,
    respawnDelay: 3.0,
    autoMark: true,
    spawnNow: true,
  });

  assert.equal(looseGroup.alive, 2);
  assert.equal(crystalGroup.alive, 1);

  const [s1x, s1z] = hexToWorld(-1, 0, HEX_RADIUS);
  const [s2x, s2z] = hexToWorld(1, 0, HEX_RADIUS);
  spawnScout(sim, s1x, s1z, 0);
  spawnScout(sim, s2x, s2z, 0);

  let looseDepletedAt = null;
  let crystalDepletedAt = null;
  let looseRespawnedAfter = null;
  let crystalRespawnedAfter = null;

  for (let i = 0; i < 400; i++) {
    tickLogistics(sim, 0.05);

    if (looseDepletedAt === null && looseGroup.alive === 0) {
      looseDepletedAt = sim.time;
      assert.ok(looseGroup.timer > 2.9 && looseGroup.timer <= 3.0);
    } else if (looseDepletedAt !== null && looseRespawnedAfter === null && looseGroup.alive === 2) {
      looseRespawnedAfter = sim.time - looseDepletedAt;
    }

    if (crystalDepletedAt === null && crystalGroup.alive === 0) {
      crystalDepletedAt = sim.time;
      assert.ok(crystalGroup.timer > 2.9 && crystalGroup.timer <= 3.0);
    } else if (crystalDepletedAt !== null && crystalRespawnedAfter === null && crystalGroup.alive === 1) {
      crystalRespawnedAfter = sim.time - crystalDepletedAt;
    }

    if (looseRespawnedAfter !== null && crystalRespawnedAfter !== null) break;
  }

  assert.ok(looseDepletedAt !== null, 'Loose group should deplete completely.');
  assert.ok(crystalDepletedAt !== null, 'Crystal group should deplete completely.');
  assert.ok(looseRespawnedAfter !== null && looseRespawnedAfter >= 2.95, 'Loose group should respawn after ~3.0s delay.');
  assert.ok(crystalRespawnedAfter !== null && crystalRespawnedAfter >= 2.95, 'Crystal group should respawn after ~3.0s delay.');
  assert.ok(sim.markKinds.size > 0, 'Respawned items should be auto-marked.');
}

// 5. Scout builds a new Base, bumping navGrid.obstacleVersion and unblocking waiting full-cargo scouts.
{
  const sim = createLogisticsSim(TEST_MAP, { populateDefault: false });
  const baseA = spawnBase(sim, 0, 0, { storageCap: 10, label: 'Base A' });
  addBaseStored(sim, baseA, 'crystal', 10);

  const [wx, wz] = hexToWorld(-2, 0, HEX_RADIUS);
  const waiter = spawnScout(sim, wx, wz, 0);
  sim.bags.get(waiter).crystal = 10;
  sim.world.cargo[waiter] = 10;
  undraftUnits(sim, [waiter]);
  tickLogistics(sim, 0.05);
  assert.equal(sim.jobs.get(waiter).phase, 'wait_deposit');

  const [bx, bz] = hexToWorld(2, 1, HEX_RADIUS);
  const builder = spawnScout(sim, bx, bz, 0);
  sim.bank.crystal = BUILD_BASE_COST;
  const v0 = sim.steer.navGrid.obstacleVersion;

  const orderRes = orderBuildBase(sim, builder, 3, 0, { free: false, storageCap: 200 });
  assert.equal(orderRes.ok, true);
  assert.equal(sim.bank.crystal, 0);
  assert.equal(sim.zones.isDrafted(builder), true);

  runTicks(sim, 15, 0.05);

  assert.ok(sim.steer.navGrid.obstacleVersion > v0);
  assert.equal(sim.bases.size, 2);
  assert.equal(sim.zones.isDrafted(builder), false);

  let newBase = null;
  for (const b of sim.bases.values()) {
    if (b.id !== baseA) newBase = b;
  }
  assert.ok(newBase !== null);
  const baseArch = PROTO_ARCHETYPES[ProtoKind.BASE];
  const scoutArch = PROTO_ARCHETYPES[ProtoKind.SCOUT];
  const builderDist = Math.hypot(sim.world.x[builder] - newBase.x, sim.world.z[builder] - newBase.z);
  assert.ok(builderDist >= baseArch.steerRadius + scoutArch.steerRadius);

  assert.equal(getTotalBag(sim.bags.get(waiter)), 0);
  assert.equal(newBase.bag.crystal, 10);
}

console.log('LOGISTICS TESTS PASSED');
