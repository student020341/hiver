// Reusable floating, draggable, collapsible, viewport-clamped window manager with persistence.
const STORAGE_KEY_DEFAULT = 'polyp:windows:v1';

export class WindowManager {
  constructor(layerEl, { storageKey = STORAGE_KEY_DEFAULT, onChange = null } = {}) {
    this.layerEl = layerEl;
    this.storageKey = storageKey;
    this.onChange = onChange;
    this.windows = new Map();
    this.zCounter = 20;
    this.savedLayout = this._loadLayout();
  }

  // Wrap an existing DOM element inside a draggable floating window frame.
  register({ id, title, contentEl, defaultX = 280, defaultY = 24, width = 268, open = false }) {
    const saved = this.savedLayout[id] || {};
    const state = {
      id,
      title,
      x: Number.isFinite(saved.x) ? saved.x : defaultX,
      y: Number.isFinite(saved.y) ? saved.y : defaultY,
      w: Number.isFinite(saved.w) ? saved.w : width,
      h: Number.isFinite(saved.h) ? saved.h : null,
      collapsed: Boolean(saved.collapsed),
      open: typeof saved.open === 'boolean' ? saved.open : open,
    };

    const winEl = document.createElement('section');
    winEl.className = 'float-win';
    winEl.dataset.winId = id;
    winEl.style.width = `${state.w}px`;
    if (state.h && !state.collapsed) winEl.style.height = `${state.h}px`;

    const header = document.createElement('header');
    header.className = 'float-win-header';

    const titleEl = document.createElement('span');
    titleEl.className = 'float-win-title';
    titleEl.textContent = title;

    const actions = document.createElement('div');
    actions.className = 'float-win-actions';

    const btnFit = document.createElement('button');
    btnFit.type = 'button';
    btnFit.className = 'win-btn';
    btnFit.title = 'Reset window size to fit content';
    btnFit.textContent = '↺';

    const btnCollapse = document.createElement('button');
    btnCollapse.type = 'button';
    btnCollapse.className = 'win-btn';
    btnCollapse.title = 'Collapse / Expand';
    btnCollapse.textContent = state.collapsed ? '▸' : '▾';

    const btnClose = document.createElement('button');
    btnClose.type = 'button';
    btnClose.className = 'win-btn';
    btnClose.title = 'Close window';
    btnClose.textContent = '×';

    actions.append(btnFit, btnCollapse, btnClose);
    header.append(titleEl, actions);

    const body = document.createElement('div');
    body.className = 'float-win-body';
    if (contentEl) body.appendChild(contentEl);

    winEl.append(header, body);
    this.layerEl.appendChild(winEl);

    const entry = { id, winEl, header, body, btnFit, btnCollapse, state, defaultW: width };
    this.windows.set(id, entry);

    winEl.addEventListener('pointerdown', () => this.bringToFront(id));

    btnFit.addEventListener('click', (e) => {
      e.stopPropagation();
      this.resetWindowSize(id);
    });

    btnCollapse.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setCollapsed(id, !state.collapsed);
    });

    btnClose.addEventListener('click', (e) => {
      e.stopPropagation();
      this.close(id);
    });

    // Drag window by its header bar and persist final coordinates.
    header.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      e.preventDefault();
      this.bringToFront(id);
      const startX = e.clientX;
      const startY = e.clientY;
      const origX = state.x;
      const origY = state.y;

      const onMove = (ev) => {
        this._place(entry, origX + (ev.clientX - startX), origY + (ev.clientY - startY));
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        this._saveLayout();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    // Track manual resize width and height so persisted layouts remember custom window sizes.
    const ro = new ResizeObserver(() => {
      if (!state.open || state.collapsed) return;
      const w = Math.round(winEl.offsetWidth);
      const h = Math.round(winEl.offsetHeight);
      let changed = false;
      if (w >= 180 && Math.abs(w - state.w) > 2) {
        state.w = w;
        changed = true;
      }
      if (winEl.style.height && h >= 80 && Math.abs(h - (state.h || 0)) > 2) {
        state.h = h;
        changed = true;
      }
      if (changed) this._saveLayout();
    });
    ro.observe(winEl);

    this._applyState(entry);
    return entry;
  }

  // Bring a window above all sibling floating windows.
  bringToFront(id) {
    const entry = this.windows.get(id);
    if (!entry) return;
    this.zCounter += 1;
    entry.winEl.style.zIndex = String(this.zCounter);
  }

  // Open a window (optionally spawning its top header centered under cursor { x, y }).
  open(id, atPos = null) {
    const entry = this.windows.get(id);
    if (!entry) return;
    entry.state.open = true;
    entry.state.collapsed = false;
    entry.winEl.classList.remove('hidden');
    if (atPos) {
      const w = entry.winEl.offsetWidth || entry.state.w;
      this._place(entry, atPos.x - w * 0.5, atPos.y - 14);
    } else {
      this._place(entry, entry.state.x, entry.state.y);
    }
    this._applyState(entry);
    this.bringToFront(id);
    this._saveLayout();
  }

  // Toggle a window open/closed; spawning at cursor when opening via sequence hotkey.
  toggle(id, atPos = null) {
    const entry = this.windows.get(id);
    if (!entry) return;
    if (entry.state.open) {
      this.close(id);
    } else {
      this.open(id, atPos);
    }
  }

  // Hide a window without resetting its saved coordinates.
  close(id) {
    const entry = this.windows.get(id);
    if (!entry) return;
    entry.state.open = false;
    this._applyState(entry);
    this._saveLayout();
  }

  // Close every floating window.
  closeAll() {
    for (const entry of this.windows.values()) {
      entry.state.open = false;
      this._applyState(entry);
    }
    this._saveLayout();
  }

  // Reset a single window back to its default width and auto-fitted height.
  resetWindowSize(id) {
    const entry = this.windows.get(id);
    if (!entry) return;
    entry.state.w = entry.defaultW;
    entry.state.h = null;
    entry.state.collapsed = false;
    entry.winEl.style.width = `${entry.state.w}px`;
    entry.winEl.style.height = '';
    this._place(entry, entry.state.x, entry.state.y);
    this._applyState(entry);
    this._saveLayout();
  }

  // Collapse or expand a window body while leaving its title bar accessible.
  setCollapsed(id, collapsed) {
    const entry = this.windows.get(id);
    if (!entry) return;
    entry.state.collapsed = Boolean(collapsed);
    this._applyState(entry);
    this._saveLayout();
  }

  // Clamp every open window back inside the viewport after a browser resize.
  clampAll() {
    for (const entry of this.windows.values()) {
      this._place(entry, entry.state.x, entry.state.y);
    }
  }

  // Reset all windows to default closed/collapsed layout.
  resetLayout(defaults) {
    this.savedLayout = {};
    for (const [id, entry] of this.windows.entries()) {
      const d = defaults[id] || {};
      entry.state.x = d.x ?? 280;
      entry.state.y = d.y ?? 24;
      entry.state.w = d.w ?? entry.state.w;
      entry.state.h = null;
      entry.state.collapsed = false;
      entry.state.open = Boolean(d.open);
      entry.winEl.style.width = `${entry.state.w}px`;
      entry.winEl.style.height = '';
      this._place(entry, entry.state.x, entry.state.y);
      this._applyState(entry);
    }
    this._saveLayout();
  }

  // Position a window while keeping its header bar inside visible viewport bounds.
  _place(entry, x, y) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = entry.winEl.offsetWidth || entry.state.w;
    const clampedX = Math.max(8, Math.min(vw - Math.min(w, vw - 16) - 8, Math.round(x)));
    const clampedY = Math.max(8, Math.min(vh - 38, Math.round(y)));
    entry.state.x = clampedX;
    entry.state.y = clampedY;
    entry.winEl.style.left = `${clampedX}px`;
    entry.winEl.style.top = `${clampedY}px`;
  }

  // Sync DOM visibility and collapse arrow with window state.
  _applyState(entry) {
    entry.winEl.classList.toggle('hidden', !entry.state.open);
    entry.body.classList.toggle('hidden', entry.state.collapsed);
    entry.winEl.classList.toggle('collapsed', entry.state.collapsed);
    entry.winEl.style.height = entry.state.collapsed ? '' : (entry.state.h ? `${entry.state.h}px` : '');
    entry.btnCollapse.textContent = entry.state.collapsed ? '▸' : '▾';
    entry.winEl.style.left = `${entry.state.x}px`;
    entry.winEl.style.top = `${entry.state.y}px`;
  }

  // Load saved layout positions from localStorage.
  _loadLayout() {
    try {
      const raw = localStorage.getItem(this.storageKey);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  // Persist current window coordinates, sizes, and open/collapsed flags.
  _saveLayout() {
    try {
      const snapshot = {};
      for (const [id, entry] of this.windows.entries()) {
        snapshot[id] = { ...entry.state };
      }
      localStorage.setItem(this.storageKey, JSON.stringify(snapshot));
    } catch {
      // Ignore storage quota or private-mode restrictions.
    }
    if (this.onChange) this.onChange();
  }
}
