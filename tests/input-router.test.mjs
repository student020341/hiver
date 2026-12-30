// Pure Node tests for core/input-router.js and core/control-groups.js.
// Run with: node tests/input-router.test.mjs

import assert from 'node:assert/strict';
import { createInputRouter } from '../core/input-router.js';
import {
  createControlGroups,
  assignControlGroup,
  recallControlGroup,
  mergeControlGroup,
  getPopulatedControlGroups,
  computeGroupCentroid,
  createDoubleTapTracker,
} from '../core/control-groups.js';
import { EntityKind, EntityFlag, createWorld, spawnEntity, destroyEntity } from '../core/ecs.js';

// 1. Mode gatekeeper prevents overlay keys from falling through to world.
{
  const router = createInputRouter('world');
  const log = [];

  router.registerGlobalKey((code) => {
    if (code === 'Tab') {
      if (router.isModeActive('menu')) router.popMode('menu');
      else router.pushMode('menu');
      return true;
    }
    return false;
  });
  router.registerMode('world', {
    onKey: (code) => { log.push(`world:${code}`); return true; },
  });
  router.registerMode('menu', {
    onKey: (code) => {
      if (code === 'KeyX' || code === 'Escape') {
        router.popMode('menu');
        log.push(`menu-close:${code}`);
        return true;
      }
      return false;
    },
    blockFallthrough: true,
  });

  // World receives keys when no overlay is open.
  assert.deepEqual(router.dispatchKey('KeyG'), { handled: true, mode: 'world' });
  // Tab opens menu; KeyX closes menu without leaking to world; KeyG is blocked.
  assert.deepEqual(router.dispatchKey('Tab'), { handled: true, mode: 'global' });
  assert.equal(router.getActiveMode(), 'menu');
  assert.deepEqual(router.dispatchKey('KeyG'), { handled: false, mode: 'menu', blocked: true });
  assert.deepEqual(router.dispatchKey('KeyX'), { handled: true, mode: 'menu' });
  assert.equal(router.getActiveMode(), 'world');
  assert.deepEqual(log, ['world:KeyG', 'menu-close:KeyX']);
}

// 2. Control groups assign, recall, merge, prune dead entities, and compute centroid.
{
  const w = createWorld(8);
  const a = spawnEntity(w, { kind: EntityKind.DRONE, flags: EntityFlag.MOBILE, x: 0, y: 0, z: 0 });
  const b = spawnEntity(w, { kind: EntityKind.DRONE, flags: EntityFlag.MOBILE, x: 2, y: 0, z: 4 });
  const c = spawnEntity(w, { kind: EntityKind.DRONE, flags: EntityFlag.MOBILE, x: 6, y: 0, z: 0 });

  const groups = createControlGroups();
  assert.deepEqual(assignControlGroup(groups, 1, [a, b, a], w), [a, b]);
  assert.deepEqual(assignControlGroup(groups, 2, [c], w), [c]);
  assert.deepEqual(getPopulatedControlGroups(groups, w), [
    { slot: 1, count: 2 },
    { slot: 2, count: 1 },
  ]);
  assert.deepEqual(computeGroupCentroid(w, recallControlGroup(groups, 1, w)), [1, 2]);
  assert.deepEqual(mergeControlGroup(groups, 2, [a], w), [a, c]);

  destroyEntity(w, b);
  assert.deepEqual(recallControlGroup(groups, 1, w), [a]);
  assert.deepEqual(getPopulatedControlGroups(groups, w), [
    { slot: 1, count: 1 },
    { slot: 2, count: 1 },
  ]);
  destroyEntity(w, a);
  assert.deepEqual(recallControlGroup(groups, 1, w), []);
  assert.deepEqual(getPopulatedControlGroups(groups, w), [{ slot: 2, count: 1 }]);
}

// 3. Double-tap tracker fires only on matching slot inside time window.
{
  const dt = createDoubleTapTracker(300);
  assert.equal(dt.register(1, 100), false);
  assert.equal(dt.register(1, 350), true);
  assert.equal(dt.register(1, 450), false);
  assert.equal(dt.register(2, 500), false);
  assert.equal(dt.register(2, 950), false);
}

console.log('INPUT ROUTER & CONTROL GROUPS TESTS PASSED');
