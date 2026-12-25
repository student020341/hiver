// Reusable named Action / Command registry supporting single keys, chords, and Vim-style sequences.
export class ActionRegistry {
  constructor() {
    this.actions = new Map();
    this.bindings = new Map();
    this.defaultBindings = [];
  }

  // Register a named action descriptor: { id, title, group?, description?, execute, isEnabled? }.
  register(action) {
    this.actions.set(action.id, action);
  }

  // Record a default trigger binding and activate it immediately.
  bindDefault(trigger, actionId) {
    this.defaultBindings.push([trigger, actionId]);
    this.bind(trigger, actionId);
  }

  // Bind a trigger string (e.g. 'KeyQ', 'Ctrl+Space', 'KeyW KeyP') to an action ID.
  bind(trigger, actionId) {
    let list = this.bindings.get(trigger);
    if (!list) {
      list = [];
      this.bindings.set(trigger, list);
    }
    if (!list.includes(actionId)) {
      list.push(actionId);
    }
  }

  // Remove a binding for a trigger (or one specific action from a shared trigger).
  unbind(trigger, actionId = null) {
    if (!actionId) {
      this.bindings.delete(trigger);
      return;
    }
    const list = this.bindings.get(trigger);
    if (!list) return;
    const next = list.filter((id) => id !== actionId);
    if (next.length === 0) {
      this.bindings.delete(trigger);
    } else {
      this.bindings.set(trigger, next);
    }
  }

  // Restore all bindings back to the registered defaults.
  restoreDefaults() {
    this.bindings = new Map();
    for (const [trigger, actionId] of this.defaultBindings) {
      this.bind(trigger, actionId);
    }
  }

  // Return all trigger strings bound to a given action ID.
  getTriggersForAction(actionId) {
    const out = [];
    for (const [trigger, list] of this.bindings.entries()) {
      if (list.includes(actionId)) out.push(trigger);
    }
    return out;
  }

  // Find triggers bound to more than one action (used by Settings conflict indicators).
  detectConflicts() {
    const conflicts = new Map();
    for (const [trigger, list] of this.bindings.entries()) {
      if (list.length > 1) {
        conflicts.set(trigger, list.map((id) => this.actions.get(id)?.title || id));
      }
    }
    return conflicts;
  }

  // Find shorter bindings that are shadowed by a longer sequence (e.g. 'KeyQ' shadowed by 'KeyQ KeyZ').
  detectPrefixShadows() {
    const shadows = [];
    const entries = Array.from(this.bindings.entries());
    for (const [shortTrig, shortIds] of entries) {
      const shortSteps = ActionRegistry.splitTrigger(shortTrig);
      for (const [longTrig, longIds] of entries) {
        const longSteps = ActionRegistry.splitTrigger(longTrig);
        if (longSteps.length <= shortSteps.length) continue;
        let match = true;
        for (let i = 0; i < shortSteps.length; i++) {
          if (shortSteps[i].toLowerCase() !== longSteps[i].toLowerCase()) {
            match = false;
            break;
          }
        }
        if (match) {
          shadows.push({
            shortTrig,
            shortTitles: shortIds.map((id) => this.actions.get(id)?.title || id),
            longTrig,
            longTitles: longIds.map((id) => this.actions.get(id)?.title || id),
          });
        }
      }
    }
    return shadows;
  }

  // Execute an action directly by ID when registered and enabled.
  execute(actionId, context = {}) {
    const action = this.actions.get(actionId);
    if (!action) return false;
    if (action.isEnabled && !action.isEnabled(context)) return false;
    action.execute(context);
    return true;
  }

  // Look up and run the first enabled action bound to a trigger or sequence string.
  trigger(trigger, context = {}) {
    if (!trigger) return false;
    let list = this.bindings.get(trigger);

    if (!list) {
      const inputSteps = ActionRegistry.splitTrigger(trigger);
      for (const [key, val] of this.bindings.entries()) {
        const boundSteps = ActionRegistry.splitTrigger(key);
        if (boundSteps.length !== inputSteps.length) continue;
        let match = true;
        for (let i = 0; i < boundSteps.length; i++) {
          if (boundSteps[i].toLowerCase() !== inputSteps[i].toLowerCase()) {
            match = false;
            break;
          }
        }
        if (match) {
          list = val;
          break;
        }
      }
    }

    if (!list) return false;
    for (const actionId of list) {
      if (this.execute(actionId, context)) return true;
    }
    return false;
  }

  // Check whether any registered sequence starts with prefixSteps and has more steps remaining.
  hasSequencePrefix(prefixSteps) {
    if (!prefixSteps || prefixSteps.length === 0) return false;
    for (const trigger of this.bindings.keys()) {
      const steps = ActionRegistry.splitTrigger(trigger);
      if (steps.length <= prefixSteps.length) continue;
      let match = true;
      for (let i = 0; i < prefixSteps.length; i++) {
        if (steps[i].toLowerCase() !== prefixSteps[i].toLowerCase()) {
          match = false;
          break;
        }
      }
      if (match) return true;
    }
    return false;
  }

  // Return all registered actions as an array.
  getAllActions() {
    return Array.from(this.actions.values());
  }

  // Split a trigger string into sequential steps ('KeyW KeyP' or 'W > P' -> ['KeyW', 'KeyP']).
  static splitTrigger(trigger) {
    if (!trigger) return [];
    if (trigger.includes(' > ')) {
      return trigger.split(' > ').map((s) => s.trim()).filter(Boolean);
    }
    if (trigger.includes(' ')) {
      return trigger.split(/\s+/).map((s) => s.trim()).filter(Boolean);
    }
    return [trigger.trim()];
  }

  // Format an internal trigger string (e.g. 'KeyW KeyP', 'Ctrl+Space') for compact UI badges.
  static formatTrigger(trigger) {
    return ActionRegistry.splitTrigger(trigger)
      .map((step) => step
        .replace(/^Key/, '')
        .replace(/^Digit/, ''))
      .join(' › ');
  }
}
