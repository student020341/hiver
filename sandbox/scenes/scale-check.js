// Dev-only sandbox scene for tuning relative asset scales, hex gutter, crystal ring packing,
// and Drone fan-out counts side by side before locking core/sim.js metrics.

import { EntityKind } from '../../core/ecs.js';
import { HEX_RADIUS, hexToWorld } from '../../core/hex.js';
import { expandMapTiles } from '../../core/map.js';
import { normalizeModel } from '../../core/model.js';
import {
  createRtsCamera,
  updateRtsCamera,
  zoomRtsCamera,
  orbitRtsCamera,
  getCameraMatrices,
} from '../../core/camera.js';
import { createInputController } from '../../core/input.js';
import { createWorldRenderer, appendZoneOutlineLines } from '../../core/renderer.js';

// Compute packed crystal offsets inside 1 hex (1=center, 2..6=outer ring, 7=center+6 ring).
function buildCrystalOffsets(count, ringR) {
  const pts = [];
  if (count === 1 || count === 7) pts.push({ x: 0, z: 0, angle: 0.25 });
  const ringCount = count === 7 ? 6 : count === 1 ? 0 : count;
  for (let i = 0; i < ringCount; i++) {
    const a = (i / ringCount) * Math.PI * 2 + Math.PI / 6;
    pts.push({
      x: Math.cos(a) * ringR,
      z: Math.sin(a) * ringR,
      // Slight deterministic yaw jitter keeps packed mineral lines organic.
      angle: a + ((i % 2 === 0 ? 1 : -1) * 0.18),
    });
  }
  return pts;
}

// Compute smooth fan-out Drone positions inside a hex (center + ring or spiral).
function buildDroneOffsets(count, spreadR) {
  const pts = [];
  if (count === 1) return [{ x: 0, z: 0, angle: 0 }];
  const hasCenter = count >= 7;
  if (hasCenter) pts.push({ x: 0, z: 0, angle: 0.5 });
  const ringCount = hasCenter ? count - 1 : count;
  const r = count === 2 ? spreadR * 0.65 : spreadR;
  for (let i = 0; i < ringCount; i++) {
    const a = (i / ringCount) * Math.PI * 2;
    pts.push({ x: Math.cos(a) * r, z: Math.sin(a) * r, angle: a + Math.PI * 0.5 });
  }
  return pts;
}

// Pack a small list of { x, z, angle, phase } items into an 8-float WebGPU instance buffer.
function packSimple(items, out, speed = 0) {
  for (let i = 0; i < items.length; i++) {
    const o = i * 8;
    const it = items[i];
    out[o] = it.x;
    out[o + 1] = 0;
    out[o + 2] = it.z;
    out[o + 3] = it.angle ?? 0;
    out[o + 4] = speed;
    out[o + 5] = 0;
    out[o + 6] = 0;
    out[o + 7] = it.phase ?? (i * 0.9);
  }
  return items.length;
}

