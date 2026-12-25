import { ActionRegistry } from './actions.js';

// Reusable Blender-F3-style searchable command palette backed by an ActionRegistry.
export class CommandPalette {
  constructor(registry, getContext) {
    this.registry = registry;
    this.getContext = getContext;
    this.isOpen = false;
    this.filtered = [];
    this.selectedIdx = 0;

    // Build overlay DOM once and toggle visibility on demand.
    this.backdrop = document.createElement('div');
    this.backdrop.className = 'palette-backdrop hidden';

    this.dialog = document.createElement('div');
    this.dialog.className = 'palette-dialog';

    this.input = document.createElement('input');
    this.input.type = 'text';
    this.input.className = 'palette-input';
    this.input.placeholder = 'Search actions… (tool, window, primitive, part, view)';

    this.list = document.createElement('div');
    this.list.className = 'palette-list';

    this.dialog.append(this.input, this.list);
    this.backdrop.appendChild(this.dialog);
    document.body.appendChild(this.backdrop);

    this.backdrop.addEventListener('pointerdown', (e) => {
      if (e.target === this.backdrop) this.close();
    });
    this.input.addEventListener('input', () => this._refresh());
    this.input.addEventListener('keydown', (e) => this._handleKey(e));
  }

  // Open the palette with an empty search query and focus the input.
  open() {
    this.isOpen = true;
    this.backdrop.classList.remove('hidden');
    this.input.value = '';
    this.selectedIdx = 0;
    this._refresh();
    requestAnimationFrame(() => this.input.focus());
  }

  // Close the palette and restore focus to the canvas.
  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.backdrop.classList.add('hidden');
  }

  // Toggle palette open/closed.
  toggle() {
    if (this.isOpen) this.close(); else this.open();
  }

  // Filter registered actions against the current search text and render rows.
  _refresh() {
    const q = this.input.value.trim().toLowerCase();
    const ctx = this.getContext ? this.getContext() : {};
    const actions = this.registry.getAllActions().filter((a) => !a.hidden);

    this.filtered = actions.filter((a) => {
      if (!q) return true;
      const hay = `${a.group || ''} ${a.title} ${a.description || ''}`.toLowerCase();
      return q.split(/\s+/).every((tok) => hay.includes(tok));
    });
    this.selectedIdx = Math.min(this.selectedIdx, Math.max(0, this.filtered.length - 1));

    this.list.innerHTML = '';
    if (this.filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'palette-empty';
      empty.textContent = 'No matching actions.';
      this.list.appendChild(empty);
      return;
    }

    this.filtered.forEach((action, idx) => {
      const enabled = !action.isEnabled || action.isEnabled(ctx);
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `palette-item${idx === this.selectedIdx ? ' selected' : ''}`;
      row.disabled = !enabled;

      const left = document.createElement('div');
      left.className = 'palette-item-left';

      const title = document.createElement('span');
      title.className = 'palette-item-title';
      title.textContent = action.group ? `${action.group}: ${action.title}` : action.title;
      left.appendChild(title);

      if (action.description) {
        const desc = document.createElement('span');
        desc.className = 'palette-item-desc';
        desc.textContent = action.description;
        left.appendChild(desc);
      }

      const right = document.createElement('div');
      right.className = 'palette-item-keys';
      const triggers = this.registry.getTriggersForAction(action.id);
      if (triggers.length > 0) {
        right.textContent = ActionRegistry.formatTrigger(triggers[0]);
      }

      row.append(left, right);
      row.addEventListener('pointerenter', () => {
        this.selectedIdx = idx;
        this._syncSelection();
      });
      row.addEventListener('click', () => this._run(action));
      this.list.appendChild(row);
    });
  }

  // Handle arrow navigation, Enter to run, and Escape to close.
  _handleKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.close();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (this.filtered.length === 0) return;
      this.selectedIdx = (this.selectedIdx + 1) % this.filtered.length;
      this._syncSelection();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (this.filtered.length === 0) return;
      this.selectedIdx = (this.selectedIdx - 1 + this.filtered.length) % this.filtered.length;
      this._syncSelection();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const action = this.filtered[this.selectedIdx];
      if (action) this._run(action);
    }
  }

  // Highlight the active row and keep it scrolled into view.
  _syncSelection() {
    const items = this.list.querySelectorAll('.palette-item');
    items.forEach((item, i) => {
      item.classList.toggle('selected', i === this.selectedIdx);
    });
    if (items[this.selectedIdx]) {
      items[this.selectedIdx].scrollIntoView({ block: 'nearest' });
    }
  }

  // Close the palette and execute the chosen action.
  _run(action) {
    const ctx = this.getContext ? this.getContext() : {};
    if (action.isEnabled && !action.isEnabled(ctx)) return;
    this.close();
    action.execute(ctx);
  }
}
