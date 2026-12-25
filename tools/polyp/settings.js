import { ActionRegistry } from './actions.js';
import { buildKeyCombo, normalizeKeyStep } from './keyrouter.js';

const SETTINGS_KEY = 'polyp:settings:v1';

const MODIFIER_CODES = new Set([
  'ControlLeft', 'ControlRight',
  'ShiftLeft', 'ShiftRight',
  'AltLeft', 'AltRight',
  'MetaLeft', 'MetaRight',
]);

// Load persisted user preferences (custom keybindings and default-open Reset windows).
export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { bindings: null, defaultOpenWindows: [] };
    const parsed = JSON.parse(raw);
    return {
      bindings: parsed && typeof parsed.bindings === 'object' ? parsed.bindings : null,
      defaultOpenWindows: Array.isArray(parsed.defaultOpenWindows) ? parsed.defaultOpenWindows : [],
    };
  } catch {
    return { bindings: null, defaultOpenWindows: [] };
  }
}

// Persist settings snapshot to localStorage.
export function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

// Apply saved binding overrides onto an ActionRegistry while preserving defaults for newly added actions.
export function applySavedBindings(registry, savedBindings) {
  if (!savedBindings) return;
  const customizedActions = new Set();
  for (const list of Object.values(savedBindings)) {
    if (!Array.isArray(list)) continue;
    for (const actionId of list) customizedActions.add(actionId);
  }

  // Remove default bindings only for actions present in the saved snapshot.
  const next = new Map();
  for (const [trigger, list] of registry.bindings.entries()) {
    const kept = list.filter((id) => !customizedActions.has(id));
    if (kept.length > 0) next.set(trigger, kept);
  }
  registry.bindings = next;

  for (const [trigger, list] of Object.entries(savedBindings)) {
    if (!Array.isArray(list)) continue;
    for (const actionId of list) {
      if (registry.actions.has(actionId)) registry.bind(trigger, actionId);
    }
  }
}

// Serialize current ActionRegistry bindings into a plain JSON-safe object.
export function exportBindings(registry) {
  const out = {};
  for (const [trigger, list] of registry.bindings.entries()) {
    out[trigger] = [...list];
  }
  return out;
}

// Reusable Settings & Keybind Manager modal with live sequence capture and conflict badges.
export class SettingsModal {
  constructor({ registry, windowDefs, settings, onSettingsChange }) {
    this.registry = registry;
    this.windowDefs = windowDefs;
    this.settings = settings;
    this.onSettingsChange = onSettingsChange;
    this.isOpen = false;
    this.capturingActionId = null;
    this.capturedSteps = [];

    this._buildDom();
    this._onCaptureKey = (e) => this._handleCaptureKey(e);
  }

  // Construct modal markup once and attach listeners.
  _buildDom() {
    this.backdrop = document.createElement('div');
    this.backdrop.className = 'modal-backdrop hidden';

    this.dialog = document.createElement('div');
    this.dialog.className = 'settings-dialog';

    const header = document.createElement('header');
    header.className = 'settings-header';
    const title = document.createElement('h2');
    title.textContent = 'Settings & Keybinds';
    const btnClose = document.createElement('button');
    btnClose.type = 'button';
    btnClose.className = 'win-btn';
    btnClose.textContent = '×';
    btnClose.onclick = () => this.close();
    header.append(title, btnClose);

    this.body = document.createElement('div');
    this.body.className = 'settings-body';

    // Default Reset Windows section
    const winSec = document.createElement('section');
    winSec.className = 'settings-section';
    const winHead = document.createElement('div');
    winHead.className = 'section-head';
    const winTitle = document.createElement('h3');
    winTitle.textContent = 'Reset Default Windows';
    const btnClearWins = document.createElement('button');
    btnClearWins.type = 'button';
    btnClearWins.className = 'mini';
    btnClearWins.textContent = 'None';
    btnClearWins.onclick = () => {
      this.settings.defaultOpenWindows = [];
      this._persistAndNotify();
      this._renderWindowDefaults();
    };
    winHead.append(winTitle, btnClearWins);

    const winHint = document.createElement('p');
    winHint.className = 'hint';
    winHint.textContent = 'Choose which floating windows open on Reset. Leave all unchecked to start clean (and hide the Reset button).';

    this.winGrid = document.createElement('div');
    this.winGrid.className = 'settings-win-grid';
    winSec.append(winHead, winHint, this.winGrid);

    // Keybinds section
    const keySec = document.createElement('section');
    keySec.className = 'settings-section';
    const keyHead = document.createElement('div');
    keyHead.className = 'section-head';
    const keyTitle = document.createElement('h3');
    keyTitle.textContent = 'Keybindings';
    const btnRestore = document.createElement('button');
    btnRestore.type = 'button';
    btnRestore.className = 'mini';
    btnRestore.textContent = 'Restore Defaults';
    btnRestore.onclick = () => {
      this.registry.restoreDefaults();
      this.settings.bindings = null;
      this._stopCapture();
      this._persistAndNotify();
      this._renderBindings();
    };
    keyHead.append(keyTitle, btnRestore);

    this.searchInput = document.createElement('input');
    this.searchInput.type = 'text';
    this.searchInput.placeholder = 'Filter actions…';
    this.searchInput.addEventListener('input', () => this._renderBindings());

    this.conflictBanner = document.createElement('div');
    this.conflictBanner.className = 'conflict-banner hidden';

    this.captureBar = document.createElement('div');
    this.captureBar.className = 'capture-bar hidden';

    this.bindingsList = document.createElement('div');
    this.bindingsList.className = 'bindings-list';

    keySec.append(keyHead, this.searchInput, this.conflictBanner, this.captureBar, this.bindingsList);
    this.body.append(winSec, keySec);
    this.dialog.append(header, this.body);
    this.backdrop.appendChild(this.dialog);
    document.body.appendChild(this.backdrop);

    this.backdrop.addEventListener('pointerdown', (e) => {
      if (e.target === this.backdrop) this.close();
    });
  }

