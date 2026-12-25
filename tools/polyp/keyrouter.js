// Reusable keyboard router handling modifier chords, Vim-style sequences, and Escape priority.
const MODIFIER_CODES = new Set([
  'ControlLeft', 'ControlRight',
  'ShiftLeft', 'ShiftRight',
  'AltLeft', 'AltRight',
  'MetaLeft', 'MetaRight',
]);

// Build a normalized chord string such as 'Ctrl+Shift+KeyZ' or 'Ctrl+Space'.
export function buildKeyCombo(e) {
  const parts = [];
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  const key = normalizeKeyStep(e);
  if (parts.length === 0) return key;
  parts.push(key);
  return parts.join('+');
}

// Normalize a KeyboardEvent into a consistent single step token matching ActionRegistry bindings.
export function normalizeKeyStep(e) {
  if (e.code && e.code.startsWith('Key')) return e.code;
  if (e.code && e.code.startsWith('Digit')) return e.code;
  if (e.code === 'Space') return 'Space';
  if (e.code && /^F\d+$/.test(e.code)) return e.code;
  return e.key;
}

// Attach a keydown listener routing chords/sequences through an ActionRegistry.
export function createKeyRouter({
  registry,
  getContext,
  isTyping = null,
  onSequenceChange = null,
  onEscape = null,
  globalChords = null,
}) {
  let pendingSequence = [];

  // Clear pending sequence state and hide any sequence HUD.
  function clearSequence() {
    if (pendingSequence.length === 0) return;
    pendingSequence = [];
    if (onSequenceChange) onSequenceChange([]);
  }

  // Return true only when focus is inside a text-entry control (not range/checkbox/color inputs).
  function defaultIsTyping(target) {
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
      return true;
    }
    if (target instanceof HTMLInputElement) {
      const nonText = new Set(['range', 'checkbox', 'radio', 'color', 'button', 'submit', 'reset', 'file']);
      return !nonText.has((target.type || 'text').toLowerCase());
    }
    return Boolean(target && target.isContentEditable);
  }

  function handleKeyDown(e) {
    // 1. Escape cancels pending sequences first, then defers to caller's priority stack.
    if (e.key === 'Escape') {
      if (pendingSequence.length > 0) {
        clearSequence();
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (onEscape && onEscape(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }

    if (MODIFIER_CODES.has(e.code)) return;

    const combo = buildKeyCombo(e);
    const context = getContext ? getContext(e) : {};

    // 2. Always allow explicitly global chords (e.g. Ctrl+S, Ctrl+Space, F3) even inside inputs.
    if (globalChords && globalChords.has(combo)) {
      clearSequence();
      if (registry.trigger(combo, context)) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }

    // 3. Ignore plain typing shortcuts while focused inside form fields.
    const typing = isTyping ? isTyping(e.target) : defaultIsTyping(e.target);
    if (typing) {
      clearSequence();
      return;
    }

    const keyStep = normalizeKeyStep(e);

    // 4. Advance or resolve an active multi-key sequence.
    if (pendingSequence.length > 0) {
      e.preventDefault();
      e.stopPropagation();

      const candidate = [...pendingSequence, keyStep];
      if (registry.trigger(candidate.join(' '), context)) {
        clearSequence();
        return;
      }
      if (registry.hasSequencePrefix(candidate)) {
        pendingSequence = candidate;
        if (onSequenceChange) onSequenceChange([...pendingSequence]);
        return;
      }
      clearSequence();
      return;
    }

    // 5. Start a new sequence when a bare key matches a registered sequence prefix.
    if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && registry.hasSequencePrefix([keyStep])) {
      e.preventDefault();
      e.stopPropagation();
      pendingSequence = [keyStep];
      if (onSequenceChange) onSequenceChange([...pendingSequence]);
      return;
    }

    // 6. Dispatch standard single-key or modifier combo bindings.
    const handled =
      registry.trigger(combo, context) ||
      registry.trigger(e.code, context) ||
      registry.trigger(e.key, context);
    if (handled) {
      e.preventDefault();
    }
  }

  window.addEventListener('keydown', handleKeyDown);

  return {
    clearSequence,
    destroy() {
      window.removeEventListener('keydown', handleKeyDown);
    },
  };
}
