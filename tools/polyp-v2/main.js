// polyp-v2: Simplified low-poly mutation modeler.
// Reuses core/model.js, core/math.js, core/shader.js, tools/polyp/renderer.js, gizmo.js, colorpicker.js, storage.js.

import {
  PART_MOTION_TYPES,
  MAX_PARTS,
  createEmptyModel,
  cloneModel,
  normalizeModel,
  addPart,
  duplicatePart,
  mirrorDuplicatePart,
  deletePart,
  deleteTriangle,
  deleteVertices,
  getPartVertexIndices,
  getPartBounds,
  setPartSize,
  computeCentroid,
  movePart,
  rotatePartAxis,
  rotateModelAxis,
  scalePartAxis,
  scaleVertices,
  appendPrimitive,
  groundPart,
  centerPartAxis,
  findMirrorVertex,
} from '../../core/model.js';
import {
  getCameraBasis,
  makeViewProj,
  invertMat4,
  unprojectRay,
  projectPoint,
  pickVertexScreen,
  dot,
  sub,
  cross,
  pickTriangle,
} from '../../core/math.js';
import { createRenderer } from '../polyp/renderer.js';
import {
  AXIS_VECS,
  getGizmoSize,
  buildGizmoLines,
  buildScaleGizmoLines,
  pickGizmoAxis,
  pickScaleGizmoAxis,
  isPlaneKey,
  projectRayToAxis,
  projectRayToPlane,
  projectRayToRingAngle,
  wrapAngleDelta,
} from '../polyp/gizmo.js';
import { createInlineColorPicker } from '../polyp/colorpicker.js';
import { openModelFile, saveModelFile } from '../polyp/storage.js';
import { ModelLibrary, renderLibraryList } from '../polyp/library.js';
import { POLYP_V2_WIKI } from './wiki.js';
import { POLYP_V2_TUTORIALS } from './tutorials.js';
import { PRIMITIVE_SPECS, makeSphere } from './primitives.js';
import {
  subdividePart,
  disturbPart,
  twistSpiralPart,
  roundPart,
  decimatePart,
  computeSoftWeights,
  applySoftMove,
  applySoftScale,
} from './mutate.js';

const MAX_UNDO = 40;
const AUTOSAVE_KEY = 'polyp-v2:autosave:v1';
const ACTIVE_LIB_KEY = 'polyp-v2:active-lib-id:v1';

const RADIAL_ITEMS = [
  { id: 'primitives', label: '+ Primitive' },
  { id: 'mutate', label: 'Mutate' },
  { id: 'paint', label: 'Paint' },
  { id: 'parts', label: 'Parts' },
  { id: 'motion', label: 'Motion' },
];

// Grouped top-right menu with two-step Space -> Group -> Item leader navigation.
const MENU_GROUPS = [
  {
    id: 'tools',
    title: 'Tools',
    key: 'KeyT',
    keyLabel: 'T',
    items: [
      { id: 'primitives', label: '+ Primitive', key: 'KeyP', keyLabel: 'P' },
      { id: 'mutate', label: 'Mutate', key: 'KeyM', keyLabel: 'M' },
      { id: 'paint', label: 'Paint', key: 'KeyC', keyLabel: 'C' },
      { id: 'parts', label: 'Parts', key: 'KeyA', keyLabel: 'A' },
      { id: 'transform', label: 'Transform', key: 'KeyT', keyLabel: 'T' },
      { id: 'motion', label: 'Motion', key: 'KeyO', keyLabel: 'O' },
    ],
  },
  {
    id: 'view',
    title: 'View',
    key: 'KeyV',
    keyLabel: 'V',
    items: [
      { id: 'display', label: 'Display', key: 'KeyD', keyLabel: 'D' },
      { id: 'focus_origin', label: 'Scene Center', key: 'Digit1', keyLabel: '1' },
      { id: 'focus_part', label: 'Part Center', key: 'Digit2', keyLabel: '2' },
      { id: 'focus_pivot', label: 'Part Pivot', key: 'Digit3', keyLabel: '3' },
    ],
  },
  {
    id: 'docs',
    title: 'Files & Docs',
    key: 'KeyF',
    keyLabel: 'F',
    items: [
      { id: 'library', label: 'Library', key: 'KeyL', keyLabel: 'L' },
      { id: 'wiki', label: 'Wiki', key: 'KeyW', keyLabel: 'W' },
      { id: 'tutorials', label: 'Tutorials', key: 'KeyU', keyLabel: 'U' },
    ],
  },
];