  // Open the Settings modal and refresh sections.
  open() {
    this.isOpen = true;
    this.backdrop.classList.remove('hidden');
    this._stopCapture();
    this._renderWindowDefaults();
    this._renderBindings();
    requestAnimationFrame(() => this.searchInput.focus());
  }

  // Close the Settings modal and cancel any active key capture.
  close() {
    if (!this.isOpen) return;
    this._stopCapture();
    this.isOpen = false;
    this.backdrop.classList.add('hidden');
  }

  // Toggle the Settings modal open/closed.
  toggle() {
    if (this.isOpen) this.close(); else this.open();
  }

  // Render checkboxes controlling which floating windows are opened by Reset.
  _renderWindowDefaults() {
    this.winGrid.innerHTML = '';
    const activeSet = new Set(this.settings.defaultOpenWindows);
    for (const def of this.windowDefs) {
      const label = document.createElement('label');
      label.className = 'check-row';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = activeSet.has(def.id);
      chk.onchange = () => {
        if (chk.checked) activeSet.add(def.id); else activeSet.delete(def.id);
        this.settings.defaultOpenWindows = Array.from(activeSet);
        this._persistAndNotify();
      };
      label.append(chk, document.createTextNode(def.title));
      this.winGrid.appendChild(label);
    }
  }

  // Render searchable keybindings table with conflict warnings and rebind/clear controls.
  _renderBindings() {
    const q = this.searchInput.value.trim().toLowerCase();
    const conflicts = this.registry.detectConflicts();
    const shadows = this.registry.detectPrefixShadows();
    const shadowTrigs = new Set();
    for (const s of shadows) {
      shadowTrigs.add(s.shortTrig);
      shadowTrigs.add(s.longTrig);
    }

    if (conflicts.size > 0 || shadows.length > 0) {
      const parts = [];
      if (conflicts.size > 0) {
        const items = Array.from(conflicts.entries())
          .map(([trig, names]) => `${ActionRegistry.formatTrigger(trig)}: ${names.join(' / ')}`)
          .join(' • ');
        parts.push(`Conflicts — ${items}`);
      }
      if (shadows.length > 0) {
        const items = shadows
          .map((s) => `${ActionRegistry.formatTrigger(s.shortTrig)} shadowed by ${ActionRegistry.formatTrigger(s.longTrig)}`)
          .join(' • ');
        parts.push(`Prefix shadows — ${items}`);
      }
      this.conflictBanner.textContent = parts.join(' | ');
      this.conflictBanner.classList.remove('hidden');
    } else {
      this.conflictBanner.classList.add('hidden');
    }

    const actions = this.registry.getAllActions().filter((a) => {
      if (!q) return true;
      return `${a.group || ''} ${a.title} ${a.id}`.toLowerCase().includes(q);
    });

    this.bindingsList.innerHTML = '';
    for (const action of actions) {
      const row = document.createElement('div');
      row.className = 'binding-row';

      const label = document.createElement('span');
      label.className = 'binding-label';
      label.textContent = action.group ? `${action.group}: ${action.title}` : action.title;

      const right = document.createElement('div');
      right.className = 'binding-right';

      const triggers = this.registry.getTriggersForAction(action.id);
      const chips = document.createElement('span');
      chips.className = 'binding-chips';
      if (triggers.length === 0) {
        chips.textContent = 'unbound';
        chips.classList.add('muted');
      } else {
        triggers.forEach((trig, idx) => {
          if (idx > 0) chips.append(document.createTextNode(', '));
          const span = document.createElement('kbd');
          span.textContent = ActionRegistry.formatTrigger(trig);
          if (conflicts.has(trig)) span.classList.add('conflict-kbd');
          chips.appendChild(span);
        });
      }

      const btnRebind = document.createElement('button');
      btnRebind.type = 'button';
      btnRebind.className = 'mini';
      btnRebind.textContent = 'Bind';
      btnRebind.onclick = () => this._startCapture(action.id, action.title);

      const btnClear = document.createElement('button');
      btnClear.type = 'button';
      btnClear.className = 'mini';
      btnClear.textContent = '×';
      btnClear.title = 'Unbind all keys for this action';
      btnClear.disabled = triggers.length === 0;
      btnClear.onclick = () => {
        for (const t of triggers) this.registry.unbind(t, action.id);
        this.settings.bindings = exportBindings(this.registry);
        this._persistAndNotify();
        this._renderBindings();
      };

      right.append(chips, btnRebind, btnClear);
      row.append(label, right);
      this.bindingsList.appendChild(row);
    }
  }

