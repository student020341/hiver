// Pure Node tests for core/zones.js.
// Run with: node tests/zones.test.mjs

import assert from 'node:assert/strict';
import { DEFAULT_JOB_ORDER, createZonesStore } from '../core/zones.js';

// 1. Uniform persisted per-unit-type priorities, epoch bumping, and partial-cargo rule.
{
  const z = createZonesStore();
  assert.deepEqual(z.getEffectiveJobs('scout'), [...DEFAULT_JOB_ORDER]);
  assert.equal(z.decidePartialCargoAction('scout', 5, 20), 'deposit'); // Haul > Gather

  const e0 = z.getPriorityEpoch();
  z.setUnitTypePriority('scout', { order: ['gather', 'haul', 'combat'], enabled: { combat: false } });
  assert.ok(z.getPriorityEpoch() > e0);
  assert.deepEqual(z.getEffectiveJobs('scout'), ['gather', 'haul']);
  assert.equal(z.decidePartialCargoAction('scout', 5, 20), 'gather'); // Gather > Haul w/ room
  assert.equal(z.decidePartialCargoAction('scout', 20, 20), 'deposit'); // Bag full -> deposit

  // Export / import round-trip preserves player settings.
  const z2 = createZonesStore();
  z2.importPriorities(z.exportPriorities());
  assert.deepEqual(z2.getEffectiveJobs('scout'), ['gather', 'haul']);
  assert.deepEqual(z2.getEffectiveJobs('fighter'), ['combat', 'haul', 'gather']);
}

// 2. Combat-mark cargo-eject vs. self-defense (with Combat ON vs OFF).
{
  const z = createZonesStore();
  assert.deepEqual(z.decideCombatReaction('fighter', 'combat-mark', true), { engage: true, ejectCargo: true });
  assert.deepEqual(z.decideCombatReaction('fighter', 'attacked', true), { engage: true, ejectCargo: false });
  z.setUnitTypePriority('scout', { enabled: { combat: false } });
  assert.deepEqual(z.decideCombatReaction('scout', 'combat-mark', true), { engage: false, ejectCargo: false });
  assert.deepEqual(z.decideCombatReaction('scout', 'attacked', true), { engage: false, ejectCargo: false });
}

// 3. Marks, claims, draft release, and deposit base reservations with furthest-first redirect.
{
  const z = createZonesStore();
  z.setMark(10, 'gather');
  z.setMark(11, 'haul');
  assert.equal(z.pickNextMark('scout').job, 'haul');
  assert.equal(z.claimMark(1, 11), true);
  assert.equal(z.claimMark(2, 11), false);

  z.registerDeposit(100, 30, 10); // 20 free
  assert.equal(z.reserveDeposit(1, 100, 10), 10);
  assert.equal(z.getFreeSpace(100), 10);
  assert.equal(z.reserveDeposit(2, 100, 15), 10); // partial reservation clamps to free space
  assert.equal(z.findDepositTarget(5, () => 1), null);

  // Direct dump into base pushes stored to 20 -> over by 10 -> redirects furthest unit (unit 2) only.
  const dists = { 1: 2, 2: 9 };
  const redirected = z.updateDepositStored(100, 20, (uid) => dists[uid]);
  assert.deepEqual(redirected, [2]);
  assert.equal(z.getIncomingReserved(100), 10);

  // Drafting unit 1 immediately releases its mark claim and deposit reservation.
  z.setDrafted(1, true);
  assert.equal(z.isDrafted(1), true);
  assert.equal(z.getIncomingReserved(100), 0);
  assert.equal(z.getOpenMarks('haul').length, 1);
}

console.log('ZONES & RESERVATIONS TESTS PASSED');
