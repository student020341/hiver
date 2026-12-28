// Pure DOM-free trigger, unlock, highlight, and wiki/tip state machine.
// Shared between sandbox/ prototypes and game/ onboarding HUD.

function eventKey(type, id = '') {
  return id ? `${type}:${id}` : type;
}

// Check whether a single trigger descriptor matches the emitted event and current state.
function matchesTrigger(trigger, event, state) {
  if (!trigger) return false;
  if (trigger.type === 'initial') return false;
  if (trigger.type === 'event') {
    if (trigger.event !== event.type) return false;
    if (trigger.id && trigger.id !== event.id) return false;
    return true;
  }
  if (trigger.type === 'all') {
    return Array.isArray(trigger.of) && trigger.of.every((sub) => {
      if (sub.type === 'unlocked') return state.unlocked.has(sub.id);
      if (sub.type === 'interacted') return state.interacted.has(sub.id);
      if (sub.type === 'event') return state.seenEvents.has(eventKey(sub.event, sub.id));
      return false;
    });
  }
  return false;
}

// Create an unlock/tip engine from declarative feature entries.
// Each entry: { id, title, group, tags, key, summary, where, unlockOn, dismissOn, cueLabel }
export function createUnlockEngine(entries) {
  const byId = new Map();
  const order = [];
  for (const raw of entries) {
    const entry = {
      ...raw,
      tags: Array.isArray(raw.tags) ? [...raw.tags] : [],
      unlockOn: raw.unlockOn || null,
      dismissOn: raw.dismissOn || null,
    };
    byId.set(entry.id, entry);
    order.push(entry.id);
  }

  const state = {
    unlocked: new Set(),
    highlighted: new Set(),
    interacted: new Set(),
    seenEvents: new Set(),
    tipOrder: [],
    lastCue: null,
  };

  // Unlock a feature idempotently, placing it into the highlight set and tip log.
  function grant(id, { silent = false } = {}) {
    const entry = byId.get(id);
    if (!entry || state.unlocked.has(id)) return false;
    state.unlocked.add(id);
    state.tipOrder.push(id);
    if (!silent) {
      state.highlighted.add(id);
      state.lastCue = { id, seq: (state.lastCue ? state.lastCue.seq + 1 : 1) };
    }
    return true;
  }

  // Seed initial features marked unlockOn.type === 'initial'.
  function seedInitial() {
    for (const id of order) {
      const entry = byId.get(id);
      if (entry.unlockOn && entry.unlockOn.type === 'initial') {
        grant(id);
      }
    }
  }

  // Mark an entry as interacted with and dismiss its active highlight ring.
  function dismiss(id) {
    if (!byId.has(id)) return false;
    const hadHighlight = state.highlighted.delete(id);
    const wasNew = !state.interacted.has(id);
    state.interacted.add(id);
    return hadHighlight || wasNew;
  }

  // Emit a user/world event, dismissing matching highlights and triggering dependent unlocks.
  function emit(type, payload = {}) {
    const event = { type, id: payload.id || '' };
    state.seenEvents.add(event.type);
    if (event.id) state.seenEvents.add(eventKey(event.type, event.id));

    const dismissed = [];
    const unlocked = [];

    for (const id of order) {
      const entry = byId.get(id);
      if (state.unlocked.has(id) && state.highlighted.has(id)) {
        if (matchesTrigger(entry.dismissOn, event, state)) {
          dismiss(id);
          dismissed.push(id);
        }
      }
    }

    // Re-evaluate until fixed point so chained "all of" triggers settle in one step.
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of order) {
        if (state.unlocked.has(id)) continue;
        const entry = byId.get(id);
        if (matchesTrigger(entry.unlockOn, event, state)) {
          if (grant(id)) {
            unlocked.push(id);
            changed = true;
          }
        }
      }
    }

    return { unlocked, dismissed };
  }

  // Unlock every registered feature immediately without active highlight noise.
  function unlockAll() {
    const added = [];
    for (const id of order) {
      if (grant(id, { silent: true })) added.push(id);
      state.highlighted.delete(id);
      state.interacted.add(id);
    }
    return added;
  }

  // Replay the highlight cue on an already-unlocked item.
  function replayCue(id) {
    if (!state.unlocked.has(id)) return false;
    state.highlighted.add(id);
    state.lastCue = { id, seq: (state.lastCue ? state.lastCue.seq + 1 : 1) };
    return true;
  }

  // Return all unlocked wiki entries filtered by optional tag and search query.
  function queryTips({ tag = 'all', search = '' } = {}) {
    const q = search.trim().toLowerCase();
    return state.tipOrder
      .map((id) => byId.get(id))
      .filter((entry) => {
        if (!entry) return false;
        if (tag && tag !== 'all' && !entry.tags.includes(tag)) return false;
        if (!q) return true;
        const hay = `${entry.title} ${entry.summary} ${entry.where} ${entry.key || ''} ${entry.tags.join(' ')}`.toLowerCase();
        return hay.includes(q);
      });
  }

  // Collect all distinct tags present on currently unlocked tips.
  function getUnlockedTags() {
    const tags = new Set();
    for (const id of state.tipOrder) {
      const entry = byId.get(id);
      if (entry) entry.tags.forEach((t) => tags.add(t));
    }
    return Array.from(tags).sort();
  }

  // Reset engine back to the initial blank/prompted state.
  function reset() {
    state.unlocked.clear();
    state.highlighted.clear();
    state.interacted.clear();
    state.seenEvents.clear();
    state.tipOrder = [];
    state.lastCue = null;
    seedInitial();
  }

  // Serialize state to a plain JSON-safe object for IndexedDB persistence.
  function exportState() {
    return {
      unlocked: Array.from(state.unlocked),
      highlighted: Array.from(state.highlighted),
      interacted: Array.from(state.interacted),
      seenEvents: Array.from(state.seenEvents),
      tipOrder: [...state.tipOrder],
    };
  }

  // Restore serialized state, ignoring any unknown legacy entry ids.
  function importState(raw) {
    if (!raw || typeof raw !== 'object') return false;
    state.unlocked.clear();
    state.highlighted.clear();
    state.interacted.clear();
    state.seenEvents.clear();
    state.tipOrder = [];
    state.lastCue = null;

    for (const id of raw.unlocked || []) {
      if (byId.has(id)) state.unlocked.add(id);
    }
    for (const id of raw.highlighted || []) {
      if (byId.has(id) && state.unlocked.has(id)) state.highlighted.add(id);
    }
    for (const id of raw.interacted || []) {
      if (byId.has(id)) state.interacted.add(id);
    }
    for (const ev of raw.seenEvents || []) {
      if (typeof ev === 'string') state.seenEvents.add(ev);
    }
    for (const id of raw.tipOrder || []) {
      if (byId.has(id) && state.unlocked.has(id) && !state.tipOrder.includes(id)) {
        state.tipOrder.push(id);
      }
    }
    // Guarantee initial entries remain present if a save pre-dates the guide.
    if (state.unlocked.size === 0) seedInitial();
    return true;
  }

  // Return the most recently unlocked still-highlighted entry.
  function getActiveHighlight() {
    for (let i = state.tipOrder.length - 1; i >= 0; i--) {
      const id = state.tipOrder[i];
      if (state.highlighted.has(id)) return byId.get(id);
    }
    return null;
  }

  seedInitial();

  return {
    getEntry: (id) => byId.get(id) || null,
    isUnlocked: (id) => state.unlocked.has(id),
    isHighlighted: (id) => state.highlighted.has(id),
    isInteracted: (id) => state.interacted.has(id),
    getActiveHighlight,
    getUnlockedTags,
    queryTips,
    emit,
    dismiss,
    grant,
    unlockAll,
    replayCue,
    reset,
    exportState,
    importState,
    getSnapshot: () => ({
      unlocked: Array.from(state.unlocked),
      highlighted: Array.from(state.highlighted),
      interacted: Array.from(state.interacted),
      tipOrder: [...state.tipOrder],
      total: order.length,
    }),
  };
}
