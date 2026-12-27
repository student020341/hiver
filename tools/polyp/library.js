import { StorageDB } from '../../core/db.js';
import { cloneModel, normalizeModel } from '../../core/model.js';

// Client-side IndexedDB model library separate from disk JSON import/export.
export class ModelLibrary {
  constructor() {
    this.db = new StorageDB('polyp_db', 'models');
    this.activeId = null;
    this.entries = [];
  }

  // Load metadata and records sorted newest-first.
  async refresh() {
    try {
      const all = await this.db.getAll();
      this.entries = all
        .filter((item) => item && item.id && item.model)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    } catch {
      this.entries = [];
    }
    return this.entries;
  }

  // Save a model into the library (updating activeId when provided, otherwise creating a new record).
  async save(model, id = null) {
    const entryId = id || makeId();
    const record = {
      id: entryId,
      name: model.name || 'untitled',
      updatedAt: Date.now(),
      model: cloneModel(model),
    };
    await this.db.set(entryId, record);
    this.activeId = entryId;
    await this.refresh();
    return record;
  }

  // Load and normalize a model by library ID.
  async load(id) {
    const record = await this.db.get(id);
    if (!record || !record.model) return null;
    this.activeId = record.id;
    return { id: record.id, name: record.name, model: normalizeModel(record.model) };
  }

  // Duplicate an existing library model into a new entry with "copy" suffix.
  async duplicate(id) {
    const record = await this.db.get(id);
    if (!record || !record.model) return null;
    const copy = cloneModel(record.model);
    copy.name = `${record.name || 'model'}-copy`;
    return this.save(copy, null);
  }

  // Remove a model entry from IndexedDB and clear activeId if it was loaded.
  async remove(id) {
    await this.db.delete(id);
    if (this.activeId === id) this.activeId = null;
    await this.refresh();
  }
}

// Render the compact library list inside the floating Library window.
export function renderLibraryList(containerEl, entries, activeId, canEdit, handlers) {
  containerEl.innerHTML = '';
  if (entries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = 'No models saved in browser yet. Click "Save" or "Save Copy" above.';
    containerEl.appendChild(empty);
    return;
  }

  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = `lib-row${entry.id === activeId ? ' active' : ''}`;

    const info = document.createElement('div');
    info.className = 'lib-info';

    const name = document.createElement('span');
    name.className = 'lib-name';
    name.textContent = entry.name || 'untitled';

    const meta = document.createElement('span');
    meta.className = 'lib-meta';
    const verts = entry.model?.vertices?.length ?? 0;
    const tris = entry.model?.triangles?.length ?? 0;
    meta.textContent = `${verts}v · ${tris}t`;

    info.append(name, meta);

    const actions = document.createElement('div');
    actions.className = 'mini-actions';

    const btnLoad = document.createElement('button');
    btnLoad.type = 'button';
    btnLoad.className = 'mini';
    btnLoad.textContent = 'Load';
    btnLoad.onclick = () => handlers.onLoad(entry.id);

    const btnDup = document.createElement('button');
    btnDup.type = 'button';
    btnDup.className = 'mini';
    btnDup.textContent = 'Dup';
    btnDup.disabled = !canEdit;
    btnDup.onclick = () => handlers.onDuplicate(entry.id);

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'mini';
    btnDel.textContent = 'Del';
    btnDel.disabled = !canEdit;
    btnDel.onclick = () => handlers.onDelete(entry);

    actions.append(btnLoad, btnDup, btnDel);
    row.append(info, actions);
    containerEl.appendChild(row);
  }
}

// Generate a short collision-resistant ID for IndexedDB library records.
function makeId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
