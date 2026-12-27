// Dev sandbox scene testing Tier 1 steering: 18 Drones funneling through a 2-Hive corridor
// while a wide moving Hive (Ultralisk stand-in) automatically detours around the outside.

import { EntityKind, EntityFlag, EntityState, createWorld, spawnEntity, packInstancesByKind } from '../../core/ecs.js';
import { HEX_RADIUS, hexToWorld, worldToHex } from '../../core/hex.js';
import { expandMapTiles } from '../../core/map.js';
import { normalizeModel } from '../../core/model.js';
import {
  createRtsCamera,
  updateRtsCamera,
  zoomRtsCamera,
  orbitRtsCamera,
  getCameraMatrices,
  screenToGround,
} from '../../core/camera.js';
import { createInputController } from '../../core/input.js';
import { KIND_METRICS, pickEntityAtWorld, selectEntitiesInScreenBox } from '../../core/sim.js';
import {
  createSteeringStore,
  assignSteeredGoal,
  tickSteering,
  isCellClearForRadius,
} from '../../core/steering.js';
import {
  createWorldRenderer,
  appendCircleLines,
  appendZoneOutlineLines,
} from '../../core/renderer.js';

const STATIC_HIVE_RADIUS = 0.95;
const DRONE_STEER_RADIUS = 0.30;
const ULTRA_HIVE_RADIUS = 0.88;

