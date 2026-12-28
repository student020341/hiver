// Lean invariant test for the sandbox UI unlock/trigger/wiki state machine.
import assert from 'node:assert/strict';
import { createUnlockEngine } from '../core/unlocks.js';

const entries = [
  {
    id: 'master_tray',
    title: 'Master Tray',
    tags: ['ui', 'controls'],
    key: 'Tab',
    summary: 'Open master menu.',
    where: 'Edge nub',
    unlockOn: { type: 'initial' },
    dismissOn: { type: 'event', event: 'tray_opened' },
  },
  {
    id: 'controls',
    title: 'Controls',
    tags: ['controls'],
    key: 'C',
    summary: 'Pan and orbit camera.',
    where: 'Master Tray',
    unlockOn: { type: 'event', event: 'tray_opened' },
    dismissOn: { type: 'event', event: 'controls_used' },
  },
  {
    id: 'wiki',
    title: 'System Wiki',
    tags: ['ui', 'reference'],
    key: 'W',
    summary: 'Searchable tip archive.',
    where: 'Master Tray',
    unlockOn: {
      type: 'all',
      of: [
        { type: 'interacted', id: 'master_tray' },
        { type: 'interacted', id: 'controls' },
      ],
    },
    dismissOn: { type: 'event', event: 'wiki_opened' },
  },
];

const engine = createUnlockEngine(entries);

// Initial state: only master_tray unlocked and highlighted.
assert.deepEqual(engine.getSnapshot().unlocked, ['master_tray']);
assert.equal(engine.getActiveHighlight().id, 'master_tray');

// Opening tray dismisses master_tray and unlocks controls.
const r1 = engine.emit('tray_opened');
assert.deepEqual(r1.dismissed, ['master_tray']);
assert.deepEqual(r1.unlocked, ['controls']);
assert.equal(engine.isHighlighted('master_tray'), false);
assert.equal(engine.isHighlighted('controls'), true);

// Compound `all` trigger unlocks wiki once controls are also interacted with.
const r2 = engine.emit('controls_used');
assert.deepEqual(r2.dismissed, ['controls']);
assert.deepEqual(r2.unlocked, ['wiki']);
assert.equal(engine.getActiveHighlight().id, 'wiki');

// Wiki query filters by tag and text cleanly.
assert.equal(engine.queryTips({ tag: 'ui' }).length, 2);
assert.deepEqual(engine.queryTips({ search: 'archive' }).map((t) => t.id), ['wiki']);
assert.deepEqual(engine.getUnlockedTags(), ['controls', 'reference', 'ui']);

// Replay cue re-highlights without duplicating tip log entries.
engine.emit('wiki_opened');
assert.equal(engine.getActiveHighlight(), null);
assert.equal(engine.replayCue('controls'), true);
assert.equal(engine.getActiveHighlight().id, 'controls');
assert.equal(engine.queryTips().length, 3);

// Reset restores clean initial prompt state.
engine.reset();
assert.deepEqual(engine.getSnapshot().unlocked, ['master_tray']);
assert.deepEqual(engine.getSnapshot().interacted, []);
assert.equal(engine.getActiveHighlight().id, 'master_tray');

// Event with an id still satisfies bare `all` event checks without an id, and state round-trips.
const idEngine = createUnlockEngine([
  {
    id: 'step_a',
    title: 'Step A',
    tags: ['a'],
    unlockOn: { type: 'all', of: [{ type: 'event', event: 'entered', id: 'm1' }, { type: 'event', event: 'collected' }] },
  },
]);
idEngine.emit('entered', { id: 'm1' });
idEngine.emit('collected', { id: 'crystal' });
assert.equal(idEngine.isUnlocked('step_a'), true);
const exported = idEngine.exportState();
const restored = createUnlockEngine([
  {
    id: 'step_a',
    title: 'Step A',
    tags: ['a'],
    unlockOn: { type: 'all', of: [{ type: 'event', event: 'entered', id: 'm1' }, { type: 'event', event: 'collected' }] },
  },
]);
restored.importState(exported);
assert.equal(restored.isUnlocked('step_a'), true);

console.log('unlock-engine invariants passed');
