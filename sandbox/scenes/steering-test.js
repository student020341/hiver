// Dev sandbox scene testing Tier 1 steering: 18 proto Scouts funneling through a 2-Base corridor.

import { EntityKind, EntityFlag, createWorld, spawnEntity, packInstancesByKind, INSTANCE_FLOATS } from '../../core/ecs.js';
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
import { createInputRouter } from '../../core/input-router.js';
import {
  createControlGroups,
  assignControlGroup,
  recallControlGroup,
  mergeControlGroup,
  getPopulatedControlGroups,
  computeGroupCentroid,
  createDoubleTapTracker,
} from '../../core/control-groups.js';
import { KIND_METRICS, pickEntityAtWorld, selectEntitiesInScreenBox } from '../../core/sim.js';
import {
  createSteeringStore,
  assignSteeredGoal,
  tickSteering,
} from '../../core/steering.js';
import {
  createWorldRenderer,
  appendCircleLines,
} from '../../core/renderer.js';

const STATIC_BASE_RADIUS = 0.95;
const SCOUT_STEER_RADIUS = 0.30;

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

  const chkDebug = document.createElement('label');
  chkDebug.className = 'hud-check';
  const debugInput = document.createElement('input');
  debugInput.type = 'checkbox';
  debugInput.checked = true;
  chkDebug.append(debugInput, document.createTextNode(' Paths & clearance'));

  actionRow.append(btnNorth, btnSouth, chkDebug);
  hudDock.append(selectionLabel, actionRow);

  const groupRow = document.createElement('div');
  groupRow.className = 'hud-actions hidden';
  groupRow.style.marginTop = '6px';
  groupRow.style.gap = '4px';
  hudDock.appendChild(groupRow);

  // Sparse mode-gated overlay opened with Tab to verify input-router blocking live.
  const menuOverlay = document.createElement('div');
  menuOverlay.className = 'hidden';
  menuOverlay.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(8,12,18,0.45);z-index:15;';
  const menuCard = document.createElement('div');
  menuCard.style.cssText = 'padding:14px 18px;border:1px solid rgba(148,163,184,0.35);border-radius:10px;background:rgba(15,23,34,0.94);color:#e5edf5;font:13px/1.5 system-ui,sans-serif;max-width:340px;';
  menuCard.innerHTML = '<strong>Quick Menu (Mode: menu)</strong><div style="opacity:0.8;margin-top:6px;">World keys (WASD, Q/E, G/F, 1-9) are blocked while this overlay is open.<br>Ctrl+1-9 assign · 1-9 recall · 2x tap center · Shift+1-9 add<br>Press <b>Tab</b>, <b>X</b>, or <b>Esc</b> to return to world.</div>';
  menuOverlay.appendChild(menuCard);

  const hudHint = document.createElement('div');
  hudHint.className = 'hud-hint';
  hudHint.textContent = 'Ctrl+1-9 assign · 1-9 recall (2x center) · G/F move · Tab menu · Shift+RMB queue';

  root.append(hudDock, hudHint, menuOverlay);
  container.appendChild(root);

  const renderer = await createWorldRenderer(canvas, (msg) => onStatus(`GPU error: ${msg}`));
  const tileMap = expandMapTiles(map);
  renderer.setTerrain(tileMap, 1.0);

  renderer.registerMesh(EntityKind.DRONE, normalizeModel(assets.scout), {
    ...KIND_METRICS[EntityKind.DRONE],
    scale: 0.46,
    radius: 0.34,
    brightness: 1.05,
  });
  renderer.registerMesh(EntityKind.HIVE, normalizeModel(assets.base), {
    ...KIND_METRICS[EntityKind.HIVE],
    scale: 0.65,
    radius: STATIC_BASE_RADIUS,
    brightness: 1.0,
  });

  const world = createWorld(128);
  const steer = createSteeringStore(world);

  // Two static Bases at (-1,0) and (1,0) create a tight 1-hex corridor at (0,0).
  const staticHiveCells = [[-1, 0], [1, 0]];
  const obstacles = [];
  const staticIds = new Set();
  for (const [q, r] of staticHiveCells) {
    const [x, z] = hexToWorld(q, r, HEX_RADIUS);
    const id = spawnEntity(world, { kind: EntityKind.HIVE, flags: EntityFlag.BUILDING, x, y: 0, z });
    staticIds.add(id);
    obstacles.push({ id, x, z, r: STATIC_BASE_RADIUS });
  }

  // 18 proto Scouts fanned out neatly south of the corridor.
  const droneIds = [];
  const [sx, sz] = hexToWorld(-1, 3, HEX_RADIUS);
  for (let i = 0; i < 18; i++) {
    const col = i % 6;
    const row = Math.floor(i / 6);
    const x = sx + col * 0.62;
    const z = sz - row * 0.62;
    const id = spawnEntity(world, { kind: EntityKind.DRONE, flags: EntityFlag.MOBILE, x, y: 0, z, angle: Math.PI });
    steer.radii.set(id, SCOUT_STEER_RADIUS);
    steer.speeds.set(id, 2.5);
    steer.turnRates.set(id, 11.5);
    droneIds.push(id);
  }

  let selectedIds = [...droneIds];
  const controlGroups = createControlGroups();
  const doubleTap = createDoubleTapTracker(320);
  let latestViewProj = null;
  let latestInvViewProj = null;
  let droneInstBuf = new Float32Array(64 * INSTANCE_FLOATS);
  let hiveInstBuf = new Float32Array(16 * INSTANCE_FLOATS);

  const camera = createRtsCamera({ target: [0, 0, 0], yaw: 0.25, pitch: 0.98, dist: 16.5, boundsRadius: 10 });

  // Send selected mobile Scouts toward a target hex cell (optionally queued).
  function sendGroupToCell(ids, q, r, { queue = false } = {}) {
    const [gx, gz] = hexToWorld(q, r, HEX_RADIUS);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (staticIds.has(id)) continue;
      if ((world.flags[id] & EntityFlag.MOBILE) === 0) continue;
      const a = i * 2.39996;
      const rad = ids.length > 1 ? 0.2 + Math.sqrt(i) * 0.28 : 0;
      const tx = gx + Math.cos(a) * rad;
      const tz = gz + Math.sin(a) * rad;
      assignSteeredGoal(world, steer, id, tx, tz, tileMap, obstacles, { queue });
    }
  }

  function syncLabel() {
    const dCount = selectedIds.filter((id) => world.kind[id] === EntityKind.DRONE).length;
    selectionLabel.textContent = `Selected: ${dCount} Scout${dCount === 1 ? '' : 's'}`;
  }

  function renderControlGroups() {
    const populated = getPopulatedControlGroups(controlGroups, world);
    groupRow.innerHTML = '';
    groupRow.classList.toggle('hidden', populated.length === 0);
    for (const { slot, count } of populated) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hud-btn';
      btn.style.padding = '3px 8px';
      btn.textContent = `[${slot}] ${count}`;
      btn.title = `Click to recall group ${slot} (Shift+click to add, double-click to center)`;
      btn.onclick = (ev) => {
        if (ev.shiftKey) {
          selectedIds = mergeControlGroup(controlGroups, slot, selectedIds, world);
          onStatus(`Added group ${slot} to selection.`);
        } else {
          const ids = recallControlGroup(controlGroups, slot, world);
          if (ids.length > 0) {
            selectedIds = ids;
            if (doubleTap.register(slot, performance.now())) {
              const c = computeGroupCentroid(world, ids);
              if (c) { camera.target[0] = c[0]; camera.target[2] = c[1]; }
              onStatus(`Centered on group ${slot}.`);
            } else {
              onStatus(`Recalled group ${slot} (${ids.length}).`);
            }
          }
        }
        syncLabel();
      };
      groupRow.appendChild(btn);
    }
  }

  function sendNorth() {
    sendGroupToCell(droneIds, 0, -3);
    onStatus('Scouts funnel north through (0,0).');
  }
  function sendSouth() {
    sendGroupToCell(droneIds, 0, 3);
    onStatus('Returning south across the corridor.');
  }

  btnNorth.onclick = sendNorth;
  btnSouth.onclick = sendSouth;

  const router = createInputRouter('world');
  const syncOverlay = () => {
    const showMenu = router.isModeActive('menu');
    menuOverlay.classList.toggle('hidden', !showMenu);
  };
  router.registerGlobalKey((code, meta) => {
    if (code === 'Tab') {
      if (meta.event) meta.event.preventDefault();
      if (router.isModeActive('menu')) router.popMode('menu');
      else router.pushMode('menu');
      syncOverlay();
      onStatus(`Input mode: ${router.getActiveMode()}.`);
      return true;
    }
    return false;
  });
  router.registerMode('menu', {
    onKey: (code, meta) => {
      if (code === 'Escape' || code === 'KeyX') {
        if (meta.event) meta.event.preventDefault();
        router.popMode('menu');
        syncOverlay();
        onStatus('Input mode: world.');
        return true;
      }
      return false;
    },
    blockFallthrough: true,
  });
  router.registerMode('world', {
    onKey: (code, meta) => {
      const e = meta.event || {};
      if (code.startsWith('Digit')) {
        const slot = Number(code.slice(5));
        if (slot >= 1 && slot <= 9) {
          if (e.ctrlKey || e.metaKey) {
            if (e.preventDefault) e.preventDefault();
            const saved = assignControlGroup(controlGroups, slot, selectedIds, world);
            renderControlGroups();
            onStatus(saved.length > 0 ? `Assigned ${saved.length} Scout(s) to group ${slot}.` : `Cleared group ${slot}.`);
            return true;
          }
          if (e.shiftKey) {
            selectedIds = mergeControlGroup(controlGroups, slot, selectedIds, world);
            syncLabel();
            onStatus(`Added group ${slot} to selection.`);
            return true;
          }
          const ids = recallControlGroup(controlGroups, slot, world);
          if (ids.length === 0) {
            onStatus(`Group ${slot} is empty (select Scouts + Ctrl+${slot}).`);
            return true;
          }
          selectedIds = ids;
          syncLabel();
          if (doubleTap.register(slot, performance.now())) {
            const c = computeGroupCentroid(world, ids);
            if (c) { camera.target[0] = c[0]; camera.target[2] = c[1]; }
            onStatus(`Centered on group ${slot}.`);
          } else {
            onStatus(`Recalled group ${slot} (${ids.length}).`);
          }
          return true;
        }
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        if (code === 'KeyG') { sendNorth(); return true; }
        if (code === 'KeyF') { sendSouth(); return true; }
      }
      return false;
    },
    onPointer: (type, info) => {
      const { px, py, button, e } = info;
      const hit = screenToGround(px, py, canvas.clientWidth, canvas.clientHeight, latestInvViewProj, 0);
      if (!hit) return false;
      if (type === 'click' && button === 0) {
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
        return true;
      }
      if (type === 'click' && button === 2 && selectedIds.length > 0) {
        const [q, r] = worldToHex(hit[0], hit[2], HEX_RADIUS);
        sendGroupToCell(selectedIds, q, r, { queue: e.shiftKey });
        if (e.shiftKey) onStatus('Queued waypoint added to route.');
        return true;
      }
      return false;
    },
  });

  menuOverlay.onclick = (e) => {
    if (e.target === menuOverlay) {
      router.popMode('menu');
      syncOverlay();
      onStatus('Input mode: world.');
    }
  };

  const input = createInputController(canvas, {
    rightClickOnDown: true,
    isWorldActive: () => router.isModeActive('world'),
    onZoom: (delta) => { if (router.isModeActive('world')) zoomRtsCamera(camera, delta); },
    onOrbit: (dx, dy) => { if (router.isModeActive('world')) orbitRtsCamera(camera, dx, dy); },
    onRawKey: (code, e) => {
      router.dispatchKey(code, { event: e });
    },
    onBoxDrag: (box, e) => {
      if (!router.isModeActive('world')) return;
      dragBoxEl.style.left = `${Math.min(box.x0, box.x1)}px`;
      dragBoxEl.style.top = `${Math.min(box.y0, box.y1)}px`;
      dragBoxEl.style.width = `${Math.abs(box.x1 - box.x0)}px`;
      dragBoxEl.style.height = `${Math.abs(box.y1 - box.y0)}px`;
      dragBoxEl.classList.toggle('include-buildings', e.altKey);
      dragBoxEl.classList.remove('hidden');
    },
    onBoxEnd: (box, e) => {
      dragBoxEl.classList.add('hidden');
      if (!router.isModeActive('world') || !latestViewProj) return;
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
      router.dispatchPointer('click', { px, py, button, e });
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
    // Subtle clearance rings around the two static Bases.
    for (const o of obstacles) {
      appendCircleLines(lines, o.x, 0.04, o.z, o.r, [0.68, 0.28, 0.72, 0.65], 32);
    }

    if (debugInput.checked) {
      // Draw active waypoint paths for Scouts.
      steer.paths.forEach((id, path) => {
        if (!path || path.length === 0) return;
        const col = [0.22, 0.88, 1.0, 0.35];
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
      const r = SCOUT_STEER_RADIUS + 0.08;
      const col = [0.29, 0.87, 0.5, 0.9];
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
