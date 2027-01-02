// Pure Node contract tests for core/piles.js (budgeted corpse decay & dynamic pile merging).
// Run with: node tests/piles.test.mjs

import assert from 'node:assert/strict';
import { createPileSystem } from '../core/piles.js';

// 1. Corpse lifecycle: grace tick -> 10%/tick salvage decay -> 10% floor grace -> auto-remove spilling non-decaying cargo.
{
  const sys = createPileSystem({
    decayIntervalSec: 10,
    initialGraceTicks: 1,
    decayStepRatio: 0.1,
    floorRatio: 0.1,
    floorGraceTicks: 2,
  });

  // Register corpse #10 with 100 meat salvage and 15 crystal carried cargo.
  sys.registerCorpse(10, {
    x: 0,
    z: 0,
    cargo: { crystal: 15, meat: 0 },
    salvage: { crystal: 0, meat: 100 },
  });

  // Tick 1 (10s): initial grace tick -> salvage untouched (still 100).
  let events = sys.stepDecay(10);
  assert.equal(events.expired.length, 0);
  assert.equal(sys.getCorpse(10).salvage.meat, 100);
  assert.equal(sys.getCorpse(10).cargo.crystal, 15);

  // Tick 2 (20s): decays 10% -> 90 meat; cargo untouched.
  sys.stepDecay(10);
  assert.equal(sys.getCorpse(10).salvage.meat, 90);
  assert.equal(sys.getCorpse(10).cargo.crystal, 15);

  // Ticks 3..10 (8 more ticks): decays 90 -> 10 (10% floor).
  for (let i = 0; i < 8; i++) {
    events = sys.stepDecay(10);
    assert.equal(events.expired.length, 0);
  }
  assert.equal(sys.getCorpse(10).salvage.meat, 10);

  // Floor grace tick 1 & 2: holds at 10% floor before removal.
  events = sys.stepDecay(10);
  assert.equal(events.expired.length, 0);
  assert.equal(sys.getCorpse(10).salvage.meat, 10);

  events = sys.stepDecay(10);
  assert.equal(events.expired.length, 0);
  assert.equal(sys.getCorpse(10).salvage.meat, 10);

  // Next tick after floor grace: corpse expires and returns its un-decayed cargo to spill cleanly.
  events = sys.stepDecay(10);
  assert.equal(events.expired.length, 1);
  assert.equal(events.expired[0].id, 10);
  assert.deepEqual(events.expired[0].spillCargo, { crystal: 15, meat: 0 });
  assert.equal(sys.getCorpse(10), null);
}

// 2. Harvesting a corpse pulls non-decaying cargo FIRST, then body/build salvage.
{
  const sys = createPileSystem();
  sys.registerCorpse(20, {
    x: 1,
    z: 1,
    cargo: { crystal: 12, meat: 3 },
    salvage: { crystal: 25, meat: 40 },
  });

  // First harvest of 10 pulls strictly from cargo (10 crystal), salvage untouched.
  const h1 = sys.harvestCorpse(20, 10);
  assert.equal(h1.taken.crystal, 10);
  assert.equal(h1.taken.meat, 0);
  assert.equal(h1.depleted, false);
  assert.equal(sys.getCorpse(20).salvage.crystal, 25);
  assert.equal(sys.getCorpse(20).salvage.meat, 40);

  // Second harvest of 10 finishes remaining cargo (2 crystal, 3 meat) + takes 5 from salvage.
  const h2 = sys.harvestCorpse(20, 10);
  assert.equal(h2.totalTaken, 10);
  assert.equal(sys.getCorpse(20).cargo.crystal, 0);
  assert.equal(sys.getCorpse(20).cargo.meat, 0);
  assert.equal(sys.getCorpse(20).salvage.crystal + sys.getCorpse(20).salvage.meat, 60);

  // Harvesting the rest depletes and removes the corpse.
  const h3 = sys.harvestCorpse(20, 100);
  assert.equal(h3.totalTaken, 60);
  assert.equal(h3.depleted, true);
  assert.equal(sys.getCorpse(20), null);
}

// 3. Budgeted pile merging combines nearby dynamic loose drops (same resource), ignores static nodes,
//    and merges settled corpses without exceeding maxScanPerFrame.
{
  const sys = createPileSystem({
    looseMergeRadius: 1.2,
    corpseMergeRadius: 1.6,
    maxScanPerFrame: 2,
    corpseSettleTicks: 1,
  });

  // Dynamic loose drops: 101 & 102 (crystal, close) should merge; 103 (meat, close) stays separate;
  // 104 (static crystal, close) must NEVER merge; 105 (crystal, far) stays separate.
  sys.registerLoose(101, { x: 0, z: 0, resource: 'crystal', amount: 10, isStatic: false });
  sys.registerLoose(102, { x: 0.6, z: 0.2, resource: 'crystal', amount: 15, isStatic: false });
  sys.registerLoose(103, { x: 0.3, z: 0.1, resource: 'meat', amount: 10, isStatic: false });
  sys.registerLoose(104, { x: 0.2, z: 0.0, resource: 'crystal', amount: 50, isStatic: true });
  sys.registerLoose(105, { x: 8.0, z: 0.0, resource: 'crystal', amount: 10, isStatic: false });

  // Run budgeted merge passes; each pass scans at most maxScanPerFrame (2) candidates.
  const mergedLoose = [];
  for (let frame = 0; frame < 6; frame++) {
    const res = sys.stepMergeBudget();
    assert.ok(res.scanned <= 2, `scanned ${res.scanned} exceeded budget 2`);
    mergedLoose.push(...res.looseMerges);
  }

  assert.equal(mergedLoose.length, 1, 'exactly one dynamic crystal pair should merge');
  const m = mergedLoose[0];
  assert.equal(m.amount, 25, 'merged loose pile must conserve exact amount');
  assert.ok(sys.getLoose(103) !== null, 'meat loose drop must not merge with crystal');
  assert.ok(sys.getLoose(104) !== null && sys.getLoose(104).amount === 50, 'static node must never merge');
  assert.ok(sys.getLoose(105) !== null && sys.getLoose(105).amount === 10, 'distant drop must not merge');

  // Corpses: fresh corpses do not merge until settled (after 1 decay tick); once settled, nearby corpses merge.
  sys.registerCorpse(201, { x: 5.0, z: 5.0, cargo: { crystal: 5, meat: 0 }, salvage: { crystal: 0, meat: 60 } });
  sys.registerCorpse(202, { x: 5.8, z: 5.2, cargo: { crystal: 0, meat: 4 }, salvage: { crystal: 10, meat: 40 } });

  // Before settle tick: zero corpse merges.
  const pre = sys.stepMergeBudget();
  assert.equal(pre.corpseMerges.length, 0, 'fresh unsettled corpses should not merge immediately');

  // After 1 grace decay tick, corpses are settled and eligible to merge.
  sys.stepDecay(10);
  const corpseMerges = [];
  for (let frame = 0; frame < 6; frame++) {
    const res = sys.stepMergeBudget();
    assert.ok(res.scanned <= 2);
    corpseMerges.push(...res.corpseMerges);
  }
  assert.equal(corpseMerges.length, 1, 'nearby settled corpses should merge into one salvage pile');
  const survivor = sys.getCorpse(corpseMerges[0].intoId);
  assert.ok(survivor !== null);
  assert.equal(survivor.cargo.crystal, 5);
  assert.equal(survivor.cargo.meat, 4);
  assert.equal(survivor.salvage.crystal, 10);
  assert.equal(survivor.salvage.meat, 100);
}

console.log('PILES & CORPSE DECAY TESTS PASSED');