  // Start capturing a single key, modifier chord, or multi-key sequence for an action.
  _startCapture(actionId, title) {
    this.capturingActionId = actionId;
    this.capturedSteps = [];
    this._updateCaptureBar(title);
    this.captureBar.classList.remove('hidden');
    window.addEventListener('keydown', this._onCaptureKey, true);
  }

  // Cancel key capture cleanly.
  _stopCapture() {
    this.capturingActionId = null;
    this.capturedSteps = [];
    this.captureBar.classList.add('hidden');
    window.removeEventListener('keydown', this._onCaptureKey, true);
  }

  // Show live preview of captured steps with Save / Cancel controls.
  _updateCaptureBar(title) {
    const label = title || this.registry.actions.get(this.capturingActionId)?.title || '';
    const preview = this.capturedSteps.length > 0
      ? this.capturedSteps.map((s) => ActionRegistry.formatTrigger(s)).join(' › ')
      : 'press key / chord / sequence…';
    this.captureBar.innerHTML = '';

    const text = document.createElement('span');
    text.textContent = `Binding "${label}": ${preview} (Enter saves, Esc cancels)`;

    const btns = document.createElement('div');
    btns.className = 'mini-actions';

    const btnSave = document.createElement('button');
    btnSave.type = 'button';
    btnSave.className = 'mini active';
    btnSave.textContent = 'Save';
    btnSave.disabled = this.capturedSteps.length === 0;
    btnSave.onclick = () => this._commitCapture();

    const btnCancel = document.createElement('button');
    btnCancel.type = 'button';
    btnCancel.className = 'mini';
    btnCancel.textContent = 'Cancel';
    btnCancel.onclick = () => this._stopCapture();

    btns.append(btnSave, btnCancel);
    this.captureBar.append(text, btns);
  }

  // Record incoming keypresses during rebinding mode.
  _handleCaptureKey(e) {
    if (!this.capturingActionId) return;
    e.preventDefault();
    e.stopPropagation();

    if (e.key === 'Escape') {
      this._stopCapture();
      return;
    }
    if (e.key === 'Enter' && this.capturedSteps.length > 0) {
      this._commitCapture();
      return;
    }
    if (e.key === 'Backspace' && this.capturedSteps.length > 0) {
      this.capturedSteps.pop();
      this._updateCaptureBar();
      return;
    }
    if (MODIFIER_CODES.has(e.code)) return;

    const hasMod = e.ctrlKey || e.metaKey || e.altKey || e.shiftKey;
    const token = hasMod ? buildKeyCombo(e) : normalizeKeyStep(e);
    if (this.capturedSteps.length < 3) {
      this.capturedSteps.push(token);
    }
    this._updateCaptureBar();
  }

  // Replace the action's bindings with the newly captured trigger sequence.
  _commitCapture() {
    if (!this.capturingActionId || this.capturedSteps.length === 0) return;
    const actionId = this.capturingActionId;
    const trigger = this.capturedSteps.join(' ');
    for (const oldTrig of this.registry.getTriggersForAction(actionId)) {
      this.registry.unbind(oldTrig, actionId);
    }
    this.registry.bind(trigger, actionId);
    this.settings.bindings = exportBindings(this.registry);
    this._stopCapture();
    this._persistAndNotify();
    this._renderBindings();
  }

  // Save settings to localStorage and notify host app.
  _persistAndNotify() {
    saveSettings(this.settings);
    if (this.onSettingsChange) this.onSettingsChange(this.settings);
  }
}