// Mount the live scale-check sandbox scene with interactive proportion sliders.
export async function mountScaleCheckScene({ container, map, assets, ports = {} }) {
  const onCopy = ports.onCopy || (() => {});
  const onStatus = ports.onStatus || (() => {});

  const root = document.createElement('div');
  root.className = 'scene-root';

  const canvas = document.createElement('canvas');
  canvas.className = 'scene-canvas';
  root.appendChild(canvas);

  const cfg = {
    hiveScale: 1.15,
    crystalScale: 0.42,
    droneScale: 0.34,
    lingerScale: 0.30,
    deerScale: 0.80,
    hexFill: 0.965,
    crystalCount: 7,
    crystalRingR: 0.54,
    droneCount: 6,
    droneSpreadR: 0.48,
    hiveBright: 0.88,
    droneBright: 1.08,
    previewCrawl: false,
  };

  const panel = document.createElement('div');
  panel.className = 'scale-panel';
  panel.innerHTML = `<div class="scale-title">Scale & Packing Check</div>`;

  const valueLabels = {};
  function addSlider(key, label, min, max, step, onChange) {
    const row = document.createElement('label');
    row.className = 'scale-row';
    const top = document.createElement('div');
    top.className = 'scale-row-top';
    const name = document.createElement('span');
    name.textContent = label;
    const val = document.createElement('span');
    val.className = 'mono';
    val.textContent = String(cfg[key]);
    valueLabels[key] = val;
    top.append(name, val);

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = String(min);
    slider.max = String(max);
    slider.step = String(step);
    slider.value = String(cfg[key]);
    slider.oninput = () => {
      cfg[key] = Number(slider.value);
      val.textContent = step >= 1 ? String(cfg[key]) : cfg[key].toFixed(step < 0.01 ? 3 : 2);
      onChange();
    };
    row.append(top, slider);
    panel.appendChild(row);
  }

  const renderer = await createWorldRenderer(canvas, (msg) => onStatus(`GPU error: ${msg}`));
  const tileMap = expandMapTiles(map);
  const droneModel = normalizeModel(assets.drone);
  const hiveModel = normalizeModel(assets.hive);
  const crystalModel = normalizeModel(assets.mineral);
  const lingerModel = assets.linger ? normalizeModel(assets.linger) : null;
  const deerModel = assets.deer ? normalizeModel(assets.deer) : null;

  function rebuildMeshes() {
    renderer.registerMesh(EntityKind.HIVE, hiveModel, { scale: cfg.hiveScale, brightness: cfg.hiveBright });
    renderer.registerMesh(EntityKind.CRYSTAL, crystalModel, { scale: cfg.crystalScale, brightness: 1.05 });
    renderer.registerMesh(EntityKind.DRONE, droneModel, { scale: cfg.droneScale, brightness: cfg.droneBright });
    if (lingerModel) renderer.registerMesh(EntityKind.LINGER, lingerModel, { scale: cfg.lingerScale, brightness: 1.08 });
    if (deerModel) renderer.registerMesh(EntityKind.DEER, deerModel, { scale: cfg.deerScale, brightness: 1.0 });
  }
  function rebuildTerrain() {
    renderer.setTerrain(tileMap, cfg.hexFill);
  }

  rebuildTerrain();
  rebuildMeshes();

  addSlider('hiveScale', 'Hive scale', 0.6, 1.8, 0.01, rebuildMeshes);
  addSlider('crystalScale', 'Crystal scale', 0.2, 1.0, 0.01, rebuildMeshes);
  addSlider('droneScale', 'Drone scale', 0.16, 0.8, 0.01, rebuildMeshes);
  if (lingerModel) addSlider('lingerScale', 'Linger scale', 0.14, 0.8, 0.01, rebuildMeshes);
  if (deerModel) addSlider('deerScale', 'Deer scale', 0.2, 1.2, 0.01, rebuildMeshes);
  addSlider('hexFill', 'Hex fill (gutter)', 0.86, 1.0, 0.005, rebuildTerrain);
  addSlider('crystalCount', 'Crystal count', 1, 7, 1, () => {});
  addSlider('crystalRingR', 'Crystal ring R', 0.25, 0.82, 0.01, () => {});
  addSlider('droneCount', 'Drone count', 1, 9, 1, () => {});
  addSlider('droneSpreadR', 'Drone spread R', 0.18, 0.78, 0.01, () => {});
  addSlider('hiveBright', 'Hive brightness', 0.6, 1.2, 0.02, rebuildMeshes);
  addSlider('droneBright', 'Drone brightness', 0.6, 1.3, 0.02, rebuildMeshes);

  const crawlLabel = document.createElement('label');
  crawlLabel.className = 'hud-check';
  const crawlChk = document.createElement('input');
  crawlChk.type = 'checkbox';
  crawlChk.checked = cfg.previewCrawl;
  crawlChk.onchange = () => { cfg.previewCrawl = crawlChk.checked; };
  crawlLabel.append(crawlChk, document.createTextNode(' Preview crawl motion'));
  panel.appendChild(crawlLabel);

  const btnCopy = document.createElement('button');
  btnCopy.type = 'button';
  btnCopy.className = 'hud-btn primary';
  btnCopy.textContent = 'Copy Metrics JSON';
  btnCopy.onclick = async () => {
    const out = { hexRadius: HEX_RADIUS, ...cfg };
    const text = JSON.stringify(out, null, 2);
    try { await navigator.clipboard.writeText(text); } catch {}
    onCopy(out);
    onStatus('Metrics copied.');
  };
  panel.appendChild(btnCopy);

  const hudHint = document.createElement('div');
  hudHint.className = 'hud-hint';
  hudHint.textContent = 'Hives (-1,0)/(1,0) · Crystals (0,-2) · Drone (-1,2) · 3 Lingers (0,2) · Deer (1,2)';

  root.append(panel, hudHint);
  container.appendChild(root);

  const camera = createRtsCamera({ target: [0, 0, -0.35], yaw: 0.35, pitch: 0.92, dist: 10.5, boundsRadius: 8 });
  const input = createInputController(canvas, {
    onZoom: (delta) => zoomRtsCamera(camera, delta),
    onOrbit: (dx, dy) => orbitRtsCamera(camera, dx, dy),
  });

  // Reference tile highlights: Hives at (-1,0)/(1,0), corridor Drones (0,0), Crystals (0,-2),
  // and front lineup: Drone (-1,2), Lingers (0,2), Deer (1,2).
  const hiveCells = [[-1, 0], [1, 0]];
  const corridorCell = [0, 0];
  const crystalCell = [0, -2];
  const droneLineCell = [-1, 2];
  const lingerCell = [0, 2];
  const deerCell = [1, 2];

  const hiveBuf = new Float32Array(8 * 8);
  const crystalBuf = new Float32Array(16 * 8);
  const droneBuf = new Float32Array(32 * 8);
  const lingerBuf = new Float32Array(16 * 8);
  const deerBuf = new Float32Array(8 * 8);

  let rafId = 0;
  let lastMs = performance.now();
  let startMs = lastMs;
  let destroyed = false;

  // Render live scale reference formations every frame.
  function frame(nowMs) {
    if (destroyed) return;
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
    lastMs = nowMs;
    const elapsed = (nowMs - startMs) / 1000;

    updateRtsCamera(camera, input.getAxes(), dt);

    const hives = hiveCells.map(([q, r], i) => {
      const [x, z] = hexToWorld(q, r, HEX_RADIUS);
      return { x, z, angle: 0, phase: i * 1.4 };
    });

    const [ccx, ccz] = hexToWorld(crystalCell[0], crystalCell[1], HEX_RADIUS);
    const crystals = buildCrystalOffsets(cfg.crystalCount, cfg.crystalRingR).map((p, i) => ({
      x: ccx + p.x,
      z: ccz + p.z,
      angle: p.angle,
      phase: i * 0.6,
    }));

    const [dcx, dcz] = hexToWorld(corridorCell[0], corridorCell[1], HEX_RADIUS);
    const [dlx, dlz] = hexToWorld(droneLineCell[0], droneLineCell[1], HEX_RADIUS);
    const drones = [
      ...buildDroneOffsets(cfg.droneCount, cfg.droneSpreadR).map((p, i) => ({
        x: dcx + p.x,
        z: dcz + p.z,
        angle: p.angle,
        phase: i * 0.7,
      })),
      // Also show 3 Drones side-by-side biting the front edge of the Crystal hex.
      ...[-0.45, 0, 0.45].map((ox, i) => ({
        x: ccx + ox,
        z: ccz + cfg.crystalRingR + 0.42,
        angle: Math.PI,
        phase: i * 0.5,
      })),
      // Single lone Drone on (0, 2) for clean unobstructed silhouette check.
      { x: dlx, z: dlz, angle: 0.4, phase: 0 },
    ];

    const [lx, lz] = hexToWorld(lingerCell[0], lingerCell[1], HEX_RADIUS);
    const lingItems = lingerModel
      ? [
        { x: lx - 0.34, z: lz + 0.18, angle: 0.3, phase: 0.0 },
        { x: lx + 0.34, z: lz + 0.18, angle: -0.25, phase: 1.9 },
        { x: lx, z: lz - 0.32, angle: 0.1, phase: 3.7 },
      ]
      : [];

    const [drx, drz] = hexToWorld(deerCell[0], deerCell[1], HEX_RADIUS);
    const deerItems = deerModel
      ? [{ x: drx, z: drz, angle: -0.45, phase: 0.5 }]
      : [];

    const crawlSpeed = cfg.previewCrawl ? 1.0 : 0.0;
    const hiveCount = packSimple(hives, hiveBuf, 0);
    const crystalCount = packSimple(crystals, crystalBuf, 0);
    const droneCount = packSimple(drones, droneBuf, crawlSpeed);
    const lingerCount = packSimple(lingItems, lingerBuf, crawlSpeed);
    const deerCount = packSimple(deerItems, deerBuf, crawlSpeed);

    const aspect = Math.max(1, canvas.clientWidth) / Math.max(1, canvas.clientHeight);
    const { viewProj } = getCameraMatrices(camera, aspect, false);

    const lines = [];
    appendZoneOutlineLines(lines, hiveCells, 0.04, [0.98, 0.72, 0.22, 0.75]);
    appendZoneOutlineLines(lines, [corridorCell], 0.04, [0.29, 0.87, 0.5, 0.75]);
    appendZoneOutlineLines(lines, [crystalCell], 0.04, [0.22, 0.88, 1.0, 0.75]);
    appendZoneOutlineLines(lines, [lingerCell], 0.04, [0.76, 0.38, 0.95, 0.75]);
    appendZoneOutlineLines(lines, [deerCell], 0.04, [0.85, 0.55, 0.32, 0.75]);

    const batches = [
      { kind: EntityKind.HIVE, data: hiveBuf, count: hiveCount },
      { kind: EntityKind.CRYSTAL, data: crystalBuf, count: crystalCount },
      { kind: EntityKind.DRONE, data: droneBuf, count: droneCount },
    ];
    if (lingerCount > 0) batches.push({ kind: EntityKind.LINGER, data: lingerBuf, count: lingerCount });
    if (deerCount > 0) batches.push({ kind: EntityKind.DEER, data: deerBuf, count: deerCount });

    renderer.render({
      viewProj,
      time: elapsed,
      batches,
      lineFloats: new Float32Array(lines),
      lightMode: 2,
    });

    rafId = requestAnimationFrame(frame);
  }

  onStatus('Scale check active — tune sliders and click Copy Metrics JSON.');
  rafId = requestAnimationFrame(frame);

  return {
    destroy() {
      destroyed = true;
      cancelAnimationFrame(rafId);
      input.destroy();
      renderer.destroy();
      root.remove();
    },
  };
}