// Mount the live steering & clearance test sandbox inside container.
export async function mountSteeringScene({ container, map, assets, ports = {} }) {
  const onStatus = ports.onStatus || (() => {});

  const root = document.createElement('div');
  root.className = 'scene-root';

  const canvas = document.createElement('canvas');
  canvas.className = 'scene-canvas';
  root.appendChild(canvas);

  const dragBoxEl = document.createElement('div');
  dragBoxEl.className = 'drag-select-box hidden';
  root.appendChild(dragBoxEl);

  const hudDock = document.createElement('div');
  hudDock.className = 'hud-dock';
  const selectionLabel = document.createElement('div');
  selectionLabel.className = 'hud-selection';
  const actionRow = document.createElement('div');
  actionRow.className = 'hud-actions';

  const btnNorth = document.createElement('button');
  btnNorth.type = 'button';
  btnNorth.className = 'hud-btn primary';
  btnNorth.textContent = 'Send All North [G]';

  const btnSouth = document.createElement('button');
  btnSouth.type = 'button';
  btnSouth.className = 'hud-btn';
  btnSouth.textContent = 'Send All South [F]';

  const btnToggleRoot = document.createElement('button');
  btnToggleRoot.type = 'button';
  btnToggleRoot.className = 'hud-btn warn';
  btnToggleRoot.textContent = 'Root Hive [U]';

  const chkDebug = document.createElement('label');
  chkDebug.className = 'hud-check';
  const debugInput = document.createElement('input');
  debugInput.type = 'checkbox';
  debugInput.checked = true;
  chkDebug.append(debugInput, document.createTextNode(' Paths & clearance'));

  actionRow.append(btnNorth, btnSouth, btnToggleRoot, chkDebug);
  hudDock.append(selectionLabel, actionRow);

  const hudHint = document.createElement('div');
  hudHint.className = 'hud-hint';
  hudHint.textContent = 'G/F presets · U root/uproot Hive · Shift+LMB/drag add · Shift+RMB queue path · Q/E orbit';

  root.append(hudDock, hudHint);
  container.appendChild(root);

  const renderer = await createWorldRenderer(canvas, (msg) => onStatus(`GPU error: ${msg}`));
  const tileMap = expandMapTiles(map);
  renderer.setTerrain(tileMap, 0.965);

  renderer.registerMesh(EntityKind.DRONE, normalizeModel(assets.drone), KIND_METRICS[EntityKind.DRONE]);
  renderer.registerMesh(EntityKind.HIVE, normalizeModel(assets.hive), KIND_METRICS[EntityKind.HIVE]);

  const world = createWorld(128);
  const steer = createSteeringStore(world);

  // Two static Hives at (-1,0) and (1,0) create a tight 1-hex corridor at (0,0).
  const staticHiveCells = [[-1, 0], [1, 0]];
  const obstacles = [];
  const staticIds = new Set();
  for (const [q, r] of staticHiveCells) {
    const [x, z] = hexToWorld(q, r, HEX_RADIUS);
    const id = spawnEntity(world, { kind: EntityKind.HIVE, flags: EntityFlag.BUILDING, x, y: 0, z });
    staticIds.add(id);
    obstacles.push({ id, x, z, r: STATIC_HIVE_RADIUS });
  }

  // Wide moving Hive (Ultralisk stand-in) starts uprooted (MOBILE flag on, no creep margin ring).
  const [ux, uz] = hexToWorld(1, 2, HEX_RADIUS);
  const ultraHiveId = spawnEntity(world, {
    kind: EntityKind.HIVE,
    flags: EntityFlag.BUILDING | EntityFlag.MOBILE,
    x: ux,
    y: 0,
    z: uz,
  });
  steer.radii.set(ultraHiveId, ULTRA_HIVE_RADIUS);
  steer.speeds.set(ultraHiveId, 1.35);
  steer.turnRates.set(ultraHiveId, 3.4);
  let ultraRooted = false;

  // 18 Drones fanned out neatly south of the corridor.
  const droneIds = [];
  const [sx, sz] = hexToWorld(-1, 3, HEX_RADIUS);
  for (let i = 0; i < 18; i++) {
    const col = i % 6;
    const row = Math.floor(i / 6);
    const x = sx + col * 0.62;
    const z = sz - row * 0.62;
    const id = spawnEntity(world, { kind: EntityKind.DRONE, flags: EntityFlag.MOBILE, x, y: 0, z, angle: Math.PI });
    steer.radii.set(id, DRONE_STEER_RADIUS);
    steer.speeds.set(id, 2.5);
    steer.turnRates.set(id, 11.5);
    droneIds.push(id);
  }

  // Precompute blocked cells for the wide Hive so debug overlay highlights why it detours.
  const wideBlockedCells = [];
  for (const tile of tileMap.values()) {
    if (!isCellClearForRadius(tile.q, tile.r, ULTRA_HIVE_RADIUS, tileMap, obstacles)) {
      wideBlockedCells.push([tile.q, tile.r]);
    }
  }

  let selectedIds = [...droneIds, ultraHiveId];
  let latestViewProj = null;
  let latestInvViewProj = null;
  let droneInstBuf = new Float32Array(64 * 8);
  let hiveInstBuf = new Float32Array(16 * 8);

  const camera = createRtsCamera({ target: [0, 0, 0], yaw: 0.25, pitch: 0.98, dist: 16.5, boundsRadius: 10 });

  // Send mobile selected units (and uprooted Hive) toward a target hex cell (optionally queued).
  function sendGroupToCell(ids, q, r, { queue = false } = {}) {
    const [gx, gz] = hexToWorld(q, r, HEX_RADIUS);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (staticIds.has(id)) continue;
      if ((world.flags[id] & EntityFlag.MOBILE) === 0) continue;
      if (id === ultraHiveId) {
        assignSteeredGoal(world, steer, id, gx, gz, tileMap, obstacles, { queue });
      } else {
        const a = i * 2.39996;
        const rad = ids.length > 1 ? 0.2 + Math.sqrt(i) * 0.28 : 0;
        const tx = gx + Math.cos(a) * rad;
        const tz = gz + Math.sin(a) * rad;
        assignSteeredGoal(world, steer, id, tx, tz, tileMap, obstacles, { queue });
      }
    }
  }

  // Recompute wide-Hive blocked cells whenever obstacles change (e.g., rooting/uprooting).
  function rebuildWideBlockedCells() {
    wideBlockedCells.length = 0;
    for (const tile of tileMap.values()) {
      if (!isCellClearForRadius(tile.q, tile.r, ULTRA_HIVE_RADIUS, tileMap, obstacles)) {
        wideBlockedCells.push([tile.q, tile.r]);
      }
    }
  }

  // Toggle the wide Hive between Rooted (static + creep margin ring) and Uprooted (mobile + drag-selectable).
  function toggleUltraRoot() {
    ultraRooted = !ultraRooted;
    if (ultraRooted) {
      world.flags[ultraHiveId] &= ~EntityFlag.MOBILE;
      world.state[ultraHiveId] = EntityState.IDLE;
      steer.paths.remove(ultraHiveId);
      obstacles.push({ id: ultraHiveId, x: world.x[ultraHiveId], z: world.z[ultraHiveId], r: STATIC_HIVE_RADIUS });
      onStatus('Wide Hive rooted (stationary + creep margin active, excluded from normal drag).');
    } else {
      world.flags[ultraHiveId] |= EntityFlag.MOBILE;
      const idx = obstacles.findIndex((o) => o.id === ultraHiveId);
      if (idx >= 0) obstacles.splice(idx, 1);
      onStatus('Wide Hive uprooted (mobile, drag-selects alongside Drones).');
    }
    rebuildWideBlockedCells();
    syncLabel();
  }

  function syncLabel() {
    const dCount = selectedIds.filter((id) => world.kind[id] === EntityKind.DRONE).length;
    const hCount = selectedIds.includes(ultraHiveId) ? 1 : 0;
    const modeLabel = ultraRooted ? 'Rooted' : 'Uprooted';
    btnToggleRoot.textContent = ultraRooted ? 'Uproot Hive [U]' : 'Root Hive [U]';
    selectionLabel.textContent = `Selected: ${dCount}D${hCount ? ` + Wide Hive (${modeLabel})` : ''} · Hive: ${modeLabel}`;
  }

  function sendNorth() {
    sendGroupToCell([...droneIds, ultraHiveId], 0, -3);
    onStatus('Swarm funnels through (0,0) · Uprooted Hive detours around outside.');
  }
  function sendSouth() {
    sendGroupToCell([...droneIds, ultraHiveId], 0, 3);
    onStatus('Returning south across the corridor.');
  }

  btnNorth.onclick = sendNorth;
  btnSouth.onclick = sendSouth;
  btnToggleRoot.onclick = toggleUltraRoot;

  const input = createInputController(canvas, {
    onZoom: (delta) => zoomRtsCamera(camera, delta),
    onOrbit: (dx, dy) => orbitRtsCamera(camera, dx, dy),
    onKey: (code) => {
      if (code === 'KeyG') sendNorth();
      else if (code === 'KeyF') sendSouth();
      else if (code === 'KeyU') toggleUltraRoot();
    },
    onBoxDrag: (box, e) => {
      dragBoxEl.style.left = `${Math.min(box.x0, box.x1)}px`;
      dragBoxEl.style.top = `${Math.min(box.y0, box.y1)}px`;
      dragBoxEl.style.width = `${Math.abs(box.x1 - box.x0)}px`;
      dragBoxEl.style.height = `${Math.abs(box.y1 - box.y0)}px`;
      dragBoxEl.classList.toggle('include-buildings', e.altKey);
      dragBoxEl.classList.remove('hidden');
    },
    onBoxEnd: (box, e) => {
      dragBoxEl.classList.add('hidden');
      if (!latestViewProj) return;
      const found = selectEntitiesInScreenBox(
        world,
        box,
        latestViewProj,
        canvas.clientWidth,
        canvas.clientHeight,
        { includeBuildings: e.altKey },
      ).filter((id) => !staticIds.has(id));
      if (e.shiftKey) {
        const merged = new Set(selectedIds);
        for (const id of found) merged.add(id);
        selectedIds = [...merged];
      } else {
        selectedIds = found;
      }
      syncLabel();
    },
    onClick: (px, py, button, e) => {
      dragBoxEl.classList.add('hidden');
      const hit = screenToGround(px, py, canvas.clientWidth, canvas.clientHeight, latestInvViewProj, 0);
      if (!hit) return;
      if (button === 0) {
        const picked = pickEntityAtWorld(world, hit[0], hit[2]);
        const valid = picked >= 0 && !staticIds.has(picked);
        if (e.shiftKey) {
          if (valid) {
            selectedIds = selectedIds.includes(picked)
              ? selectedIds.filter((id) => id !== picked)
              : [...selectedIds, picked];
          }
        } else {
          selectedIds = valid ? [picked] : [];
        }
        syncLabel();
      } else if (button === 2 && selectedIds.length > 0) {
        const [q, r] = worldToHex(hit[0], hit[2], HEX_RADIUS);
        sendGroupToCell(selectedIds, q, r, { queue: e.shiftKey });
        if (e.shiftKey) onStatus('Queued waypoint added to route.');
      }
    },
  });

  let rafId = 0;
  let lastMs = performance.now();
  let startMs = lastMs;
  let destroyed = false;

  // Main render + steering simulation loop.
  function frame(nowMs) {
    if (destroyed) return;
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
    lastMs = nowMs;
    const elapsed = (nowMs - startMs) / 1000;

    updateRtsCamera(camera, input.getAxes(), dt);
    tickSteering(world, steer, obstacles, dt);

    const droneCount = packInstancesByKind(world, EntityKind.DRONE, droneInstBuf);
    const hiveCount = packInstancesByKind(world, EntityKind.HIVE, hiveInstBuf);

    const aspect = Math.max(1, canvas.clientWidth) / Math.max(1, canvas.clientHeight);
    const { viewProj, invViewProj } = getCameraMatrices(camera, aspect, false);
    latestViewProj = viewProj;
    latestInvViewProj = invViewProj;

    const lines = [];
    // Subtle creep-margin rings around the two static Hives telegraphing building clearance.
    for (const o of obstacles) {
      appendCircleLines(lines, o.x, 0.04, o.z, o.r, [0.68, 0.28, 0.72, 0.65], 32);
    }

    if (debugInput.checked) {
      appendZoneOutlineLines(lines, wideBlockedCells, 0.035, [0.98, 0.45, 0.35, 0.35]);
      // Draw active waypoint paths (cyan for Drones, amber for wide Hive stand-in).
      steer.paths.forEach((id, path) => {
        if (!path || path.length === 0) return;
        const col = id === ultraHiveId ? [0.98, 0.75, 0.2, 0.9] : [0.22, 0.88, 1.0, 0.35];
        let px = world.x[id];
        let pz = world.z[id];
        for (const wp of path) {
          lines.push(px, 0.14, pz, col[0], col[1], col[2], col[3], wp[0], 0.14, wp[1], col[0], col[1], col[2], col[3]);
          px = wp[0];
          pz = wp[1];
        }
      });
    }

    for (const id of selectedIds) {
      if (id < 0 || id >= world.highWater || world.alive[id] === 0) continue;
      const r = id === ultraHiveId ? ULTRA_HIVE_RADIUS : DRONE_STEER_RADIUS + 0.08;
      const col = id === ultraHiveId ? [0.98, 0.75, 0.2, 0.95] : [0.29, 0.87, 0.5, 0.9];
      appendCircleLines(lines, world.x[id], 0.05, world.z[id], r, col, 24);
    }

    renderer.render({
      viewProj,
      time: elapsed,
      batches: [
        { kind: EntityKind.HIVE, data: hiveInstBuf, count: hiveCount },
        { kind: EntityKind.DRONE, data: droneInstBuf, count: droneCount },
      ],
      lineFloats: lines.length > 0 ? new Float32Array(lines) : null,
      lightMode: 2,
    });

    rafId = requestAnimationFrame(frame);
  }

  syncLabel();
  // Fire an initial north order after a quick beat so motion reads immediately on load.
  sendNorth();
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
