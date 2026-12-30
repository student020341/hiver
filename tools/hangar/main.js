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
  cross,
  dot,
  sub,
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
import { CaptureController, ensureFiniteDuration } from '../polyp/capture.js';
import { appendCircleLines } from '../../core/renderer.js';
import { createHangarRenderer } from './renderer.js';
import {
  createTimeline,
  setKeyframe,
  removeKeyframe,
  deleteTrack,
  sampleTrack,
  snapshotInstance,
  applyInstanceSnapshot,
  snapshotCamera,
  applyCameraSnapshot,
} from './timeline.js';

// Raycast a world ray against an instance's transformed mesh triangles; returns closest world t or Infinity.
// Mirrors core/shader.js Y-rotation + uniform scale + translation so overhead and close-up picks stay exact.
function hitInstanceMesh(model, ray, it) {
  if (!model || !model.triangles || model.triangles.length === 0) return Infinity;
  const c = Math.cos(it.angle);
  const s = Math.sin(it.angle);
  const invS = 1 / Math.max(0.05, it.scale);
  const ox = ray.origin[0] - it.x;
  const oy = ray.origin[1] - it.y;
  const oz = ray.origin[2] - it.z;
  const orig = [(ox * c - oz * s) * invS, oy * invS, (ox * s + oz * c) * invS];
  const dir = [(ray.dir[0] * c - ray.dir[2] * s) * invS, ray.dir[1] * invS, (ray.dir[0] * s + ray.dir[2] * c) * invS];

  let bestT = Infinity;
  const eps = 1e-6;
  for (let i = 0; i < model.triangles.length; i++) {
    const [a, b, idxC] = model.triangles[i];
    const v0 = model.vertices[a];
    const v1 = model.vertices[b];
    const v2 = model.vertices[idxC];
    if (!v0 || !v1 || !v2) continue;
    const e1 = sub(v1, v0);
    const e2 = sub(v2, v0);
    const h = cross(dir, e2);
    const det = dot(e1, h);
    if (Math.abs(det) < eps) continue;
    const f = 1 / det;
    const sv = sub(orig, v0);
    const u = f * dot(sv, h);
    if (u < 0 || u > 1) continue;
    const q = cross(sv, e1);
    const v = f * dot(dir, q);
    if (v < 0 || u + v > 1) continue;
    const t = f * dot(e2, q);
    if (t > eps && t < bestT) bestT = t;
  }
  return bestT;
}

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
  const btnRecOpen = document.getElementById('btn-rec-open');
  const recDrawer = document.getElementById('rec-drawer');
  const btnRecClose = document.getElementById('btn-rec-close');
  const recFormat = document.getElementById('rec-format');
  const recMode = document.getElementById('rec-mode');
  const recFps = document.getElementById('rec-fps');
  const chkRecCrop = document.getElementById('chk-rec-crop');
  const btnRecCropReset = document.getElementById('btn-rec-crop-reset');
  const btnRecToggle = document.getElementById('btn-rec-toggle');
  const recLivePill = document.getElementById('rec-live-pill');
  const recPreviewBox = document.getElementById('rec-preview-box');
  const recVideo = document.getElementById('rec-video');
  const recIn = document.getElementById('rec-in');
  const recOut = document.getElementById('rec-out');
  const recInVal = document.getElementById('rec-in-val');
  const recOutVal = document.getElementById('rec-out-val');
  const btnRecFull = document.getElementById('btn-rec-full');
  const btnRecTrim = document.getElementById('btn-rec-trim');
  const tlEl = document.getElementById('timeline');
  const tlRewind = document.getElementById('tl-rewind');
  const tlPlay = document.getElementById('tl-play');
  const tlLoop = document.getElementById('tl-loop');
  const tlTime = document.getElementById('tl-time');
  const tlDur = document.getElementById('tl-dur');
  const tlAutokey = document.getElementById('tl-autokey');
  const tlAddKey = document.getElementById('tl-add-key');
  const tlAddCam = document.getElementById('tl-add-cam');
  const tlDelKey = document.getElementById('tl-del-key');
  const tlScrub = document.getElementById('tl-scrub');
  const tlMarkers = document.getElementById('tl-markers');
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
  const tl = createTimeline(6);
  let autoKey = true;
  let timelineRecTimer = 0;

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

  function keyInstanceIfAuto(it) {
    if (!autoKey || !it) return;
    setKeyframe(tl, it.id, tl.time, snapshotInstance(it));
    renderTimelineMarkers();
  }

  function applyTimelineAt(t) {
    for (const it of instances) {
      const snap = sampleTrack(tl, it.id, t);
      if (snap) applyInstanceSnapshot(it, snap);
    }
    if (!rmbHeld && !orbiting) {
      const camSnap = sampleTrack(tl, 'camera', t);
      if (camSnap) applyCameraSnapshot(cam, camSnap);
    }
    syncTransformInputs();
  }

  function renderTimelineMarkers() {
    tlMarkers.innerHTML = '';
    const dur = Math.max(0.01, tl.duration);
    const drawTrack = (key, cls) => {
      const list = tl.tracks.get(key) || [];
      for (const kf of list) {
        const dot = document.createElement('button');
        dot.type = 'button';
        dot.className = `tl-dot ${cls}`;
        dot.style.left = `${(kf.t / dur) * 100}%`;
        dot.title = `${cls === 'cam' ? 'Camera' : 'Key'} @ ${kf.t.toFixed(2)}s`;
        dot.onclick = (e) => {
          e.stopPropagation();
          tl.playing = false;
          tl.time = kf.t;
          applyTimelineAt(tl.time);
          syncTimelineUI();
          renderInspector();
        };
        tlMarkers.appendChild(dot);
      }
    };
    drawTrack('camera', 'cam');
    if (selectedId >= 0) drawTrack(selectedId, 'inst');
  }

  function syncTimelineUI() {
    tlPlay.textContent = tl.playing ? '❚❚' : '▶';
    tlTime.textContent = `${tl.time.toFixed(2)} / ${tl.duration.toFixed(2)}s`;
    tlScrub.max = String(tl.duration);
    if (document.activeElement !== tlScrub) tlScrub.value = String(tl.time);
    tlAutokey.classList.toggle('active', autoKey);
  }

  tlRewind.onclick = () => {
    tl.playing = false;
    tl.time = 0;
    applyTimelineAt(0);
    syncTimelineUI();
    renderInspector();
  };
  tlPlay.onclick = () => {
    tl.playing = !tl.playing;
    if (tl.playing && tl.time >= tl.duration - 0.01) tl.time = 0;
    syncTimelineUI();
  };
  tlLoop.onchange = () => { tl.loop = tlLoop.checked; };
  tlDur.onchange = () => {
    tl.duration = Number(tlDur.value) || 6;
    if (tl.time > tl.duration) tl.time = tl.duration;
    syncTimelineUI();
    renderTimelineMarkers();
  };
  tlAutokey.onclick = () => {
    autoKey = !autoKey;
    syncTimelineUI();
    setStatus(`Auto-Key: ${autoKey ? 'On' : 'Off'}.`);
  };
  tlAddKey.onclick = () => {
    const it = getSelected();
    if (!it) { setStatus('Select an instance first.'); return; }
    setKeyframe(tl, it.id, tl.time, snapshotInstance(it));
    renderTimelineMarkers();
    setStatus(`Keyed "${it.label}" @ ${tl.time.toFixed(2)}s.`);
  };
  tlAddCam.onclick = () => {
    setKeyframe(tl, 'camera', tl.time, snapshotCamera(cam));
    renderTimelineMarkers();
    setStatus(`Keyed camera @ ${tl.time.toFixed(2)}s.`);
  };
  tlDelKey.onclick = () => {
    const it = getSelected();
    const removedInst = it ? removeKeyframe(tl, it.id, tl.time) : false;
    const removedCam = !removedInst ? removeKeyframe(tl, 'camera', tl.time) : false;
    renderTimelineMarkers();
    setStatus(removedInst || removedCam ? `Deleted key @ ${tl.time.toFixed(2)}s.` : 'No key at playhead.');
  };
  tlScrub.oninput = () => {
    tl.playing = false;
    tl.time = Number(tlScrub.value);
    applyTimelineAt(tl.time);
    syncTimelineUI();
    renderInspector();
  };

  // ---- Reusable video recorder (tools/polyp/capture.js) ----
  let turntableBaseYaw = 0;
  const capture = new CaptureController({
    onStatus: setStatus,
    onAfterRecord: () => {
      clearTimeout(timelineRecTimer);
      chkRecCrop.checked = false;
      capture.crop.setVisible(false);
      recDrawer.classList.remove('hidden');
      recLivePill.classList.add('hidden');
      setCleanShot(false);
    },
    onTurntableStart: () => { turntableBaseYaw = cam.yaw; },
    onTurntableStep: (p) => { cam.yaw = turntableBaseYaw + p * Math.PI * 2; },
    onTurntableEnd: () => { cam.yaw = turntableBaseYaw; },
  });

  capture.onChange(async (ctrl) => {
    btnRecToggle.textContent = ctrl.isRecording ? '■ Stop Recording' : '● Start Recording';
    btnRecToggle.classList.toggle('active', ctrl.isRecording);
    recLivePill.classList.toggle('hidden', !ctrl.isRecording);
    if (ctrl.recordedUrl && !ctrl.isRecording) {
      recPreviewBox.classList.remove('hidden');
      recVideo.src = ctrl.recordedUrl;
      const dur = await ensureFiniteDuration(recVideo);
      const maxD = Math.max(0.2, dur);
      recIn.max = String(maxD);
      recOut.max = String(maxD);
      recIn.value = '0';
      recOut.value = String(maxD);
      recInVal.textContent = '0.0s';
      recOutVal.textContent = `${maxD.toFixed(1)}s`;
    }
  });

  recIn.oninput = () => { recInVal.textContent = `${Number(recIn.value).toFixed(1)}s`; recVideo.currentTime = Number(recIn.value); };
  recOut.oninput = () => { recOutVal.textContent = `${Number(recOut.value).toFixed(1)}s`; recVideo.currentTime = Number(recOut.value); };
  btnRecOpen.onclick = () => recDrawer.classList.toggle('hidden');
  btnRecClose.onclick = () => recDrawer.classList.add('hidden');
  chkRecCrop.onchange = () => capture.crop.setVisible(chkRecCrop.checked);
  btnRecCropReset.onclick = () => { capture.crop.resetCentered(); };
  btnRecFull.onclick = () => capture.saveFull('hangar-clip');
  btnRecTrim.onclick = () => capture.exportTrim(Number(recIn.value), Number(recOut.value), 'hangar-clip', Number(recFps.value));
  recLivePill.onclick = () => capture.stop();
  btnRecToggle.onclick = async () => {
    if (capture.isRecording) {
      capture.stop();
      return;
    }
    const mode = recMode.value;
    if (mode === 'timeline') {
      // Hold at 0s until the user approves the browser tab-share prompt.
      tl.playing = false;
      tl.time = 0;
      applyTimelineAt(0);
      syncTimelineUI();
    }
    const ok = await capture.start({
      format: recFormat.value,
      fps: Number(recFps.value),
      mode: mode === 'turntable' ? 'turntable' : 'live',
      durationSec: tl.duration,
      useCrop: chkRecCrop.checked,
    });
    if (ok && mode === 'timeline') {
      tl.time = 0;
      tl.playing = true;
      applyTimelineAt(0);
      syncTimelineUI();
      clearTimeout(timelineRecTimer);
      timelineRecTimer = setTimeout(() => {
        if (capture.isRecording) capture.stop();
      }, tl.duration * 1000 + 180);
    }
  };

  function deleteSelected() {
    const idx = instances.findIndex((it) => it.id === selectedId);
    if (idx < 0) return;
    const name = instances[idx].label;
    deleteTrack(tl, instances[idx].id);
    instances.splice(idx, 1);
    selectedId = instances.length > 0 ? instances[Math.max(0, idx - 1)].id : -1;
    renderSceneList();
    renderInspector();
    renderTimelineMarkers();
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
        renderTimelineMarkers();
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
      keyInstanceIfAuto(it);
    }, (v) => `${Math.round(v)}°`);
    addSlider(inspSlidersEl, 'Scale', 0.1, 3.0, 0.01, it.scale, (v) => {
      it.scale = v;
      keyInstanceIfAuto(it);
      renderSceneList();
    });

    inspMotionEl.innerHTML = '';
    const m = it.motion;
    addSlider(inspMotionEl, 'Crawl', 0, 2.0, 0.05, m.crawl, (v) => { m.crawl = v; keyInstanceIfAuto(it); });
    addSlider(inspMotionEl, 'Attack', 0, 1.0, 0.02, m.attack, (v) => { m.attack = v; keyInstanceIfAuto(it); });
    addSlider(inspMotionEl, 'Stagger', 0, 1.0, 0.02, m.staggerAmt, (v) => { m.staggerAmt = v; keyInstanceIfAuto(it); });
    addSlider(inspMotionEl, 'Death Flat', 0, 0.92, 0.02, m.flatten, (v) => { m.flatten = v; keyInstanceIfAuto(it); });
    addSlider(inspMotionEl, 'Phase', -6.28, 6.28, 0.05, m.phase, (v) => { m.phase = v; keyInstanceIfAuto(it); });
    addSlider(inspMotionEl, 'Turret°', -180, 180, 1, (m.turretAngle * 180) / Math.PI, (deg) => {
      m.turretAngle = (deg * Math.PI) / 180;
      keyInstanceIfAuto(it);
    }, (v) => `${Math.round(v)}°`);
    addSlider(inspMotionEl, 'Idle Sway', 0, 0.25, 0.005, m.idleSway, (v) => { m.idleSway = v; keyInstanceIfAuto(it); }, (v) => v.toFixed(3));
    addSlider(inspMotionEl, 'Idle Freq', 0.5, 14, 0.1, m.idleFreq, (v) => { m.idleFreq = v; keyInstanceIfAuto(it); }, (v) => v.toFixed(1));
  }

  for (const [axis, el] of [['x', inX], ['y', inY], ['z', inZ]]) {
    el.onchange = () => {
      const it = getSelected();
      const v = Number(el.value);
      if (it && Number.isFinite(v)) {
        it[axis] = v;
        keyInstanceIfAuto(it);
      }
    };
  }
  chkAnim.onchange = () => {
    const it = getSelected();
    if (!it) return;
    it.motion.animate = chkAnim.checked;
    keyInstanceIfAuto(it);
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
    document.querySelectorAll('.bar, .panel, .hud, #timeline, #rec-drawer').forEach((n) => {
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

      // Pick nearest hit instance via exact mesh-triangle raycast (with small center fallback for tiny far models).
      const ray = unprojectRay(px, py, rect.width, rect.height, latestInvViewProj);
      let bestId = -1;
      let bestT = Infinity;
      for (const it of instances) {
        const entry = modelCatalog.get(it.modelKey);
        if (!entry) continue;
        const t = hitInstanceMesh(entry.model, ray, it);
        if (t < bestT) { bestT = t; bestId = it.id; }
      }
      if (bestId < 0) {
        let bestD = 20;
        for (const it of instances) {
          const p = projectPoint([it.x, it.y + 0.35 * it.scale, it.z], latestViewProj, rect.width, rect.height);
          if (!p) continue;
          const d = Math.hypot(p.x - px, p.y - py);
          if (d < bestD) { bestD = d; bestId = it.id; }
        }
      }
      if (bestId >= 0) {
        selectedId = bestId;
        renderSceneList();
        renderInspector();
        renderTimelineMarkers();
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
      const moved = instances.find((x) => x.id === dragGizmo.id);
      dragGizmo = null;
      try { canvas.releasePointerCapture(e.pointerId); } catch {}
      if (moved) keyInstanceIfAuto(moved);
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
    if (e.code === 'Space') {
      e.preventDefault();
      tlPlay.click();
      return;
    }
    if (e.code === 'KeyG') setTool('move');
    else if (e.code === 'KeyR') setTool('rotate');
    else if (e.code === 'KeyS') setTool('scale');
    else if (e.code === 'Delete' || e.code === 'Backspace') deleteSelected();
  });

  await loadLibraryReadOnly();
  syncTimelineUI();
  renderTimelineMarkers();

  const startMs = performance.now();
  let lastFrameMs = startMs;
  function frame(nowMs) {
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;
    const t = (nowMs - startMs) / 1000;

    if (tl.playing) {
      tl.time += dt;
      if (tl.time >= tl.duration) {
        if (tl.loop) tl.time %= tl.duration;
        else { tl.time = tl.duration; tl.playing = false; }
      }
      applyTimelineAt(tl.time);
      syncTimelineUI();
    }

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
