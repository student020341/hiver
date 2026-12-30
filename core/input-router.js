// Pure DOM-free mode-aware input gatekeeper.
// Routes keyboard and pointer events strictly to the topmost active mode so overlays never leak keys to world controls.

export function createInputRouter(defaultMode = 'world') {
  const modes = new Map();
  const stack = [defaultMode];
  const globalKeyHandlers = [];

  // Register a named mode with optional key/pointer handlers and fallthrough blocking.
  function registerMode(name, { onKey = null, onPointer = null, blockFallthrough = true } = {}) {
    modes.set(name, { onKey, onPointer, blockFallthrough });
  }

  // Register a pre-mode global key handler (e.g. Tab toggle). Returning true consumes the event.
  function registerGlobalKey(handler) {
    if (typeof handler === 'function') globalKeyHandlers.push(handler);
  }

  function getActiveMode() {
    return stack[stack.length - 1] || defaultMode;
  }

  function isModeActive(name) {
    return getActiveMode() === name;
  }

  function pushMode(name) {
    const idx = stack.indexOf(name);
    if (idx >= 0) stack.splice(idx, 1);
    stack.push(name);
    return name;
  }

  function popMode(name = null) {
    if (stack.length <= 1) return getActiveMode();
    if (name === null) {
      stack.pop();
      return getActiveMode();
    }
    const idx = stack.lastIndexOf(name);
    if (idx > 0) stack.splice(idx, 1);
    return getActiveMode();
  }

  function resetToDefault() {
    stack.length = 0;
    stack.push(defaultMode);
    return defaultMode;
  }

  // Dispatch a key event through global handlers, then top-down across the mode stack.
  function dispatchKey(code, meta = {}) {
    const activeMode = getActiveMode();
    for (const fn of globalKeyHandlers) {
      if (fn(code, meta, activeMode) === true) return { handled: true, mode: 'global' };
    }
    for (let i = stack.length - 1; i >= 0; i--) {
      const modeName = stack[i];
      const entry = modes.get(modeName);
      if (!entry) continue;
      if (entry.onKey && entry.onKey(code, meta) === true) {
        return { handled: true, mode: modeName };
      }
      if (entry.blockFallthrough) {
        return { handled: false, mode: modeName, blocked: true };
      }
    }
    return { handled: false, mode: activeMode, blocked: false };
  }

  // Dispatch a pointer event top-down across the mode stack.
  function dispatchPointer(type, info = {}) {
    for (let i = stack.length - 1; i >= 0; i--) {
      const modeName = stack[i];
      const entry = modes.get(modeName);
      if (!entry) continue;
      if (entry.onPointer && entry.onPointer(type, info) === true) {
        return { handled: true, mode: modeName };
      }
      if (entry.blockFallthrough) {
        return { handled: false, mode: modeName, blocked: true };
      }
    }
    return { handled: false, mode: getActiveMode(), blocked: false };
  }

  return {
    registerMode,
    registerGlobalKey,
    getActiveMode,
    getStack: () => [...stack],
    isModeActive,
    pushMode,
    popMode,
    resetToDefault,
    dispatchKey,
    dispatchPointer,
  };
}
