// hangar Slice 1: Read-only polyp_db staging, sizing, posing, and per-instance animation playground.
// Built on core/shader.js and core/renderer.js; keeps every instance plain/serializable for Slice 2 timeline.

import { StorageDB } from '../../core/db.js';
import { normalizeModel } from '../../core/model.js';
import {
  getCameraBasis,
  makeViewProj,
  invertMat4,
  unprojectRay,
  projectPoint,
} from '../../core/math.js';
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
import { openModelFile } from '../polyp/storage.js';
import { appendCircleLines } from '../../core/renderer.js';
import { createHangarRenderer } from './renderer.js';

// Compute a gentle XZ ground radius estimate for selecting an instance by click.
function estimateRadius(model) {
  let maxR = 0.45;
  for (const v of model.vertices) {
    const r = Math.hypot(v[0], v[2]);
    if (r > maxR) maxR = r;
  }
  return Math.min(2.5, maxR);
}

function isTyping(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

async function boot() {
  const canvas = document.getElementById('canvas');
  const errEl = document.getElementById('error');
  const libListEl = document.getElementById('lib-list');
  const sceneListEl = document.getElementById('scene-list');
  const sceneCountEl = document.getElementById('scene-count');
  const inspectorEl = document.getElementById('inspector');
  const inspNameEl = document.getElementById('insp-name');
  const inspSlidersEl = document.getElementById('insp-sliders');
  const inspMotionEl = document.getElementById('insp-motion');
  const inX = document.getElementById('in-x');
  const inY = document.getElementById('in-y');
  const inZ = document.getElementById('in-z');
  const chkAnim = document.getElementById('chk-anim');
  const btnDup = document.getElementById('btn-dup');
  const btnDel = document.getElementById('btn-del');
  const btnImport = document.getElementById('btn-import');
  const btnRefreshLib = document.getElementById('btn-refresh-lib');
  const btnCamReset = document.getElementById('btn-cam-reset');
  const cleanPill = document.getElementById('clean-pill');
  const hudStatus = document.getElementById('hud-status');
  const toolButtons = document.getElementById('tool-buttons');
  const floorButtons = document.getElementById('floor-buttons');

  const setStatus = (msg) => { hudStatus.textContent = msg; };

  let renderer;
  try {
    renderer = await createHangarRenderer(canvas, (msg) => {
      errEl.textContent = msg;
      errEl.classList.remove('hidden');
    });
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
    return;
  }

  // Read-only view onto polyp_db (never writes, duplicates, or deletes user drafts).
  const db = new StorageDB('polyp_db', 'models');
  const modelCatalog = new Map(); // modelKey -> { key, name, source, model, radius }
  const instances = [];
  let nextInstId = 1;
  let selectedId = -1;
  let toolMode = 'move'; // 'move' | 'rotate' | 'scale'
  let floorMode = 'grid'; // 'grid' | 'hex' | 'off'
  let cleanShot = false;

  const cam = {
    target: [0, 0.4, 0],
    yaw: 0.55,
    pitch: 0.48,
    dist: 6.5,
    minDist: 1.5,
    maxDist: 22,
  };
  let latestViewProj = null;
  let latestInvViewProj = null;

  const getSelected = () => instances.find((it) => it.id === selectedId) || null;

  function makeMotionDefaults(model) {
    const m = model.motion || {};
    return {
      animate: true,
      crawl: 0,
      attack: 0,
      staggerAmt: 0,
      flatten: 0,
      phase: 0,
      turretAngle: 0,
      idleSway: Number.isFinite(m.idleSway) ? m.idleSway : 0.02,
      idleFreq: Number.isFinite(m.idleFreq) ? m.idleFreq : 2.4,
      lunge: Number.isFinite(m.lunge) ? m.lunge : 0.25,
      stagger: Number.isFinite(m.stagger) ? m.stagger : 0.25,
    };
  }

  function dropInstance(modelKey, offset = null) {
    const entry = modelCatalog.get(modelKey);
    if (!entry) return;
    const idx = instances.length;
    const pos = offset || [
      idx === 0 ? 0 : Math.cos(idx * 2.1) * (1.2 + Math.floor(idx / 3) * 0.8),
      0,
      idx === 0 ? 0 : Math.sin(idx * 2.1) * (1.2 + Math.floor(idx / 3) * 0.8),
    ];
    const it = {
      id: nextInstId++,
      modelKey,
      label: entry.name,
      x: Math.round(pos[0] * 100) / 100,
      y: Math.round(pos[1] * 100) / 100,
      z: Math.round(pos[2] * 100) / 100,
      angle: 0,
      scale: 1.0,
      radius: entry.radius,
      motion: makeMotionDefaults(entry.model),
    };
    instances.push(it);
    selectedId = it.id;
    renderSceneList();
    renderInspector();
    setStatus(`Dropped "${it.label}" (#${it.id}).`);
  }

  function duplicateSelected() {
    const src = getSelected();
    if (!src) return;
    const copy = {
      ...src,
      id: nextInstId++,
      x: Math.round((src.x + 0.9) * 100) / 100,
      motion: { ...src.motion },
    };
    instances.push(copy);
    selectedId = copy.id;
    renderSceneList();
    renderInspector();
    setStatus(`Duplicated "${copy.label}" -> #${copy.id}.`);
  }

  function deleteSelected() {
    const idx = instances.findIndex((it) => it.id === selectedId);
    if (idx < 0) return;
    const name = instances[idx].label;
    instances.splice(idx, 1);
    selectedId = instances.length > 0 ? instances[Math.max(0, idx - 1)].id : -1;
    renderSceneList();
    renderInspector();
    setStatus(`Removed "${name}".`);
  }

  async function loadLibraryReadOnly() {
    try {
      const all = await db.getAll();
      const sorted = all
        .filter((item) => item && item.id && item.model)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      for (const rec of sorted) {
        const model = normalizeModel(rec.model);
        const key = `db:${rec.id}`;
        modelCatalog.set(key, {
          key,
          name: rec.name || model.name || 'untitled',
          source: 'polyp_db',
          model,
          radius: estimateRadius(model),
        });
        renderer.registerMesh(key, model);
      }
      renderLibList();
      setStatus(`Loaded ${sorted.length} model(s) from polyp_db (read-only).`);
    } catch (err) {
      renderLibList();
      setStatus(`Library read error: ${err.message}`);
    }
  }

  function renderLibList() {
    libListEl.innerHTML = '';
    if (modelCatalog.size === 0) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.style.margin = '4px 2px';
      p.style.fontSize = '11px';
      p.textContent = 'No models in polyp_db yet. Save a model in polyp / polyp-v2 or click Import JSON.';
      libListEl.appendChild(p);
      return;
    }
    for (const entry of modelCatalog.values()) {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = `
        <div class="row-info">
          <span class="row-name">${entry.name}</span>
          <span class="row-meta">${entry.model.vertices.length}v · ${entry.model.triangles.length}t · ${entry.source}</span>
        </div>
        <button type="button" class="mini">+ Drop</button>
      `;
      row.onclick = () => dropInstance(entry.key);
      libListEl.appendChild(row);
    }
  }

  function renderSceneList() {
    sceneCountEl.textContent = String(instances.length);
    sceneListEl.innerHTML = '';
    if (instances.length === 0) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.style.margin = '4px 2px';
      p.style.fontSize = '11px';
      p.textContent = 'Empty floor.';
      sceneListEl.appendChild(p);
      return;
    }
    for (const it of instances) {
      const row = document.createElement('div');
      row.className = `row${it.id === selectedId ? ' active' : ''}`;
      row.innerHTML = `
        <div class="row-info">
          <span class="row-name">${it.label} #${it.id}</span>
          <span class="row-meta">s=${it.scale.toFixed(2)} · ${it.motion.animate ? 'anim' : 'paused'}</span>
        </div>
      `;
      row.onclick = () => {
        selectedId = it.id;
        renderSceneList();
        renderInspector();
      };
      sceneListEl.appendChild(row);
    }
  }

  function addSlider(parent, label, min, max, step, value, onInput, fmt = (v) => v.toFixed(2)) {
    const row = document.createElement('label');
    row.className = 'slider-row';
    const nameEl = document.createElement('span');
    nameEl.textContent = label;
    const inp = document.createElement('input');
    inp.type = 'range';
    inp.min = String(min); inp.max = String(max); inp.step = String(step); inp.value = String(value);
    const valEl = document.createElement('span');
    valEl.textContent = fmt(Number(value));
    inp.oninput = () => {
      const v = Number(inp.value);
      valEl.textContent = fmt(v);
      onInput(v);
    };
    row.append(nameEl, inp, valEl);
    parent.appendChild(row);
  }

  function syncTransformInputs() {
    const it = getSelected();
    if (!it) return;
    if (document.activeElement !== inX) inX.value = it.x.toFixed(2);
    if (document.activeElement !== inY) inY.value = it.y.toFixed(2);
    if (document.activeElement !== inZ) inZ.value = it.z.toFixed(2);
  }

  function renderInspector() {
    const it = getSelected();
    inspectorEl.classList.toggle('hidden', !it);
    if (!it) return;

    inspNameEl.textContent = `${it.label} #${it.id}`;
    syncTransformInputs();
    chkAnim.checked = it.motion.animate;

    inspSlidersEl.innerHTML = '';
    addSlider(inspSlidersEl, 'Yaw°', -180, 180, 1, (it.angle * 180) / Math.PI, (deg) => {
      it.angle = (deg * Math.PI) / 180;
    }, (v) => `${Math.round(v)}°`);
    addSlider(inspSlidersEl, 'Scale', 0.1, 3.0, 0.01, it.scale, (v) => {
      it.scale = v;
      renderSceneList();
    });

    inspMotionEl.innerHTML = '';
    const m = it.motion;
    addSlider(inspMotionEl, 'Crawl', 0, 2.0, 0.05, m.crawl, (v) => { m.crawl = v; });
    addSlider(inspMotionEl, 'Attack', 0, 1.0, 0.02, m.attack, (v) => { m.attack = v; });
    addSlider(inspMotionEl, 'Stagger', 0, 1.0, 0.02, m.staggerAmt, (v) => { m.staggerAmt = v; });
    addSlider(inspMotionEl, 'Death Flat', 0, 0.92, 0.02, m.flatten, (v) => { m.flatten = v; });
    addSlider(inspMotionEl, 'Phase', -6.28, 6.28, 0.05, m.phase, (v) => { m.phase = v; });
    addSlider(inspMotionEl, 'Turret°', -180, 180, 1, (m.turretAngle * 180) / Math.PI, (deg) => {
      m.turretAngle = (deg * Math.PI) / 180;
    }, (v) => `${Math.round(v)}°`);
    addSlider(inspMotionEl, 'Idle Sway', 0, 0.25, 0.005, m.idleSway, (v) => { m.idleSway = v; }, (v) => v.toFixed(3));
    addSlider(inspMotionEl, 'Idle Freq', 0.5, 14, 0.1, m.idleFreq, (v) => { m.idleFreq = v; }, (v) => v.toFixed(1));
  }

  for (const [axis, el] of [['x', inX], ['y', inY], ['z', inZ]]) {
    el.onchange = () => {
      const it = getSelected();
      const v = Number(el.value);
      if (it && Number.isFinite(v)) it[axis] = v;
    };
  }
  chkAnim.onchange = () => {
    const it = getSelected();
    if (!it) return;
    it.motion.animate = chkAnim.checked;
    renderSceneList();
  };
  btnDup.onclick = duplicateSelected;
  btnDel.onclick = deleteSelected;

  btnImport.onclick = async () => {
    try {
      const loaded = await openModelFile();
      if (!loaded) return;
      const model = normalizeModel(loaded);
      const key = `file:${Date.now()}-${model.name}`;
      modelCatalog.set(key, {
        key,
        name: model.name || 'imported',
        source: 'json',
        model,
        radius: estimateRadius(model),
      });
      renderer.registerMesh(key, model);
      renderLibList();
      dropInstance(key);
    } catch (err) {
      setStatus(`Import failed: ${err.message}`);
    }
  };
  btnRefreshLib.onclick = loadLibraryReadOnly;
  btnCamReset.onclick = () => {
    cam.target = [0, 0.4, 0]; cam.yaw = 0.55; cam.pitch = 0.48; cam.dist = 6.5;
  };

  function setTool(mode) {
    toolMode = mode;
    toolButtons.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.tool === mode));
  }
  toolButtons.querySelectorAll('button').forEach((b) => { b.onclick = () => setTool(b.dataset.tool); });

  floorButtons.querySelectorAll('button').forEach((b) => {
    b.onclick = () => {
      floorMode = b.dataset.floor;
      floorButtons.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
    };
  });

  function setCleanShot(flag) {
    cleanShot = Boolean(flag);
    document.querySelectorAll('.bar, .panel, .hud').forEach((n) => {
      n.style.visibility = cleanShot ? 'hidden' : '';
    });
    cleanPill.classList.toggle('hidden', !cleanShot);
  }
  cleanPill.onclick = () => setCleanShot(false);

  // ---- Pointer picking, orbit, RMB free-cam (WASD + Q/E), and object-level gizmo drag ----
  let orbiting = false;
  let rmbHeld = false;
  const heldKeys = new Set();
  let lastX = 0, lastY = 0;
  let dragGizmo = null;

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('pointerdown', (e) => {
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;

    if (e.button === 1 || e.button === 2) {
      e.preventDefault();
      if (e.button === 2) rmbHeld = true;
      orbiting = true; lastX = px; lastY = py;
      canvas.setPointerCapture(e.pointerId);
      return;
    }

    if (e.button === 0 && latestViewProj && latestInvViewProj) {
      const sel = getSelected();
      if (sel && !cleanShot) {
        const origin = [sel.x, sel.y + 0.35 * sel.scale, sel.z];
        const gSize = getGizmoSize(cam.dist);
        const gMode = toolMode === 'rotate' ? 'rotate' : 'move';
        const axis = toolMode === 'scale'
          ? pickScaleGizmoAxis(origin, gSize, px, py, latestViewProj, rect.width, rect.height, 14, true)
          : pickGizmoAxis(gMode, origin, gSize, px, py, latestViewProj, rect.width, rect.height, 14, gMode === 'rotate' ? 'y' : null);
        if (axis) {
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
            id: sel.id,
            axis,
            origin,
            startT: isPlaneKey(axis) ? (startT || [0, 0, 0]) : (startT ?? 0),
            startPos: [sel.x, sel.y, sel.z],
            startScale: sel.scale,
            prevAngle: (isPlaneKey(axis) || axis === 'all') ? 0 : (startT ?? 0),
          };
          canvas.setPointerCapture(e.pointerId);
          return;
        }
      }

      // Pick nearest instance center in screen space.
      let bestId = -1;
      let bestD = 42;
      for (const it of instances) {
        const p = projectPoint([it.x, it.y + 0.35 * it.scale, it.z], latestViewProj, rect.width, rect.height);
        if (!p) continue;
        const d = Math.hypot(p.x - px, p.y - py);
        if (d < bestD) { bestD = d; bestId = it.id; }
      }
      if (bestId >= 0) {
        selectedId = bestId;
        renderSceneList();
        renderInspector();
        return;
      }

      // Drag empty space to orbit smoothly without middle mouse.
      orbiting = true; lastX = px; lastY = py;
      canvas.setPointerCapture(e.pointerId);
    }
  });

  window.addEventListener('pointermove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;

    if (orbiting) {
      const dx = px - lastX;
      const dy = py - lastY;
      lastX = px; lastY = py;
      if (rmbHeld) {
        // True first-person look: keep eye fixed in place and turn view direction.
        const oldBasis = getCameraBasis(cam);
        const eye = [
          cam.target[0] + oldBasis.zAxis[0] * cam.dist,
          cam.target[1] + oldBasis.zAxis[1] * cam.dist,
          cam.target[2] + oldBasis.zAxis[2] * cam.dist,
        ];
        cam.yaw -= dx * 0.006;
        cam.pitch = Math.max(-1.45, Math.min(1.45, cam.pitch + dy * 0.005));
        const newBasis = getCameraBasis(cam);
        cam.target[0] = eye[0] - newBasis.zAxis[0] * cam.dist;
        cam.target[1] = eye[1] - newBasis.zAxis[1] * cam.dist;
        cam.target[2] = eye[2] - newBasis.zAxis[2] * cam.dist;
      } else {
        cam.yaw -= dx * 0.008;
        cam.pitch = Math.max(-0.1, Math.min(1.48, cam.pitch + dy * 0.007));
      }
      return;
    }

    if (dragGizmo && latestInvViewProj) {
      const it = instances.find((x) => x.id === dragGizmo.id);
      if (!it) return;
      const ray = unprojectRay(px, py, rect.width, rect.height, latestInvViewProj);
      const basis = getCameraBasis(cam);

      if (toolMode === 'rotate') {
        const curA = projectRayToRingAngle(ray, dragGizmo.origin, dragGizmo.axis);
        if (curA !== null) {
          it.angle += wrapAngleDelta(curA - dragGizmo.prevAngle);
          dragGizmo.prevAngle = curA;
          renderInspector();
        }
        return;
      }
      if (toolMode === 'scale' && dragGizmo.axis === 'all') {
        const dPx = (px - dragGizmo.startT) * 0.008;
        it.scale = Math.max(0.1, Math.min(3.0, Math.round((dragGizmo.startScale + dPx) * 100) / 100));
        renderInspector();
        renderSceneList();
        return;
      }
      if (toolMode === 'move' && isPlaneKey(dragGizmo.axis)) {
        const curP = projectRayToPlane(ray, dragGizmo.origin, dragGizmo.axis);
        if (!curP) return;
        it.x = Math.round((dragGizmo.startPos[0] + (curP[0] - dragGizmo.startT[0])) * 100) / 100;
        it.y = Math.round((dragGizmo.startPos[1] + (curP[1] - dragGizmo.startT[1])) * 100) / 100;
        it.z = Math.round((dragGizmo.startPos[2] + (curP[2] - dragGizmo.startT[2])) * 100) / 100;
        syncTransformInputs();
        return;
      }
      const curT = projectRayToAxis(ray, dragGizmo.origin, dragGizmo.axis, basis.zAxis);
      if (curT === null) return;
      const dist = curT - dragGizmo.startT;
      if (toolMode === 'move') {
        const ai = dragGizmo.axis === 'x' ? 0 : dragGizmo.axis === 'y' ? 1 : 2;
        const key = dragGizmo.axis;
        it[key] = Math.round((dragGizmo.startPos[ai] + dist) * 100) / 100;
        syncTransformInputs();
      } else if (toolMode === 'scale') {
        it.scale = Math.max(0.1, Math.min(3.0, Math.round((dragGizmo.startScale + dist * 0.5) * 100) / 100));
        renderInspector();
        renderSceneList();
      }
    }
  });

  window.addEventListener('pointerup', (e) => {
    if (e.button === 2) rmbHeld = false;
    if (orbiting) {
      orbiting = false;
      try { canvas.releasePointerCapture(e.pointerId); } catch {}
    }
    if (dragGizmo) {
      dragGizmo = null;
      try { canvas.releasePointerCapture(e.pointerId); } catch {}
    }
  });

  window.addEventListener('keyup', (e) => { heldKeys.delete(e.code); });
  window.addEventListener('blur', () => { heldKeys.clear(); rmbHeld = false; orbiting = false; });

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    cam.dist = Math.max(cam.minDist, Math.min(cam.maxDist, cam.dist * Math.exp(e.deltaY * 0.0012)));
  }, { passive: false });

  window.addEventListener('keydown', (e) => {
    if (isTyping(e.target)) return;
    heldKeys.add(e.code);
    if (e.shiftKey && e.code === 'KeyH') { e.preventDefault(); setCleanShot(!cleanShot); return; }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyD') { e.preventDefault(); duplicateSelected(); return; }
    if (rmbHeld) return; // Let WASD + Q/E fly the camera cleanly while RMB is held.
    if (e.code === 'KeyG') setTool('move');
    else if (e.code === 'KeyR') setTool('rotate');
    else if (e.code === 'KeyS') setTool('scale');
    else if (e.code === 'Delete' || e.code === 'Backspace') deleteSelected();
  });

  await loadLibraryReadOnly();

  const startMs = performance.now();
  let lastFrameMs = startMs;
  function frame(nowMs) {
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;
    const t = (nowMs - startMs) / 1000;

    // Traditional 3D free-cam: hold RMB, move along full 3D forward (-zAxis) with W/S, strafe A/D, world Y Q/E.
    if (rmbHeld) {
      const fwd = (heldKeys.has('KeyW') ? 1 : 0) - (heldKeys.has('KeyS') ? 1 : 0);
      const right = (heldKeys.has('KeyD') ? 1 : 0) - (heldKeys.has('KeyA') ? 1 : 0);
      const up = (heldKeys.has('KeyE') ? 1 : 0) - (heldKeys.has('KeyQ') ? 1 : 0);
      if (fwd !== 0 || right !== 0 || up !== 0) {
        const basis = getCameraBasis(cam);
        const speed = (heldKeys.has('ShiftLeft') || heldKeys.has('ShiftRight') ? 9.5 : 4.2) * dt;
        cam.target[0] += (-basis.zAxis[0] * fwd + basis.xAxis[0] * right) * speed;
        cam.target[1] += (-basis.zAxis[1] * fwd + basis.xAxis[1] * right + up) * speed;
        cam.target[2] += (-basis.zAxis[2] * fwd + basis.xAxis[2] * right) * speed;
      }
    }
    const { width, height } = renderer.ensureSize();
    latestViewProj = makeViewProj(cam, Math.max(1, width) / Math.max(1, height), false);
    latestInvViewProj = invertMat4(latestViewProj);

    const lines = [];
    let overlayLines = null;
    const sel = getSelected();
    if (sel && !cleanShot) {
      appendCircleLines(lines, sel.x, sel.y + 0.04, sel.z, sel.radius * sel.scale + 0.08, [0.29, 0.87, 0.5, 0.9], 28);
      const origin = [sel.x, sel.y + 0.35 * sel.scale, sel.z];
      const gSize = getGizmoSize(cam.dist);
      const gAxis = dragGizmo ? dragGizmo.axis : null;
      overlayLines = toolMode === 'scale'
        ? buildScaleGizmoLines(origin, gSize, gAxis, true)
        : new Float32Array(buildGizmoLines(toolMode === 'rotate' ? 'rotate' : 'move', origin, gSize, gAxis, toolMode === 'rotate' ? 'y' : null));
    }

    renderer.render({
      viewProj: latestViewProj,
      time: t,
      instances,
      floorMode: cleanShot ? 'off' : floorMode,
      lightMode: 2,
      lines: lines.length > 0 ? new Float32Array(lines) : null,
      overlayLines,
    });
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

boot();
