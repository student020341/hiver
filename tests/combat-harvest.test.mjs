// Pure Node tests for 20% HP-threshold stagger flashes, carcass conversion, multi-resource bags, and extract payload.
// Run with: node tests/combat-harvest.test.mjs

import assert from 'node:assert/strict';
import { EntityKind, EntityFlag, createWorld, attachSparseSet, spawnEntity } from '../core/ecs.js';
import { HEX_RADIUS, hexToWorld } from '../core/hex.js';
import { validateMap } from '../core/map.js';
import {
  DRONE_CARGO_CAP,
  LINGER_CARGO_CAP,
  getOrCreateBag,
  bagTotal,
  addToBag,
  applyThresholdDamage,
  convertDeerToCarcass,
  buildExtractPayload,
} from '../core/sim.js';

// 1. 20% threshold flash: 10 dmg on 50 HP Deer flashes every hit; 3 dmg flashes only on bucket crossings.
{
  const w = createWorld(16);
  const hp = attachSparseSet(w);
  const maxHp = attachSparseSet(w);

  const d1 = spawnEntity(w, { kind: EntityKind.DEER });
  hp.set(d1, 50); maxHp.set(d1, 50);
  let flashes = 0;
  for (let i = 0; i < 5; i++) {
    const r = applyThresholdDamage(w, hp, maxHp, d1, 10);
    if (r.flashed) flashes++;
    if (i === 4) assert.equal(r.killed, true);
  }
  assert.equal(flashes, 5, '10 dmg on 50 HP should flash every single hit');

  assert.equal(convertDeerToCarcass(w, d1, hp, 60), true);
  assert.ok((w.flags[d1] & EntityFlag.HARVESTABLE) !== 0);
  assert.equal(w.stored[d1], 60);
  assert.equal(hp.has(d1), false);

  const d2 = spawnEntity(w, { kind: EntityKind.DEER });
  hp.set(d2, 50); maxHp.set(d2, 50);
  let droneFlashes = 0;
  for (let i = 0; i < 10; i++) {
    if (applyThresholdDamage(w, hp, maxHp, d2, 3).flashed) droneFlashes++;
  }
  // 50 -> 20 crosses 40, 30, 20 => 3 flashes across 10 small bites!
  assert.equal(droneFlashes, 3, `Expected 3 threshold flashes in 10x3 dmg, got ${droneFlashes}`);
}

// 2. Shared multi-resource bag capacity (crystal + meat share one cap).
{
  const w = createWorld(16);
  const bags = attachSparseSet(w, (cap) => new Array(cap));
  const drone = spawnEntity(w, { kind: EntityKind.DRONE, flags: EntityFlag.MOBILE });
  const linger = spawnEntity(w, { kind: EntityKind.LINGER, flags: EntityFlag.MOBILE });

  const dBag = getOrCreateBag(bags, drone);
  assert.equal(addToBag(dBag, 'crystal', 10, DRONE_CARGO_CAP), 10);
  assert.equal(addToBag(dBag, 'meat', 15, DRONE_CARGO_CAP), 10);
  assert.equal(bagTotal(dBag), 20);
  assert.equal(dBag.crystal, 10);
  assert.equal(dBag.meat, 10);

  const lBag = getOrCreateBag(bags, linger);
  assert.equal(addToBag(lBag, 'meat', 15, LINGER_CARGO_CAP), 10);
  assert.equal(bagTotal(lBag), 10);

  // Verify extract payload counts Lingers, Drones, crystal, and meat on the pad.
  // TODO: Decide where shared scenario fixtures should live once the game architecture settles.
  const map = validateMap({
    id: 'missions/combat-intro',
    scene: 'combat-intro',
    title: 'Combat Intro (Hunt)',
    status: 'playable',
    biome: 'grassy',
    disk: { radius: 5, terrain: 'ground' },
    overrides: [
      { q: -4, r: 1, terrain: 'pad' },
      { q: -4, r: 2, terrain: 'pad' },
    ],
    zones: [
      {
        id: 'extract',
        kind: 'extract',
        cells: [[-4, 1], [-4, 2]],
      },
    ],
    entities: [
      { kind: 'drone', q: -3, r: 1 },
      { kind: 'linger', q: -2, r: 1 },
      { kind: 'linger', q: -2, r: 2 },
      { kind: 'linger', q: -3, r: 2 },
      { kind: 'deer', q: 2, r: -2 },
      { kind: 'deer', q: 3, r: 0 },
      { kind: 'deer', q: 1, r: 2 },
    ],
    triggers: [],
    economy: {
      freeDroneFloor: 1,
      startingMinerals: 0,
    },
  }).map;
  const [ex, ez] = hexToWorld(-4, 1, HEX_RADIUS);
  w.x[drone] = ex; w.z[drone] = ez;
  w.x[linger] = ex; w.z[linger] = ez;
  const ext = buildExtractPayload(w, map, bags);
  assert.equal(ext.extracted.drones, 1);
  assert.equal(ext.extracted.lingers, 1);
  assert.equal(ext.extracted.minerals, 10);
  assert.equal(ext.extracted.meat, 20);
}

console.log('ALL COMBAT / THRESHOLD FLASH / MULTI-RESOURCE BAG TESTS PASSED');
