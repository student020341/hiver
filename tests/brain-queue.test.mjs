// Pure Node tests for core/brain-queue.js.
// Run with: node tests/brain-queue.test.mjs

import assert from 'node:assert/strict';
import { createBrainScheduler } from '../core/brain-queue.js';

// 1. Overage carry-over absorbs burst past maxQueued and drains FIRST on next frame.
{
  const q = createBrainScheduler({
    highBudget: 10,
    bgBudget: 2,
    bgFloor: 1,
    maxQueuedHigh: 4,
    maxQueuedBg: 4,
    overageCapHigh: 2,
    overageCapBg: 2,
    highJitterSec: [0.15, 0.4],
    bgJitterSec: [1.0, 2.0],
    rng: () => 0.5,
  });

  // 4 into main high, 2 into next-frame overage, 7th rejects with fast high jitter (0.275s).
  for (let i = 0; i < 4; i++) assert.deepEqual(q.enqueue('proto', 'high', `m${i}`), { accepted: true, overage: false, retryDelay: 0 });
  for (let i = 0; i < 2; i++) assert.deepEqual(q.enqueue('proto', 'high', `o${i}`), { accepted: true, overage: true, retryDelay: 0 });
  const rejH = q.enqueue('proto', 'high', 'drop');
  assert.equal(rejH.accepted, false);
  assert.ok(Math.abs(rejH.retryDelay - 0.275) < 1e-9);

  // Frame 1 drains the 4 main high items and promotes o0/o1 into front-served overage.
  const f1 = [];
  const c1 = q.drainFaction('proto', (req, prio) => f1.push(`${prio}:${req}`));
  assert.deepEqual(c1, { high: 4, background: 0 });
  assert.deepEqual(f1, ['high:m0', 'high:m1', 'high:m2', 'high:m3']);

  // Enqueue a fresh item on frame 2: promoted overage o0/o1 must drain BEFORE fresh.
  q.enqueue('proto', 'high', 'fresh');
  const f2 = [];
  q.drainFaction('proto', (req, prio) => f2.push(`${prio}:${req}`));
  assert.deepEqual(f2, ['high:o0', 'high:o1', 'high:fresh']);

  // Background rejection uses the longer 1.0-2.0s jitter (1.5s at rng=0.5).
  for (let i = 0; i < 6; i++) assert.equal(q.enqueue('proto', 'background', `b${i}`).accepted, true);
  const rejB = q.enqueue('proto', 'background', 'bdrop');
  assert.equal(rejB.accepted, false);
  assert.ok(Math.abs(rejB.retryDelay - 1.5) < 1e-9);
}

// 2. Spare-capacity rollover feeds unused high budget into background; bgFloor prevents starvation.
{
  const q = createBrainScheduler({
    highBudget: 6,
    bgBudget: 2,
    bgFloor: 2,
    maxQueuedHigh: 20,
    maxQueuedBg: 20,
  });

  for (let i = 0; i < 2; i++) q.enqueue('proto', 'high', `h${i}`);
  for (let i = 0; i < 10; i++) q.enqueue('proto', 'background', `b${i}`);

  // Unused high budget = 4 -> bg gets 2 (base) + 4 (rollover) = 6 total.
  const got = q.drainFaction('proto', () => {});
  assert.deepEqual(got, { high: 2, background: 6 });

  // Saturate high lane: bgFloor (2) still processes.
  for (let i = 0; i < 10; i++) q.enqueue('proto', 'high', `hs${i}`);
  const got2 = q.drainFaction('proto', () => {});
  assert.deepEqual(got2, { high: 6, background: 2 });
}

// 3. Per-faction isolation prevents one swarm from starving another faction.
{
  const q = createBrainScheduler({ highBudget: 2, bgBudget: 0, bgFloor: 0, maxQueuedHigh: 5, overageCapHigh: 0 });
  for (let i = 0; i < 5; i++) q.enqueue('phage', 'high', i);
  assert.equal(q.enqueue('phage', 'high', 99).accepted, false);
  assert.equal(q.enqueue('rig', 'high', 'order').accepted, true);
}

console.log('BRAIN QUEUE TESTS PASSED');
