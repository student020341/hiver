import {
  MAX_PARTS,
  createDronePreset,
  createEmptyModel,
  cloneModel,
  normalizeModel,
  findMirrorVertex,
  addPart,
  duplicatePart,
  mirrorDuplicatePart,
  getPartBounds,
  setPartSize,
  groundPart,
  centerPartAxis,
  alignVertices,
  getPartVertexIndices,
  computeCentroid,
  movePart,
  scalePartAxis,
  scaleVertices,
  rotatePartAxis,
  rotateModelAxis,
  assignTriangleToPart,
  deletePart,
  wouldCreateCycle,
  appendPrimitive,
  addVertex,
  duplicateVertex,
  addTriangle,
  pokeFace,
  splitEdge,
  flipTriangle,
  deleteTriangle,
  deleteVertices,
  rgbToHex,
  hexToRgb,
} from '../../core/model.js';
import { makeDiamond, makeBox, makeSpire, makeBlob } from './primitives.js';
import {
  getCameraBasis,
  makeViewProj,
  invertMat4,
  unprojectRay,
  pickTriangle,
  pickVertexScreen,
  pickEdgeScreen,
  dot,
  sub,
  snapValue,
} from '../../core/math.js';
import { createRenderer } from './renderer.js';
import {
  AXIS_VECS,
  getGizmoSize,
  buildGizmoLines,
  pickGizmoAxis,
  isPlaneKey,
  projectRayToAxis,
  projectRayToPlane,
  projectRayToRingAngle,
  wrapAngleDelta,
} from './gizmo.js';
import {
  createTabLock,
  saveAutosave,
  loadAutosave,
  saveActiveLibraryId,
  loadActiveLibraryId,
  openModelFile,
  saveModelFile,
} from './storage.js';
import { ActionRegistry } from './actions.js';
import { createKeyRouter } from './keyrouter.js';
import { WindowManager } from './windows.js';
import { CommandPalette } from './palette.js';
import { ConfirmDialog } from './confirm.js';
import { PrecisionPopover, bindPrecisionTrigger } from './precision.js';
import { createInlineColorPicker } from './colorpicker.js';
import { CaptureController, pickMimeType, ensureFiniteDuration } from './capture.js';
import { ModelLibrary, renderLibraryList } from './library.js';
import {
  loadSettings,
  applySavedBindings,
  SettingsModal,
} from './settings.js';

const MAX_HISTORY = 50;
const RAIL_PIN_KEY = 'polyp:rail-pinned:v1';

const GLOBAL_MOTION_SPECS = [
  { key: 'idleSway', label: 'Idle Sway', min: 0, max: 0.25, step: 0.005 },
  { key: 'idleFreq', label: 'Idle Freq', min: 0.5, max: 14.0, step: 0.1 },
  { key: 'lunge', label: 'Attack Lunge', min: 0, max: 1.0, step: 0.02 },
  { key: 'stagger', label: 'Hit Stagger', min: 0, max: 1.0, step: 0.02 },
  { key: 'flatten', label: 'Death Flatten', min: 0, max: 0.9, step: 0.02 },
];

const PART_MOTION_SPECS = [
  { key: 'amp', label: 'Amp', min: 0, max: 1.2, step: 0.02 },
  { key: 'freq', label: 'Freq', min: 0, max: 20, step: 0.25 },
  { key: 'phase', label: 'Phase', min: -3.14, max: 3.14, step: 0.05 },
];

const WINDOW_DEFS = [
  { id: 'parts', elId: 'win-parts', title: 'Parts', key: 'KeyM', x: 274, y: 20, w: 256, open: false },
  { id: 'transform', elId: 'win-transform', title: 'Transform', key: 'KeyT', x: 274, y: 215, w: 256, open: false },
  { id: 'geometry', elId: 'win-geometry', title: 'Geometry', key: 'KeyG', x: 274, y: 500, w: 256, open: false },
  { id: 'paint', elId: 'win-paint', title: 'Palette', key: 'KeyP', x: 548, y: 20, w: 252, open: false },
  { id: 'face', elId: 'win-face', title: 'Selected Face', key: 'KeyF', x: 548, y: 195, w: 252, open: false },
  { id: 'partMotion', elId: 'win-part-motion', title: 'Part Motion', key: 'KeyA', x: 548, y: 340, w: 252, open: false },
  { id: 'modelMotion', elId: 'win-model-motion', title: 'Model Signals', key: 'KeyS', x: 816, y: 20, w: 258, open: false },
  { id: 'display', elId: 'win-display', title: 'Display', key: 'KeyD', x: 816, y: 295, w: 244, open: false },
  { id: 'library', elId: 'win-library', title: 'Library', key: 'KeyL', x: 548, y: 495, w: 268, open: false },
  { id: 'record', elId: 'win-record', title: 'Record', key: 'KeyR', x: 816, y: 480, w: 272, open: false },
];