// Find the triangle across X=0 whose centroid best matches triIdx's mirrored centroid.
function findMirrorTriangle(model, triIdx, eps = 0.04) {
  const src = model.triangles[triIdx];
  if (!src) return -1;
  const cent = (t) => {
    const a = model.vertices[t[0]], b = model.vertices[t[1]], c = model.vertices[t[2]];
    return [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
  };
  const sc = cent(src);
  if (Math.abs(sc[0]) < 0.005) return -1;
  const target = [-sc[0], sc[1], sc[2]];
  let best = -1;
  let bestD = eps;
  for (let i = 0; i < model.triangles.length; i++) {
    if (i === triIdx) continue;
    const cc = cent(model.triangles[i]);
    const d = Math.hypot(cc[0] - target[0], cc[1] - target[1], cc[2] - target[2]);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

// Pick the closest vertex in screen space filtered by inclusion or exclusion of a vertex index set.
function pickVertexFiltered(model, px, py, viewProj, width, height, thresholdPx, filterSet, invert = false) {
  let bestIdx = -1;
  let bestD = thresholdPx;
  for (let i = 0; i < model.vertices.length; i++) {
    const inSet = filterSet.has(i);
    if (invert ? inSet : !inSet) continue;
    const p = projectPoint(model.vertices[i], viewProj, width, height);
    if (!p) continue;
    const d = Math.hypot(p.x - px, p.y - py);
    if (d < bestD) { bestD = d; bestIdx = i; }
  }
  return bestIdx;
}

// Return unique vertex indices referenced by the given triangle index set.
function getFaceVertexIndices(model, faceSet) {
  const out = new Set();
  for (const ti of faceSet) {
    const t = model.triangles[ti];
    if (!t) continue;
    out.add(t[0]); out.add(t[1]); out.add(t[2]);
  }
  return Array.from(out);
}

// Append a slightly offset wireframe outline for a triangle so selection/hover stands out cleanly.
function appendTriangleOutline(out, model, triIdx, col) {
  const t = model.triangles[triIdx];
  if (!t) return;
  const a = model.vertices[t[0]];
  const b = model.vertices[t[1]];
  const c = model.vertices[t[2]];
  if (!a || !b || !c) return;
  const n = cross(sub(b, a), sub(c, a));
  const len = Math.hypot(n[0], n[1], n[2]) || 1;
  const eps = 0.006;
  const nx = (n[0] / len) * eps;
  const ny = (n[1] / len) * eps;
  const nz = (n[2] / len) * eps;
  const pa = [a[0] + nx, a[1] + ny, a[2] + nz];
  const pb = [b[0] + nx, b[1] + ny, b[2] + nz];
  const pc = [c[0] + nx, c[1] + ny, c[2] + nz];
  const seg = (p, q) => {
    out.push(p[0], p[1], p[2], col[0], col[1], col[2], col[3]);
    out.push(q[0], q[1], q[2], col[0], col[1], col[2], col[3]);
  };
  seg(pa, pb); seg(pb, pc); seg(pc, pa);
}

// Rotate a set of vertices around origin along an axis ('x' | 'y' | 'z').
function rotateVerticesAround(model, indices, origin, axis, angle) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  for (const vi of indices) {
    const v = model.vertices[vi];
    if (!v) continue;
    const dx = v[0] - origin[0];
    const dy = v[1] - origin[1];
    const dz = v[2] - origin[2];
    if (axis === 'x') {
      v[1] = origin[1] + dy * c - dz * s;
      v[2] = origin[2] + dy * s + dz * c;
    } else if (axis === 'y') {
      v[0] = origin[0] + dx * c + dz * s;
      v[2] = origin[2] - dx * s + dz * c;
    } else {
      v[0] = origin[0] + dx * c - dy * s;
      v[1] = origin[1] + dx * s + dy * c;
    }
  }
}

// Build a crisp floor +Z nose arrow so model forward direction is always unmistakable.
function appendForwardArrowLines(out) {
  const push = (a, b, col) => {
    out.push(a[0], a[1], a[2], col[0], col[1], col[2], col[3]);
    out.push(b[0], b[1], b[2], col[0], col[1], col[2], col[3]);
  };
  const col = [0.29, 0.92, 0.55, 0.92];
  const y = 0.015;
  push([0, y, 0.25], [0, y, 1.85], col);
  push([0, y, 1.85], [-0.26, y, 1.48], col);
  push([0, y, 1.85], [0.26, y, 1.48], col);
  // Tiny "+Z" marker cross beyond arrow tip
  push([0.08, y, 2.08], [0.32, y, 2.08], col);
  push([0.32, y, 2.08], [0.08, y, 2.34], col);
  push([0.08, y, 2.34], [0.32, y, 2.34], col);
  push([-0.14, y, 2.21], [-0.02, y, 2.21], col);
  push([-0.08, y, 2.15], [-0.08, y, 2.27], col);
}

// Build 3 orthogonal rings illustrating the translucent Brush sphere radius.
function appendBrushRings(out, center, radius) {
  const push = (a, b, col) => {
    out.push(a[0], a[1], a[2], col[0], col[1], col[2], col[3]);
    out.push(b[0], b[1], b[2], col[0], col[1], col[2], col[3]);
  };
  const segs = 28;
  const col = [0.35, 0.92, 1.0, 0.85];
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    push(
      [center[0] + Math.cos(a0) * radius, center[1], center[2] + Math.sin(a0) * radius],
      [center[0] + Math.cos(a1) * radius, center[1], center[2] + Math.sin(a1) * radius],
      col,
    );
    push(
      [center[0] + Math.cos(a0) * radius, center[1] + Math.sin(a0) * radius, center[2]],
      [center[0] + Math.cos(a1) * radius, center[1] + Math.sin(a1) * radius, center[2]],
      col,
    );
    push(
      [center[0], center[1] + Math.sin(a0) * radius, center[2] + Math.cos(a0) * radius],
      [center[0], center[1] + Math.sin(a1) * radius, center[2] + Math.cos(a1) * radius],
      col,
    );
  }
}

// Build a lightweight translucent sphere reference model positioned at center.
function makeBrushRefModel(center, radius) {
  const raw = makeSphere(radius, 1, -radius);
  return {
    palette: [[0.25, 0.88, 1.0, 0.25]],
    vertices: raw.vertices.map((v) => [v[0] + center[0], v[1] + center[1], v[2] + center[2]]),
    triangles: raw.triangles.map(([a, b, c]) => [a, b, c, 0, 0, 0]),
  };
}

// Return true if an input element owns focus so shortcuts don't hijack typing.
function isTyping(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

async function boot() {
  const canvas = document.getElementById('canvas');
  const errEl = document.getElementById('error');
  const modelNameEl = document.getElementById('model-name');
  const btnUndo = document.getElementById('btn-undo');
  const btnRedo = document.getElementById('btn-redo');
  const btnNew = document.getElementById('btn-new');
  const btnImport = document.getElementById('btn-import');
  const btnExport = document.getElementById('btn-export');
  const btnWiki = document.getElementById('btn-wiki');
  const btnRadial = document.getElementById('btn-radial');
  const btnMirror = document.getElementById('btn-mirror');
  const btnAnimate = document.getElementById('btn-animate');
  const cleanPill = document.getElementById('clean-pill');
  const ctxButtons = document.getElementById('ctx-buttons');
  const toolButtons = document.getElementById('tool-buttons');
  const drawer = document.getElementById('drawer');
  const drawerTitle = document.getElementById('drawer-title');
  const drawerBody = document.getElementById('drawer-body');
  const btnDrawerClose = document.getElementById('btn-drawer-close');
  const wikiEl = document.getElementById('wiki');
  const btnWikiClose = document.getElementById('btn-wiki-close');
  const wikiSearchEl = document.getElementById('wiki-search');
  const wikiTagsEl = document.getElementById('wiki-tags');
  const wikiListEl = document.getElementById('wiki-list');
  const tutEl = document.getElementById('tutorial');
  const btnTutClose = document.getElementById('btn-tut-close');
  const tutPickerEl = document.getElementById('tut-picker');
  const tutBodyEl = document.getElementById('tut-body');
  const brushBar = document.getElementById('brush-bar');
  const brushRadiusInput = document.getElementById('brush-radius');
  const brushRadiusVal = document.getElementById('brush-radius-val');
  const radialEl = document.getElementById('radial');
  const hudStats = document.getElementById('hud-stats');
  const hudStatus = document.getElementById('hud-status');

  const setStatus = (msg) => { hudStatus.textContent = msg; };

  let renderer;
  try {
    renderer = await createRenderer(canvas, (msg) => {
      errEl.textContent = msg;
      errEl.classList.remove('hidden');
    });
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
    return;
  }

  // Restore last working draft from localStorage (isolated under polyp-v2:autosave:v1).
  let model = null;
  try {
    const savedRaw = localStorage.getItem(AUTOSAVE_KEY);
    if (savedRaw) model = normalizeModel(JSON.parse(savedRaw));
  } catch {}
  if (!model) {
    model = createEmptyModel('creature');
    appendPrimitive(model, makeSphere(0.5, 1, 0.04), 0, 0);
    model.parts[0].pivot = [0, 0.54, 0];
  }

  let autosaveTimer = 0;
  function scheduleAutosave() {
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
      try { localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(model)); } catch {}
    }, 300);
  }

  let activePartId = 0;
  let contextMode = 'part'; // 'model' | 'part' | 'vertex' | 'brush' | 'face'
  let toolMode = 'move'; // 'move' | 'rotate' | 'scale'
  let activeColorIdx = 0;
  let paintEmissive = false;
  let xMirror = true;
  let animateEnabled = true;
  let cleanShot = false;
  let displayOpts = { lightMode: 2, showGrid: true, showWire: true, showGizmo: true, showArrow: true };
  let menuGroupKey = null; // active group id while navigating grouped menu via Space -> group -> item
  let selectedVerts = new Set();
  let hoveredVert = -1;
  let selectedFaces = new Set();
  let hoveredFace = -1;
  let transformRefPartId = -1;
  let transformAnchor = 'center'; // 'center' | 'pivot'
  let transformGap = 0;
  let transformInputs = null;
  let brushCenter = [0, 0.54, 0];
  let brushRadius = 0.5;
  let undoStack = [];
  let redoStack = [];
  let activeDrawer = null;
  let pickPartMode = false;
  let motionPreview = 'idle'; // 'idle' | 'crawl' | 'attack' | 'stagger'
  let mutationBase = null; // snapshot while live-previewing a mutation drawer
  let mutationOp = 'disturb';
  let colorPicker = null;
  let swatchEls = [];
  let wikiTag = 'all';
  let tutId = POLYP_V2_TUTORIALS[0].id;
  let tutStep = 0;
  let tutAutoTimer = 0;
  let turretAngle = 0;
  const library = new ModelLibrary();
  try {
    const savedLibId = localStorage.getItem(ACTIVE_LIB_KEY);
    if (savedLibId) library.activeId = savedLibId;
  } catch {}
  library.refresh();

  function setActiveLibId(id) {
    library.activeId = id || null;
    try {
      if (library.activeId) localStorage.setItem(ACTIVE_LIB_KEY, library.activeId);
      else localStorage.removeItem(ACTIVE_LIB_KEY);
    } catch {}
  }

  async function saveToLibrary(asCopy = false) {
    model.name = modelNameEl.value.trim() || 'untitled';
    let targetId = asCopy ? null : library.activeId;
    if (!asCopy && !targetId) {
      await library.refresh();
      const match = library.entries.find((e) => e.name === model.name);
      if (match) targetId = match.id;
    }
    const rec = await library.save(model, targetId);
    setActiveLibId(rec.id);
    if (activeDrawer === 'library') openDrawer('library');
    setStatus(`${asCopy ? 'Saved copy' : 'Saved'} "${model.name}" to polyp_db.`);
  }

  const cam = {
    target: [0, 0.5, 0],
    yaw: 0.62,
    pitch: 0.42,
    dist: 4.2,
    minDist: 1.5,
    maxDist: 14,
  };
  let latestViewProj = null;
  let latestInvViewProj = null;

  const getActivePart = () => model.parts.find((p) => p.id === activePartId) || model.parts[0];

  function makeSnapshot() {
    return { model: cloneModel(model), brushCenter: [...brushCenter], activePartId };
  }

  function restoreSnapshot(snap) {
    model = snap.model;
    brushCenter = [...snap.brushCenter];
    activePartId = model.parts.some((p) => p.id === snap.activePartId) ? snap.activePartId : model.parts[0].id;
    selectedVerts.clear();
    selectedFaces.clear();
    hoveredFace = -1;
  }

  function syncPaintControls() {
    if (activeDrawer !== 'paint') return;
    swatchEls.forEach((el, i) => {
      const rgba = model.palette[i];
      if (!rgba) return;
      el.style.background = `rgba(${Math.round(rgba[0] * 255)},${Math.round(rgba[1] * 255)},${Math.round(rgba[2] * 255)},${rgba[3] ?? 1})`;
    });
    if (colorPicker && model.palette[activeColorIdx]) {
      colorPicker.setRgb(model.palette[activeColorIdx]);
    }
  }

  function pushUndo() {
    undoStack.push(makeSnapshot());
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    redoStack = [];
    syncHistoryButtons();
  }

  function syncHistoryButtons() {
    btnUndo.disabled = undoStack.length === 0;
    btnRedo.disabled = redoStack.length === 0;
  }

  function undo() {
    if (undoStack.length === 0) return;
    cancelMutationPreview(false);
    redoStack.push(makeSnapshot());
    restoreSnapshot(undoStack.pop());
    syncHistoryButtons();
    syncGeometry();
    syncPaintControls();
    if (activeDrawer === 'parts') openDrawer('parts');
    setStatus('Undo.');
  }

  function redo() {
    if (redoStack.length === 0) return;
    cancelMutationPreview(false);
    undoStack.push(makeSnapshot());
    restoreSnapshot(redoStack.pop());
    syncHistoryButtons();
    syncGeometry();
    syncPaintControls();
    if (activeDrawer === 'parts') openDrawer('parts');
    setStatus('Redo.');
  }

  function getGizmoOrigin() {
    if (contextMode === 'model') return [0, 0, 0];
    if (contextMode === 'brush') return [...brushCenter];
    if (contextMode === 'vertex' && selectedVerts.size > 0) {
      return computeCentroid(model, Array.from(selectedVerts));
    }
    if (contextMode === 'face' && selectedFaces.size > 0) {
      const fVerts = getFaceVertexIndices(model, selectedFaces);
      if (fVerts.length > 0) return computeCentroid(model, fVerts);
    }
    const part = getActivePart();
    return part ? [...part.pivot] : [0, 0, 0];
  }

  function syncGeometry() {
    modelNameEl.value = model.name || 'untitled';
    renderer.uploadModel(model, { activePartId, isolateMode: 'all' });

    const preview = [];
    if (displayOpts.showArrow && !cleanShot) appendForwardArrowLines(preview);
    if (contextMode === 'face' && !cleanShot) {
      for (const ti of selectedFaces) {
        appendTriangleOutline(preview, model, ti, [1.0, 0.78, 0.22, 0.98]);
        if (xMirror) {
          const mt = findMirrorTriangle(model, ti);
          if (mt >= 0 && !selectedFaces.has(mt)) {
            appendTriangleOutline(preview, model, mt, [1.0, 0.78, 0.22, 0.55]);
          }
        }
      }
      if (hoveredFace >= 0 && !selectedFaces.has(hoveredFace)) {
        appendTriangleOutline(preview, model, hoveredFace, [0.35, 0.92, 1.0, 0.85]);
      }
    }
    if (dragSnap && !cleanShot) {
      const sp = dragSnap.startModel.vertices[dragSnap.sourceIdx];
      const ep = dragSnap.targetIdx >= 0
        ? dragSnap.startModel.vertices[dragSnap.targetIdx]
        : model.vertices[dragSnap.sourceIdx];
      if (sp && ep) {
        const col = dragSnap.targetIdx >= 0 ? [0.29, 0.98, 0.62, 0.98] : [1.0, 0.82, 0.25, 0.9];
        preview.push(sp[0], sp[1], sp[2], col[0], col[1], col[2], col[3]);
        preview.push(ep[0], ep[1], ep[2], col[0], col[1], col[2], col[3]);
      }
    }

    let markerSet = selectedVerts;
    if (contextMode === 'brush') {
      const w = computeSoftWeights(model, brushCenter, brushRadius, activePartId);
      markerSet = new Set(w.keys());
      appendBrushRings(preview, brushCenter, brushRadius);
      renderer.uploadReference(makeBrushRefModel(brushCenter, brushRadius), 0);
    } else {
      renderer.uploadReference(null, 0);
    }
    renderer.uploadPreview(new Float32Array(preview));
    let secondaryMarker = -1;
    if (dragSnap) {
      markerSet = new Set([dragSnap.sourceIdx]);
      secondaryMarker = dragSnap.targetIdx;
    }
    renderer.uploadMarkers(model, markerSet, secondaryMarker, hoveredVert);

    const origin = getGizmoOrigin();
    renderer.uploadPivotMarker(origin);
    const gSize = getGizmoSize(cam.dist);
    const gAxis = dragGizmo ? dragGizmo.axis : null;
    const gData = toolMode === 'scale'
      ? buildScaleGizmoLines(origin, gSize, gAxis)
      : new Float32Array(buildGizmoLines(toolMode === 'rotate' ? 'rotate' : 'move', origin, gSize, gAxis));
    renderer.uploadGizmo(gData);

    hudStats.textContent = `Verts: ${model.vertices.length} · Tris: ${model.triangles.length} · Parts: ${model.parts.length} · Ctx: ${contextMode}`;
    syncTransformInputs();
    scheduleAutosave();
  }

  // Refresh live Transform drawer inputs without overwriting whichever box the user is typing in.
  function syncTransformInputs() {
    if (activeDrawer !== 'transform' || !transformInputs) return;
    const setIfIdle = (el, val) => {
      if (!el || document.activeElement === el) return;
      el.value = Number.isFinite(val) ? String(Math.round(val * 1000) / 1000) : '0';
    };
    const bounds = getPartBounds(model, activePartId);
    const part = getActivePart();
    if (bounds) {
      transformInputs.pos.forEach((el, i) => setIfIdle(el, bounds.center[i]));
      transformInputs.size.forEach((el, i) => setIfIdle(el, bounds.size[i]));
    }
    if (part) {
      transformInputs.pivot.forEach((el, i) => setIfIdle(el, part.pivot[i]));
    }
  }

  // Place active part flush against target part along one signed axis ('+y' | '-y' | '+x' | '-x' | '+z' | '-z').
  function stackPartRelative(srcPartId, dstPartId, dir, anchor = 'center', gap = 0) {
    const srcPart = model.parts.find((p) => p.id === srcPartId);
    const dstPart = model.parts.find((p) => p.id === dstPartId);
    const srcB = getPartBounds(model, srcPartId);
    const dstB = getPartBounds(model, dstPartId);
    if (!srcPart || !dstPart || !srcB || !dstB) return false;

    const sign = dir.startsWith('-') ? -1 : 1;
    const axis = dir[1];
    const ai = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
    const delta = [0, 0, 0];

    if (sign > 0) delta[ai] = dstB.max[ai] - srcB.min[ai] + gap;
    else delta[ai] = dstB.min[ai] - srcB.max[ai] - gap;

    for (let i = 0; i < 3; i++) {
      if (i === ai) continue;
      if (anchor === 'pivot') delta[i] = dstPart.pivot[i] - srcPart.pivot[i];
      else delta[i] = dstB.center[i] - srcB.center[i];
    }
    movePart(model, srcPartId, delta, 'part');
    return true;
  }

  function focusCamera(mode) {
    if (mode === 'origin') {
      cam.target = [0, 0.5, 0]; cam.yaw = 0.62; cam.pitch = 0.42; cam.dist = 4.2;
      setStatus('Camera centered on scene origin.');
    } else if (mode === 'part') {
      const verts = getPartVertexIndices(model, activePartId);
      if (verts.length > 0) cam.target = computeCentroid(model, verts);
      setStatus('Camera centered on part centroid.');
    } else if (mode === 'pivot') {
      const p = getActivePart();
      if (p) cam.target = [...p.pivot];
      setStatus('Camera centered on part pivot.');
    }
  }

  function setCleanShot(flag) {
    cleanShot = Boolean(flag);
    document.querySelectorAll('.bar, .hud, #drawer, #wiki, #tutorial, #brush-bar, #radial').forEach((node) => {
      if (cleanShot) node.style.visibility = 'hidden';
      else node.style.visibility = '';
    });
    cleanPill.classList.toggle('hidden', !cleanShot);
    syncGeometry();
  }
  cleanPill.onclick = () => setCleanShot(false);

  function toggleAnimate() {
    animateEnabled = !animateEnabled;
    btnAnimate.classList.toggle('active', animateEnabled);
    setStatus(`Animation: ${animateEnabled ? 'Playing' : 'Paused (rest pose)'}.`);
  }
  btnAnimate.onclick = toggleAnimate;

  function setContext(mode) {
    contextMode = mode;
    if (mode !== 'face') hoveredFace = -1;
    if (mode === 'face') hoveredVert = -1;
    ctxButtons.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.ctx === mode));
    brushBar.classList.toggle('hidden', mode !== 'brush');
    syncGeometry();
    setStatus(`Context: ${mode}.`);
  }

  function setTool(mode) {
    toolMode = mode;
    toolButtons.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.tool === mode));
    syncGeometry();
    setStatus(`Tool: ${mode} (${contextMode}).`);
  }

  ctxButtons.querySelectorAll('button').forEach((b) => { b.onclick = () => setContext(b.dataset.ctx); });
  toolButtons.querySelectorAll('button').forEach((b) => { b.onclick = () => setTool(b.dataset.tool); });

  brushRadiusInput.oninput = () => {
    brushRadius = Number(brushRadiusInput.value);
    brushRadiusVal.textContent = brushRadius.toFixed(2);
    syncGeometry();
  };

  modelNameEl.onchange = () => {
    model.name = modelNameEl.value.trim() || 'untitled';
  };
  // Reset the workspace to a blank untitled model and unlink from any active library entry.
  function createNewModel() {
    cancelMutationPreview(false);
    pushUndo();
    setActiveLibId(null);
    model = createEmptyModel('untitled');
    activePartId = model.parts[0].id;
    selectedVerts.clear();
    hoveredVert = -1;
    selectedFaces.clear();
    hoveredFace = -1;
    brushCenter = [0, 0, 0];
    turretAngle = 0;
    syncGeometry();
    if (activeDrawer === 'library') openDrawer('library');
    setStatus('Created blank model "untitled".');
  }

  btnUndo.onclick = undo;
  btnRedo.onclick = redo;
  btnNew.onclick = createNewModel;
  btnImport.onclick = async () => {
    try {
      const loaded = await openModelFile();
      if (!loaded) return;
      cancelMutationPreview(false);
      pushUndo();
      model = normalizeModel(loaded);
      activePartId = model.parts[0].id;
      selectedVerts.clear();
      selectedFaces.clear();
      hoveredFace = -1;
      const verts = getPartVertexIndices(model, activePartId);
      if (verts.length > 0) brushCenter = computeCentroid(model, verts);
      syncGeometry();
      setStatus(`Imported "${model.name}".`);
    } catch (err) {
      setStatus(`Import failed: ${err.message}`);
    }
  };
  btnExport.onclick = () => {
    cancelMutationPreview(false);
    model.name = modelNameEl.value.trim() || 'untitled';
    saveModelFile(model, true);
    setStatus(`Exported ${model.name}.json.`);
  };

  // ---- Radial Menu (one-button context launcher) ----
  function closeRadial() {
    radialEl.classList.add('hidden');
    radialEl.classList.remove('is-dropdown');
    radialEl.innerHTML = '';
    menuGroupKey = null;
  }

  function toggleMirror() {
    xMirror = !xMirror;
    btnMirror.classList.toggle('active', xMirror);
    setStatus(`X-Mirror: ${xMirror ? 'On' : 'Off'}.`);
  }
  btnMirror.onclick = toggleMirror;

  // ---- Searchable Reference Wiki drawer ----
  const ALL_WIKI_TAGS = ['all', ...Array.from(new Set(POLYP_V2_WIKI.flatMap((w) => w.tags))).sort()];

  function renderWiki() {
    wikiTagsEl.innerHTML = '';
    for (const tag of ALL_WIKI_TAGS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `wiki-tag${wikiTag === tag ? ' active' : ''}`;
      b.textContent = tag;
      b.onclick = () => { wikiTag = tag; renderWiki(); };
      wikiTagsEl.appendChild(b);
    }
    const q = (wikiSearchEl.value || '').trim().toLowerCase();
    const items = POLYP_V2_WIKI.filter((w) => {
      if (wikiTag !== 'all' && !w.tags.includes(wikiTag)) return false;
      if (!q) return true;
      return `${w.title} ${w.summary} ${w.useCase} ${w.key} ${w.tags.join(' ')}`.toLowerCase().includes(q);
    });
    wikiListEl.innerHTML = '';
    for (const item of items) {
      const card = document.createElement('article');
      card.className = 'wiki-card';
      card.innerHTML = `
        <div class="wiki-card-head"><strong>${item.title}</strong><kbd>${item.key}</kbd></div>
        <p>${item.summary}</p>
        <div class="wiki-use">${item.useCase}</div>
      `;
      wikiListEl.appendChild(card);
    }
  }

  function toggleWiki(forceOpen = null) {
    const show = forceOpen === null ? wikiEl.classList.contains('hidden') : Boolean(forceOpen);
    if (show) toggleTutorial(false);
    wikiEl.classList.toggle('hidden', !show);
    btnWiki.classList.toggle('primary', show);
    if (show) renderWiki();
  }
  btnWiki.onclick = () => toggleWiki();
  btnWikiClose.onclick = () => toggleWiki(false);
  wikiSearchEl.oninput = renderWiki;

  // ---- Interactive Tutorials (manual, Do Step, Prev+Undo, Auto-Play) ----
  function stopTutAuto() {
    if (tutAutoTimer) {
      clearInterval(tutAutoTimer);
      tutAutoTimer = 0;
    }
  }

  function runTutorialStep(stepIndex) {
    const tut = POLYP_V2_TUTORIALS.find((t) => t.id === tutId);
    if (!tut || !tut.steps[stepIndex]) return;
    cancelMutationPreview(false);
    pushUndo();
    const res = tut.steps[stepIndex].apply(model) || {};
    if (res.model) model = res.model;
    if (Number.isInteger(res.activePartId)) activePartId = res.activePartId;
    if (Number.isFinite(res.turretAngle)) turretAngle = res.turretAngle;
    const verts = getPartVertexIndices(model, activePartId);
    if (verts.length > 0) brushCenter = computeCentroid(model, verts);
    selectedVerts.clear();
    syncGeometry();
    if (res.openMotion) openDrawer('motion');
    setStatus(`Step ${stepIndex + 1}: ${tut.steps[stepIndex].title}`);
  }

  function renderTutorial() {
    const tut = POLYP_V2_TUTORIALS.find((t) => t.id === tutId) || POLYP_V2_TUTORIALS[0];
    tutPickerEl.innerHTML = '';
    const tabs = document.createElement('div');
    tabs.className = 'grid-2';
    for (const item of POLYP_V2_TUTORIALS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = item.title.split(': ')[1] || item.title;
      b.classList.toggle('primary', item.id === tut.id);
      b.onclick = () => {
        stopTutAuto();
        tutId = item.id;
        tutStep = 0;
        renderTutorial();
      };
      tabs.appendChild(b);
    }
    tutPickerEl.appendChild(tabs);

    const step = tut.steps[Math.min(tutStep, tut.steps.length - 1)];
    tutBodyEl.innerHTML = '';

    const meta = document.createElement('div');
    meta.className = 'tut-step-meta';
    meta.innerHTML = `<span>${tut.title}</span><span>${tutStep + 1} / ${tut.steps.length}</span>`;

    const title = document.createElement('h3');
    title.className = 'tut-title';
    title.textContent = step.title;

    const where = document.createElement('div');
    where.className = 'tut-where';
    where.textContent = step.where;

    const text = document.createElement('p');
    text.className = 'tut-text';
    text.textContent = step.text;

    const actionRow = document.createElement('div');
    actionRow.className = 'tut-nav';
    const btnDo = document.createElement('button');
    btnDo.type = 'button';
    btnDo.className = 'primary';
    btnDo.textContent = tutStep < tut.steps.length - 1 ? 'Do Step →' : 'Do Final Step';
    btnDo.onclick = () => {
      stopTutAuto();
      runTutorialStep(tutStep);
      if (tutStep < tut.steps.length - 1) tutStep++;
      renderTutorial();
    };
    const btnAuto = document.createElement('button');
    btnAuto.type = 'button';
    btnAuto.textContent = tutAutoTimer ? 'Stop Auto' : 'Auto-Play All';
    btnAuto.onclick = () => {
      if (tutAutoTimer) {
        stopTutAuto();
        renderTutorial();
        return;
      }
      tutStep = 0;
      const tick = () => {
        runTutorialStep(tutStep);
        if (tutStep >= tut.steps.length - 1) {
          stopTutAuto();
          renderTutorial();
          return;
        }
        tutStep++;
        renderTutorial();
      };
      tick();
      tutAutoTimer = setInterval(tick, 680);
      renderTutorial();
    };
    actionRow.append(btnDo, btnAuto);

    const navRow = document.createElement('div');
    navRow.className = 'tut-nav';
    const btnPrev = document.createElement('button');
    btnPrev.type = 'button';
    btnPrev.textContent = '← Prev (Undo)';
    btnPrev.disabled = tutStep === 0;
    btnPrev.onclick = () => {
      stopTutAuto();
      if (tutStep > 0) {
        tutStep--;
        if (undoStack.length > 0) undo();
        renderTutorial();
      }
    };
    const btnNext = document.createElement('button');
    btnNext.type = 'button';
    btnNext.textContent = 'Skip / Next →';
    btnNext.disabled = tutStep >= tut.steps.length - 1;
    btnNext.onclick = () => {
      stopTutAuto();
      if (tutStep < tut.steps.length - 1) {
        tutStep++;
        renderTutorial();
      }
    };
    navRow.append(btnPrev, btnNext);

    tutBodyEl.append(meta, title, where, text, actionRow, navRow);
  }

  function toggleTutorial(forceOpen = null) {
    const show = forceOpen === null ? tutEl.classList.contains('hidden') : Boolean(forceOpen);
    if (show) toggleWiki(false);
    else stopTutAuto();
    tutEl.classList.toggle('hidden', !show);
    if (show) renderTutorial();
  }
  btnTutClose.onclick = () => toggleTutorial(false);

  function runMenuItem(item) {
    closeRadial();
    if (item.id === 'reset_cam' || item.id === 'focus_origin') {
      focusCamera('origin');
    } else if (item.id === 'focus_part') {
      focusCamera('part');
    } else if (item.id === 'focus_pivot') {
      focusCamera('pivot');
    } else if (item.id === 'wiki') {
      toggleWiki(true);
    } else if (item.id === 'tutorials') {
      toggleTutorial(true);
    } else {
      openDrawer(item.id);
    }
  }

  function openRadial(x, y) {
    radialEl.classList.remove('is-dropdown');
    radialEl.innerHTML = '';
    radialEl.style.left = `${Math.max(120, Math.min(window.innerWidth - 120, x))}px`;
    radialEl.style.top = `${Math.max(120, Math.min(window.innerHeight - 120, y))}px`;
    radialEl.style.right = 'auto';
    const r = 88;
    RADIAL_ITEMS.forEach((item, i) => {
      const a = (i / RADIAL_ITEMS.length) * Math.PI * 2 - Math.PI / 2;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'radial-item';
      b.textContent = item.label;
      b.style.left = `${Math.cos(a) * r}px`;
      b.style.top = `${Math.sin(a) * r}px`;
      b.onclick = () => runMenuItem(item);
      radialEl.appendChild(b);
    });
    const centerBtn = document.createElement('button');
    centerBtn.type = 'button';
    centerBtn.className = 'radial-center';
    centerBtn.textContent = '×';
    centerBtn.onclick = closeRadial;
    radialEl.appendChild(centerBtn);
    radialEl.classList.remove('hidden');
  }

  function openDropdown(activeGroupId = null) {
    menuGroupKey = activeGroupId;
    radialEl.classList.add('is-dropdown');
    radialEl.innerHTML = '';
    radialEl.style.left = 'auto';
    radialEl.style.right = '12px';
    radialEl.style.top = '58px';
    for (const grp of MENU_GROUPS) {
      const col = document.createElement('div');
      col.className = `menu-col${activeGroupId === grp.id ? ' is-active' : ''}`;
      const head = document.createElement('div');
      head.className = 'menu-col-head';
      head.innerHTML = `<span>${grp.title}</span><kbd>${grp.keyLabel}</kbd>`;
      col.appendChild(head);
      for (const item of grp.items) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'dropdown-item';
        b.innerHTML = `<span>${item.label}</span><kbd>${item.keyLabel}</kbd>`;
        b.onclick = () => runMenuItem(item);
        col.appendChild(b);
      }
      radialEl.appendChild(col);
    }
    radialEl.classList.remove('hidden');
  }

  btnRadial.onclick = (e) => {
    e.stopPropagation();
    if (!radialEl.classList.contains('hidden')) closeRadial();
    else openDropdown();
  };

  // ---- Non-destructive Mutation Preview helpers ----
  function beginMutationPreview() {
    if (!mutationBase) mutationBase = makeSnapshot();
  }

  function applyMutationPreview(fn) {
    if (!mutationBase) mutationBase = makeSnapshot();
    model = cloneModel(mutationBase.model);
    fn(model, activePartId);
    syncGeometry();
  }

  function commitMutationPreview(label) {
    if (!mutationBase) return;
    undoStack.push(mutationBase);
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    redoStack = [];
    mutationBase = null;
    syncHistoryButtons();
    syncGeometry();
    setStatus(`Applied ${label}.`);
  }

  function cancelMutationPreview(restore = true) {
    if (!mutationBase) return;
    if (restore) {
      restoreSnapshot(mutationBase);
      syncGeometry();
    }
    mutationBase = null;
  }

  function addSliderRow(parent, label, min, max, step, value, onInput) {
    const row = document.createElement('label');
    row.className = 'slider-row';
    const nameEl = document.createElement('span');
    nameEl.textContent = label;
    const inp = document.createElement('input');
    inp.type = 'range';
    inp.min = String(min); inp.max = String(max); inp.step = String(step); inp.value = String(value);
    const valEl = document.createElement('span');
    valEl.textContent = Number(value).toFixed(step >= 1 ? 0 : 2);
    inp.oninput = () => {
      const v = Number(inp.value);
      valEl.textContent = v.toFixed(step >= 1 ? 0 : 2);
      onInput(v);
    };
    row.append(nameEl, inp, valEl);
    parent.appendChild(row);
    return inp;
  }

  function closeDrawer() {
    cancelMutationPreview(true);
    activeDrawer = null;
    drawer.classList.add('hidden');
  }
  btnDrawerClose.onclick = closeDrawer;

  function openDrawer(id) {
    cancelMutationPreview(true);
    activeDrawer = id;
    drawer.classList.remove('hidden');
    drawerBody.innerHTML = '';
    transformInputs = null;

    if (id === 'primitives') {
      drawerTitle.textContent = 'Add Primitive';
      const grid = document.createElement('div');
      grid.className = 'grid-2';
      for (const spec of PRIMITIVE_SPECS) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = spec.label;
        b.onclick = () => {
          pushUndo();
          const newPart = addPart(model, spec.id, [0, 0.4, 0], -1);
          const targetPid = newPart ? newPart.id : activePartId;
          appendPrimitive(model, spec.create(), activeColorIdx, targetPid);
          const verts = getPartVertexIndices(model, targetPid);
          if (newPart && verts.length > 0) newPart.pivot = computeCentroid(model, verts);
          activePartId = targetPid;
          if (verts.length > 0) brushCenter = computeCentroid(model, verts);
          selectedVerts.clear();
          syncGeometry();
          setStatus(`Added ${spec.label}.`);
        };
        grid.appendChild(b);
      }
      drawerBody.appendChild(grid);
      const hint = document.createElement('p');
      hint.className = 'muted';
      hint.style.margin = '0';
      hint.textContent = 'Each primitive starts as its own part with centered pivot. Puddle is a starter for Monolith scouts.';
      drawerBody.appendChild(hint);
      return;
    }

    if (id === 'mutate') {
      drawerTitle.textContent = 'Mutate Part';
      const tabs = document.createElement('div');
      tabs.className = 'grid-3';
      const ops = [
        ['subdivide', 'Subdiv'],
        ['disturb', 'Disturb'],
        ['twist', 'Spiral'],
        ['round', 'Round'],
        ['decimate', 'Decimate'],
      ];
      for (const [opId, label] of ops) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.classList.toggle('primary', mutationOp === opId);
        b.onclick = () => {
          cancelMutationPreview(true);
          mutationOp = opId;
          openDrawer('mutate');
        };
        tabs.appendChild(b);
      }
      drawerBody.appendChild(tabs);

      const controls = document.createElement('div');
      controls.style.display = 'flex';
      controls.style.flexDirection = 'column';
      controls.style.gap = '8px';
      drawerBody.appendChild(controls);

      const btnRow = document.createElement('div');
      btnRow.className = 'grid-2';
      const btnApply = document.createElement('button');
      btnApply.type = 'button';
      btnApply.className = 'primary';
      btnApply.textContent = 'Apply';
      btnApply.onclick = () => {
        commitMutationPreview(mutationOp);
        openDrawer('mutate');
      };
      const btnCancel = document.createElement('button');
      btnCancel.type = 'button';
      btnCancel.textContent = 'Cancel';
      btnCancel.onclick = () => {
        cancelMutationPreview(true);
        setStatus('Preview cancelled.');
      };
      btnRow.append(btnApply, btnCancel);
      drawerBody.appendChild(btnRow);

      beginMutationPreview();
      if (mutationOp === 'subdivide') {
        const p = { smooth: 0.25 };
        const run = () => applyMutationPreview((m, pid) => subdividePart(m, pid, p));
        addSliderRow(controls, 'Smooth', 0, 0.8, 0.05, p.smooth, (v) => { p.smooth = v; run(); });
        run();
      } else if (mutationOp === 'disturb') {
        const p = { fn: 'noise', amp: 0.14, freq: 4.0, seed: 1 };
        const run = () => applyMutationPreview((m, pid) => disturbPart(m, pid, p));
        const fnRow = document.createElement('div');
        fnRow.className = 'field-row';
        const fnSel = document.createElement('select');
        for (const fn of ['noise', 'spikes', 'ripple', 'bulge']) {
          const o = document.createElement('option');
          o.value = fn; o.textContent = fn;
          fnSel.appendChild(o);
        }
        fnSel.value = p.fn;
        fnSel.onchange = () => { p.fn = fnSel.value; run(); };
        fnRow.append(Object.assign(document.createElement('span'), { textContent: 'Function' }), fnSel);
        controls.appendChild(fnRow);
        addSliderRow(controls, 'Amp', -0.45, 0.65, 0.01, p.amp, (v) => { p.amp = v; run(); });
        addSliderRow(controls, 'Freq', 0.5, 14, 0.25, p.freq, (v) => { p.freq = v; run(); });
        addSliderRow(controls, 'Seed', 1, 20, 1, p.seed, (v) => { p.seed = v; run(); });
        run();
      } else if (mutationOp === 'twist') {
        const p = { twistDeg: 180, amp: 0.2, freq: 2.0, taper: -0.25, axis: 'y' };
        const run = () => applyMutationPreview((m, pid) => twistSpiralPart(m, pid, p));
        const axRow = document.createElement('div');
        axRow.className = 'field-row';
        const axSel = document.createElement('select');
        for (const ax of ['y', 'x', 'z']) {
          const o = document.createElement('option');
          o.value = ax; o.textContent = ax.toUpperCase();
          axSel.appendChild(o);
        }
        axSel.onchange = () => { p.axis = axSel.value; run(); };
        axRow.append(Object.assign(document.createElement('span'), { textContent: 'Axis' }), axSel);
        controls.appendChild(axRow);
        addSliderRow(controls, 'Twist°', -540, 540, 10, p.twistDeg, (v) => { p.twistDeg = v; run(); });
        addSliderRow(controls, 'Wave Amp', -0.4, 0.6, 0.02, p.amp, (v) => { p.amp = v; run(); });
        addSliderRow(controls, 'Wave Freq', 0.5, 8, 0.25, p.freq, (v) => { p.freq = v; run(); });
        addSliderRow(controls, 'Taper', -0.8, 0.8, 0.05, p.taper, (v) => { p.taper = v; run(); });
        run();
      } else if (mutationOp === 'round') {
        const p = { amount: 0.7, mode: 'sphere' };
        const run = () => applyMutationPreview((m, pid) => roundPart(m, pid, p));
        const mRow = document.createElement('div');
        mRow.className = 'field-row';
        const mSel = document.createElement('select');
        for (const md of ['sphere', 'cylinder']) {
          const o = document.createElement('option');
          o.value = md; o.textContent = md;
          mSel.appendChild(o);
        }
        mSel.onchange = () => { p.mode = mSel.value; run(); };
        mRow.append(Object.assign(document.createElement('span'), { textContent: 'Target' }), mSel);
        controls.appendChild(mRow);
        addSliderRow(controls, 'Amount', 0, 1, 0.02, p.amount, (v) => { p.amount = v; run(); });
        run();
      } else if (mutationOp === 'decimate') {
        const p = { cellSize: 0.18 };
        const info = document.createElement('div');
        info.className = 'mono muted';
        const run = () => {
          let stats = null;
          applyMutationPreview((m, pid) => { stats = decimatePart(m, pid, p.cellSize); });
          if (stats) info.textContent = `${stats.beforeTris} -> ${stats.afterTris} tris`;
        };
        addSliderRow(controls, 'Cell Size', 0.05, 0.55, 0.01, p.cellSize, (v) => { p.cellSize = v; run(); });
        controls.appendChild(info);
        run();
      }
      return;
    }

    if (id === 'parts') {
      drawerTitle.textContent = 'Parts';
      const part = getActivePart();
      const selRow = document.createElement('div');
      selRow.className = 'field-row';
      const sel = document.createElement('select');
      for (const p of model.parts) {
        const o = document.createElement('option');
        o.value = String(p.id); o.textContent = `${p.name} (#${p.id})`;
        sel.appendChild(o);
      }
      sel.value = String(activePartId);
      sel.onchange = () => {
        activePartId = Number(sel.value);
        const verts = getPartVertexIndices(model, activePartId);
        if (verts.length > 0) brushCenter = computeCentroid(model, verts);
        syncGeometry();
        openDrawer('parts');
      };
      selRow.append(Object.assign(document.createElement('span'), { textContent: 'Active' }), sel);
      drawerBody.appendChild(selRow);

      if (part) {
        const nameRow = document.createElement('div');
        nameRow.className = 'field-row';
        const inp = document.createElement('input');
        inp.type = 'text'; inp.value = part.name;
        inp.onchange = () => { part.name = inp.value.trim() || part.name; openDrawer('parts'); };
        nameRow.append(Object.assign(document.createElement('span'), { textContent: 'Name' }), inp);
        drawerBody.appendChild(nameRow);
      }

      const ops = document.createElement('div');
      ops.className = 'grid-2';
      const addBtn = (label, fn, cls = '') => {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = label;
        if (cls) b.className = cls;
        b.onclick = fn;
        ops.appendChild(b);
      };
      addBtn('Duplicate', () => {
        if (model.parts.length >= MAX_PARTS) return;
        pushUndo();
        const c = duplicatePart(model, activePartId, [0.4, 0, 0]);
        if (c) activePartId = c.id;
        syncGeometry(); openDrawer('parts');
      });
      addBtn('Mirror X', () => {
        if (model.parts.length >= MAX_PARTS) return;
        pushUndo();
        const c = mirrorDuplicatePart(model, activePartId);
        if (c) activePartId = c.id;
        syncGeometry(); openDrawer('parts');
      });
      addBtn('Ground Y=0', () => { pushUndo(); groundPart(model, activePartId); syncGeometry(); });
      addBtn('Center X', () => { pushUndo(); centerPartAxis(model, activePartId, 'x'); syncGeometry(); });
      addBtn('Delete Part', () => {
        pushUndo();
        deletePart(model, activePartId);
        activePartId = model.parts[0].id;
        syncGeometry(); openDrawer('parts');
      }, 'danger');
      drawerBody.appendChild(ops);
      return;
    }

    if (id === 'paint') {
      drawerTitle.textContent = 'Paint';
      const grid = document.createElement('div');
      grid.className = 'swatch-grid';
      swatchEls = [];
      model.palette.forEach((rgba, i) => {
        const s = document.createElement('button');
        s.type = 'button';
        s.className = `swatch${i === activeColorIdx ? ' active' : ''}`;
        s.style.background = `rgba(${Math.round(rgba[0]*255)},${Math.round(rgba[1]*255)},${Math.round(rgba[2]*255)},${rgba[3] ?? 1})`;
        s.onclick = () => {
          activeColorIdx = i;
          if (colorPicker) colorPicker.setRgb(model.palette[i]);
          openDrawer('paint');
        };
        swatchEls.push(s);
        grid.appendChild(s);
      });
      drawerBody.appendChild(grid);

      const pickerHost = document.createElement('div');
      drawerBody.appendChild(pickerHost);
      colorPicker = createInlineColorPicker({
        container: pickerHost,
        onStart: () => pushUndo(),
        onChange: (rgb) => {
          const a = model.palette[activeColorIdx]?.[3] ?? 1;
          model.palette[activeColorIdx] = [rgb[0], rgb[1], rgb[2], a];
          if (swatchEls[activeColorIdx]) {
            swatchEls[activeColorIdx].style.background = `rgba(${Math.round(rgb[0]*255)},${Math.round(rgb[1]*255)},${Math.round(rgb[2]*255)},${a})`;
          }
          syncGeometry();
        },
      });
      colorPicker.setRgb(model.palette[activeColorIdx] || [0.3, 0.8, 0.4]);

      const hint = document.createElement('p');
      hint.className = 'muted';
      hint.style.margin = '0';
      hint.textContent = contextMode === 'face'
        ? 'Shift+Click faces to multi-select, then click Paint Selected.'
        : 'Click any triangle on the model to paint that face directly.';
      drawerBody.appendChild(hint);

      const emLabel = document.createElement('label');
      emLabel.className = 'check-row';
      const emChk = document.createElement('input');
      emChk.type = 'checkbox';
      emChk.checked = paintEmissive;
      emChk.onchange = () => { paintEmissive = emChk.checked; };
      emLabel.append(emChk, document.createTextNode(' Paint as emissive (unlit glow)'));
      drawerBody.appendChild(emLabel);

      const act = document.createElement('div');
      act.className = 'grid-2';
      const btnPaintPart = document.createElement('button');
      btnPaintPart.type = 'button';
      btnPaintPart.className = 'primary';
      btnPaintPart.textContent = 'Paint Part';
      btnPaintPart.onclick = () => {
        pushUndo();
        for (const t of model.triangles) {
          if (t[4] === activePartId) {
            t[3] = activeColorIdx;
            t[5] = paintEmissive ? 1 : 0;
          }
        }
        syncGeometry();
      };
      const btnAddSwatch = document.createElement('button');
      btnAddSwatch.type = 'button';
      btnAddSwatch.textContent = '+ Swatch';
      btnAddSwatch.onclick = () => {
        if (model.palette.length >= 16) return;
        const c = model.palette[activeColorIdx] || [0.5, 0.7, 0.9, 1];
        model.palette.push([c[0], c[1], c[2], 1]);
        activeColorIdx = model.palette.length - 1;
        openDrawer('paint');
      };
      act.append(btnPaintPart, btnAddSwatch);
      drawerBody.appendChild(act);

      if (selectedFaces.size > 0) {
        const btnPaintFaces = document.createElement('button');
        btnPaintFaces.type = 'button';
        btnPaintFaces.className = 'primary';
        btnPaintFaces.textContent = `Paint Selected Faces (${selectedFaces.size})`;
        btnPaintFaces.onclick = () => {
          pushUndo();
          const targets = new Set(selectedFaces);
          if (xMirror) {
            for (const ti of selectedFaces) {
              const mt = findMirrorTriangle(model, ti);
              if (mt >= 0) targets.add(mt);
            }
          }
          for (const ti of targets) {
            const t = model.triangles[ti];
            if (!t) continue;
            t[3] = activeColorIdx;
            t[5] = paintEmissive ? 1 : 0;
          }
          syncGeometry();
          setStatus(`Painted ${targets.size} face${targets.size === 1 ? '' : 's'}${xMirror ? ' (w/ mirror)' : ''}.`);
        };
        drawerBody.appendChild(btnPaintFaces);
      }
      return;
    }

    if (id === 'transform') {
      drawerTitle.textContent = 'Transform';
      const part = getActivePart();
      const bounds = getPartBounds(model, activePartId);
      const header = document.createElement('div');
      header.className = 'sub-label';
      header.textContent = `Part: ${part ? part.name : 'none'}`;
      drawerBody.appendChild(header);

      const makeVecRow = (label, vals, step, minVal, onCommit) => {
        const lbl = document.createElement('div');
        lbl.className = 'sub-label';
        lbl.textContent = label;
        const row = document.createElement('div');
        row.className = 'grid-3';
        const names = label === 'Size (W / H / D)' ? ['W', 'H', 'D'] : ['X', 'Y', 'Z'];
        const inputs = [0, 1, 2].map((i) => {
          const wrap = document.createElement('label');
          wrap.className = 'vec-field';
          const inp = document.createElement('input');
          inp.type = 'number';
          inp.step = String(step);
          if (minVal !== null) inp.min = String(minVal);
          inp.value = String(Math.round((vals[i] ?? 0) * 1000) / 1000);
          inp.onchange = () => {
            const num = Number(inp.value);
            if (!Number.isFinite(num)) return;
            onCommit(i, num);
          };
          wrap.append(Object.assign(document.createElement('span'), { textContent: names[i] }), inp);
          row.appendChild(wrap);
          return inp;
        });
        drawerBody.append(lbl, row);
        return inputs;
      };

      const posInputs = makeVecRow(
        'Position (Bounds Center)',
        bounds ? bounds.center : [0, 0, 0],
        0.05,
        null,
        (i, val) => {
          const b = getPartBounds(model, activePartId);
          if (!b) return;
          const delta = [0, 0, 0];
          delta[i] = val - b.center[i];
          if (Math.abs(delta[i]) < 1e-6) return;
          pushUndo();
          movePart(model, activePartId, delta, 'part');
          syncGeometry();
        }
      );

      const sizeInputs = makeVecRow(
        'Size (W / H / D)',
        bounds ? bounds.size : [0, 0, 0],
        0.05,
        0.01,
        (i, val) => {
          if (val <= 0) return;
          pushUndo();
          setPartSize(model, activePartId, ['x', 'y', 'z'][i], val);
          syncGeometry();
        }
      );

      const pivotInputs = makeVecRow(
        'Pivot',
        part ? part.pivot : [0, 0, 0],
        0.05,
        null,
        (i, val) => {
          const p = getActivePart();
          if (!p) return;
          pushUndo();
          p.pivot[i] = val;
          syncGeometry();
        }
      );

      transformInputs = { pos: posInputs, size: sizeInputs, pivot: pivotInputs };

      const alignLbl = document.createElement('div');
      alignLbl.className = 'sub-label';
      alignLbl.textContent = 'Quick Align';
      const alignRow = document.createElement('div');
      alignRow.className = 'grid-3';
      const addAlign = (text, fn) => {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = text;
        b.onclick = fn;
        alignRow.appendChild(b);
      };
      addAlign('Ground Y=0', () => { pushUndo(); groundPart(model, activePartId); syncGeometry(); });
      addAlign('Center X', () => { pushUndo(); centerPartAxis(model, activePartId, 'x'); syncGeometry(); });
      addAlign('Center Z', () => { pushUndo(); centerPartAxis(model, activePartId, 'z'); syncGeometry(); });
      drawerBody.append(alignLbl, alignRow);

      const otherParts = model.parts.filter((p) => p.id !== activePartId);
      const stackLbl = document.createElement('div');
      stackLbl.className = 'sub-label';
      stackLbl.textContent = 'Place Relative (Flush)';
      drawerBody.appendChild(stackLbl);

      if (otherParts.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'muted';
        empty.style.margin = '0';
        empty.textContent = 'Add another part to stack or align relative to it.';
        drawerBody.appendChild(empty);
      } else {
        if (!otherParts.some((p) => p.id === transformRefPartId)) {
          transformRefPartId = otherParts[0].id;
        }
        const refRow = document.createElement('div');
        refRow.className = 'field-row';
        const refSel = document.createElement('select');
        for (const op of otherParts) {
          const o = document.createElement('option');
          o.value = String(op.id);
          o.textContent = op.name;
          refSel.appendChild(o);
        }
        refSel.value = String(transformRefPartId);
        refSel.onchange = () => { transformRefPartId = Number(refSel.value); };
        refRow.append(Object.assign(document.createElement('span'), { textContent: 'Target' }), refSel);
        drawerBody.appendChild(refRow);

        const optRow = document.createElement('div');
        optRow.className = 'grid-2';
        const anchWrap = document.createElement('label');
        anchWrap.className = 'vec-field';
        const anchSel = document.createElement('select');
        for (const [val, label] of [['center', 'Center'], ['pivot', 'Pivot']]) {
          const o = document.createElement('option');
          o.value = val; o.textContent = label;
          anchSel.appendChild(o);
        }
        anchSel.value = transformAnchor;
        anchSel.onchange = () => { transformAnchor = anchSel.value; };
        anchWrap.append(Object.assign(document.createElement('span'), { textContent: 'Anchor' }), anchSel);

        const gapWrap = document.createElement('label');
        gapWrap.className = 'vec-field';
        const gapInp = document.createElement('input');
        gapInp.type = 'number';
        gapInp.step = '0.01';
        gapInp.value = String(transformGap);
        gapInp.onchange = () => {
          const n = Number(gapInp.value);
          if (Number.isFinite(n)) transformGap = n;
        };
        gapWrap.append(Object.assign(document.createElement('span'), { textContent: 'Gap / Inset' }), gapInp);
        optRow.append(anchWrap, gapWrap);
        drawerBody.appendChild(optRow);

        const dirRow = document.createElement('div');
        dirRow.className = 'grid-3';
        for (const [dir, label] of [
          ['+y', '+Y Top'], ['+x', '+X Right'], ['+z', '+Z Front'],
          ['-y', '-Y Bot'], ['-x', '-X Left'], ['-z', '-Z Back'],
        ]) {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = label;
          b.onclick = () => {
            pushUndo();
            stackPartRelative(activePartId, transformRefPartId, dir, transformAnchor, transformGap);
            syncGeometry();
            const dst = model.parts.find((p) => p.id === transformRefPartId);
            setStatus(`Placed "${part?.name}" ${label} of "${dst?.name}" (gap ${transformGap}).`);
          };
          dirRow.appendChild(b);
        }
        drawerBody.appendChild(dirRow);
      }
      return;
    }

    if (id === 'motion') {
      drawerTitle.textContent = 'Motion & Signals';
      const part = getActivePart();

      const partRow = document.createElement('div');
      partRow.className = 'field-row';
      const partSel = document.createElement('select');
      for (const p of model.parts) {
        const o = document.createElement('option');
        o.value = String(p.id); o.textContent = `${p.name} (#${p.id})`;
        partSel.appendChild(o);
      }
      partSel.value = String(activePartId);
      partSel.onchange = () => {
        activePartId = Number(partSel.value);
        syncGeometry();
        openDrawer('motion');
      };
      partRow.append(Object.assign(document.createElement('span'), { textContent: 'Part' }), partSel);
      drawerBody.appendChild(partRow);

      const modes = document.createElement('div');
      modes.className = 'seg';
      for (const m of ['idle', 'crawl', 'attack', 'stagger', 'death']) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = m[0].toUpperCase() + m.slice(1);
        b.classList.toggle('active', motionPreview === m);
        b.onclick = () => { motionPreview = m; openDrawer('motion'); };
        modes.appendChild(b);
      }
      drawerBody.appendChild(modes);

      if (part) {
        const tRow = document.createElement('div');
        tRow.className = 'field-row';
        const sel = document.createElement('select');
        for (const mt of PART_MOTION_TYPES) {
          const o = document.createElement('option');
          o.value = mt; o.textContent = mt;
          sel.appendChild(o);
        }
        sel.value = part.motion.type;
        sel.onchange = () => { part.motion.type = sel.value; syncGeometry(); };
        tRow.append(Object.assign(document.createElement('span'), { textContent: `${part.name} op` }), sel);
        drawerBody.appendChild(tRow);
        addSliderRow(drawerBody, 'Part Amp', 0, 1.2, 0.02, part.motion.amp, (v) => { part.motion.amp = v; syncGeometry(); });
        addSliderRow(drawerBody, 'Part Freq', 0, 16, 0.25, part.motion.freq, (v) => { part.motion.freq = v; syncGeometry(); });
      }
      const lbl = document.createElement('div');
      lbl.className = 'sub-label';
      lbl.textContent = 'Model signals';
      drawerBody.appendChild(lbl);
      addSliderRow(drawerBody, 'Idle Sway', 0, 0.25, 0.005, model.motion.idleSway ?? 0, (v) => { model.motion.idleSway = v; });
      addSliderRow(drawerBody, 'Idle Freq', 0.5, 14, 0.1, model.motion.idleFreq ?? 2.4, (v) => { model.motion.idleFreq = v; });
      addSliderRow(drawerBody, 'Lunge', 0, 1, 0.02, model.motion.lunge ?? 0, (v) => { model.motion.lunge = v; });
      addSliderRow(drawerBody, 'Stagger', 0, 1, 0.02, model.motion.stagger ?? 0, (v) => { model.motion.stagger = v; });
      addSliderRow(drawerBody, 'Death Flatten', 0, 0.9, 0.02, model.motion.flatten ?? 0, (v) => {
        model.motion.flatten = v;
        if (motionPreview !== 'death') {
          motionPreview = 'death';
          modes.querySelectorAll('button').forEach((btn) => {
            btn.classList.toggle('active', btn.textContent.toLowerCase() === 'death');
          });
        }
      });
      addSliderRow(drawerBody, 'Turret Aim', -3.14, 3.14, 0.05, turretAngle, (v) => { turretAngle = v; });
      return;
    }

    if (id === 'display') {
      drawerTitle.textContent = 'Display & Camera';
      const lLbl = document.createElement('div');
      lLbl.className = 'sub-label';
      lLbl.textContent = 'Lighting';
      drawerBody.appendChild(lLbl);

      const lights = document.createElement('div');
      lights.className = 'seg';
      for (const [m, name] of [[0, 'Unlit'], [1, 'Game'], [2, 'Bounce']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = name;
        b.classList.toggle('active', displayOpts.lightMode === m);
        b.onclick = () => { displayOpts.lightMode = m; openDrawer('display'); };
        lights.appendChild(b);
      }
      drawerBody.appendChild(lights);

      const tLbl = document.createElement('div');
      tLbl.className = 'sub-label';
      tLbl.textContent = 'Overlays';
      drawerBody.appendChild(tLbl);

      const addToggle = (label, key) => {
        const row = document.createElement('label');
        row.className = 'check-row';
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = displayOpts[key];
        chk.onchange = () => { displayOpts[key] = chk.checked; syncGeometry(); };
        row.append(chk, document.createTextNode(` ${label}`));
        drawerBody.appendChild(row);
      };
      addToggle('Grid', 'showGrid');
      addToggle('Wireframe', 'showWire');
      addToggle('Gizmo', 'showGizmo');
      addToggle('+Z Nose Arrow', 'showArrow');

      const cLbl = document.createElement('div');
      cLbl.className = 'sub-label';
      cLbl.textContent = 'Focus Camera';
      drawerBody.appendChild(cLbl);

      const camRow = document.createElement('div');
      camRow.className = 'grid-3';
      for (const [m, label] of [['origin', 'Origin'], ['part', 'Part'], ['pivot', 'Pivot']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.onclick = () => focusCamera(m);
        camRow.appendChild(b);
      }
      drawerBody.appendChild(camRow);

      const btnClean = document.createElement('button');
      btnClean.type = 'button';
      btnClean.textContent = 'Clean Preview (Shift+H)';
      btnClean.onclick = () => setCleanShot(true);
      drawerBody.appendChild(btnClean);
      return;
    }

    if (id === 'library') {
      drawerTitle.textContent = 'Library (polyp_db)';
      const row = document.createElement('div');
      row.className = 'grid-3';
      const btnLibNew = document.createElement('button');
      btnLibNew.type = 'button';
      btnLibNew.textContent = 'New';
      btnLibNew.onclick = createNewModel;
      const btnSave = document.createElement('button');
      btnSave.type = 'button';
      btnSave.className = 'primary';
      btnSave.textContent = 'Save';
      btnSave.onclick = () => saveToLibrary(false);
      const btnSaveCopy = document.createElement('button');
      btnSaveCopy.type = 'button';
      btnSaveCopy.textContent = 'Save Copy';
      btnSaveCopy.onclick = () => saveToLibrary(true);
      row.append(btnLibNew, btnSave, btnSaveCopy);
      drawerBody.appendChild(row);

      const listEl = document.createElement('div');
      listEl.className = 'lib-list';
      drawerBody.appendChild(listEl);

      const draw = () => renderLibraryList(listEl, library.entries, library.activeId, true, {
        onLoad: async (entryId) => {
          const loaded = await library.load(entryId);
          if (!loaded) return;
          setActiveLibId(loaded.id);
          cancelMutationPreview(false);
          pushUndo();
          model = loaded.model;
          activePartId = model.parts[0].id;
          selectedVerts.clear();
          selectedFaces.clear();
          hoveredFace = -1;
          const verts = getPartVertexIndices(model, activePartId);
          if (verts.length > 0) brushCenter = computeCentroid(model, verts);
          syncGeometry();
          draw();
          setStatus(`Loaded "${model.name}".`);
        },
        onDuplicate: async (entryId) => {
          await library.duplicate(entryId);
          draw();
        },
        onDelete: async (entry) => {
          if (!confirm(`Delete "${entry.name}" from browser Library?`)) return;
          await library.remove(entry.id);
          if (!library.activeId) setActiveLibId(null);
          draw();
        },
      });
      library.refresh().then(draw);
    }
  }

  // ---- Camera + Unified Gizmo Pointer Handling ----
  let orbiting = false;
  let lastX = 0, lastY = 0;
  let dragGizmo = null;
  let vSnapHeld = false;
  let dragSnap = null;
  let rmbDown = null;
  let lmbOrbit = false;

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('pointerdown', (e) => {
    closeRadial();
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;

    if (e.button === 1) {
      e.preventDefault();
      orbiting = true; lastX = px; lastY = py;
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    if (e.button === 2) {
      rmbDown = { x: px, y: py, moved: false };
      lastX = px; lastY = py;
      return;
    }
    if (e.button === 0 && latestViewProj && latestInvViewProj) {
      // Q+click (or Q toggle) picks the active part directly under the cursor.
      if (pickPartMode) {
        const ray = unprojectRay(px, py, rect.width, rect.height, latestInvViewProj);
        const triIdx = pickTriangle(model, ray);
        pickPartMode = false;
        if (triIdx >= 0) {
          const pid = model.triangles[triIdx][4];
          activePartId = pid;
          const verts = getPartVertexIndices(model, pid);
          if (verts.length > 0) brushCenter = computeCentroid(model, verts);
          selectedVerts.clear();
          selectedFaces.clear();
          hoveredFace = -1;
          syncGeometry();
          if (activeDrawer === 'parts' || activeDrawer === 'motion' || activeDrawer === 'transform') openDrawer(activeDrawer);
          const part = getActivePart();
          setStatus(`Picked part "${part ? part.name : pid}".`);
        } else {
          setStatus('No part under cursor.');
        }
        return;
      }

      // Unity-style V vertex snap: while holding V in Part + Move, grab a corner of the active part to snap onto another part.
      if (vSnapHeld && contextMode === 'part' && toolMode === 'move') {
        const partSet = new Set(getPartVertexIndices(model, activePartId));
        const srcIdx = pickVertexFiltered(model, px, py, latestViewProj, rect.width, rect.height, 18, partSet, false);
        if (srcIdx >= 0) {
          cancelMutationPreview(false);
          pushUndo();
          dragSnap = {
            sourceIdx: srcIdx,
            targetIdx: -1,
            startModel: cloneModel(model),
            baseVertSet: partSet,
          };
          hoveredVert = srcIdx;
          canvas.setPointerCapture(e.pointerId);
          syncGeometry();
          setStatus(`Snapping from v${srcIdx} — drag onto another part's corner.`);
          return;
        }
      }

      const origin = getGizmoOrigin();
      const gSize = getGizmoSize(cam.dist);
      const gMode = toolMode === 'rotate' ? 'rotate' : 'move';
      const axis = toolMode === 'scale'
        ? pickScaleGizmoAxis(origin, gSize, px, py, latestViewProj, rect.width, rect.height, 14)
        : pickGizmoAxis(gMode, origin, gSize, px, py, latestViewProj, rect.width, rect.height, 14);
      if (axis) {
        cancelMutationPreview(false);
        pushUndo();
        const ray = unprojectRay(px, py, rect.width, rect.height, latestInvViewProj);
        const basis = getCameraBasis(cam);
        const startT = axis === 'all'
          ? px
          : gMode === 'rotate'
            ? projectRayToRingAngle(ray, origin, axis)
            : isPlaneKey(axis)
              ? projectRayToPlane(ray, origin, axis)
              : projectRayToAxis(ray, origin, axis, basis.zAxis);
        dragGizmo = {
          axis,
          origin: [...origin],
          startT: isPlaneKey(axis) ? (startT || [0, 0, 0]) : (startT ?? 0),
          baseVerts: model.vertices.map((v) => [...v]),
          basePivots: model.parts.map((p) => [...p.pivot]),
          weights: contextMode === 'brush' ? computeSoftWeights(model, brushCenter, brushRadius, activePartId) : null,
          faceVerts: contextMode === 'face' ? getFaceVertexIndices(model, selectedFaces) : null,
          prevAngle: (isPlaneKey(axis) || axis === 'all') ? 0 : (startT ?? 0),
        };
        canvas.setPointerCapture(e.pointerId);
        return;
      }

      // Click directly on a triangle while the Paint drawer is open (outside Face context) to paint that face.
      if (activeDrawer === 'paint' && contextMode !== 'face') {
        const ray = unprojectRay(px, py, rect.width, rect.height, latestInvViewProj);
        const triIdx = pickTriangle(model, ray);
        if (triIdx >= 0) {
          pushUndo();
          model.triangles[triIdx][3] = activeColorIdx;
          model.triangles[triIdx][5] = paintEmissive ? 1 : 0;
          if (xMirror) {
            const mt = findMirrorTriangle(model, triIdx);
            if (mt >= 0) {
              model.triangles[mt][3] = activeColorIdx;
              model.triangles[mt][5] = paintEmissive ? 1 : 0;
            }
          }
          syncGeometry();
          setStatus(`Painted face #${triIdx}${xMirror ? ' (+mirror)' : ''}.`);
          return;
        }
      }

      // Pick and multi-select triangles in Face context (Shift+Click toggles; X-Mirror is mirrored live).
      if (contextMode === 'face') {
        const ray = unprojectRay(px, py, rect.width, rect.height, latestInvViewProj);
        const triIdx = pickTriangle(model, ray);
        if (triIdx >= 0) {
          if (e.shiftKey) {
            if (selectedFaces.has(triIdx)) selectedFaces.delete(triIdx);
            else selectedFaces.add(triIdx);
          } else {
            selectedFaces = new Set([triIdx]);
          }
          syncGeometry();
          if (activeDrawer === 'paint') openDrawer('paint');
          setStatus(`Selected ${selectedFaces.size} face${selectedFaces.size === 1 ? '' : 's'} (Shift+Click to multi-select).`);
          return;
        }
      }

      // Only pick vertices when already in Vertex or Brush context so clicks never steal user mode.
      if (contextMode === 'brush' || contextMode === 'vertex') {
        const vi = pickVertexScreen(model, px, py, latestViewProj, rect.width, rect.height, 14);
        if (vi >= 0) {
          if (contextMode === 'brush') {
            brushCenter = [...model.vertices[vi]];
            syncGeometry();
            setStatus(`Brush anchored at v${vi}.`);
          } else {
            if (e.shiftKey) {
              if (selectedVerts.has(vi)) selectedVerts.delete(vi);
              else selectedVerts.add(vi);
            } else {
              selectedVerts = new Set([vi]);
            }
            syncGeometry();
          }
          return;
        }
      }

      // Left-dragging empty space orbits smoothly as a middle-mouse alternative.
      lmbOrbit = true;
      lastX = px; lastY = py;
      canvas.setPointerCapture(e.pointerId);
    }
  });

  window.addEventListener('pointermove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;

    if (orbiting || lmbOrbit) {
      cam.yaw -= (px - lastX) * 0.008;
      cam.pitch = Math.max(-0.2, Math.min(1.48, cam.pitch + (py - lastY) * 0.007));
      lastX = px; lastY = py;
      return;
    }
    if (rmbDown) {
      if (!rmbDown.moved && Math.hypot(px - rmbDown.x, py - rmbDown.y) > 5) rmbDown.moved = true;
      if (rmbDown.moved) {
        cam.yaw -= (px - lastX) * 0.008;
        cam.pitch = Math.max(-0.2, Math.min(1.48, cam.pitch + (py - lastY) * 0.007));
      }
      lastX = px; lastY = py;
      return;
    }

    if (dragSnap && latestViewProj) {
      const hitDst = pickVertexFiltered(
        dragSnap.startModel,
        px,
        py,
        latestViewProj,
        rect.width,
        rect.height,
        26,
        dragSnap.baseVertSet,
        true
      );
      for (let i = 0; i < model.vertices.length; i++) {
        model.vertices[i][0] = dragSnap.startModel.vertices[i][0];
        model.vertices[i][1] = dragSnap.startModel.vertices[i][1];
        model.vertices[i][2] = dragSnap.startModel.vertices[i][2];
      }
      for (let i = 0; i < model.parts.length; i++) {
        model.parts[i].pivot[0] = dragSnap.startModel.parts[i].pivot[0];
        model.parts[i].pivot[1] = dragSnap.startModel.parts[i].pivot[1];
        model.parts[i].pivot[2] = dragSnap.startModel.parts[i].pivot[2];
      }
      if (hitDst >= 0) {
        const srcPos = dragSnap.startModel.vertices[dragSnap.sourceIdx];
        const dstPos = dragSnap.startModel.vertices[hitDst];
        movePart(model, activePartId, [
          dstPos[0] - srcPos[0],
          dstPos[1] - srcPos[1],
          dstPos[2] - srcPos[2],
        ], 'part');
        dragSnap.targetIdx = hitDst;
        setStatus(`Snapped v${dragSnap.sourceIdx} → v${hitDst}.`);
      } else {
        dragSnap.targetIdx = -1;
        setStatus(`Snapping from v${dragSnap.sourceIdx} — hover another part's corner.`);
      }
      syncGeometry();
      return;
    }

    if (dragGizmo && latestInvViewProj) {
      const ray = unprojectRay(px, py, rect.width, rect.height, latestInvViewProj);
      const basis = getCameraBasis(cam);
      const ai = dragGizmo.axis === 'x' ? 0 : dragGizmo.axis === 'y' ? 1 : 2;

      if (toolMode === 'rotate') {
        const curA = projectRayToRingAngle(ray, dragGizmo.origin, dragGizmo.axis);
        if (curA !== null) {
          const dA = wrapAngleDelta(curA - dragGizmo.prevAngle);
          dragGizmo.prevAngle = curA;
          if (contextMode === 'model') rotateModelAxis(model, dragGizmo.axis, dA);
          else if (contextMode === 'face' && dragGizmo.faceVerts && dragGizmo.faceVerts.length > 0) {
            rotateVerticesAround(model, dragGizmo.faceVerts, dragGizmo.origin, dragGizmo.axis, dA);
          } else rotatePartAxis(model, activePartId, dragGizmo.axis, dA);
          syncGeometry();
        }
        return;
      }

      let delta = [0, 0, 0];
      let dist = 0;
      if (toolMode === 'scale' && dragGizmo.axis === 'all') {
        dist = (px - dragGizmo.startT) * 0.008;
      } else if (toolMode === 'move' && isPlaneKey(dragGizmo.axis)) {
        const curP = projectRayToPlane(ray, dragGizmo.origin, dragGizmo.axis);
        if (!curP) return;
        delta = [
          curP[0] - dragGizmo.startT[0],
          curP[1] - dragGizmo.startT[1],
          curP[2] - dragGizmo.startT[2],
        ];
      } else {
        const curT = projectRayToAxis(ray, dragGizmo.origin, dragGizmo.axis, basis.zAxis);
        if (curT === null) return;
        dist = curT - dragGizmo.startT;
        delta[ai] = dist;
      }

      // Restore base snapshot before applying incremental transform (zero drift).
      for (let i = 0; i < model.vertices.length; i++) {
        model.vertices[i][0] = dragGizmo.baseVerts[i][0];
        model.vertices[i][1] = dragGizmo.baseVerts[i][1];
        model.vertices[i][2] = dragGizmo.baseVerts[i][2];
      }
      for (let i = 0; i < model.parts.length; i++) {
        model.parts[i].pivot[0] = dragGizmo.basePivots[i][0];
        model.parts[i].pivot[1] = dragGizmo.basePivots[i][1];
        model.parts[i].pivot[2] = dragGizmo.basePivots[i][2];
      }

      if (toolMode === 'move') {
        if (contextMode === 'model') {
          for (const v of model.vertices) { v[0] += delta[0]; v[1] += delta[1]; v[2] += delta[2]; }
          for (const p of model.parts) { p.pivot[0] += delta[0]; p.pivot[1] += delta[1]; p.pivot[2] += delta[2]; }
        } else if (contextMode === 'part') {
          movePart(model, activePartId, delta, 'part');
        } else if (contextMode === 'vertex') {
          for (const vi of selectedVerts) {
            const v = model.vertices[vi];
            if (v) { v[0] += delta[0]; v[1] += delta[1]; v[2] += delta[2]; }
            if (xMirror) {
              const mi = findMirrorVertex(model, vi);
              if (mi >= 0 && !selectedVerts.has(mi)) {
                model.vertices[mi][0] -= delta[0];
                model.vertices[mi][1] += delta[1];
                model.vertices[mi][2] += delta[2];
              }
            }
          }
        } else if (contextMode === 'brush' && dragGizmo.weights) {
          applySoftMove(model, dragGizmo.baseVerts, dragGizmo.weights, delta);
          if (xMirror && Math.abs(dragGizmo.origin[0]) > 0.01) {
            const mOrigin = [-dragGizmo.origin[0], dragGizmo.origin[1], dragGizmo.origin[2]];
            const baseProxy = { vertices: dragGizmo.baseVerts, triangles: model.triangles };
            const mWeights = computeSoftWeights(baseProxy, mOrigin, brushRadius, activePartId);
            // Skip verts already moved directly so center-seam vertices don't double-apply.
            for (const k of dragGizmo.weights.keys()) mWeights.delete(k);
            applySoftMove(model, dragGizmo.baseVerts, mWeights, [-delta[0], delta[1], delta[2]]);
          }
          brushCenter = [dragGizmo.origin[0] + delta[0], dragGizmo.origin[1] + delta[1], dragGizmo.origin[2] + delta[2]];
        } else if (contextMode === 'face' && dragGizmo.faceVerts) {
          const movedSet = new Set(dragGizmo.faceVerts);
          for (const vi of dragGizmo.faceVerts) {
            const v = model.vertices[vi];
            if (v) { v[0] += delta[0]; v[1] += delta[1]; v[2] += delta[2]; }
          }
          if (xMirror) {
            for (const vi of dragGizmo.faceVerts) {
              const mi = findMirrorVertex(model, vi);
              if (mi >= 0 && !movedSet.has(mi)) {
                model.vertices[mi][0] -= delta[0];
                model.vertices[mi][1] += delta[1];
                model.vertices[mi][2] += delta[2];
                movedSet.add(mi);
              }
            }
          }
        }
      } else if (toolMode === 'scale') {
        const factor = Math.max(0.15, 1 + dist);
        const scaleAxis = dragGizmo.axis === 'all' ? 'all' : dragGizmo.axis;
        if (contextMode === 'model') {
          for (const v of model.vertices) {
            if (scaleAxis === 'all') { v[0] *= factor; v[1] *= factor; v[2] *= factor; }
            else v[ai] *= factor;
          }
          for (const p of model.parts) {
            if (scaleAxis === 'all') { p.pivot[0] *= factor; p.pivot[1] *= factor; p.pivot[2] *= factor; }
            else p.pivot[ai] *= factor;
          }
        } else if (contextMode === 'part') {
          scalePartAxis(model, activePartId, factor, scaleAxis);
        } else if (contextMode === 'vertex') {
          scaleVertices(model, Array.from(selectedVerts), factor, scaleAxis);
        } else if (contextMode === 'brush' && dragGizmo.weights) {
          applySoftScale(model, dragGizmo.baseVerts, dragGizmo.weights, dragGizmo.origin, factor);
        } else if (contextMode === 'face' && dragGizmo.faceVerts && dragGizmo.faceVerts.length > 0) {
          scaleVertices(model, dragGizmo.faceVerts, factor, scaleAxis);
        }
      }
      syncGeometry();
      return;
    }

    if (vSnapHeld && contextMode === 'part' && toolMode === 'move' && latestViewProj) {
      const partSet = new Set(getPartVertexIndices(model, activePartId));
      const hv = pickVertexFiltered(model, px, py, latestViewProj, rect.width, rect.height, 18, partSet, false);
      if (hv !== hoveredVert) {
        hoveredVert = hv;
        syncGeometry();
      }
      return;
    }

    if (contextMode === 'face' && latestInvViewProj) {
      const ray = unprojectRay(px, py, rect.width, rect.height, latestInvViewProj);
      const hf = pickTriangle(model, ray);
      if (hf !== hoveredFace) {
        hoveredFace = hf;
        syncGeometry();
      }
      return;
    }

    if (latestViewProj) {
      const hv = pickVertexScreen(model, px, py, latestViewProj, rect.width, rect.height, 12);
      if (hv !== hoveredVert) {
        hoveredVert = hv;
        syncGeometry();
      }
    }
  });

  window.addEventListener('pointerup', (e) => {
    if (e.button === 1 && orbiting) {
      orbiting = false;
      try { canvas.releasePointerCapture(e.pointerId); } catch {}
    }
    if (e.button === 0 && lmbOrbit) {
      lmbOrbit = false;
      try { canvas.releasePointerCapture(e.pointerId); } catch {}
    }
    if (e.button === 0 && dragSnap) {
      const snapped = dragSnap.targetIdx >= 0;
      const src = dragSnap.sourceIdx;
      const dst = dragSnap.targetIdx;
      dragSnap = null;
      hoveredVert = -1;
      try { canvas.releasePointerCapture(e.pointerId); } catch {}
      syncGeometry();
      setStatus(snapped ? `Snapped v${src} → v${dst} (Ctrl+Z to undo).` : 'Vertex snap cancelled.');
    }
    if (e.button === 0 && dragGizmo) {
      dragGizmo = null;
      try { canvas.releasePointerCapture(e.pointerId); } catch {}
      syncGeometry();
    }
    if (e.button === 2 && rmbDown) {
      if (!rmbDown.moved) {
        const rect = canvas.getBoundingClientRect();
        openRadial(rect.left + rmbDown.x, rect.top + rmbDown.y);
      }
      rmbDown = null;
    }
  });

  window.addEventListener('keyup', (e) => {
    if (e.code === 'KeyV' && vSnapHeld) {
      vSnapHeld = false;
      if (!dragSnap) {
        hoveredVert = -1;
        syncGeometry();
      }
    }
  });

  window.addEventListener('blur', () => {
    if (vSnapHeld) {
      vSnapHeld = false;
      if (!dragSnap) {
        hoveredVert = -1;
        syncGeometry();
      }
    }
  });

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.altKey && contextMode === 'brush') {
      brushRadius = Math.max(0.12, Math.min(1.6, brushRadius - e.deltaY * 0.001));
      brushRadiusInput.value = String(brushRadius);
      brushRadiusVal.textContent = brushRadius.toFixed(2);
      syncGeometry();
      return;
    }
    cam.dist = Math.max(cam.minDist, Math.min(cam.maxDist, cam.dist * Math.exp(e.deltaY * 0.0012)));
  }, { passive: false });

  // Delete the currently focused part, vertex selection/hover, or brush vertex group without confirmation (undoable).
  function deleteFocused() {
    if (contextMode === 'part') {
      const part = getActivePart();
      const name = part ? part.name : 'part';
      cancelMutationPreview(false);
      pushUndo();
      deletePart(model, activePartId);
      activePartId = model.parts[0].id;
      selectedVerts.clear();
      hoveredVert = -1;
      selectedFaces.clear();
      hoveredFace = -1;
      const verts = getPartVertexIndices(model, activePartId);
      brushCenter = verts.length > 0 ? computeCentroid(model, verts) : [0, 0, 0];
      syncGeometry();
      if (activeDrawer === 'parts') openDrawer('parts');
      setStatus(`Deleted part "${name}" (Ctrl+Z to undo).`);
      return;
    }

    if (contextMode === 'vertex') {
      const base = selectedVerts.size > 0
        ? Array.from(selectedVerts)
        : (hoveredVert >= 0 ? [hoveredVert] : []);
      if (base.length === 0) {
        setStatus('Select or hover a vertex to delete.');
        return;
      }
      const targets = new Set(base);
      if (xMirror) {
        for (const vi of base) {
          const mi = findMirrorVertex(model, vi);
          if (mi >= 0) targets.add(mi);
        }
      }
      cancelMutationPreview(false);
      pushUndo();
      deleteVertices(model, Array.from(targets));
      selectedVerts.clear();
      hoveredVert = -1;
      selectedFaces.clear();
      hoveredFace = -1;
      syncGeometry();
      setStatus(`Deleted ${targets.size} vertex${targets.size === 1 ? '' : 'es'} (Ctrl+Z to undo).`);
      return;
    }

    if (contextMode === 'face') {
      const targetSet = new Set();
      for (const ti of selectedFaces) {
        if (ti < 0 || ti >= model.triangles.length) continue;
        targetSet.add(ti);
        if (xMirror) {
          const mt = findMirrorTriangle(model, ti);
          if (mt >= 0) targetSet.add(mt);
        }
      }
      if (targetSet.size === 0 && hoveredFace >= 0 && hoveredFace < model.triangles.length) {
        targetSet.add(hoveredFace);
        if (xMirror) {
          const mt = findMirrorTriangle(model, hoveredFace);
          if (mt >= 0) targetSet.add(mt);
        }
      }
      const indices = Array.from(targetSet).sort((a, b) => b - a);
      if (indices.length === 0) {
        setStatus('Select or hover a face to delete.');
        return;
      }
      cancelMutationPreview(false);
      pushUndo();
      for (const ti of indices) deleteTriangle(model, ti);
      selectedFaces.clear();
      hoveredFace = -1;
      syncGeometry();
      if (activeDrawer === 'paint') openDrawer('paint');
      setStatus(`Deleted ${indices.length} face${indices.length === 1 ? '' : 's'} (Ctrl+Z to undo).`);
      return;
    }

    if (contextMode === 'brush') {
      const weights = computeSoftWeights(model, brushCenter, brushRadius, activePartId);
      const targets = new Set(weights.keys());
      if (xMirror && Math.abs(brushCenter[0]) > 0.01) {
        const mCenter = [-brushCenter[0], brushCenter[1], brushCenter[2]];
        const mWeights = computeSoftWeights(model, mCenter, brushRadius, activePartId);
        for (const vi of mWeights.keys()) targets.add(vi);
      }
      if (targets.size === 0) {
        setStatus('No vertices inside brush radius.');
        return;
      }
      cancelMutationPreview(false);
      pushUndo();
      deleteVertices(model, Array.from(targets));
      selectedVerts.clear();
      hoveredVert = -1;
      selectedFaces.clear();
      hoveredFace = -1;
      syncGeometry();
      setStatus(`Deleted ${targets.size} brush vertex${targets.size === 1 ? '' : 'es'} (Ctrl+Z to undo).`);
      return;
    }

    setStatus('Switch to Part, Vert, Brush, or Face mode to delete (use New for a blank model).');
  }

  window.addEventListener('keydown', (e) => {
    // Ctrl+S always saves to polyp_db instead of opening the browser's save-page dialog.
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyS') {
      e.preventDefault();
      saveToLibrary(false);
      return;
    }
    if (isTyping(e.target)) return;
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyY') {
      e.preventDefault();
      redo();
      return;
    }
    if (e.key === '?') {
      e.preventDefault();
      toggleWiki();
      return;
    }
    if (e.shiftKey && e.code === 'KeyH') {
      e.preventDefault();
      setCleanShot(!cleanShot);
      return;
    }
    if (e.code === 'Space') {
      e.preventDefault();
      if (!radialEl.classList.contains('hidden')) closeRadial();
      else openDropdown();
      return;
    }
    // Two-step leader navigation when grouped dropdown menu is open: Space -> Group -> Item.
    if (!radialEl.classList.contains('hidden') && radialEl.classList.contains('is-dropdown')) {
      if (e.code === 'Escape') {
        e.preventDefault();
        if (menuGroupKey) openDropdown(null);
        else closeRadial();
        return;
      }
      if (!menuGroupKey) {
        const grp = MENU_GROUPS.find((g) => g.key === e.code);
        if (grp) {
          e.preventDefault();
          openDropdown(grp.id);
          return;
        }
      } else {
        const grp = MENU_GROUPS.find((g) => g.id === menuGroupKey);
        const item = grp ? grp.items.find((it) => it.key === e.code) : null;
        if (item) {
          e.preventDefault();
          runMenuItem(item);
          return;
        }
      }
    }
    if (e.code === 'Escape') {
      if (pickPartMode) { pickPartMode = false; setStatus('Part pick cancelled.'); }
      else if (!wikiEl.classList.contains('hidden')) toggleWiki(false);
      else if (!radialEl.classList.contains('hidden')) closeRadial();
      else if (activeDrawer) closeDrawer();
    } else if (e.code === 'Delete' || e.code === 'Backspace') {
      e.preventDefault();
      deleteFocused();
    } else if (e.code === 'KeyV') {
      if (!vSnapHeld) {
        vSnapHeld = true;
        if (contextMode === 'part' && toolMode === 'move') {
          setStatus('Vertex Snap (hold V): drag a corner of the active part onto another part.');
        }
      }
    } else if (e.code === 'KeyX') {
      toggleMirror();
    } else if (e.code === 'KeyQ') {
      pickPartMode = !pickPartMode;
      setStatus(pickPartMode ? 'Click any face to pick its part (Q / Esc to cancel).' : 'Part pick cancelled.');
    } else if (e.code === 'Digit1') setContext('model');
    else if (e.code === 'Digit2') setContext('part');
    else if (e.code === 'Digit3') setContext('vertex');
    else if (e.code === 'Digit4') setContext('brush');
    else if (e.code === 'Digit5') setContext('face');
    else if (e.code === 'KeyG') setTool('move');
    else if (e.code === 'KeyR') setTool('rotate');
    else if (e.code === 'KeyS') setTool('scale');
    else if (e.code === 'BracketLeft' && contextMode === 'brush') {
      brushRadius = Math.max(0.12, brushRadius - 0.06);
      brushRadiusInput.value = String(brushRadius);
      brushRadiusVal.textContent = brushRadius.toFixed(2);
      syncGeometry();
    } else if (e.code === 'BracketRight' && contextMode === 'brush') {
      brushRadius = Math.min(1.6, brushRadius + 0.06);
      brushRadiusInput.value = String(brushRadius);
      brushRadiusVal.textContent = brushRadius.toFixed(2);
      syncGeometry();
    }
  });

  // Render loop
  renderer.setGrid(4, 0.5);
  syncGeometry();
  const startMs = performance.now();

  function frame(nowMs) {
    const t = (nowMs - startMs) / 1000;
    const { width, height } = renderer.ensureSize();
    const aspect = Math.max(1, width) / Math.max(1, height);
    latestViewProj = makeViewProj(cam, aspect, false);
    latestInvViewProj = invertMat4(latestViewProj);

    const restPose = motionPreview === 'idle' && !activeDrawer?.includes('motion');
    const inst = renderer.instanceData;
    inst[0] = 0; inst[1] = 0; inst[2] = 0; inst[3] = 0;
    inst[4] = motionPreview === 'crawl' ? 1 : 0;
    inst[5] = motionPreview === 'attack' ? Math.max(0, Math.sin(t * 5)) : 0;
    inst[6] = motionPreview === 'stagger' ? Math.abs(Math.sin(t * 6)) : 0;
    inst[7] = 0;
    inst[8] = 1; inst[9] = 1; inst[10] = 1; inst[11] = 1;

    renderer.render({
      viewProj: latestViewProj,
      time: t,
      lightMode: displayOpts.lightMode,
      // Only apply Death Flatten during explicit Death preview so live models stay full height.
      motion: { ...model.motion, flatten: motionPreview === 'death' ? (model.motion.flatten ?? 0) : 0 },
      turretAngle,
      activeCount: 1,
      restPose: !animateEnabled,
      showGrid: !cleanShot && displayOpts.showGrid,
      showWire: !cleanShot && displayOpts.showWire,
      showPivot: !cleanShot && displayOpts.showGizmo,
      showGizmo: !cleanShot && displayOpts.showGizmo,
      showVertices: !cleanShot && (contextMode === 'vertex' || contextMode === 'brush'),
    });
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

boot();
