import { normalizeModel, serializeModel } from '../../core/model.js';

const AUTOSAVE_KEY = 'polyp:autosave:v1';
const ACTIVE_LIB_KEY = 'polyp:active-library-id:v1';
const LOCK_KEY = 'polyp:edit-lock:v1';
const LOCK_TTL_MS = 4000;
const HEARTBEAT_MS = 1200;

// Coordinate a single active editing tab via a localStorage lease and BroadcastChannel.
// Secondary tabs open cleanly in read-only reference mode and can explicitly claim the lock
// so autosave never silently clobbers work across multiple monitors.
export function createTabLock(onChange) {
  const tabId = (crypto.randomUUID && crypto.randomUUID()) || `tab-${Date.now()}-${Math.random()}`;
  const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('polyp-editor-lock') : null;
  let isOwner = false;

  // Read the current lock record if present and valid.
  function readLock() {
    try {
      const raw = localStorage.getItem(LOCK_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && parsed.id && parsed.ts ? parsed : null;
    } catch {
      return null;
    }
  }

  // Write or refresh this tab's ownership lease.
  function writeLock() {
    try {
      localStorage.setItem(LOCK_KEY, JSON.stringify({ id: tabId, ts: Date.now() }));
    } catch {
      // Ignore storage quota or private-mode restrictions.
    }
  }

  // Update ownership status and notify the UI when it flips.
  function setOwner(next) {
    if (isOwner === next) return;
    isOwner = next;
    onChange(isOwner);
  }

  // Attempt to acquire the edit lock if unused or expired.
  function tryAcquire() {
    const lock = readLock();
    const expired = !lock || Date.now() - lock.ts > LOCK_TTL_MS;
    if (expired || lock.id === tabId) {
      writeLock();
      setOwner(true);
      channel?.postMessage({ type: 'claimed', id: tabId });
      return true;
    }
    setOwner(false);
    return false;
  }

  // Explicitly take over the edit lock from another open tab.
  function claimForce() {
    writeLock();
    setOwner(true);
    channel?.postMessage({ type: 'claimed', id: tabId });
  }

  // Release the lock cleanly when this tab closes.
  function release() {
    if (!isOwner) return;
    try {
      const lock = readLock();
      if (lock && lock.id === tabId) localStorage.removeItem(LOCK_KEY);
    } catch {
      // Ignore storage errors during unload.
    }
    channel?.postMessage({ type: 'released', id: tabId });
  }

  channel?.addEventListener('message', (e) => {
    const msg = e.data || {};
    if (msg.type === 'claimed' && msg.id !== tabId) {
      setOwner(false);
    } else if (msg.type === 'released' && !isOwner) {
      tryAcquire();
    }
  });

  window.addEventListener('storage', (e) => {
    if (e.key !== LOCK_KEY) return;
    const lock = readLock();
    if (!lock || Date.now() - lock.ts > LOCK_TTL_MS) {
      tryAcquire();
    } else if (lock.id !== tabId) {
      setOwner(false);
    }
  });

  const timer = setInterval(() => {
    if (isOwner) {
      writeLock();
    } else {
      const lock = readLock();
      if (!lock || Date.now() - lock.ts > LOCK_TTL_MS) tryAcquire();
    }
  }, HEARTBEAT_MS);

  window.addEventListener('beforeunload', () => {
    clearInterval(timer);
    release();
  });

  tryAcquire();

  return {
    get isOwner() { return isOwner; },
    claimForce,
  };
}

// Persist the current model to localStorage for crash/refresh recovery.
export function saveAutosave(model) {
  try {
    localStorage.setItem(AUTOSAVE_KEY, serializeModel(model));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

// Load and validate the autosaved model if one exists.
export function loadAutosave() {
  try {
    const raw = localStorage.getItem(AUTOSAVE_KEY);
    if (!raw) return null;
    return normalizeModel(JSON.parse(raw));
  } catch {
    return null;
  }
}

// Persist which IndexedDB library entry the working copy is linked to (null if unlinked).
export function saveActiveLibraryId(id) {
  try {
    if (id) {
      localStorage.setItem(ACTIVE_LIB_KEY, id);
    } else {
      localStorage.removeItem(ACTIVE_LIB_KEY);
    }
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

// Restore the linked IndexedDB library entry ID from the previous session.
export function loadActiveLibraryId() {
  try {
    return localStorage.getItem(ACTIVE_LIB_KEY) || null;
  } catch {
    return null;
  }
}

// Open a JSON model using the File System Access API when supported, falling back to file input.
export async function openModelFile() {
  if (typeof window.showOpenFilePicker === 'function') {
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [{ description: 'Polyp Model JSON', accept: { 'application/json': ['.json'] } }],
        multiple: false,
      });
      const file = await handle.getFile();
      const text = await file.text();
      return { model: normalizeModel(JSON.parse(text)), handle, fileName: file.name };
    } catch (err) {
      if (err && err.name === 'AbortError') return null;
      throw err;
    }
  }

  // Fallback for browsers without showOpenFilePicker.
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.onchange = async () => {
      const file = input.files && input.files[0];
      if (!file) {
        resolve(null);
        return;
      }
      try {
        const text = await file.text();
        resolve({ model: normalizeModel(JSON.parse(text)), handle: null, fileName: file.name });
      } catch (err) {
        reject(err);
      }
    };
    input.click();
  });
}

// Save the model in-place when a file handle exists, or prompt Save As / browser download.
export async function saveModelFile(model, existingHandle = null, forcePrompt = false) {
  const text = serializeModel(model);
  const suggestedName = `${safeSlug(model.name)}.json`;

  if (existingHandle && !forcePrompt && typeof existingHandle.createWritable === 'function') {
    const writable = await existingHandle.createWritable();
    await writable.write(text);
    await writable.close();
    return { handle: existingHandle, fileName: existingHandle.name || suggestedName };
  }

  if (typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName,
        types: [{ description: 'Polyp Model JSON', accept: { 'application/json': ['.json'] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(text);
      await writable.close();
      return { handle, fileName: handle.name || suggestedName };
    } catch (err) {
      if (err && err.name === 'AbortError') return null;
      throw err;
    }
  }

  // Static download fallback for non-Chromium browsers.
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = suggestedName;
  a.click();
  URL.revokeObjectURL(url);
  return { handle: null, fileName: suggestedName };
}

// Sanitize a model name into a safe filename stem.
function safeSlug(name) {
  return (name || 'model').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'model';
}