// Initialize WebGPU renderer, modular command/window spine, and viewport interaction loop.
async function init() {
  const errorEl = document.getElementById('error');
  const canvas = document.getElementById('canvas');

  let renderer;
  try {
    renderer = await createRenderer(canvas, (msg) => {
      const statusEl = document.getElementById('status');
      if (statusEl) statusEl.textContent = `GPU error: ${msg}`;
    });
  } catch (err) {
    errorEl.textContent = err.message || String(err);
    errorEl.classList.remove('hidden');
    return;
  }

  // Editor state kept flat and explicit so UI refreshes stay simple.
  let model = createDronePreset();
  let fileHandle = null;
  let activeTool = 'orbit';
  let isolateMode = 'all';
  let transformTarget = 'part';
  let coordSpace = 'global'; // 'global' | 'local' (relative to active part pivot)
  let lightMode = 2; // Default to Soft Bounce for crisp facet separation
  let activeColorIdx = 0;
  let activePartId = model.parts[0].id;
  let paintEmissive = false;
  let selectedVerts = new Set();
  let primaryVertex = -1;
  let mirrorVertex = -1;
  let hoveredVertex = -1;
  let hoveredTri = -1;
  let hoveredEdge = null;
  let hoveredGizmoAxis = null;
  let snapVertMode = false;
  let snapSourceIdx = -1;
  let snapTargetIdx = -1;
  let snapStartModel = null;
  let selectedTri = -1;
  let stitchVerts = [];
  let showGrid = true;
  let showWire = true;
  let showVertices = true;
  let showGizmoOverlay = true;
  let orthoMode = false;
  let refModel = null;
  let refOffsetX = 1.5;
  let oneShotPick = false;
  let mirrorEnabled = true;
  let isCrawling = true;
  let swarmMode = false;
  let activeCount = 1;
  let attackTimer = 0;
  let turretAngleRad = 0;
  let uiHidden = false;
  let cleanShotMode = false;
  let autosaveTimer = null;
  let blobSeed = 1;
  let lastCursorPos = { x: Math.round(window.innerWidth * 0.5), y: Math.round(window.innerHeight * 0.35) };

  let undoStack = [];
  let redoStack = [];

  const cam = { yaw: 0.65, pitch: 0.55, dist: 3.4, target: [0, 0.25, 0] };
  let lastViewProj = makeViewProj(cam, 1);

  const staggerTimers = new Float32Array(renderer.MAX_INSTANCES);
  const swarmAngles = new Float32Array(renderer.MAX_INSTANCES);
  const swarmRadii = new Float32Array(renderer.MAX_INSTANCES);
  for (let i = 0; i < renderer.MAX_INSTANCES; i++) {
    swarmRadii[i] = i === 0 ? 0 : 1.5 + Math.sqrt(i) * 0.85;
    swarmAngles[i] = i * 2.39996;
    renderer.instanceData[i * 12 + 7] = (i * 0.37) % 6.28;
  }

  // Mount floating windows before caching inner control refs (reparenting keeps element IDs intact).
  const winMgr = new WindowManager(document.getElementById('window-layer'), {
    onChange: () => syncLauncherButtons(),
  });
  const defaultWinMap = {};
  for (const def of WINDOW_DEFS) {
    const contentEl = document.getElementById(def.elId);
    winMgr.register({
      id: def.id,
      title: def.title,
      contentEl,
      defaultX: def.x,
      defaultY: def.y,
      width: def.w,
      open: def.open,
    });
    defaultWinMap[def.id] = { x: def.x, y: def.y, w: def.w, open: def.open };
  }
  window.addEventListener('resize', () => winMgr.clampAll());

  // Cache DOM references.
  const el = {
    rail: document.getElementById('rail'),
    railEdge: document.getElementById('rail-edge'),
    btnPinRail: document.getElementById('btn-pin-rail'),
    lockBadge: document.getElementById('lock-badge'),
    readonlyBar: document.getElementById('readonly-bar'),
    btnClaimLock: document.getElementById('btn-claim-lock'),
    modelName: document.getElementById('model-name'),
    btnNew: document.getElementById('btn-new'),
    btnPreset: document.getElementById('btn-preset'),
    btnOpen: document.getElementById('btn-open'),
    btnSave: document.getElementById('btn-save'),
    btnSaveAs: document.getElementById('btn-save-as'),
    btnImport: document.getElementById('btn-import'),
    btnExport: document.getElementById('btn-export'),
    btnUndo: document.getElementById('btn-undo'),
    btnRedo: document.getElementById('btn-redo'),
    toolButtons: document.getElementById('tool-buttons'),
    btnSnapVert: document.getElementById('btn-snap-vert'),
    btnPickPart: document.getElementById('btn-pick-part'),
    btnToggleGizmo: document.getElementById('btn-toggle-gizmo'),
    winLaunchers: document.getElementById('win-launchers'),
    btnCloseWindows: document.getElementById('btn-close-windows'),
    btnResetLayout: document.getElementById('btn-reset-layout'),
    btnPalette: document.getElementById('btn-palette'),
    btnHideUi: document.getElementById('btn-hide-ui'),
    btnCleanShot: document.getElementById('btn-clean-shot'),
    btnSettings: document.getElementById('btn-settings'),
    btnLibSave: document.getElementById('btn-lib-save'),
    btnLibSaveCopy: document.getElementById('btn-lib-save-copy'),
    libList: document.getElementById('lib-list'),
    recLivePill: document.getElementById('rec-live-pill'),
    recFormat: document.getElementById('rec-format'),
    recMode: document.getElementById('rec-mode'),
    recFps: document.getElementById('rec-fps'),
    recDurRow: document.getElementById('rec-dur-row'),
    recDuration: document.getElementById('rec-duration'),
    chkRecCrop: document.getElementById('chk-rec-crop'),
    btnRecCropReset: document.getElementById('btn-rec-crop-reset'),
    recFormatNote: document.getElementById('rec-format-note'),
    btnRecToggle: document.getElementById('btn-rec-toggle'),
    recPreviewBox: document.getElementById('rec-preview-box'),
    recPreviewVideo: document.getElementById('rec-preview-video'),
    recTrimIn: document.getElementById('rec-trim-in'),
    recTrimOut: document.getElementById('rec-trim-out'),
    btnSetIn: document.getElementById('btn-set-in'),
    btnSetOut: document.getElementById('btn-set-out'),
    recInVal: document.getElementById('rec-in-val'),
    recOutVal: document.getElementById('rec-out-val'),
    btnRecSaveFull: document.getElementById('btn-rec-save-full'),
    btnRecExportTrim: document.getElementById('btn-rec-export-trim'),
    uiHiddenPill: document.getElementById('ui-hidden-pill'),
    seqHud: document.getElementById('seq-hud'),
    isolateButtons: document.getElementById('isolate-buttons'),
    targetButtons: document.getElementById('target-buttons'),
    lightButtons: document.getElementById('light-buttons'),
    chkGrid: document.getElementById('chk-grid'),
    chkWire: document.getElementById('chk-wire'),
    chkVerts: document.getElementById('chk-verts'),
    chkMirror: document.getElementById('chk-mirror'),
    gridSize: document.getElementById('grid-size'),
    btnAddPart: document.getElementById('btn-add-part'),
    btnDupPart: document.getElementById('btn-dup-part'),
    btnMirrorPart: document.getElementById('btn-mirror-part'),
    btnDelPart: document.getElementById('btn-del-part'),
    partSelect: document.getElementById('part-select'),
    partName: document.getElementById('part-name'),
    partParent: document.getElementById('part-parent'),
    pivX: document.getElementById('piv-x'),
    pivY: document.getElementById('piv-y'),
    pivZ: document.getElementById('piv-z'),
    posX: document.getElementById('pos-x'),
    posY: document.getElementById('pos-y'),
    posZ: document.getElementById('pos-z'),
    rotX: document.getElementById('rot-x'),
    rotY: document.getElementById('rot-y'),
    rotZ: document.getElementById('rot-z'),
    coordSpaceButtons: document.getElementById('coord-space-buttons'),
    sizeX: document.getElementById('size-x'),
    sizeY: document.getElementById('size-y'),
    sizeZ: document.getElementById('size-z'),
    btnGroundPart: document.getElementById('btn-ground-part'),
    btnCenterX: document.getElementById('btn-center-x'),
    btnCenterZ: document.getElementById('btn-center-z'),
    btnMoveXN: document.getElementById('btn-move-xn'),
    btnMoveXP: document.getElementById('btn-move-xp'),
    btnMoveYN: document.getElementById('btn-move-yn'),
    btnMoveYP: document.getElementById('btn-move-yp'),
    btnMoveZN: document.getElementById('btn-move-zn'),
    btnMoveZP: document.getElementById('btn-move-zp'),
    btnRotXN: document.getElementById('btn-rot-xn'),
    btnRotXP: document.getElementById('btn-rot-xp'),
    btnRotYN: document.getElementById('btn-rot-yn'),
    btnRotYP: document.getElementById('btn-rot-yp'),
    btnRotZN: document.getElementById('btn-rot-zn'),
    btnRotZP: document.getElementById('btn-rot-zp'),
    btnMrotYN: document.getElementById('btn-mrot-yn'),
    btnMrotY180: document.getElementById('btn-mrot-y180'),
    btnMrotYP: document.getElementById('btn-mrot-yp'),
    btnMrotXN: document.getElementById('btn-mrot-xn'),
    btnMrotXP: document.getElementById('btn-mrot-xp'),
    btnMrotZN: document.getElementById('btn-mrot-zn'),
    btnMrotZP: document.getElementById('btn-mrot-zp'),
    motionPartName: document.getElementById('motion-part-name'),
    partMotionType: document.getElementById('part-motion-type'),
    partMotionSliders: document.getElementById('part-motion-sliders'),
    btnPrimDiamond: document.getElementById('btn-prim-diamond'),
    btnPrimBox: document.getElementById('btn-prim-box'),
    btnPrimSpire: document.getElementById('btn-prim-spire'),
    btnPrimBlob: document.getElementById('btn-prim-blob'),
    btnAddVert: document.getElementById('btn-add-vert'),
    btnDupVert: document.getElementById('btn-dup-vert'),
    btnDelVert: document.getElementById('btn-del-vert'),
    vertInfo: document.getElementById('vert-info'),
    vertX: document.getElementById('vert-x'),
    vertY: document.getElementById('vert-y'),
    vertZ: document.getElementById('vert-z'),
    vertScaleButtons: document.getElementById('vert-scale-buttons'),
    vertAlignButtons: document.getElementById('vert-align-buttons'),
    snapStep: document.getElementById('snap-step'),
    triInfo: document.getElementById('tri-info'),
    btnAssignTri: document.getElementById('btn-assign-tri'),
    btnFlipTri: document.getElementById('btn-flip-tri'),
    btnDelTri: document.getElementById('btn-del-tri'),
    btnAddColor: document.getElementById('btn-add-color'),
    btnPaintPart: document.getElementById('btn-paint-part'),
    swatchGrid: document.getElementById('swatch-grid'),
    btnColorChip: document.getElementById('btn-color-chip'),
    colorPickerHost: document.getElementById('color-picker-host'),
    colorAlpha: document.getElementById('color-alpha'),
    colorAlphaVal: document.getElementById('color-alpha-val'),
    chkEmissive: document.getElementById('chk-emissive'),
    btnIdle: document.getElementById('btn-idle'),
    btnCrawl: document.getElementById('btn-crawl'),
    btnAttack: document.getElementById('btn-attack'),
    btnStagger: document.getElementById('btn-stagger'),
    btnSwarm: document.getElementById('btn-swarm'),
    motionSliders: document.getElementById('motion-sliders'),
    turretAngle: document.getElementById('turret-angle'),
    turretAngleVal: document.getElementById('turret-angle-val'),
    camPills: document.getElementById('cam-pills'),
    btnOrtho: document.getElementById('btn-ortho'),
    btnRefOff: document.getElementById('btn-ref-off'),
    btnRefDrone: document.getElementById('btn-ref-drone'),
    btnRefOpen: document.getElementById('btn-ref-open'),
    refOffsetX: document.getElementById('ref-offset-x'),
    refOffsetXVal: document.getElementById('ref-offset-x-val'),
    status: document.getElementById('status'),
    hudStats: document.getElementById('hud-stats'),
  };

  // Track mouse position continuously so sequence hotkeys spawn windows right under the cursor.
  window.addEventListener('pointermove', (e) => {
    lastCursorPos = { x: e.clientX, y: e.clientY };
  }, { passive: true });

  // Hover-to-reveal side rail with a small close delay to avoid flicker near the edge.
  let railPinned = true;
  try {
    const storedPin = localStorage.getItem(RAIL_PIN_KEY);
    if (storedPin !== null) railPinned = storedPin === '1';
  } catch {
    // Ignore storage access restrictions.
  }

  let railCloseTimer = null;
  function syncRailPin() {
    document.body.classList.toggle('rail-pinned', railPinned);
    el.btnPinRail.classList.toggle('active', railPinned);
    el.btnPinRail.textContent = railPinned ? 'Pinned' : 'Pin';
  }
  function openRailHover() {
    clearTimeout(railCloseTimer);
    el.rail.classList.add('hover-open');
  }
  function closeRailHoverSoon() {
    clearTimeout(railCloseTimer);
    railCloseTimer = setTimeout(() => el.rail.classList.remove('hover-open'), 150);
  }
  el.railEdge.addEventListener('pointerenter', openRailHover);
  el.rail.addEventListener('pointerenter', openRailHover);
  el.rail.addEventListener('pointerleave', closeRailHoverSoon);
  el.btnPinRail.onclick = () => {
    railPinned = !railPinned;
    try { localStorage.setItem(RAIL_PIN_KEY, railPinned ? '1' : '0'); } catch {}
    syncRailPin();
  };
  syncRailPin();

  // Keep launcher button highlights synced with floating window open states.
  function syncLauncherButtons() {
    el.winLaunchers.querySelectorAll('button').forEach((btn) => {
      const entry = winMgr.windows.get(btn.dataset.win);
      btn.classList.toggle('active', Boolean(entry && entry.state.open));
    });
  }

  // Track lock state locally because createTabLock fires onChange synchronously during init.
  let isLockOwner = false;
  let inlineColorPicker = null;
  const confirmDialog = new ConfirmDialog();
  const precisionPop = new PrecisionPopover();
  const library = new ModelLibrary();
  const settings = loadSettings();

  const tabLock = createTabLock((isOwner) => {
    isLockOwner = isOwner;
    el.lockBadge.textContent = isOwner ? 'Editing' : 'Reference';
    el.lockBadge.className = `badge ${isOwner ? 'owner' : 'readonly'}`;
    el.readonlyBar.classList.toggle('hidden', isOwner);
    el.modelName.disabled = !isOwner;
    el.btnSave.disabled = !isOwner;
    el.btnSaveAs.disabled = !isOwner;
    el.btnExport.disabled = !isOwner;
    el.btnLibSave.disabled = !isOwner;
    el.btnLibSaveCopy.disabled = !isOwner;
    el.btnAddColor.disabled = !isOwner;
    el.btnPaintPart.disabled = !isOwner;
    el.btnColorChip.disabled = !isOwner;
    if (inlineColorPicker) inlineColorPicker.setDisabled(!isOwner);
    el.colorAlpha.disabled = !isOwner;
    el.btnPrimDiamond.disabled = !isOwner;
    el.btnPrimBox.disabled = !isOwner;
    el.btnPrimSpire.disabled = !isOwner;
    el.btnPrimBlob.disabled = !isOwner;
    el.btnAddVert.disabled = !isOwner;
    updateHistoryButtons();
    updatePartPanel();
    updateGeometryPanels();
    refreshLibraryUI();
    setStatus(isOwner ? 'Edit lock active.' : 'Read-only reference mode.');
  });

  // Keep the linked IndexedDB library ID persisted alongside the working autosave.
  function setActiveLibraryId(id) {
    library.activeId = id || null;
    if (isLockOwner) saveActiveLibraryId(library.activeId);
  }

  // Render the IndexedDB browser model library list.
  function refreshLibraryUI() {
    renderLibraryList(el.libList, library.entries, library.activeId, isLockOwner, {
      onLoad: async (id) => {
        try {
          const loaded = await library.load(id);
          if (!loaded) return;
          setActiveLibraryId(loaded.id);
          applyModel(loaded.model, null, `Loaded "${loaded.name}" from browser library.`);
          refreshLibraryUI();
        } catch (err) {
          setStatus(`Library load failed: ${err.message}`);
        }
      },
      onDuplicate: async (id) => {
        if (!canEdit()) return;
        try {
          const copy = await library.duplicate(id);
          if (copy) {
            setActiveLibraryId(copy.id);
            setStatus(`Duplicated "${copy.name}" in library.`);
          }
          refreshLibraryUI();
        } catch (err) {
          setStatus(`Duplicate failed: ${err.message}`);
        }
      },
      onDelete: async (entry) => {
        if (!canEdit()) return;
        const ok = await confirmDialog.ask({
          title: 'Delete Library Model',
          message: `Remove "${entry.name}" from your browser library? Disk JSON files are untouched.`,
          confirmLabel: 'Delete',
        });
        if (!ok) { setStatus('Delete canceled.'); return; }
        await library.remove(entry.id);
        setActiveLibraryId(library.activeId);
        refreshLibraryUI();
        setStatus(`Deleted "${entry.name}" from library.`);
      },
    });
  }

  // Hide the Reset button when no default-open windows are configured in Settings.
  function syncResetButton() {
    const hasDefaults = settings.defaultOpenWindows.length > 0;
    el.btnResetLayout.classList.toggle('hidden', !hasDefaults);
  }

  if (tabLock.isOwner) {
    const saved = loadAutosave();
    if (saved) {
      model = saved;
      activePartId = model.parts[0].id;
      library.activeId = loadActiveLibraryId();
      setStatus(`Restored autosave: ${model.name}`);
    }
  }

  // Update footer status text (also mirror to tooltip when truncated).
  function setStatus(msg) {
    el.status.textContent = msg;
    el.status.title = msg;
  }

  // Toggle all editor chrome on/off for clean uninterrupted viewing/gizmo editing.
  function setUiHidden(hidden) {
    uiHidden = Boolean(hidden);
    if (!uiHidden) cleanShotMode = false;
    document.body.classList.toggle('ui-hidden', uiHidden);
    el.uiHiddenPill.textContent = cleanShotMode
      ? 'Clean shot — Shift+H or click'
      : 'UI hidden — press H or click';
    el.uiHiddenPill.classList.toggle('hidden', !uiHidden);
  }

  // Toggle screenshot mode: hides all UI plus grid, wireframe, dots, pivot, and gizmos.
  function setCleanShotMode(active) {
    cleanShotMode = Boolean(active);
    setUiHidden(cleanShotMode);
    if (cleanShotMode) {
      el.uiHiddenPill.textContent = 'Clean shot — Shift+H or click';
    }
  }

  // Return the currently active part, falling back to the first part if needed.
  function getActivePart() {
    let part = model.parts.find((p) => p.id === activePartId);
    if (!part && model.parts.length > 0) {
      part = model.parts[0];
      activePartId = part.id;
    }
    return part || null;
  }

  // Return effective isolation mode (Orbit preview always shows the full model).
  function getEffectiveIsolateMode() {
    return (activeTool === 'orbit' || swarmMode) ? 'all' : isolateMode;
  }

  // Return vertex indices belonging to the active part when isolating/ghosting, else null.
  function getVisibleVertexSet() {
    const iso = getEffectiveIsolateMode();
    if (iso === 'all') return null;
    const part = getActivePart();
    if (!part) return null;
    return new Set(getPartVertexIndices(model, part.id));
  }

  // Push current model state onto the undo stack and clear redo branch.
  function pushUndo() {
    undoStack.push(cloneModel(model));
    if (undoStack.length > MAX_HISTORY) undoStack.shift();
    redoStack = [];
    updateHistoryButtons();
  }

  // Sync Undo/Redo button enabled states with stack depth and lock ownership.
  function updateHistoryButtons() {
    el.btnUndo.disabled = !isLockOwner || undoStack.length === 0;
    el.btnRedo.disabled = !isLockOwner || redoStack.length === 0;
  }

  // Restore the most recent undo snapshot.
  function undo() {
    if (!canEdit() || undoStack.length === 0) return;
    redoStack.push(cloneModel(model));
    model = undoStack.pop();
    clearSelection();
    syncAfterReplace('Undid last change.');
  }

  // Reapply the most recently undone snapshot.
  function redo() {
    if (!canEdit() || redoStack.length === 0) return;
    undoStack.push(cloneModel(model));
    model = redoStack.pop();
    clearSelection();
    syncAfterReplace('Redid change.');
  }

  // Reset vertex, triangle, and stitch selections cleanly after structural changes.
  function clearSelection() {
    selectedVerts = new Set();
    primaryVertex = -1;
    mirrorVertex = -1;
    hoveredVertex = -1;
    selectedTri = -1;
    stitchVerts = [];
  }

  // Debounce localStorage autosave writes strictly while holding the edit lock.
  function scheduleAutosave() {
    if (!isLockOwner) return;
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => saveAutosave(model), 300);
  }

  // Guard mutation paths cleanly when a tab is in read-only reference mode.
  function canEdit() {
    if (isLockOwner) return true;
    setStatus('Read-only tab — click "Take Lock" to edit.');
    return false;
  }

  // Sync GPU mesh buffers, part pivot crosshair, and vertex marker highlights.
  function refreshGeometry(shouldAutosave = true) {
    const activePart = getActivePart();
    const iso = getEffectiveIsolateMode();
    renderer.uploadModel(model, {
      activePartId: activePart ? activePart.id : -1,
      isolateMode: iso,
    });
    renderer.uploadPivotMarker(activePart ? activePart.pivot : null);
    mirrorVertex = selectedVerts.size === 1 && primaryVertex >= 0 && mirrorEnabled
      ? findMirrorVertex(model, primaryVertex)
      : -1;
    renderer.uploadMarkers(model, selectedVerts, mirrorVertex, hoveredVertex, stitchVerts, getVisibleVertexSet());
    updatePartPanel();
    updateGeometryPanels();
    if (shouldAutosave) scheduleAutosave();
  }

  // Sync UI controls after replacing the model via Undo, Redo, Open, New, or Preset.
  function syncAfterReplace(message = '') {
    activeColorIdx = Math.min(activeColorIdx, Math.max(0, model.palette.length - 1));
    getActivePart();
    el.modelName.value = model.name;
    renderPalette();
    renderMotionSliders();
    updateHistoryButtons();
    refreshGeometry(true);
    if (message) setStatus(message);
  }

  // Load a new model file or preset and clear edit history.
  function applyModel(nextModel, nextHandle = null, message = '') {
    model = nextModel;
    fileHandle = nextHandle;
    activePartId = model.parts[0].id;
    undoStack = [];
    redoStack = [];
    clearSelection();
    syncAfterReplace(message);
  }

  // Populate the parts dropdown, parent dropdown, pivot fields, transform buttons, and motion sliders.
  function updatePartPanel() {
    const part = getActivePart();
    const editable = Boolean(part) && isLockOwner;

    el.btnAddPart.disabled = !isLockOwner || model.parts.length >= MAX_PARTS;
    el.btnDupPart.disabled = !editable || model.parts.length >= MAX_PARTS;
    el.btnMirrorPart.disabled = !editable || model.parts.length >= MAX_PARTS;
    el.btnDelPart.disabled = !editable;
    el.partName.disabled = !editable;
    el.partParent.disabled = !editable;
    el.pivX.disabled = !editable;
    el.pivY.disabled = !editable;
    el.pivZ.disabled = !editable;
    el.posX.disabled = !editable;
    el.posY.disabled = !editable;
    el.posZ.disabled = !editable;
    el.rotX.disabled = !editable;
    el.rotY.disabled = !editable;
    el.rotZ.disabled = !editable;
    el.btnGroundPart.disabled = !editable;
    el.btnCenterX.disabled = !editable;
    el.btnCenterZ.disabled = !editable;
    el.partMotionType.disabled = !editable;
    for (const btn of [
      el.btnMoveXN, el.btnMoveXP, el.btnMoveYN, el.btnMoveYP, el.btnMoveZN, el.btnMoveZP,
      el.btnRotXN, el.btnRotXP, el.btnRotYN, el.btnRotYP, el.btnRotZN, el.btnRotZP,
      el.btnMrotYN, el.btnMrotY180, el.btnMrotYP, el.btnMrotXN, el.btnMrotXP, el.btnMrotZN, el.btnMrotZP,
    ]) {
      btn.disabled = !editable;
    }
    document.querySelectorAll('[data-scale]').forEach((btn) => { btn.disabled = !editable; });

    el.partSelect.innerHTML = '';
    for (const p of model.parts) {
      const opt = document.createElement('option');
      opt.value = String(p.id);
      opt.textContent = `#${p.id} ${p.name} (${p.motion?.type || 'none'})`;
      el.partSelect.appendChild(opt);
    }
    if (!part) return;
    el.partSelect.value = String(part.id);
    el.partName.value = part.name;
    el.motionPartName.textContent = part.name;

    el.partParent.innerHTML = '';
    const rootOpt = document.createElement('option');
    rootOpt.value = '-1';
    rootOpt.textContent = 'parent: root';
    el.partParent.appendChild(rootOpt);
    for (const p of model.parts) {
      if (p.id === part.id || wouldCreateCycle(model, part.id, p.id)) continue;
      const opt = document.createElement('option');
      opt.value = String(p.id);
      opt.textContent = `parent: ${p.name}`;
      el.partParent.appendChild(opt);
    }
    el.partParent.value = String(part.parent);

    el.pivX.value = part.pivot[0].toFixed(2);
    el.pivY.value = part.pivot[1].toFixed(2);
    el.pivZ.value = part.pivot[2].toFixed(2);
    el.posX.value = part.pivot[0].toFixed(2);
    el.posY.value = part.pivot[1].toFixed(2);
    el.posZ.value = part.pivot[2].toFixed(2);
    const bounds = getPartBounds(model, part.id);
    const hasSize = Boolean(bounds) && editable;
    el.sizeX.disabled = !hasSize;
    el.sizeY.disabled = !hasSize;
    el.sizeZ.disabled = !hasSize;
    el.sizeX.value = bounds ? bounds.size[0].toFixed(2) : '';
    el.sizeY.value = bounds ? bounds.size[1].toFixed(2) : '';
    el.sizeZ.value = bounds ? bounds.size[2].toFixed(2) : '';
    el.partMotionType.value = part.motion?.type || 'none';

    renderPartMotionSliders(part, editable);
  }

  // Build amplitude/frequency/phase sliders for the active part's motion operator.
  function renderPartMotionSliders(part, editable) {
    el.partMotionSliders.innerHTML = '';
    if (!part.motion || part.motion.type === 'none') return;

    for (const spec of PART_MOTION_SPECS) {
      const row = document.createElement('label');
      row.className = 'slider-row';

      const name = document.createElement('span');
      name.textContent = spec.label;

      const input = document.createElement('input');
      input.type = 'range';
      input.min = String(spec.min);
      input.max = String(spec.max);
      input.step = String(spec.step);
      input.value = String(part.motion[spec.key] ?? 0);
      input.disabled = !editable;

      const val = document.createElement('span');
      val.textContent = Number(part.motion[spec.key] ?? 0).toFixed(2);
      bindPrecisionTrigger(val, precisionPop, () => (isLockOwner ? {
        label: `${part.name} › ${spec.label}`,
        min: spec.min,
        max: spec.max,
        coarseStep: spec.step,
        onBeforeEdit: pushUndo,
        get: () => part.motion[spec.key] ?? 0,
        set: (next) => {
          part.motion[spec.key] = next;
          input.value = String(next);
          val.textContent = next.toFixed(2);
          renderer.uploadModel(model, {
            activePartId: part.id,
            isolateMode: getEffectiveIsolateMode(),
          });
          scheduleAutosave();
        },
      } : null));

      let pushed = false;
      input.onpointerdown = () => { pushed = false; };
      input.oninput = () => {
        if (!pushed && isLockOwner) { pushUndo(); pushed = true; }
        const next = Number(input.value);
        part.motion[spec.key] = next;
        val.textContent = next.toFixed(2);
        renderer.uploadModel(model, {
          activePartId: part.id,
          isolateMode: getEffectiveIsolateMode(),
        });
        scheduleAutosave();
      };

      row.append(name, input, val);
      el.partMotionSliders.appendChild(row);
    }
  }

  // Update vertex XYZ inputs, vertex group buttons, and selected face controls.
  function updateGeometryPanels() {
    const selCount = selectedVerts.size;
    const validPrimary = selCount === 1 && primaryVertex >= 0 && primaryVertex < model.vertices.length;
    const editSingle = validPrimary && isLockOwner;
    const editAny = selCount > 0 && isLockOwner;

    el.vertX.disabled = !editSingle;
    el.vertY.disabled = !editSingle;
    el.vertZ.disabled = !editSingle;
    el.btnDupVert.disabled = !editSingle;
    el.btnDelVert.disabled = !editAny;
    el.vertScaleButtons.querySelectorAll('button').forEach((btn) => { btn.disabled = !editAny; });
    el.vertAlignButtons.querySelectorAll('button').forEach((btn) => { btn.disabled = !(selCount >= 2 && isLockOwner); });

    if (selCount === 0) {
      el.vertInfo.textContent = stitchVerts.length > 0 ? `stitch ${stitchVerts.length}/3` : 'none';
      el.vertX.value = '';
      el.vertY.value = '';
      el.vertZ.value = '';
    } else if (selCount > 1) {
      el.vertInfo.textContent = `${selCount} verts selected`;
      el.vertX.value = '';
      el.vertY.value = '';
      el.vertZ.value = '';
    } else {
      const v = model.vertices[primaryVertex];
      const part = getActivePart();
      const pv = (coordSpace === 'local' && part) ? part.pivot : [0, 0, 0];
      el.vertInfo.textContent = mirrorVertex >= 0
        ? `#${primaryVertex} (mirror #${mirrorVertex})`
        : `#${primaryVertex}`;
      el.vertX.value = (v[0] - pv[0]).toFixed(3);
      el.vertY.value = (v[1] - pv[1]).toFixed(3);
      el.vertZ.value = (v[2] - pv[2]).toFixed(3);
    }

    const validTri = selectedTri >= 0 && selectedTri < model.triangles.length;
    el.btnAssignTri.disabled = !(validTri && isLockOwner);
    el.btnFlipTri.disabled = !(validTri && isLockOwner);
    el.btnDelTri.disabled = !(validTri && isLockOwner);
    if (validTri) {
      const pid = model.triangles[selectedTri][4];
      const owner = model.parts.find((p) => p.id === pid);
      el.triInfo.textContent = `#${selectedTri} (${owner ? owner.name : pid})`;
    } else {
      el.triInfo.textContent = 'none';
    }
  }

  // Build palette swatch buttons and sync active swatch color/alpha controls.
  function renderPalette() {
    el.swatchGrid.innerHTML = '';
    model.palette.forEach((col, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `swatch${i === activeColorIdx ? ' active' : ''}`;
      const r = Math.round(col[0] * 255);
      const g = Math.round(col[1] * 255);
      const b = Math.round(col[2] * 255);
      btn.style.setProperty('--swatch-color', `rgba(${r}, ${g}, ${b}, ${col[3]})`);
      btn.title = `Color ${i} (alpha ${col[3].toFixed(2)})`;
      btn.onclick = () => {
        activeColorIdx = i;
        renderPalette();
      };
      el.swatchGrid.appendChild(btn);
    });

    const cur = model.palette[activeColorIdx] || [1, 1, 1, 1];
    el.btnColorChip.style.background = rgbToHex(cur);
    if (inlineColorPicker) inlineColorPicker.setRgb(cur);
    el.colorAlpha.value = String(cur[3]);
    el.colorAlphaVal.textContent = cur[3].toFixed(2);
  }

  // Build global whole-body motion preview sliders directly from GLOBAL_MOTION_SPECS.
  function renderMotionSliders() {
    el.motionSliders.innerHTML = '';
    for (const spec of GLOBAL_MOTION_SPECS) {
      const row = document.createElement('label');
      row.className = 'slider-row';

      const name = document.createElement('span');
      name.textContent = spec.label;

      const input = document.createElement('input');
      input.type = 'range';
      input.min = String(spec.min);
      input.max = String(spec.max);
      input.step = String(spec.step);
      input.value = String(model.motion[spec.key] ?? 0);

      const val = document.createElement('span');
      val.textContent = Number(model.motion[spec.key] ?? 0).toFixed(spec.step < 0.01 ? 3 : 2);
      bindPrecisionTrigger(val, precisionPop, () => (isLockOwner ? {
        label: `Model › ${spec.label}`,
        min: spec.min,
        max: spec.max,
        coarseStep: spec.step,
        onBeforeEdit: pushUndo,
        get: () => model.motion[spec.key] ?? 0,
        set: (next) => {
          model.motion[spec.key] = next;
          input.value = String(next);
          val.textContent = next.toFixed(spec.step < 0.01 ? 3 : 2);
          scheduleAutosave();
        },
      } : null));

      let sliderUndoPushed = false;
      input.onpointerdown = () => { sliderUndoPushed = false; };
      input.oninput = () => {
        if (!sliderUndoPushed && isLockOwner) {
          pushUndo();
          sliderUndoPushed = true;
        }
        const next = Number(input.value);
        model.motion[spec.key] = next;
        val.textContent = next.toFixed(spec.step < 0.01 ? 3 : 2);
        scheduleAutosave();
      };

      row.append(name, input, val);
      el.motionSliders.appendChild(row);
    }
  }

  // Move the primary vertex (and its X-mirror twin) with optional grid snapping.
  function movePrimaryVertex(nextPos, pairedMirrorIdx) {
    const snap = Number(el.snapStep.value);
    const v = model.vertices[primaryVertex];
    v[0] = snapValue(nextPos[0], snap);
    v[1] = snapValue(nextPos[1], snap);
    v[2] = snapValue(nextPos[2], snap);

    if (mirrorEnabled && pairedMirrorIdx >= 0 && pairedMirrorIdx < model.vertices.length) {
      const m = model.vertices[pairedMirrorIdx];
      m[0] = -v[0];
      m[1] = v[1];
      m[2] = v[2];
    }
    refreshGeometry(true);
  }

  // Spawn a primitive as its own named part (when under MAX_PARTS) with centroid pivot.
  function spawnPrimitive(label, prim) {
    if (!canEdit()) return;
    pushUndo();

    let targetPart = getActivePart();
    const created = addPart(model, `${label}_${model.parts.length}`, [0, 0, 0], -1, {
      type: 'none',
      amp: 0.2,
      freq: 4.0,
      phase: 0.0,
    });
    if (created) {
      targetPart = created;
      activePartId = created.id;
    }

    const startIdx = appendPrimitive(model, prim, activeColorIdx, targetPart.id);
    if (created) {
      created.pivot = computeCentroid(model, getPartVertexIndices(model, created.id));
    }

    selectedVerts = new Set([startIdx]);
    primaryVertex = startIdx;
    selectedTri = -1;
    stitchVerts = [];
    setTool('move');
    refreshGeometry(true);
    setStatus(created
      ? `Added ${created.name} (${prim.triangles.length} tris).`
      : `Max ${MAX_PARTS} parts reached — appended ${label} to ${targetPart.name}.`);
  }

  // Nudge the active part/mesh/pivot along one axis using the current Snap step (or 0.25 if Off).
  function nudgeActivePart(axis, dir) {
    if (!canEdit()) return;
    const part = getActivePart();
    if (!part) return;
    const rawStep = Number(el.snapStep.value);
    const step = rawStep > 0 ? rawStep : 0.25;
    const delta = [0, 0, 0];
    delta[axis] = step * dir;
    pushUndo();
    movePart(model, part.id, delta, transformTarget);
    refreshGeometry(true);
  }

  // Delete all selected vertices (plus single-selection X-mirror twin when enabled).
  function removeSelectedVertices() {
    if (!canEdit() || selectedVerts.size === 0) return;
    pushUndo();
    const toRemove = Array.from(selectedVerts);
    if (selectedVerts.size === 1 && mirrorEnabled && mirrorVertex >= 0) {
      toRemove.push(mirrorVertex);
    }
    deleteVertices(model, toRemove);
    clearSelection();
    refreshGeometry(true);
    setStatus(`Deleted ${toRemove.length} vertex${toRemove.length > 1 ? 'es' : ''}.`);
  }

  // Rotate the active part by 45 degrees (or 15 with Shift) around X, Y, or Z.
  function rotateActivePart(axis, dir, fine = false) {
    if (!canEdit()) return;
    const part = getActivePart();
    if (!part) return;
    const deg = fine ? 15 : 45;
    pushUndo();
    rotatePartAxis(model, part.id, axis, (dir * deg * Math.PI) / 180);
    refreshGeometry(true);
  }

  // Rotate the entire model (all vertices and part pivots) around the world origin.
  function rotateWholeModel(axis, deg) {
    if (!canEdit()) return;
    if (model.vertices.length === 0 && model.parts.length === 0) return;
    pushUndo();
    rotateModelAxis(model, axis, (deg * Math.PI) / 180);
    refreshGeometry(true);
    setStatus(`Rotated whole model ${deg >= 0 ? '+' : ''}${deg}° around ${axis.toUpperCase()}.`);
  }

  // Build line-list preview overlay for hovered face outline, Poke split lines, or V-snap tether.
  function buildPreviewLines() {
    const out = [];
    const pushLine = (a, b, col) => {
      out.push(a[0], a[1], a[2], col[0], col[1], col[2], col[3]);
      out.push(b[0], b[1], b[2], col[0], col[1], col[2], col[3]);
    };

    if (snapVertMode && snapSourceIdx >= 0 && model.vertices[snapSourceIdx]) {
      const srcBase = snapStartModel && snapStartModel.vertices[snapSourceIdx]
        ? snapStartModel.vertices[snapSourceIdx]
        : model.vertices[snapSourceIdx];
      const src = model.vertices[snapSourceIdx];
      const tick = 0.06;
      const sc = [1.0, 0.82, 0.18, 1.0];
      pushLine([src[0] - tick, src[1], src[2]], [src[0] + tick, src[1], src[2]], sc);
      pushLine([src[0], src[1] - tick, src[2]], [src[0], src[1] + tick, src[2]], sc);
      pushLine([src[0], src[1], src[2] - tick], [src[0], src[1], src[2] + tick], sc);

      if (snapTargetIdx >= 0 && model.vertices[snapTargetIdx]) {
        const dst = model.vertices[snapTargetIdx];
        const dc = [0.25, 0.92, 1.0, 1.0];
        pushLine(srcBase, dst, dc);
        pushLine([dst[0] - tick, dst[1], dst[2]], [dst[0] + tick, dst[1], dst[2]], dc);
        pushLine([dst[0], dst[1] - tick, dst[2]], [dst[0], dst[1] + tick, dst[2]], dc);
        pushLine([dst[0], dst[1], dst[2] - tick], [dst[0], dst[1], dst[2] + tick], dc);
      }
      return new Float32Array(out);
    }

    if (activeTool === 'split' && hoveredEdge && !oneShotPick) {
      const { u, v } = hoveredEdge;
      const vu = model.vertices[u];
      const vv = model.vertices[v];
      if (vu && vv) {
        const mid = [(vu[0] + vv[0]) * 0.5, (vu[1] + vv[1]) * 0.5, (vu[2] + vv[2]) * 0.5];
        pushLine(vu, vv, [0.25, 0.92, 1.0, 1.0]);
        const tick = 0.05;
        const cutCol = [1.0, 0.62, 0.16, 0.98];
        pushLine([mid[0] - tick, mid[1], mid[2]], [mid[0] + tick, mid[1], mid[2]], cutCol);
        pushLine([mid[0], mid[1] - tick, mid[2]], [mid[0], mid[1] + tick, mid[2]], cutCol);
        pushLine([mid[0], mid[1], mid[2] - tick], [mid[0], mid[1], mid[2] + tick], cutCol);
        for (const t of model.triangles) {
          const hasU = t[0] === u || t[1] === u || t[2] === u;
          const hasV = t[0] === v || t[1] === v || t[2] === v;
          if (!hasU || !hasV) continue;
          const opp = t.slice(0, 3).find((idx) => idx !== u && idx !== v);
          if (opp !== undefined && model.vertices[opp]) {
            pushLine(mid, model.vertices[opp], cutCol);
          }
        }
        return new Float32Array(out);
      }
    }

    if (hoveredTri >= 0 && hoveredTri < model.triangles.length && (oneShotPick || activeTool === 'paint' || activeTool === 'poke')) {
      const [a, b, c] = model.triangles[hoveredTri];
      const va = model.vertices[a];
      const vb = model.vertices[b];
      const vc = model.vertices[c];
      const borderCol = activeTool === 'poke' && !oneShotPick
        ? [1.0, 0.86, 0.25, 0.95]
        : [0.65, 0.95, 1.0, 0.85];
      pushLine(va, vb, borderCol);
      pushLine(vb, vc, borderCol);
      pushLine(vc, va, borderCol);

      if (activeTool === 'poke' && !oneShotPick) {
        const mid = [(va[0] + vb[0] + vc[0]) / 3, (va[1] + vb[1] + vc[1]) / 3, (va[2] + vb[2] + vc[2]) / 3];
        const cutCol = [1.0, 0.58, 0.16, 0.95];
        pushLine(va, mid, cutCol);
        pushLine(vb, mid, cutCol);
        pushLine(vc, mid, cutCol);
      }
      return new Float32Array(out);
    }

    return null;
  }

  // Compute active gizmo mode, world anchor, and distance-scaled size (or null when hidden).
  function getGizmoSpec() {
    if (!showGizmoOverlay || oneShotPick || snapVertMode || swarmMode || activeTool === 'orbit' || activeTool === 'stitch' || activeTool === 'poke' || activeTool === 'split' || activeTool === 'paint') {
      return null;
    }
    const size = getGizmoSize(cam.dist);
    if (activeTool === 'vertex') {
      if (selectedVerts.size === 0) return null;
      return { mode: 'move', origin: computeCentroid(model, Array.from(selectedVerts)), size };
    }
    const part = getActivePart();
    if (!part) return null;
    return { mode: activeTool, origin: [...part.pivot], size };
  }

  // Switch active editor tool, clear pending stitch/snap state, and update cursor hint.
  function setTool(tool) {
    activeTool = tool;
    hoveredGizmoAxis = null;
    hoveredTri = -1;
    hoveredEdge = null;
    if (tool !== 'stitch') stitchVerts = [];
    if (snapVertMode) setSnapVertMode(false);
    canvas.classList.toggle('tool-vertex', tool === 'vertex' || tool === 'poke' || tool === 'split');
    canvas.classList.toggle('tool-stitch', tool === 'stitch');
    canvas.classList.toggle('tool-paint', tool === 'paint');
    el.toolButtons.querySelectorAll('button[data-tool]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tool === tool);
    });
    refreshGeometry(false);
  }

  // Toggle vertex-to-vertex part snap mode (V): grab active part corner, snap onto another part corner.
  function setSnapVertMode(active) {
    snapVertMode = Boolean(active);
    snapSourceIdx = -1;
    snapTargetIdx = -1;
    snapStartModel = null;
    el.btnSnapVert.classList.toggle('active', snapVertMode);
    canvas.style.cursor = snapVertMode ? 'crosshair' : '';
    if (snapVertMode) {
      if (oneShotPick) setOneShotPick(false);
      setStatus('Vertex Snap: drag a corner on the active part onto any other part corner (V or Esc to exit).');
    }
    refreshGeometry(false);
  }

  // Enter or cancel the one-shot spring-loaded part picker (Q key / button).
  function setOneShotPick(active) {
    oneShotPick = active;
    el.btnPickPart.classList.toggle('active', active);
    canvas.style.cursor = active ? 'crosshair' : '';
    if (active) setStatus('Pick part (click empty: clear selection, Esc: cancel).');
    refreshGeometry(false);
  }

  // Toggle whether axis-locked 3D gizmos appear over Vertex/Move/Rotate tools.
  function toggleGizmo() {
    showGizmoOverlay = !showGizmoOverlay;
    hoveredGizmoAxis = null;
    el.btnToggleGizmo.classList.toggle('active', showGizmoOverlay);
    el.btnToggleGizmo.textContent = showGizmoOverlay ? 'Gizmo: On' : 'Gizmo: Off';
    setStatus(showGizmoOverlay ? '3D axis gizmo enabled.' : '3D axis gizmo off (free camera-plane move).');
  }

  // Switch part isolation mode ('all' | 'ghost' | 'solo').
  function setIsolateMode(mode) {
    isolateMode = mode;
    el.isolateButtons.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b.dataset.iso === mode);
    });
    refreshGeometry(false);
  }

  // Switch transform target mode ('part' | 'mesh' | 'pivot').
  function setTransformTarget(target) {
    transformTarget = target;
    el.targetButtons.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b.dataset.target === target);
    });
    setStatus(`Transform target: ${transformTarget}`);
  }

  // Switch viewport lighting mode (0 unlit, 1 game-lit, 2 soft bounce).
  function setLightMode(mode) {
    lightMode = mode;
    el.lightButtons.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.light) === mode);
    });
  }

  // Apply named camera preset views or recenter orbit target on origin.
  function applyCameraPreset(preset) {
    const dist = swarmMode ? 36 : cam.dist;
    if (preset === 'center') {
      cam.target = [0, 0.25, 0];
      setStatus('Recentered orbit on origin.');
      return;
    }
    cam.dist = preset === '3d' ? (swarmMode ? 36 : 3.4) : dist;
    if (preset === '3d') {
      cam.yaw = 0.65; cam.pitch = 0.55; cam.target = [0, 0.25, 0];
    } else if (preset === 'front') {
      cam.yaw = 0; cam.pitch = 0.02; cam.target = [0, 0.35, 0];
    } else if (preset === 'side') {
      cam.yaw = Math.PI / 2; cam.pitch = 0.02; cam.target = [0, 0.35, 0];
    } else if (preset === 'top') {
      cam.yaw = 0; cam.pitch = 1.44; cam.target = [0, 0, 0];
    }
  }

  async function handleExport(forcePrompt = false) {
    if (!canEdit()) return;
    try {
      const result = await saveModelFile(model, fileHandle, forcePrompt);
      if (!result) return;
      fileHandle = result.handle;
      setStatus(`Exported ${result.fileName}`);
    } catch (err) {
      setStatus(`Export failed: ${err.message}`);
    }
  }

  async function handleImport() {
    try {
      const result = await openModelFile();
      if (!result) return;
      // Importing a disk JSON starts unlinked from any previous Library entry until saved.
      setActiveLibraryId(null);
      applyModel(result.model, result.handle, `Imported ${result.fileName}`);
      refreshLibraryUI();
    } catch (err) {
      setStatus(`Import failed: ${err.message}`);
    }
  }

  async function handleLibrarySave(asCopy = false) {
    if (!canEdit()) return;
    try {
      const targetId = asCopy ? null : library.activeId;
      const saved = await library.save(model, targetId);
      setActiveLibraryId(saved.id);
      refreshLibraryUI();
      setStatus(asCopy
        ? `Saved copy "${saved.name}" to library.`
        : `Saved "${saved.name}" to library.`);
    } catch (err) {
      setStatus(`Library save failed: ${err.message}`);
    }
  }

  function handleLibraryOpen() {
    if (uiHidden) setUiHidden(false);
    winMgr.open('library', lastCursorPos);
    syncLauncherButtons();
    library.refresh().then(() => {
    // Drop a stale link if the saved entry was deleted from IndexedDB externally.
    if (library.activeId && !library.entries.some((e) => e.id === library.activeId)) {
      setActiveLibraryId(null);
    }
    refreshLibraryUI();
  });
  }

  // Unified ActionRegistry powering palette search, keybind sequences, and future Settings rebinding.
  const registry = new ActionRegistry();
  const palette = new CommandPalette(registry, () => ({ isLockOwner, model }));

  // File & Library actions (Ctrl+S defaults to browser IndexedDB Library)
  registry.register({ id: 'file.new', group: 'File', title: 'New Empty Model', execute: () => { if (canEdit()) { setActiveLibraryId(null); applyModel(createEmptyModel('untitled'), null, 'Started new empty model.'); refreshLibraryUI(); setTool('vertex'); } } });
  registry.register({ id: 'file.drone', group: 'File', title: 'Load Drone Preset', description: 'Suzanne reference model', execute: () => { setActiveLibraryId(null); applyModel(createDronePreset(), null, 'Loaded drone preset.'); refreshLibraryUI(); } });
  registry.register({ id: 'file.open', group: 'File', title: 'Load from Library', description: 'Opens browser Library window', execute: handleLibraryOpen });
  registry.register({ id: 'file.save', group: 'File', title: 'Save to Library', isEnabled: () => isLockOwner, execute: () => handleLibrarySave(false) });
  registry.register({ id: 'file.saveAs', group: 'File', title: 'Save Copy to Library', isEnabled: () => isLockOwner, execute: () => handleLibrarySave(true) });
  registry.register({ id: 'file.import', group: 'File', title: 'Import JSON File…', execute: handleImport });
  registry.register({ id: 'file.export', group: 'File', title: 'Export JSON File…', isEnabled: () => isLockOwner, execute: () => handleExport(false) });
  registry.register({ id: 'file.exportAs', group: 'File', title: 'Export JSON As…', isEnabled: () => isLockOwner, execute: () => handleExport(true) });
  registry.bindDefault('Ctrl+KeyS', 'file.save');
  registry.bindDefault('Ctrl+Shift+KeyS', 'file.saveAs');

  registry.register({ id: 'edit.undo', group: 'Edit', title: 'Undo', isEnabled: () => isLockOwner && undoStack.length > 0, execute: undo });
  registry.register({ id: 'edit.redo', group: 'Edit', title: 'Redo', isEnabled: () => isLockOwner && redoStack.length > 0, execute: redo });
  registry.bindDefault('Ctrl+KeyZ', 'edit.undo');
  registry.bindDefault('Ctrl+Shift+KeyZ', 'edit.redo');
  registry.bindDefault('Ctrl+KeyY', 'edit.redo');

  // Tool actions
  for (const [id, title] of [
    ['orbit', 'Orbit'], ['move', 'Move (Gizmo)'], ['rotate', 'Rotate (Gizmo)'],
    ['vertex', 'Vertex Edit'], ['stitch', 'Stitch Face'], ['poke', 'Poke Face (Split 1→3)'], ['split', 'Split Edge (Cut 1→2)'], ['paint', 'Paint Face'],
  ]) {
    registry.register({ id: `tool.${id}`, group: 'Tool', title, execute: () => setTool(id) });
  }
  registry.register({ id: 'tool.snapVert', group: 'Tool', title: 'Vertex-to-Vertex Part Snap', description: 'Drag active corner onto another part corner', execute: () => setSnapVertMode(!snapVertMode) });
  registry.register({ id: 'tool.pick', group: 'Tool', title: 'One-Shot Part Picker', description: 'Select part or clear selection', execute: () => setOneShotPick(!oneShotPick) });
  registry.register({ id: 'tool.toggleGizmo', group: 'Tool', title: 'Toggle 3D Gizmo', execute: toggleGizmo });
  registry.bindDefault('KeyV', 'tool.snapVert');
  registry.bindDefault('KeyQ', 'tool.pick');

  // Floating window spawn-at-cursor sequence bindings (W > ?)
  for (const def of WINDOW_DEFS) {
    registry.register({
      id: `window.${def.id}`,
      group: 'Window',
      title: `Toggle ${def.title}`,
      description: 'Opens centered at cursor',
      execute: () => {
        if (uiHidden) setUiHidden(false);
        winMgr.toggle(def.id, lastCursorPos);
        syncLauncherButtons();
      },
    });
    registry.bindDefault(`KeyW ${def.key}`, `window.${def.id}`);
  }
  registry.register({
    id: 'window.resetLayout',
    group: 'Window',
    title: 'Reset Window Layout',
    description: 'Opens windows configured in Settings',
    execute: () => {
      const openSet = new Set(settings.defaultOpenWindows);
      const customDefaults = {};
      for (const [id, d] of Object.entries(defaultWinMap)) {
        customDefaults[id] = { ...d, open: openSet.has(id) };
      }
      winMgr.resetLayout(customDefaults);
      syncLauncherButtons();
      setStatus(openSet.size > 0 ? 'Reset floating window layout.' : 'Closed all windows (no Reset defaults set).');
    },
  });
  registry.register({
    id: 'window.closeAll',
    group: 'Window',
    title: 'Close All Windows',
    execute: () => { winMgr.closeAll(); syncLauncherButtons(); setStatus('Closed all windows.'); },
  });
  registry.bindDefault('KeyW KeyX', 'window.closeAll');

  // UI Chrome & Palette
  registry.register({ id: 'ui.palette', group: 'UI', title: 'Search Actions', execute: () => palette.toggle() });
  registry.register({ id: 'ui.settings', group: 'UI', title: 'Settings & Keybinds', execute: () => settingsModal.toggle() });
  registry.register({ id: 'ui.hideAll', group: 'UI', title: 'Toggle Hide All UI', description: 'Clean viewport mode', execute: () => setUiHidden(!uiHidden) });
  registry.register({ id: 'ui.cleanShot', group: 'UI', title: 'Toggle Clean Screenshot Mode', description: 'Hides UI, grid, wire, dots & gizmos', execute: () => setCleanShotMode(!cleanShotMode) });
  registry.register({ id: 'ui.toggleRailPin', group: 'UI', title: 'Toggle Side Rail', execute: () => el.btnPinRail.click() });
  registry.bindDefault('Space', 'ui.palette');
  registry.bindDefault('Ctrl+Space', 'ui.palette');
  registry.bindDefault('Ctrl+,', 'ui.settings');
  registry.bindDefault('Tab', 'ui.toggleRailPin');
  registry.bindDefault('KeyH', 'ui.hideAll');
  registry.bindDefault('Shift+KeyH', 'ui.cleanShot');

  // Primitives & Geometry
  registry.register({ id: 'add.diamond', group: 'Add', title: 'Diamond Primitive', isEnabled: () => isLockOwner, execute: () => spawnPrimitive('diamond', makeDiamond()) });
  registry.register({ id: 'add.box', group: 'Add', title: 'Box Primitive', isEnabled: () => isLockOwner, execute: () => spawnPrimitive('box', makeBox()) });
  registry.register({ id: 'add.spire', group: 'Add', title: 'Spire Primitive', isEnabled: () => isLockOwner, execute: () => spawnPrimitive('spire', makeSpire()) });
  registry.register({ id: 'add.blob', group: 'Add', title: 'Blob Primitive', isEnabled: () => isLockOwner, execute: () => spawnPrimitive('blob', makeBlob(0.42, 0.08, blobSeed++)) });
  registry.register({ id: 'add.vertex', group: 'Add', title: 'Add Vertex', isEnabled: () => isLockOwner, execute: () => el.btnAddVert.click() });

  // Part operations
  registry.register({ id: 'part.add', group: 'Part', title: 'Add Empty Part', isEnabled: () => isLockOwner && model.parts.length < MAX_PARTS, execute: () => el.btnAddPart.click() });
  registry.register({ id: 'part.dup', group: 'Part', title: 'Duplicate Part', isEnabled: () => isLockOwner && model.parts.length < MAX_PARTS, execute: () => el.btnDupPart.click() });
  registry.register({ id: 'part.mirror', group: 'Part', title: 'Mirror Duplicate Part', isEnabled: () => isLockOwner && model.parts.length < MAX_PARTS, execute: () => el.btnMirrorPart.click() });
  registry.register({ id: 'part.ground', group: 'Part', title: 'Ground Part (Y=0)', isEnabled: () => isLockOwner, execute: () => el.btnGroundPart.click() });
  registry.register({ id: 'part.centerX', group: 'Part', title: 'Center Part on X', isEnabled: () => isLockOwner, execute: () => el.btnCenterX.click() });
  registry.register({ id: 'part.centerZ', group: 'Part', title: 'Center Part on Z', isEnabled: () => isLockOwner, execute: () => el.btnCenterZ.click() });
  registry.register({ id: 'part.delete', group: 'Part', title: 'Delete Active Part', isEnabled: () => isLockOwner, execute: () => el.btnDelPart.click() });
  registry.register({
    id: 'part.focusParent',
    group: 'Part',
    title: 'Reparent Active Part',
    description: 'Opens Parts window and focuses parent picker',
    execute: () => {
      if (uiHidden) setUiHidden(false);
      winMgr.open('parts', lastCursorPos);
      syncLauncherButtons();
      requestAnimationFrame(() => el.partParent.focus());
    },
  });
  registry.register({ id: 'part.isoAll', group: 'Part', title: 'Isolate: Show All', execute: () => setIsolateMode('all') });
  registry.register({ id: 'part.isoGhost', group: 'Part', title: 'Isolate: Ghost Inactive', execute: () => setIsolateMode('ghost') });
  registry.register({ id: 'part.isoSolo', group: 'Part', title: 'Isolate: Solo Active', execute: () => setIsolateMode('solo') });

  // Transform targets & deletes
  registry.register({ id: 'transform.part', group: 'Transform', title: 'Target: Part (Mesh + Pivot)', execute: () => setTransformTarget('part') });
  registry.register({ id: 'transform.mesh', group: 'Transform', title: 'Target: Mesh Only', execute: () => setTransformTarget('mesh') });
  registry.register({ id: 'transform.pivot', group: 'Transform', title: 'Target: Pivot Only', execute: () => setTransformTarget('pivot') });
  for (const [id, title, axis, deg] of [
    ['model.rotateY180', 'Rotate Whole Model Y 180°', 'y', 180],
    ['model.rotateYNeg90', 'Rotate Whole Model Y -90°', 'y', -90],
    ['model.rotateY90', 'Rotate Whole Model Y +90°', 'y', 90],
    ['model.rotateXNeg90', 'Rotate Whole Model X -90°', 'x', -90],
    ['model.rotateX90', 'Rotate Whole Model X +90°', 'x', 90],
    ['model.rotateZNeg90', 'Rotate Whole Model Z -90°', 'z', -90],
    ['model.rotateZ90', 'Rotate Whole Model Z +90°', 'z', 90],
  ]) {
    registry.register({
      id,
      group: 'Model',
      title,
      description: 'Reorient vertices + pivots around origin (+Z forward)',
      isEnabled: () => isLockOwner,
      execute: () => rotateWholeModel(axis, deg),
    });
  }
  registry.register({ id: 'geom.deleteVerts', group: 'Geometry', title: 'Delete Selected Vertices', isEnabled: () => isLockOwner && selectedVerts.size > 0, execute: removeSelectedVertices });
  registry.bindDefault('Delete', 'geom.deleteVerts');
  registry.bindDefault('Backspace', 'geom.deleteVerts');

  // View & Display
  for (const preset of ['3d', 'front', 'side', 'top', 'center']) {
    registry.register({ id: `view.${preset}`, group: 'View', title: `Camera: ${preset.toUpperCase()}`, execute: () => applyCameraPreset(preset) });
  }
  registry.bindDefault('KeyR', 'view.3d');
  registry.register({ id: 'view.toggleOrtho', group: 'View', title: 'Toggle Ortho / Perspective', execute: () => el.btnOrtho.click() });
  registry.register({ id: 'display.refOff', group: 'Display', title: 'Reference Model: Off', execute: () => el.btnRefOff.click() });
  registry.register({ id: 'display.refDrone', group: 'Display', title: 'Reference Model: Drone', execute: () => el.btnRefDrone.click() });
  registry.register({ id: 'display.unlit', group: 'Display', title: 'Lighting: Unlit', execute: () => setLightMode(0) });
  registry.register({ id: 'display.game', group: 'Display', title: 'Lighting: Game-Lit', execute: () => setLightMode(1) });
  registry.register({ id: 'display.bounce', group: 'Display', title: 'Lighting: Soft Bounce', execute: () => setLightMode(2) });
  registry.register({ id: 'display.swarm', group: 'Display', title: 'Toggle Swarm Preview (4,000)', execute: () => el.btnSwarm.click() });

  // Apply persisted custom keybindings and initialize Settings modal.
  applySavedBindings(registry, settings.bindings);
  const settingsModal = new SettingsModal({
    registry,
    windowDefs: WINDOW_DEFS,
    settings,
    onSettingsChange: () => syncResetButton(),
  });
  syncResetButton();

  // Initialize tab video recorder with native Region Capture crop, turntable orbit, and trimmer.
  let turntableBaseYaw = 0;
  const capture = new CaptureController({
    onStatus: (msg) => setStatus(msg),
    onAfterRecord: () => {
      if (uiHidden) setUiHidden(false);
      // Automatically turn crop region off once recording wraps up.
      el.chkRecCrop.checked = false;
      capture.crop.setVisible(false);
      winMgr.open('record');
      syncLauncherButtons();
    },
    onTurntableStart: () => {
      turntableBaseYaw = cam.yaw;
    },
    onTurntableStep: (p) => {
      cam.yaw = turntableBaseYaw + p * Math.PI * 2;
    },
    onTurntableEnd: () => {
      cam.yaw = turntableBaseYaw;
    },
  });

  // Sync recording button, floating stop pill, and preview player whenever capture state updates.
  let lastPreviewUrl = null;
  function syncFormatNote() {
    const picked = pickMimeType(el.recFormat.value);
    el.recFormatNote.textContent = `→ .${picked.ext}`;
    el.recDurRow.classList.toggle('hidden', el.recMode.value !== 'turntable');
  }
  function fmtElapsed(sec) {
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, '0')}`;
  }
  capture.onChange(async (cap) => {
    const active = cap.isRecording;
    el.btnRecToggle.textContent = active ? '■ Stop Recording' : '● Start Recording';
    el.btnRecToggle.classList.toggle('recording', active);
    el.btnRecToggle.disabled = cap.isTrimming;
    el.btnRecExportTrim.disabled = cap.isTrimming || active;
    el.btnRecSaveFull.disabled = cap.isTrimming || active || !cap.recordedBlob;
    el.recLivePill.classList.toggle('hidden', !active);
    if (active) {
      el.recLivePill.textContent = `● REC ${fmtElapsed(cap.elapsedSec)} · Stop`;
    }

    if (cap.recordedUrl && cap.recordedUrl !== lastPreviewUrl && !active) {
      lastPreviewUrl = cap.recordedUrl;
      el.recPreviewBox.classList.remove('hidden');
      el.recPreviewVideo.src = cap.recordedUrl;
      await new Promise((res) => { el.recPreviewVideo.onloadedmetadata = res; });
      const dur = await ensureFiniteDuration(el.recPreviewVideo);
      const safeDur = Math.max(0.2, Math.round(dur * 100) / 100);
      el.recTrimIn.max = String(safeDur);
      el.recTrimOut.max = String(safeDur);
      el.recTrimIn.value = '0';
      el.recTrimOut.value = String(safeDur);
      el.recInVal.textContent = '0.00s';
      el.recOutVal.textContent = `${safeDur.toFixed(2)}s`;
    }
  });

  function toggleRecording() {
    if (capture.isRecording) {
      capture.stop();
      return;
    }
    capture.start({
      format: el.recFormat.value,
      fps: Number(el.recFps.value),
      mode: el.recMode.value,
      durationSec: Number(el.recDuration.value),
      useCrop: el.chkRecCrop.checked,
    });
  }

  el.recFormat.onchange = syncFormatNote;
  el.recMode.onchange = syncFormatNote;
  el.chkRecCrop.onchange = () => capture.crop.setVisible(el.chkRecCrop.checked);
  el.btnRecCropReset.onclick = () => {
    el.chkRecCrop.checked = true;
    capture.crop.resetCentered();
    capture.crop.setVisible(true);
  };
  el.btnRecToggle.onclick = toggleRecording;
  el.recLivePill.onclick = () => capture.stop();
  el.recTrimIn.oninput = () => {
    let v = Number(el.recTrimIn.value);
    const maxV = Number(el.recTrimOut.value) - 0.1;
    if (v > maxV) { v = Math.max(0, maxV); el.recTrimIn.value = String(v); }
    el.recInVal.textContent = `${v.toFixed(2)}s`;
    el.recPreviewVideo.currentTime = v;
  };
  el.recTrimOut.oninput = () => {
    let v = Number(el.recTrimOut.value);
    const minV = Number(el.recTrimIn.value) + 0.1;
    if (v < minV) { v = Math.min(Number(el.recTrimOut.max), minV); el.recTrimOut.value = String(v); }
    el.recOutVal.textContent = `${v.toFixed(2)}s`;
    el.recPreviewVideo.currentTime = v;
  };
  el.btnSetIn.onclick = () => {
    const t = Math.min(el.recPreviewVideo.currentTime || 0, Number(el.recTrimOut.value) - 0.1);
    el.recTrimIn.value = String(Math.max(0, t));
    el.recInVal.textContent = `${Math.max(0, t).toFixed(2)}s`;
  };
  el.btnSetOut.onclick = () => {
    const t = Math.max(el.recPreviewVideo.currentTime || 0, Number(el.recTrimIn.value) + 0.1);
    el.recTrimOut.value = String(Math.min(Number(el.recTrimOut.max), t));
    el.recOutVal.textContent = `${Math.min(Number(el.recTrimOut.max), t).toFixed(2)}s`;
  };
  el.btnRecSaveFull.onclick = () => capture.saveFull(model.name || 'clip');
  el.btnRecExportTrim.onclick = () => {
    capture.exportTrim(
      Number(el.recTrimIn.value),
      Number(el.recTrimOut.value),
      model.name || 'clip',
      Number(el.recFps.value)
    );
  };
  syncFormatNote();

  registry.register({
    id: 'record.toggle',
    group: 'Record',
    title: 'Start / Stop Recording',
    description: 'Uses current Record window settings',
    execute: toggleRecording,
  });
  registry.register({
    id: 'record.toggleCrop',
    group: 'Record',
    title: 'Toggle Crop Region Overlay',
    execute: () => {
      el.chkRecCrop.checked = !el.chkRecCrop.checked;
      capture.crop.setVisible(el.chkRecCrop.checked);
    },
  });

  // Library actions in Actions Palette.
  registry.register({
    id: 'library.save',
    group: 'Library',
    title: 'Save Model to Browser Library',
    isEnabled: () => isLockOwner,
    execute: () => el.btnLibSave.click(),
  });
  registry.register({
    id: 'library.saveCopy',
    group: 'Library',
    title: 'Save Copy to Browser Library',
    isEnabled: () => isLockOwner,
    execute: () => el.btnLibSaveCopy.click(),
  });

  // Keyboard router with sequence HUD and Escape priority stack.
  createKeyRouter({
    registry,
    getContext: (e) => ({ originalEvent: e, isLockOwner, model }),
    globalChords: new Set(['Ctrl+KeyS', 'Ctrl+Shift+KeyS', 'Ctrl+Space', 'Ctrl+,']),
    isTyping: (target) => {
      if (settingsModal.isOpen || confirmDialog.isOpen) return true;
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
      if (target instanceof HTMLInputElement) {
        const nonText = new Set(['range', 'checkbox', 'radio', 'color', 'button', 'submit', 'reset', 'file']);
        return !nonText.has((target.type || 'text').toLowerCase());
      }
      return Boolean(target && target.isContentEditable);
    },
    onSequenceChange: (steps) => {
      if (steps.length === 0) {
        el.seqHud.classList.add('hidden');
        return;
      }
      const label = steps.map((s) => s.replace(/^Key/, '').replace(/^Digit/, '')).join(' › ');
      el.seqHud.textContent = `${label} › …`;
      el.seqHud.classList.remove('hidden');
    },
    onEscape: () => {
      if (settingsModal.isOpen) { settingsModal.close(); return true; }
      if (precisionPop.isOpen) { precisionPop.close(); return true; }
      if (palette.isOpen) { palette.close(); return true; }
      if (uiHidden) { setUiHidden(false); return true; }
      if (snapVertMode) { setSnapVertMode(false); setStatus('Exited Vertex Snap.'); return true; }
      if (oneShotPick) { setOneShotPick(false); setStatus('Canceled part pick.'); return true; }
      if (stitchVerts.length > 0 || selectedVerts.size > 0 || selectedTri >= 0) {
        stitchVerts = [];
        clearSelection();
        refreshGeometry(false);
        setStatus('Cleared selection.');
        return true;
      }
      return false;
    },
  });

  // UI button event wiring.
  el.btnClaimLock.onclick = () => tabLock.claimForce();
  el.btnPalette.onclick = () => palette.open();
  el.btnSettings.onclick = () => settingsModal.open();
  el.btnHideUi.onclick = () => setUiHidden(true);
  el.btnCleanShot.onclick = () => setCleanShotMode(true);
  el.uiHiddenPill.onclick = () => setUiHidden(false);
  el.btnCloseWindows.onclick = () => registry.execute('window.closeAll');
  el.btnResetLayout.onclick = () => registry.execute('window.resetLayout');
  el.btnSnapVert.onclick = () => setSnapVertMode(!snapVertMode);
  el.btnPickPart.onclick = () => setOneShotPick(!oneShotPick);
  el.btnToggleGizmo.onclick = toggleGizmo;

  el.btnLibSave.onclick = () => handleLibrarySave(false);
  el.btnLibSaveCopy.onclick = () => handleLibrarySave(true);

  el.winLaunchers.querySelectorAll('button').forEach((btn) => {
    btn.onclick = () => {
      winMgr.toggle(btn.dataset.win);
      syncLauncherButtons();
    };
  });

  el.modelName.oninput = () => {
    if (!isLockOwner) return;
    model.name = el.modelName.value.trim() || 'untitled';
    scheduleAutosave();
  };

  el.btnNew.onclick = () => registry.execute('file.new');
  el.btnPreset.onclick = () => registry.execute('file.drone');
  el.btnOpen.onclick = handleLibraryOpen;
  el.btnSave.onclick = () => handleLibrarySave(false);
  el.btnSaveAs.onclick = () => handleLibrarySave(true);
  el.btnImport.onclick = handleImport;
  el.btnExport.onclick = () => handleExport(false);
  el.btnUndo.onclick = undo;
  el.btnRedo.onclick = redo;

  el.toolButtons.querySelectorAll('button[data-tool]').forEach((btn) => {
    btn.onclick = () => setTool(btn.dataset.tool);
  });

  el.isolateButtons.querySelectorAll('button').forEach((btn) => {
    btn.onclick = () => setIsolateMode(btn.dataset.iso);
  });

  el.targetButtons.querySelectorAll('button').forEach((btn) => {
    btn.onclick = () => setTransformTarget(btn.dataset.target);
  });

  el.camPills.querySelectorAll('button[data-cam]').forEach((btn) => {
    btn.onclick = () => applyCameraPreset(btn.dataset.cam);
  });

  el.btnOrtho.onclick = () => {
    orthoMode = !orthoMode;
    el.btnOrtho.classList.toggle('active', orthoMode);
    el.btnOrtho.textContent = orthoMode ? 'Ortho' : 'Persp';
    setStatus(orthoMode ? 'Orthographic camera.' : 'Perspective camera.');
  };

  function syncRefModel(nextRef, label = '') {
    refModel = nextRef;
    renderer.uploadReference(refModel, refOffsetX);
    el.btnRefOff.classList.toggle('active', !refModel);
    el.btnRefDrone.classList.toggle('active', Boolean(refModel && refModel.name === 'drone'));
    if (label) setStatus(label);
  }
  el.btnRefOff.onclick = () => syncRefModel(null, 'Reference model cleared.');
  el.btnRefDrone.onclick = () => syncRefModel(createDronePreset(), 'Showing Drone reference (edit modes).');
  el.btnRefOpen.onclick = async () => {
    try {
      const res = await openModelFile();
      if (!res) return;
      syncRefModel(res.model, `Reference: ${res.fileName} (edit modes).`);
    } catch (err) {
      setStatus(`Reference open failed: ${err.message}`);
    }
  };
  el.refOffsetX.oninput = () => {
    refOffsetX = Number(el.refOffsetX.value);
    el.refOffsetXVal.textContent = refOffsetX.toFixed(1);
    if (refModel) renderer.uploadReference(refModel, refOffsetX);
  };

  el.lightButtons.querySelectorAll('button').forEach((btn) => {
    btn.onclick = () => setLightMode(Number(btn.dataset.light));
  });

  el.chkGrid.onchange = () => { showGrid = el.chkGrid.checked; };
  el.chkWire.onchange = () => { showWire = el.chkWire.checked; };
  el.chkVerts.onchange = () => { showVertices = el.chkVerts.checked; };
  el.chkMirror.onchange = () => {
    mirrorEnabled = el.chkMirror.checked;
    refreshGeometry(false);
  };
  el.gridSize.onchange = () => {
    const [ext, step] = el.gridSize.value.split(':').map(Number);
    renderer.setGrid(ext, step);
    setStatus(`Grid set to ±${ext} (${step} step).`);
  };

  // Part controls.
  el.partSelect.onchange = () => {
    activePartId = Number(el.partSelect.value);
    refreshGeometry(false);
  };

  el.btnAddPart.onclick = () => {
    if (!canEdit()) return;
    pushUndo();
    const created = addPart(model, `part_${model.parts.length}`, [0, 0, 0], -1);
    if (!created) { setStatus(`Max ${MAX_PARTS} parts reached.`); return; }
    activePartId = created.id;
    refreshGeometry(true);
    setStatus(`Created part "${created.name}".`);
  };

  el.btnDupPart.onclick = () => {
    if (!canEdit()) return;
    const part = getActivePart();
    if (!part) return;
    pushUndo();
    const cloned = duplicatePart(model, part.id, [0.5, 0, 0]);
    if (!cloned) { setStatus(`Max ${MAX_PARTS} parts reached.`); return; }
    activePartId = cloned.id;
    clearSelection();
    refreshGeometry(true);
    setStatus(`Duplicated "${part.name}" → "${cloned.name}".`);
  };

  el.btnMirrorPart.onclick = () => {
    if (!canEdit()) return;
    const part = getActivePart();
    if (!part) return;
    pushUndo();
    const cloned = mirrorDuplicatePart(model, part.id);
    if (!cloned) { setStatus(`Max ${MAX_PARTS} parts reached.`); return; }
    activePartId = cloned.id;
    clearSelection();
    refreshGeometry(true);
    setStatus(`Mirrored "${part.name}" → "${cloned.name}".`);
  };

  el.btnDelPart.onclick = async () => {
    if (!canEdit()) return;
    const part = getActivePart();
    if (!part) return;
    const ok = await confirmDialog.ask({
      title: 'Delete Part',
      message: `Delete part "${part.name}" and its faces? (Undoable with Ctrl+Z.)`,
      confirmLabel: 'Delete Part',
    });
    if (!ok) { setStatus('Delete canceled.'); return; }
    pushUndo();
    const name = part.name;
    deletePart(model, part.id);
    activePartId = model.parts[0].id;
    clearSelection();
    refreshGeometry(true);
    setStatus(`Deleted part "${name}".`);
  };

  el.partName.oninput = () => {
    if (!isLockOwner) return;
    const part = getActivePart();
    if (!part) return;
    part.name = el.partName.value.trim() || `part_${part.id}`;
    el.motionPartName.textContent = part.name;
    const opt = el.partSelect.querySelector(`option[value="${part.id}"]`);
    if (opt) opt.textContent = `#${part.id} ${part.name} (${part.motion?.type || 'none'})`;
    scheduleAutosave();
  };

  el.partParent.onchange = () => {
    if (!canEdit()) return;
    const part = getActivePart();
    if (!part) return;
    const nextParent = Number(el.partParent.value);
    if (nextParent >= 0 && wouldCreateCycle(model, part.id, nextParent)) return;
    pushUndo();
    part.parent = nextParent;
    refreshGeometry(true);
  };

  for (const [axis, input] of [[0, el.posX], [1, el.posY], [2, el.posZ]]) {
    input.onchange = () => {
      if (!canEdit()) return;
      const part = getActivePart();
      const parsed = Number(input.value);
      if (!part || !Number.isFinite(parsed)) return;
      const delta = [0, 0, 0];
      delta[axis] = parsed - part.pivot[axis];
      if (Math.abs(delta[axis]) < 1e-6) return;
      pushUndo();
      movePart(model, part.id, delta, 'part');
      refreshGeometry(true);
    };
  }

  for (const [axis, input] of [['x', el.rotX], ['y', el.rotY], ['z', el.rotZ]]) {
    input.onchange = () => {
      if (!canEdit()) return;
      const part = getActivePart();
      const deg = Number(input.value);
      if (!part || !Number.isFinite(deg) || Math.abs(deg) < 1e-5) {
        input.value = '';
        return;
      }
      pushUndo();
      rotatePartAxis(model, part.id, axis, (deg * Math.PI) / 180);
      input.value = '';
      refreshGeometry(true);
      setStatus(`Rotated "${part.name}" ${deg >= 0 ? '+' : ''}${deg}° around ${axis.toUpperCase()}.`);
    };
  }

  el.coordSpaceButtons.querySelectorAll('button').forEach((btn) => {
    btn.onclick = () => {
      coordSpace = btn.dataset.space;
      el.coordSpaceButtons.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      updateGeometryPanels();
      setStatus(`Vertex coordinates: ${coordSpace === 'local' ? 'Local (relative to part pivot)' : 'Global'}.`);
    };
  });

  for (const [axis, input] of [[0, el.pivX], [1, el.pivY], [2, el.pivZ]]) {
    input.onchange = () => {
      if (!canEdit()) return;
      const part = getActivePart();
      const parsed = Number(input.value);
      if (!part || !Number.isFinite(parsed)) return;
      pushUndo();
      part.pivot[axis] = parsed;
      refreshGeometry(true);
    };
  }

  for (const [axis, input] of [['x', el.sizeX], ['y', el.sizeY], ['z', el.sizeZ]]) {
    input.onchange = () => {
      if (!canEdit()) return;
      const part = getActivePart();
      const parsed = Number(input.value);
      if (!part || !Number.isFinite(parsed) || parsed <= 0) return;
      pushUndo();
      if (setPartSize(model, part.id, axis, parsed)) {
        refreshGeometry(true);
        setStatus(`Set ${part.name} ${axis.toUpperCase()} size to ${parsed.toFixed(2)}.`);
      }
    };
  }

  el.btnGroundPart.onclick = () => {
    if (!canEdit()) return;
    const part = getActivePart();
    if (!part) return;
    pushUndo();
    if (groundPart(model, part.id)) {
      refreshGeometry(true);
      setStatus(`Grounded "${part.name}" flush on Y=0.`);
    }
  };
  el.btnCenterX.onclick = () => {
    if (!canEdit()) return;
    const part = getActivePart();
    if (!part) return;
    pushUndo();
    if (centerPartAxis(model, part.id, 'x')) {
      refreshGeometry(true);
      setStatus(`Centered "${part.name}" on X=0.`);
    }
  };
  el.btnCenterZ.onclick = () => {
    if (!canEdit()) return;
    const part = getActivePart();
    if (!part) return;
    pushUndo();
    if (centerPartAxis(model, part.id, 'z')) {
      refreshGeometry(true);
      setStatus(`Centered "${part.name}" on Z=0.`);
    }
  };

  el.vertAlignButtons.querySelectorAll('button').forEach((btn) => {
    btn.onclick = () => {
      if (!canEdit() || selectedVerts.size < 2) return;
      const axis = btn.dataset.valign;
      pushUndo();
      const count = alignVertices(model, Array.from(selectedVerts), axis);
      refreshGeometry(true);
      setStatus(`Aligned ${count} vertices on ${axis.toUpperCase()}.`);
    };
  });

  el.btnMoveXN.onclick = () => nudgeActivePart(0, -1);
  el.btnMoveXP.onclick = () => nudgeActivePart(0,  1);
  el.btnMoveYN.onclick = () => nudgeActivePart(1, -1);
  el.btnMoveYP.onclick = () => nudgeActivePart(1,  1);
  el.btnMoveZN.onclick = () => nudgeActivePart(2, -1);
  el.btnMoveZP.onclick = () => nudgeActivePart(2,  1);

  document.querySelectorAll('[data-scale]').forEach((btn) => {
    btn.onclick = () => {
      if (!canEdit()) return;
      const part = getActivePart();
      if (!part) return;
      const [axis, factorStr] = btn.dataset.scale.split(':');
      pushUndo();
      scalePartAxis(model, part.id, Number(factorStr), axis);
      refreshGeometry(true);
    };
  });

  el.vertScaleButtons.querySelectorAll('button').forEach((btn) => {
    btn.onclick = () => {
      if (!canEdit() || selectedVerts.size === 0) return;
      const [axis, factorStr] = btn.dataset.vscale.split(':');
      pushUndo();
      scaleVertices(model, Array.from(selectedVerts), Number(factorStr), axis);
      refreshGeometry(true);
      setStatus(`Scaled ${selectedVerts.size} vertex${selectedVerts.size > 1 ? 'es' : ''} (${axis} ×${factorStr}).`);
    };
  });

  el.btnRotXN.onclick = (e) => rotateActivePart('x', -1, e.shiftKey);
  el.btnRotXP.onclick = (e) => rotateActivePart('x',  1, e.shiftKey);
  el.btnRotYN.onclick = (e) => rotateActivePart('y', -1, e.shiftKey);
  el.btnRotYP.onclick = (e) => rotateActivePart('y',  1, e.shiftKey);
  el.btnRotZN.onclick = (e) => rotateActivePart('z', -1, e.shiftKey);
  el.btnRotZP.onclick = (e) => rotateActivePart('z',  1, e.shiftKey);

  el.btnMrotYN.onclick = (e) => rotateWholeModel('y', e.shiftKey ? -45 : -90);
  el.btnMrotY180.onclick = () => rotateWholeModel('y', 180);
  el.btnMrotYP.onclick = (e) => rotateWholeModel('y', e.shiftKey ? 45 : 90);
  el.btnMrotXN.onclick = (e) => rotateWholeModel('x', e.shiftKey ? -45 : -90);
  el.btnMrotXP.onclick = (e) => rotateWholeModel('x', e.shiftKey ? 45 : 90);
  el.btnMrotZN.onclick = (e) => rotateWholeModel('z', e.shiftKey ? -45 : -90);
  el.btnMrotZP.onclick = (e) => rotateWholeModel('z', e.shiftKey ? 45 : 90);

  el.partMotionType.onchange = () => {
    if (!canEdit()) return;
    const part = getActivePart();
    if (!part) return;
    pushUndo();
    part.motion.type = el.partMotionType.value;
    if (part.motion.type === 'sway' && part.motion.amp === 0) part.motion.amp = 0.14;
    if (part.motion.type === 'swing' && part.motion.amp === 0) part.motion.amp = 0.45;
    if (part.motion.type === 'recoil' && part.motion.amp === 0) part.motion.amp = 0.22;
    refreshGeometry(true);
  };

  el.btnPrimDiamond.onclick = () => spawnPrimitive('diamond', makeDiamond());
  el.btnPrimBox.onclick = () => spawnPrimitive('box', makeBox());
  el.btnPrimSpire.onclick = () => spawnPrimitive('spire', makeSpire());
  el.btnPrimBlob.onclick = () => spawnPrimitive('blob', makeBlob(0.42, 0.08, blobSeed++));

  el.btnAddVert.onclick = () => {
    if (!canEdit()) return;
    pushUndo();
    const pos = mirrorEnabled ? [0.35, 0.25, 0.0] : [0.0, 0.25, 0.0];
    const idx = addVertex(model, pos, mirrorEnabled);
    selectedVerts = new Set([idx]);
    primaryVertex = idx;
    setTool('vertex');
    refreshGeometry(true);
    setStatus(mirrorEnabled ? `Added vertex #${idx} + mirror.` : `Added vertex #${idx}.`);
  };

  el.btnDupVert.onclick = () => {
    if (!canEdit() || primaryVertex < 0) return;
    pushUndo();
    const idx = duplicateVertex(model, primaryVertex, [0.0, 0.0, 0.25], mirrorEnabled);
    selectedVerts = new Set([idx]);
    primaryVertex = idx;
    refreshGeometry(true);
    setStatus(`Duplicated vertex → #${idx}.`);
  };

  el.btnDelVert.onclick = removeSelectedVertices;

  el.btnAssignTri.onclick = () => {
    if (!canEdit() || selectedTri < 0) return;
    const part = getActivePart();
    if (!part) return;
    pushUndo();
    assignTriangleToPart(model, selectedTri, part.id);
    refreshGeometry(true);
    setStatus(`Assigned triangle #${selectedTri} to "${part.name}".`);
  };

  el.btnFlipTri.onclick = () => {
    if (!canEdit() || selectedTri < 0) return;
    pushUndo();
    flipTriangle(model, selectedTri);
    refreshGeometry(true);
    setStatus(`Flipped triangle #${selectedTri}.`);
  };

  el.btnDelTri.onclick = () => {
    if (!canEdit() || selectedTri < 0) return;
    pushUndo();
    deleteTriangle(model, selectedTri);
    const removed = selectedTri;
    selectedTri = -1;
    refreshGeometry(true);
    setStatus(`Deleted triangle #${removed}.`);
  };

  for (const [axis, input] of [[0, el.vertX], [1, el.vertY], [2, el.vertZ]]) {
    input.onchange = () => {
      if (!canEdit() || selectedVerts.size !== 1 || primaryVertex < 0) return;
      const part = getActivePart();
      const pv = (coordSpace === 'local' && part) ? part.pivot : [0, 0, 0];
      const next = [...model.vertices[primaryVertex]];
      const parsed = Number(input.value);
      if (!Number.isFinite(parsed)) return;
      pushUndo();
      next[axis] = parsed + pv[axis];
      movePrimaryVertex(next, mirrorVertex);
    };
  }

  el.btnAddColor.onclick = () => {
    if (!canEdit()) return;
    pushUndo();
    model.palette.push([0.85, 0.85, 0.9, 1.0]);
    activeColorIdx = model.palette.length - 1;
    renderPalette();
    scheduleAutosave();
  };

  // Fill every triangle belonging to the currently active part with the active swatch and emissive toggle.
  el.btnPaintPart.onclick = () => {
    if (!canEdit()) return;
    const part = getActivePart();
    if (!part) return;
    let painted = 0;
    const em = el.chkEmissive.checked ? 1 : 0;
    for (let i = 0; i < model.triangles.length; i++) {
      const tri = model.triangles[i];
      if (tri[4] !== part.id) continue;
      if (painted === 0) pushUndo();
      tri[3] = activeColorIdx;
      tri[5] = em;
      painted++;
    }
    if (painted > 0) {
      refreshGeometry(true);
      setStatus(`Painted ${painted} triangle(s) in "${part.name}".`);
    } else {
      setStatus(`No triangles in "${part.name}".`);
    }
  };

  let colorUndoPushed = false;
  inlineColorPicker = createInlineColorPicker({
    container: el.colorPickerHost,
    onStart: () => { colorUndoPushed = false; },
    onChange: (rgb) => {
      if (!isLockOwner) return;
      if (!colorUndoPushed) { pushUndo(); colorUndoPushed = true; }
      const col = model.palette[activeColorIdx];
      col[0] = rgb[0]; col[1] = rgb[1]; col[2] = rgb[2];
      el.btnColorChip.style.background = rgbToHex(col);
      // Update active swatch chip inline without rebuilding the whole grid mid-drag.
      const activeSwatch = el.swatchGrid.children[activeColorIdx];
      if (activeSwatch) {
        activeSwatch.style.setProperty('--swatch-color', `rgba(${Math.round(col[0] * 255)}, ${Math.round(col[1] * 255)}, ${Math.round(col[2] * 255)}, ${col[3]})`);
      }
      refreshGeometry(true);
    },
  });
  inlineColorPicker.setDisabled(!isLockOwner);
  el.btnColorChip.onclick = () => {
    el.colorPickerHost.classList.toggle('hidden');
  };

  let alphaUndoPushed = false;
  el.colorAlpha.onpointerdown = () => { alphaUndoPushed = false; };
  el.colorAlpha.oninput = () => {
    if (!isLockOwner) return;
    if (!alphaUndoPushed) { pushUndo(); alphaUndoPushed = true; }
    const a = Number(el.colorAlpha.value);
    model.palette[activeColorIdx][3] = a;
    el.colorAlphaVal.textContent = a.toFixed(2);
    renderPalette();
    refreshGeometry(true);
  };

  el.chkEmissive.onchange = () => { paintEmissive = el.chkEmissive.checked; };

  el.btnIdle.onclick = () => {
    isCrawling = false;
    el.btnIdle.classList.add('active');
    el.btnCrawl.classList.remove('active');
  };
  el.btnCrawl.onclick = () => {
    isCrawling = true;
    el.btnCrawl.classList.add('active');
    el.btnIdle.classList.remove('active');
  };
  el.btnAttack.onclick = () => { attackTimer = 1.0; };
  el.btnStagger.onclick = () => {
    const waveSpeed = 28.0;
    const maxRadius = 45.0;
    for (let i = 0; i < activeCount; i++) {
      const dist = Math.hypot(renderer.instanceData[i * 12 + 0], renderer.instanceData[i * 12 + 2]);
      if (dist <= maxRadius) staggerTimers[i] = 1.0 + (dist / waveSpeed) * 2.2;
    }
  };
  el.btnSwarm.onclick = () => {
    swarmMode = !swarmMode;
    activeCount = swarmMode ? renderer.MAX_INSTANCES : 1;
    cam.dist = swarmMode ? 36 : 3.4;
    el.btnSwarm.textContent = swarmMode ? 'Swarm Preview: 4,000' : 'Swarm Preview: 1';
    refreshGeometry(false);
  };
  el.turretAngle.oninput = () => {
    const deg = Number(el.turretAngle.value);
    turretAngleRad = (deg * Math.PI) / 180;
    el.turretAngleVal.textContent = `${deg}°`;
  };

  // Wire precision popover triggers for Group A/B/C static controls.
  bindPrecisionTrigger(el.turretAngleVal, precisionPop, () => ({
    label: 'Preview › Turret Aim (°)',
    min: -180,
    max: 180,
    coarseStep: 5,
    get: () => (turretAngleRad * 180) / Math.PI,
    set: (deg) => {
      turretAngleRad = (deg * Math.PI) / 180;
      el.turretAngle.value = String(deg);
      el.turretAngleVal.textContent = `${Math.round(deg * 10) / 10}°`;
    },
  }));
  bindPrecisionTrigger(el.colorAlphaVal, precisionPop, () => (isLockOwner ? {
    label: `Color #${activeColorIdx} › Alpha`,
    min: 0.05,
    max: 1,
    coarseStep: 0.05,
    onBeforeEdit: pushUndo,
    get: () => model.palette[activeColorIdx][3],
    set: (a) => {
      model.palette[activeColorIdx][3] = a;
      el.colorAlpha.value = String(a);
      el.colorAlphaVal.textContent = a.toFixed(2);
      renderPalette();
      refreshGeometry(true);
    },
  } : null));
  bindPrecisionTrigger(el.refOffsetXVal, precisionPop, () => ({
    label: 'Reference › Offset X',
    min: -5,
    max: 5,
    coarseStep: 0.1,
    get: () => refOffsetX,
    set: (x) => {
      refOffsetX = x;
      el.refOffsetX.value = String(x);
      el.refOffsetXVal.textContent = x.toFixed(2);
      if (refModel) renderer.uploadReference(refModel, refOffsetX);
    },
  }));

  // Click labels of Vertex X/Y/Z, Pos X/Y/Z, Pivot X/Y/Z, and Size W/H/D to summon exact precision editor.
  function labelSpanFor(input) {
    const first = input.parentElement?.firstChild;
    if (!first) return null;
    if (first.nodeType === 3) {
      const span = document.createElement('span');
      span.textContent = first.textContent.trim();
      input.parentElement.replaceChild(span, first);
      return span;
    }
    return first;
  }

  for (const [axis, input, axisName] of [[0, el.vertX, 'X'], [1, el.vertY, 'Y'], [2, el.vertZ, 'Z']]) {
    bindPrecisionTrigger(labelSpanFor(input), precisionPop, () => {
      if (!isLockOwner || selectedVerts.size !== 1 || primaryVertex < 0) return null;
      const part = getActivePart();
      const pv = () => ((coordSpace === 'local' && part) ? part.pivot[axis] : 0);
      return {
        label: `Vertex #${primaryVertex} › ${axisName} (${coordSpace})`,
        coarseStep: 0.05,
        onBeforeEdit: pushUndo,
        get: () => model.vertices[primaryVertex][axis] - pv(),
        set: (val) => {
          model.vertices[primaryVertex][axis] = val + pv();
          if (mirrorEnabled && mirrorVertex >= 0 && mirrorVertex < model.vertices.length) {
            const m = model.vertices[mirrorVertex];
            m[0] = -model.vertices[primaryVertex][0];
            m[1] = model.vertices[primaryVertex][1];
            m[2] = model.vertices[primaryVertex][2];
          }
          refreshGeometry(true);
        },
      };
    });
  }
  for (const [axis, input, axisName] of [[0, el.posX, 'X'], [1, el.posY, 'Y'], [2, el.posZ, 'Z']]) {
    bindPrecisionTrigger(labelSpanFor(input), precisionPop, () => {
      const part = getActivePart();
      if (!isLockOwner || !part) return null;
      return {
        label: `${part.name} › Pos ${axisName}`,
        coarseStep: 0.05,
        onBeforeEdit: pushUndo,
        get: () => part.pivot[axis],
        set: (val) => {
          const delta = [0, 0, 0];
          delta[axis] = val - part.pivot[axis];
          movePart(model, part.id, delta, 'part');
          refreshGeometry(true);
        },
      };
    });
  }
  for (const [axis, input, axisName] of [[0, el.pivX, 'X'], [1, el.pivY, 'Y'], [2, el.pivZ, 'Z']]) {
    bindPrecisionTrigger(labelSpanFor(input), precisionPop, () => {
      const part = getActivePart();
      if (!isLockOwner || !part) return null;
      return {
        label: `${part.name} › Pivot ${axisName}`,
        coarseStep: 0.05,
        onBeforeEdit: pushUndo,
        get: () => part.pivot[axis],
        set: (val) => {
          part.pivot[axis] = val;
          refreshGeometry(true);
        },
      };
    });
  }
  for (const [axis, input, axisName] of [['x', el.sizeX, 'W (X)'], ['y', el.sizeY, 'H (Y)'], ['z', el.sizeZ, 'D (Z)']]) {
    bindPrecisionTrigger(input.parentElement?.firstChild?.nodeType === 3 ? (() => {
      const span = document.createElement('span');
      span.textContent = input.parentElement.firstChild.textContent.trim();
      input.parentElement.replaceChild(span, input.parentElement.firstChild);
      return span;
    })() : null, precisionPop, () => {
      const part = getActivePart();
      const b = part ? getPartBounds(model, part.id) : null;
      if (!isLockOwner || !part || !b) return null;
      const idx = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
      return {
        label: `${part.name} › Size ${axisName}`,
        min: 0.01,
        coarseStep: 0.1,
        onBeforeEdit: pushUndo,
        get: () => getPartBounds(model, part.id)?.size[idx] ?? 0,
        set: (val) => {
          if (setPartSize(model, part.id, axis, val)) refreshGeometry(true);
        },
      };
    });
  }

  // Drag-and-drop JSON loading onto the viewport.
  canvas.addEventListener('dragover', (e) => e.preventDefault());
  canvas.addEventListener('drop', async (e) => {
    e.preventDefault();
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    try {
      applyModel(normalizeModel(JSON.parse(await file.text())), null, `Loaded ${file.name}`);
    } catch (err) {
      setStatus(`Drop failed: ${err.message}`);
    }
  });

  // Pick the closest vertex belonging to (or excluded from) the active part in screen space.
  function pickFilteredVertex(p, memberSet, exclude = false) {
    let bestIdx = -1;
    let bestDist = Infinity;
    const radius = 16 * devicePixelRatio;
    for (let i = 0; i < model.vertices.length; i++) {
      const inSet = memberSet.has(i);
      if (exclude ? inSet : !inSet) continue;
      const v = model.vertices[i];
      const x = lastViewProj[0] * v[0] + lastViewProj[4] * v[1] + lastViewProj[8] * v[2] + lastViewProj[12];
      const y = lastViewProj[1] * v[0] + lastViewProj[5] * v[1] + lastViewProj[9] * v[2] + lastViewProj[13];
      const w = lastViewProj[3] * v[0] + lastViewProj[7] * v[1] + lastViewProj[11] * v[2] + lastViewProj[15];
      if (w <= 0.0001) continue;
      const d = Math.hypot((x / w * 0.5 + 0.5) * p.w - p.x, (0.5 - y / w * 0.5) * p.h - p.y);
      if (d <= radius && d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  // Pick a vertex restricted to visible/isolated part vertices when active.
  function pickVisibleVertex(p) {
    const visible = getVisibleVertexSet();
    if (!visible) {
      return pickVertexScreen(model, p.x, p.y, lastViewProj, p.w, p.h, 16 * devicePixelRatio);
    }
    return pickFilteredVertex(p, visible, false);
  }

  // Pointer interaction: orbit, pan, gizmo drag, freehand vertex drag, stitch, one-shot pick, and paint.
  let dragMode = null;
  let dragMirrorIdx = -1;
  let dragUndoPushed = false;
  let pointerDownX = 0;
  let pointerDownY = 0;
  let pointerMoved = false;
  let pendingOrbitClear = false;
  let gizmoAxis = null;
  let gizmoStartOrigin = [0, 0, 0];
  let gizmoStartValue = 0;
  let gizmoStartModel = null;
  let lastX = 0;
  let lastY = 0;
  let dragPlaneOrigin = [0, 0, 0];
  let dragPlaneNormal = [0, 0, 1];
  let dragStartOffset = [0, 0, 0];

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  function pointerPos(e) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) * devicePixelRatio,
      y: (e.clientY - rect.top) * devicePixelRatio,
      w: canvas.width,
      h: canvas.height,
    };
  }

  function intersectDragPlane(ray) {
    const denom = dot(dragPlaneNormal, ray.dir);
    if (Math.abs(denom) < 1e-5) return null;
    const t = dot(sub(dragPlaneOrigin, ray.origin), dragPlaneNormal) / denom;
    if (t <= 0) return null;
    return [
      ray.origin[0] + ray.dir[0] * t,
      ray.origin[1] + ray.dir[1] * t,
      ray.origin[2] + ray.dir[2] * t,
    ];
  }

  canvas.addEventListener('pointerdown', (e) => {
    const p = pointerPos(e);
    lastX = e.clientX;
    lastY = e.clientY;
    pointerDownX = e.clientX;
    pointerDownY = e.clientY;
    pointerMoved = false;
    pendingOrbitClear = false;
    canvas.setPointerCapture(e.pointerId);

    if (e.button === 1 || e.button === 2) {
      dragMode = e.shiftKey ? 'pan' : 'orbit';
      canvas.classList.add('dragging');
      return;
    }

    if (snapVertMode && !swarmMode) {
      const part = getActivePart();
      if (part) {
        const partSet = new Set(getPartVertexIndices(model, part.id));
        const hitSrc = pickFilteredVertex(p, partSet, false);
        if (hitSrc >= 0) {
          if (!canEdit()) return;
          pushUndo();
          snapSourceIdx = hitSrc;
          snapTargetIdx = -1;
          snapStartModel = cloneModel(model);
          dragMode = 'vert-snap';
          canvas.classList.add('dragging');
          setStatus(`Snapping from vertex #${hitSrc} — drag onto another part's corner.`);
          return;
        }
      }
    }

    if (oneShotPick && !swarmMode) {
      const invVP = invertMat4(lastViewProj);
      let triIdx = -1;
      if (invVP) triIdx = pickTriangle(model, unprojectRay(p.x, p.y, p.w, p.h, invVP));
      setOneShotPick(false);
      clearSelection();
      if (triIdx >= 0) {
        activePartId = model.triangles[triIdx][4];
        const part = getActivePart();
        refreshGeometry(false);
        setStatus(`Selected part "${part ? part.name : activePartId}".`);
      } else {
        refreshGeometry(false);
        setStatus('Selection cleared.');
      }
      return;
    }

    if (e.shiftKey && activeTool !== 'vertex') {
      dragMode = 'pan';
      canvas.classList.add('dragging');
      return;
    }

    const gizmoSpec = getGizmoSpec();
    if (gizmoSpec && !e.shiftKey) {
      const hitAxis = pickGizmoAxis(gizmoSpec.mode, gizmoSpec.origin, gizmoSpec.size, p.x, p.y, lastViewProj, p.w, p.h, 14 * devicePixelRatio);
      if (hitAxis) {
        if (!canEdit()) return;
        const invVP = invertMat4(lastViewProj);
        if (!invVP) return;
        const ray = unprojectRay(p.x, p.y, p.w, p.h, invVP);
        const basis = getCameraBasis(cam);

        if (gizmoSpec.mode === 'move') {
          const startCoord = isPlaneKey(hitAxis)
            ? projectRayToPlane(ray, gizmoSpec.origin, hitAxis)
            : projectRayToAxis(ray, gizmoSpec.origin, hitAxis, basis.zAxis);
          if (startCoord !== null) {
            pushUndo();
            dragMode = 'gizmo-move';
            gizmoAxis = hitAxis;
            gizmoStartOrigin = [...gizmoSpec.origin];
            gizmoStartValue = startCoord;
            gizmoStartModel = cloneModel(model);
            hoveredGizmoAxis = hitAxis;
            canvas.classList.add('dragging');
            return;
          }
        } else {
          const startAngle = projectRayToRingAngle(ray, gizmoSpec.origin, hitAxis);
          if (startAngle !== null) {
            pushUndo();
            dragMode = 'gizmo-rotate';
            gizmoAxis = hitAxis;
            gizmoStartOrigin = [...gizmoSpec.origin];
            gizmoStartValue = startAngle;
            gizmoStartModel = cloneModel(model);
            hoveredGizmoAxis = hitAxis;
            canvas.classList.add('dragging');
            return;
          }
        }
      }
    }

    if (activeTool === 'vertex' && !swarmMode) {
      const hitV = pickVisibleVertex(p);
      if (hitV >= 0) {
        if (e.shiftKey) {
          if (selectedVerts.has(hitV)) selectedVerts.delete(hitV); else selectedVerts.add(hitV);
          primaryVertex = selectedVerts.size === 1 ? Array.from(selectedVerts)[0] : hitV;
          refreshGeometry(false);
          setStatus(`${selectedVerts.size} vertex${selectedVerts.size === 1 ? '' : 'es'} selected.`);
          return;
        }
        selectedVerts = new Set([hitV]);
        primaryVertex = hitV;
        mirrorVertex = mirrorEnabled ? findMirrorVertex(model, hitV) : -1;
        renderer.uploadMarkers(model, selectedVerts, mirrorVertex, hoveredVertex, stitchVerts, getVisibleVertexSet());
        updateGeometryPanels();

        if (canEdit()) {
          const invVP = invertMat4(lastViewProj);
          const basis = getCameraBasis(cam);
          dragPlaneOrigin = [...model.vertices[hitV]];
          dragPlaneNormal = basis.zAxis;
          dragMirrorIdx = mirrorVertex;
          dragUndoPushed = false;
          const hit = invVP ? intersectDragPlane(unprojectRay(p.x, p.y, p.w, p.h, invVP)) : null;
          dragStartOffset = hit ? sub(dragPlaneOrigin, hit) : [0, 0, 0];
          dragMode = 'vertex';
          return;
        }
      } else if (!e.shiftKey) {
        pendingOrbitClear = true;
      }
    }

    if (e.shiftKey) {
      dragMode = 'pan';
      canvas.classList.add('dragging');
      return;
    }

    if (activeTool === 'stitch' && !swarmMode) {
      const hitV = pickVisibleVertex(p);
      if (hitV >= 0) {
        if (!canEdit()) return;
        if (!stitchVerts.includes(hitV)) stitchVerts.push(hitV);
        if (stitchVerts.length === 3) {
          pushUndo();
          const [a, b, c] = stitchVerts;
          const partId = getActivePart()?.id ?? 0;
          const res = addTriangle(model, a, b, c, activeColorIdx, partId, paintEmissive ? 1 : 0, mirrorEnabled);
          stitchVerts = [];
          if (res.lastIdx >= 0) selectedTri = res.lastIdx;
          refreshGeometry(true);
          setStatus(res.added > 0 ? `Stitched ${res.added} triangle${res.added > 1 ? 's' : ''}.` : 'Triangle already exists.');
        } else {
          renderer.uploadMarkers(model, selectedVerts, mirrorVertex, hoveredVertex, stitchVerts, getVisibleVertexSet());
          updateGeometryPanels();
          setStatus(`Stitching: picked ${stitchVerts.length}/3 vertices (Esc to clear).`);
        }
        return;
      }
    }

    if (activeTool === 'split' && !swarmMode) {
      const iso = getEffectiveIsolateMode();
      const filterPart = (iso !== 'all' && getActivePart()) ? getActivePart().id : -1;
      const edge = pickEdgeScreen(model, p.x, p.y, lastViewProj, p.w, p.h, filterPart, 16 * devicePixelRatio);
      if (edge) {
        if (!canEdit()) return;
        pushUndo();
        const midIdx = splitEdge(model, edge.u, edge.v, mirrorEnabled);
        if (midIdx >= 0) {
          selectedVerts = new Set([midIdx]);
          primaryVertex = midIdx;
          hoveredEdge = null;
          refreshGeometry(true);
          setStatus(`Split edge ${edge.u}–${edge.v} → vertex #${midIdx} ready to pull.`);
        }
        return;
      }
    }

    if (activeTool === 'poke' && !swarmMode) {
      const invVP = invertMat4(lastViewProj);
      if (invVP) {
        const iso = getEffectiveIsolateMode();
        const filterPart = (iso !== 'all' && getActivePart()) ? getActivePart().id : -1;
        const triIdx = pickTriangle(model, unprojectRay(p.x, p.y, p.w, p.h, invVP), filterPart);
        if (triIdx >= 0) {
          if (!canEdit()) return;
          pushUndo();
          const newIdx = pokeFace(model, triIdx, mirrorEnabled);
          if (newIdx >= 0) {
            selectedVerts = new Set([newIdx]);
            primaryVertex = newIdx;
            hoveredTri = -1;
            refreshGeometry(true);
            setStatus(`Poked face #${triIdx} → vertex #${newIdx} ready to pull.`);
          }
          return;
        }
      }
    }

    if (activeTool === 'paint' && !swarmMode) {
      const invVP = invertMat4(lastViewProj);
      if (invVP) {
        const iso = getEffectiveIsolateMode();
        const filterPart = (iso !== 'all' && getActivePart()) ? getActivePart().id : -1;
        const triIdx = pickTriangle(model, unprojectRay(p.x, p.y, p.w, p.h, invVP), filterPart);
        if (triIdx >= 0) {
          selectedTri = triIdx;
          if (e.altKey) {
            updateGeometryPanels();
            setStatus(`Selected triangle #${triIdx}.`);
            return;
          }
          if (!canEdit()) return;
          pushUndo();
          model.triangles[triIdx][3] = activeColorIdx;
          model.triangles[triIdx][5] = paintEmissive ? 1 : 0;
          refreshGeometry(true);
          setStatus(`Painted triangle #${triIdx} with color ${activeColorIdx}${paintEmissive ? ' (emissive)' : ''}`);
          return;
        }
      }
    }

    dragMode = 'orbit';
    canvas.classList.add('dragging');
  });

  canvas.addEventListener('pointermove', (e) => {
    const p = pointerPos(e);
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    if (Math.hypot(e.clientX - pointerDownX, e.clientY - pointerDownY) > 4) pointerMoved = true;

    if (dragMode === 'orbit') {
      cam.yaw -= dx * 0.008;
      cam.pitch = Math.max(-1.45, Math.min(1.45, cam.pitch + dy * 0.008));
      return;
    }

    if (dragMode === 'pan') {
      const basis = getCameraBasis(cam);
      const scale = cam.dist * 0.0014;
      cam.target[0] -= (basis.xAxis[0] * dx - basis.yAxis[0] * dy) * scale;
      cam.target[1] -= (basis.xAxis[1] * dx - basis.yAxis[1] * dy) * scale;
      cam.target[2] -= (basis.xAxis[2] * dx - basis.yAxis[2] * dy) * scale;
      return;
    }

    if (dragMode === 'vert-snap' && snapStartModel && snapSourceIdx >= 0) {
      const part = getActivePart();
      if (!part) return;
      const srcBaseSet = new Set(getPartVertexIndices(snapStartModel, part.id));
      // Search target vertices on all OTHER parts using baseline coordinates so the part never snaps to itself.
      const savedModel = model;
      model = snapStartModel;
      const hitDst = pickFilteredVertex(p, srcBaseSet, true);
      model = cloneModel(snapStartModel);
      if (hitDst >= 0) {
        const srcPos = snapStartModel.vertices[snapSourceIdx];
        const dstPos = snapStartModel.vertices[hitDst];
        const delta = [dstPos[0] - srcPos[0], dstPos[1] - srcPos[1], dstPos[2] - srcPos[2]];
        movePart(model, part.id, delta, 'part');
        snapTargetIdx = hitDst;
        refreshGeometry(true);
        setStatus(`Snapped "${part.name}" #${snapSourceIdx} → #${hitDst}.`);
      } else {
        snapTargetIdx = -1;
        model = savedModel;
      }
      return;
    }

    if (dragMode === 'gizmo-move' && gizmoStartModel && gizmoAxis) {
      const invVP = invertMat4(lastViewProj);
      if (!invVP) return;
      const ray = unprojectRay(p.x, p.y, p.w, p.h, invVP);
      const basis = getCameraBasis(cam);
      const snap = Number(el.snapStep.value);
      let delta;
      if (isPlaneKey(gizmoAxis)) {
        const curP = projectRayToPlane(ray, gizmoStartOrigin, gizmoAxis);
        if (!curP) return;
        const fmt = (v) => (snap > 0 ? snapValue(v, snap) : Math.round(v * 1000) / 1000);
        delta = [
          fmt(curP[0] - gizmoStartValue[0]),
          fmt(curP[1] - gizmoStartValue[1]),
          fmt(curP[2] - gizmoStartValue[2]),
        ];
      } else {
        const curCoord = projectRayToAxis(ray, gizmoStartOrigin, gizmoAxis, basis.zAxis);
        if (curCoord === null) return;
        const rawDelta = curCoord - gizmoStartValue;
        const deltaScalar = snap > 0 ? snapValue(rawDelta, snap) : Math.round(rawDelta * 1000) / 1000;
        const axisVec = AXIS_VECS[gizmoAxis];
        delta = [axisVec[0] * deltaScalar, axisVec[1] * deltaScalar, axisVec[2] * deltaScalar];
      }

      model = cloneModel(gizmoStartModel);
      if (activeTool === 'vertex') {
        if (selectedVerts.size === 1 && primaryVertex >= 0) {
          const v = model.vertices[primaryVertex];
          v[0] += delta[0]; v[1] += delta[1]; v[2] += delta[2];
          if (mirrorEnabled && mirrorVertex >= 0 && mirrorVertex < model.vertices.length) {
            const m = model.vertices[mirrorVertex];
            m[0] = -v[0]; m[1] = v[1]; m[2] = v[2];
          }
        } else {
          for (const i of selectedVerts) {
            const v = model.vertices[i];
            if (!v) continue;
            v[0] += delta[0]; v[1] += delta[1]; v[2] += delta[2];
          }
        }
      } else {
        const part = getActivePart();
        if (part) movePart(model, part.id, delta, transformTarget);
      }

      refreshGeometry(true);
      setStatus(`Move ${gizmoAxis.toUpperCase()}: ${deltaScalar >= 0 ? '+' : ''}${deltaScalar.toFixed(3)}`);
      return;
    }

    if (dragMode === 'gizmo-rotate' && gizmoStartModel && gizmoAxis) {
      const invVP = invertMat4(lastViewProj);
      if (!invVP) return;
      const curAngle = projectRayToRingAngle(unprojectRay(p.x, p.y, p.w, p.h, invVP), gizmoStartOrigin, gizmoAxis);
      if (curAngle === null) return;

      const stepDeg = e.shiftKey ? 5 : 15;
      const stepRad = (stepDeg * Math.PI) / 180;
      const snappedDelta = Math.round(wrapAngleDelta(curAngle - gizmoStartValue) / stepRad) * stepRad;
      const deg = Math.round((snappedDelta * 180) / Math.PI);

      model = cloneModel(gizmoStartModel);
      const part = getActivePart();
      if (part) rotatePartAxis(model, part.id, gizmoAxis, snappedDelta);
      refreshGeometry(true);
      setStatus(`Rotate ${gizmoAxis.toUpperCase()}: ${deg >= 0 ? '+' : ''}${deg}° (Shift: 5° step)`);
      return;
    }

    if (dragMode === 'vertex' && primaryVertex >= 0) {
      const invVP = invertMat4(lastViewProj);
      const hit = invVP ? intersectDragPlane(unprojectRay(p.x, p.y, p.w, p.h, invVP)) : null;
      if (hit) {
        if (!dragUndoPushed) { pushUndo(); dragUndoPushed = true; }
        movePrimaryVertex([hit[0] + dragStartOffset[0], hit[1] + dragStartOffset[1], hit[2] + dragStartOffset[2]], dragMirrorIdx);
      }
      return;
    }

    const gizmoSpec = getGizmoSpec();
    if (gizmoSpec && !dragMode) {
      hoveredGizmoAxis = pickGizmoAxis(gizmoSpec.mode, gizmoSpec.origin, gizmoSpec.size, p.x, p.y, lastViewProj, p.w, p.h, 14 * devicePixelRatio);
      canvas.style.cursor = hoveredGizmoAxis ? 'grab' : '';
    } else if (!dragMode) {
      hoveredGizmoAxis = null;
      canvas.style.cursor = '';
    }

    if (!dragMode && !swarmMode && activeTool === 'split' && !oneShotPick) {
      const iso = getEffectiveIsolateMode();
      const filterPart = (iso !== 'all' && getActivePart()) ? getActivePart().id : -1;
      hoveredEdge = pickEdgeScreen(model, p.x, p.y, lastViewProj, p.w, p.h, filterPart, 16 * devicePixelRatio);
    } else if (!dragMode) {
      hoveredEdge = null;
    }

    if (!dragMode && !swarmMode && (oneShotPick || activeTool === 'paint' || activeTool === 'poke')) {
      const invVP = invertMat4(lastViewProj);
      if (invVP) {
        const iso = getEffectiveIsolateMode();
        const filterPart = (!oneShotPick && iso !== 'all' && getActivePart()) ? getActivePart().id : -1;
        hoveredTri = pickTriangle(model, unprojectRay(p.x, p.y, p.w, p.h, invVP), filterPart);
      } else {
        hoveredTri = -1;
      }
    } else if (!dragMode) {
      hoveredTri = -1;
    }

    if ((activeTool === 'vertex' || activeTool === 'stitch' || snapVertMode) && !swarmMode) {
      const hover = snapVertMode && getActivePart()
        ? pickFilteredVertex(p, new Set(getPartVertexIndices(model, getActivePart().id)), false)
        : pickVisibleVertex(p);
      if (snapVertMode && !dragMode) snapSourceIdx = hover;
      if (hover !== hoveredVertex) {
        hoveredVertex = hover;
        renderer.uploadMarkers(model, selectedVerts, mirrorVertex, hoveredVertex, stitchVerts, getVisibleVertexSet());
      }
    }
  });

  window.addEventListener('pointerup', () => {
    if (pendingOrbitClear && !pointerMoved) {
      selectedVerts = new Set();
      primaryVertex = -1;
      mirrorVertex = -1;
      renderer.uploadMarkers(model, selectedVerts, -1, hoveredVertex, stitchVerts, getVisibleVertexSet());
      updateGeometryPanels();
    }
    pendingOrbitClear = false;
    if (dragMode === 'vert-snap') {
      snapStartModel = null;
      snapSourceIdx = -1;
      snapTargetIdx = -1;
    }
    dragMode = null;
    gizmoAxis = null;
    gizmoStartModel = null;
    canvas.classList.remove('dragging');
  });

  canvas.addEventListener('wheel', (e) => {
    cam.dist = Math.max(0.8, Math.min(110, cam.dist * (1 + e.deltaY * 0.001)));
  }, { passive: true });

  // Initial UI & GPU sync.
  el.modelName.value = model.name;
  renderPalette();
  renderMotionSliders();
  updateHistoryButtons();
  syncLauncherButtons();
  refreshGeometry(false);
  library.refresh().then(() => {
    // Drop a stale link if the saved entry was deleted from IndexedDB externally.
    if (library.activeId && !library.entries.some((e) => e.id === library.activeId)) {
      setActiveLibraryId(null);
    }
    refreshLibraryUI();
  });

  // Main render loop.
  let lastTime = performance.now();
  let frameCount = 0;
  let fpsTimer = lastTime;
  let fpsText = '--';

  function frame(now) {
    const dt = Math.min(0.05, (now - lastTime) / 1000);
    lastTime = now;
    const t = now / 1000;

    frameCount++;
    if (now - fpsTimer >= 250) {
      const fps = Math.round((frameCount * 1000) / (now - fpsTimer));
      const ms = ((now - fpsTimer) / frameCount).toFixed(1);
      fpsText = `${fps} (${ms} ms)`;
      frameCount = 0;
      fpsTimer = now;
    }

    el.hudStats.textContent = `Verts: ${model.vertices.length} | Tris: ${model.triangles.length} | Parts: ${model.parts.length} | FPS: ${fpsText}`;

    attackTimer = Math.max(0, attackTimer - dt * 2.8);
    const speed = isCrawling ? 1.0 : 0.0;
    const inst = renderer.instanceData;

    for (let i = 0; i < activeCount; i++) {
      const idx = i * 12;
      if (i === 0 && !swarmMode) {
        inst[idx + 0] = 0; inst[idx + 1] = 0; inst[idx + 2] = 0; inst[idx + 3] = 0;
      } else {
        if (isCrawling) swarmAngles[i] += (dt * 1.4) / Math.max(1.5, swarmRadii[i] * 0.35);
        const a = swarmAngles[i];
        const r = swarmRadii[i];
        inst[idx + 0] = Math.cos(a) * r;
        inst[idx + 1] = 0;
        inst[idx + 2] = Math.sin(a) * r;
        inst[idx + 3] = -a;
      }
      inst[idx + 4] = speed;
      inst[idx + 5] = attackTimer;
      staggerTimers[i] = Math.max(0, staggerTimers[i] - dt * 2.2);
      inst[idx + 6] = staggerTimers[i];
    }

    const size = renderer.ensureSize();
    lastViewProj = makeViewProj(cam, size.width / size.height, orthoMode);

    const editRestPose = (activeTool !== 'orbit' || oneShotPick || snapVertMode) && !swarmMode;
    const gizmoSpec = getGizmoSpec();
    if (gizmoSpec) {
      renderer.uploadGizmo(buildGizmoLines(gizmoSpec.mode, gizmoSpec.origin, gizmoSpec.size, hoveredGizmoAxis));
    } else {
      renderer.uploadGizmo(null);
    }
    renderer.uploadPreview((editRestPose && !cleanShotMode) ? buildPreviewLines() : null);

    renderer.render({
      viewProj: lastViewProj,
      time: editRestPose ? 0 : t,
      lightMode,
      motion: model.motion,
      turretAngle: turretAngleRad,
      restPose: editRestPose,
      activeCount,
      showGrid: showGrid && !cleanShotMode,
      showWire: showWire && !cleanShotMode,
      showVertices: showVertices && !cleanShotMode,
      showPivot: editRestPose && !gizmoSpec && !cleanShotMode,
      showGizmo: Boolean(gizmoSpec) && !cleanShotMode,
    });

    requestAnimationFrame(frame);
  }

  requestAnimationFrame(frame);
}

init();
