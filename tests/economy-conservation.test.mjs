// Regression test for exact mineral conservation using per-entity FREE_BASE / FREE_MORPH flags.
// Run with: node tests/economy-conservation.test.mjs

import assert from 'node:assert/strict';
import { EntityKind, EntityFlag, createWorld, spawnEntity } from '../core/ecs.js';
import {
  DRONE_COST,
  HIVE_STORAGE_CAP,
  spawnDroneFromHive,
  morphDroneToHive,
  revertHiveToDrone,
  absorbDroneIntoHive,
  settleExtractedHives,
} from '../core/sim.js';
import { createTxLog, formatTxLog } from '../core/txlog.js';

// Repro 1 (exact user report): Free Hub Drone -> free 1st Hive -> mine 150 -> spawn 1 free + 2 paid -> absorb all 3.
// Expected: Hive #1 ends with FULL 150 stored minerals!
{
  const world = createWorld(32);
  const log = createTxLog();

  const d0 = spawnEntity(world, { kind: EntityKind.DRONE, flags: EntityFlag.MOBILE | EntityFlag.FREE_BASE });
  const h1 = morphDroneToHive(world, d0, null, log);
  assert.equal(h1.ok, true);
  assert.ok((world.flags[h1.id] & EntityFlag.FREE_BASE) !== 0);
  assert.ok((world.flags[h1.id] & EntityFlag.FREE_MORPH) !== 0);

  world.stored[h1.id] = 150;
  const d1 = spawnDroneFromHive(world, h1.id, 1, null, log); // free (FREE_BASE)
  const d2 = spawnDroneFromHive(world, h1.id, 1, null, log); // paid (-50)
  const d3 = spawnDroneFromHive(world, h1.id, 1, null, log); // paid (-50)
  assert.equal(d1.wasFree, true);
  assert.equal(d2.wasFree, false);
  assert.equal(d3.wasFree, false);
  assert.equal(world.stored[h1.id], 50);

  absorbDroneIntoHive(world, d1.id, h1.id, null, HIVE_STORAGE_CAP, log);
  absorbDroneIntoHive(world, d2.id, h1.id, null, HIVE_STORAGE_CAP, log);
  absorbDroneIntoHive(world, d3.id, h1.id, null, HIVE_STORAGE_CAP, log);
  assert.equal(world.stored[h1.id], 150, 'must preserve full 150 mined minerals!');

  // Free Hive settles with 0 extra morph refund, returning 1 standby Drone.
  const ext = settleExtractedHives(1, null, log, 0);
  assert.deepEqual(ext, { standbyDrones: 1, mineralRefund: 0, debtPaid: 50 });
  assert.ok(formatTxLog(log).includes('ABSORB_DRONE'));
  console.log(`PASS repro 1 (exact 150 scenario) | stored=${world.stored[h1.id]} | refund=${ext.mineralRefund}`);
}

// Repro 2: Paid Hives ALWAYS refund their full 50 morph cost immediately without buying out free Hive #1.
{
  const world = createWorld(32);
  const d0 = spawnEntity(world, { kind: EntityKind.DRONE, flags: EntityFlag.MOBILE | EntityFlag.FREE_BASE });
  const h1 = morphDroneToHive(world, d0);
  world.stored[h1.id] = 200;

  const d1 = spawnDroneFromHive(world, h1.id, 1); // free (FREE_BASE)
  const d2 = spawnDroneFromHive(world, h1.id, 1); // paid (-50)
  assert.equal(world.stored[h1.id], 150);

  const h2 = morphDroneToHive(world, d1.id); // paid morph (-50), carries FREE_BASE
  const h3 = morphDroneToHive(world, d2.id); // paid morph (-50), paid base
  assert.equal(world.stored[h1.id], 50);

  const r2 = revertHiveToDrone(world, h2.id, null, HIVE_STORAGE_CAP);
  const r3 = revertHiveToDrone(world, h3.id, null, HIVE_STORAGE_CAP);
  assert.equal(r2.refund, 50);
  assert.equal(r3.refund, 50);
  assert.equal(world.stored[h1.id], 150);

  const a1 = absorbDroneIntoHive(world, r2.id, h1.id, null, HIVE_STORAGE_CAP);
  const a2 = absorbDroneIntoHive(world, r3.id, h1.id, null, HIVE_STORAGE_CAP);
  assert.equal(a1.refund, 0, 'free Drone base returns 0');
  assert.equal(a2.refund, DRONE_COST, 'paid Drone base returns 50');
  assert.equal(world.stored[h1.id], 200, 'full 200 mined minerals preserved immediately!');
  console.log(`PASS repro 2 (3-Hive morph/revert/absorb) | stored=${world.stored[h1.id]}`);
}

// Repro 3: Extract settlement with 1 free Hive + 1 paid Hive refunds 50 net minerals + 2 standby Drones.
{
  const s = settleExtractedHives(2, null, null, 1);
  assert.deepEqual(s, { standbyDrones: 2, mineralRefund: 50, debtPaid: 50 });
  console.log(`PASS repro 3 (mixed extract) | ${JSON.stringify(s)}`);
}
