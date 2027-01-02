// Dev sandbox scene testing M2 cached hex flow fields, LRU reuse, obstacle clearance, and swarm scaling.

import { EntityFlag, createWorld, spawnEntity, destroyEntity, packAllInstances, INSTANCE_FLOATS } from '../../core/ecs.js';
import { HEX_RADIUS, hexToWorld, worldToHex } from '../../core/hex.js';
import { expandMapTiles } from '../../core/map.js';
import { normalizeModel } from '../../core/model.js';
import {
  createSteeringStore,
  assignSteeredGoal,
  assignGroupFlowGoal,
  tickSteering,
} from '../../core/steering.js';
import { appendCircleLines } from '../../core/renderer.js';
import { mountWorldViewport } from '../../core/viewport.js';
import { ProtoKind, PROTO_ARCHETYPES, getProtoRadius } from '../../game/data/proto.js';

// Append directional flow arrows with arrowheads for every reachable cell in field.
function appendFlowFieldLines(out, field, navGrid) {
  if (!field || !field.ready) return;
  const { size } = navGrid;
  const y = 0.06;
  let maxDist = 1;
  for (let i = 0; i < size; i++) {
    if (field.dist[i] > maxDist) maxDist = field.dist[i];
  }

  for (let idx = 0; idx < size; idx++) {
    const d = field.dist[idx];
    if (d < 0) continue;
    const [q, r] = navGrid.indexToQR(idx);
    const [cx, cz] = hexToWorld(q, r, HEX_RADIUS);

    if (d === 0) {
      appendCircleLines(out, cx, y, cz, 0.36, [0.29, 0.96, 0.62, 0.95], 16);
      continue;
    }

    const fx = field.dirX[idx];
    const fz = field.dirZ[idx];
    if (fx === 0 && fz === 0) continue;

    // Fade gently from bright mint near goal to cool cyan farther away.
    const t = Math.min(1, d / maxDist);
    const cr = 0.16 + (1 - t) * 0.16;
    const cg = 0.88 - t * 0.16;
    const cb = 0.68 + t * 0.30;
    const ca = 0.72;

    const sx = cx - fx * 0.24;
    const sz = cz - fz * 0.24;
    const tx = cx + fx * 0.36;
    const tz = cz + fz * 0.36;
    const px = -fz;
    const pz = fx;
    const headLen = 0.16;
    const headHalf = 0.11;

    // Shaft
    out.push(sx, y, sz, cr, cg, cb, ca, tx, y, tz, cr, cg, cb, ca);
    // Arrowhead left wing
    out.push(
      tx, y, tz, cr, cg, cb, ca,
      tx - fx * headLen + px * headHalf, y, tz - fz * headLen + pz * headHalf, cr, cg, cb, ca,
    );
    // Arrowhead right wing
    out.push(
      tx, y, tz, cr, cg, cb, ca,
      tx - fx * headLen - px * headHalf, y, tz - fz * headLen - pz * headHalf, cr, cg, cb, ca,
    );
  }
}

// Mount the live flow-field steering & swarm stress sandbox inside container.
export async function mountSteeringScene({ container, map, assets, ports = {} }) {
  const onStatus = ports.onStatus || (() => {});
  const scoutArch = PROTO_ARCHETYPES[ProtoKind.SCOUT];
  const baseArch = PROTO_ARCHETYPES[ProtoKind.BASE];

  const world = createWorld(256);
  const tileMap = expandMapTiles(map);
  const steer = createSteeringStore(world, tileMap);

  // Two static Bases at (-1,0) and (1,0) form a tight 1-hex corridor at (0,0) flanked by rocks.
  const staticBaseCells = [[-1, 0], [1, 0]];
  const staticIds = new Set();
  for (const [q, r] of staticBaseCells) {
    const [x, z] = hexToWorld(q, r, HEX_RADIUS);
    const id = spawnEntity(world, { kind: ProtoKind.BASE, flags: baseArch.flags, team: 1, x, y: 0, z });
    staticIds.add(id);
    steer.navGrid.addObstacle(id, x, z, baseArch.steerRadius);
  }

  // Precompute clear spawn hexes south of the corridor and all clear cells for scatter bursts.
  const southSpawnCells = [];
  const allClearCells = [];
  for (const tile of tileMap.values()) {
    if (steer.navGrid.isCellClear(tile.q, tile.r, scoutArch.steerRadius)) {
      allClearCells.push([tile.q, tile.r]);
      if (tile.r >= 2) southSpawnCells.push([tile.q, tile.r]);
    }
  }
  southSpawnCells.sort((a, b) => (a[1] - b[1]) || (Math.abs(a[0] + a[1] * 0.5) - Math.abs(b[0] + b[1] * 0.5)));

  // Pick up to 40 spatially spread clear hexes across the entire arena.
  const scatterCells = [];
  const targetScatter = Math.min(40, allClearCells.length);
  const stride = Math.max(1, allClearCells.length / Math.max(1, targetScatter));
  for (let i = 0; i < targetScatter; i++) {
    scatterCells.push(allClearCells[Math.floor(i * stride) % allClearCells.length]);
  }

  const scoutIds = [];
  let selectedIds = [];
  let lastGoalQR = [0, -5];
  let spawnCounter = 0;

  const buffersByKind = new Map([
    [ProtoKind.BASE, new Float32Array(16 * INSTANCE_FLOATS)],
    [ProtoKind.SCOUT, new Float32Array(64 * INSTANCE_FLOATS)],
  ]);

  // Double the Scout instance buffer whenever spawned swarm size exceeds current capacity.
  function ensureScoutBuffer() {
    const needed = Math.max(64, scoutIds.length);
    const cur = buffersByKind.get(ProtoKind.SCOUT);
    const curCap = cur ? Math.floor(cur.length / INSTANCE_FLOATS) : 0;
    if (needed > curCap) {
      let nextCap = Math.max(64, curCap || 64);
      while (nextCap < needed) nextCap *= 2;
      buffersByKind.set(ProtoKind.SCOUT, new Float32Array(nextCap * INSTANCE_FLOATS));
    }
  }

  // Spawn a single Scout entity at world (x, z) with archetype steering properties.
  function spawnScout(x, z, angle = Math.PI) {
    const id = spawnEntity(world, {
      kind: ProtoKind.SCOUT,
      flags: scoutArch.flags,
      team: 1,
      x,
      y: 0,
      z,
      angle,
    });
    steer.radii.set(id, scoutArch.steerRadius);
    steer.masses.set(id, scoutArch.mass);
    steer.speeds.set(id, scoutArch.speed);
    steer.turnRates.set(id, scoutArch.turnRate);
    scoutIds.push(id);
    return id;
  }

  // Destroy all existing Scouts and reset selection to empty.
  function clearScouts() {
    for (let i = 0; i < scoutIds.length; i++) {
      destroyEntity(world, scoutIds[i]);
    }
    scoutIds.length = 0;
    selectedIds = [];
    spawnCounter = 0;
  }

  // Reset the arena to 18 Scouts lined up south of the 2-Base corridor.
  function resetTo18() {
    clearScouts();
    const [sx, sz] = hexToWorld(-2, 4, HEX_RADIUS);
    for (let i = 0; i < 18; i++) {
      const col = i % 6;
      const row = Math.floor(i / 6);
      spawnScout(sx - 1.55 + col * 0.62, sz - row * 0.62, Math.PI);
    }
    ensureScoutBuffer();
    selectedIds = [...scoutIds];
    syncLabel();
    sendNorth();
  }

  // Add count Scouts spread across clear south hex cells and route them to the active goal.
  function addScouts(count) {
    const pool = southSpawnCells.length > 0 ? southSpawnCells : [[0, 4]];
    const newlySpawned = [];
    for (let i = 0; i < count; i++) {
      const cell = pool[spawnCounter % pool.length];
      const ring = Math.floor(spawnCounter / pool.length);
      const a = spawnCounter * 2.39996323;
      const jitter = ring === 0 ? 0.12 : Math.min(0.45, 0.18 + ring * 0.06);
      const [cx, cz] = hexToWorld(cell[0], cell[1], HEX_RADIUS);
      newlySpawned.push(spawnScout(cx + Math.cos(a) * jitter, cz + Math.sin(a) * jitter, Math.PI));
      spawnCounter++;
    }
    ensureScoutBuffer();
    selectedIds = [...scoutIds];
    const [gx, gz] = hexToWorld(lastGoalQR[0], lastGoalQR[1], HEX_RADIUS);
    assignGroupFlowGoal(world, steer, newlySpawned, gx, gz, { spread: true });
    syncLabel();
    updateTelemetry();
    onStatus(`Added ${count} Scouts (${scoutIds.length} total).`);
  }

  // Live top-right telemetry pill (Units | FPS | Peak tick ms | Flow Cache | Pending).
  const telemetry = document.createElement('div');
  telemetry.className = 'hud-pill hud-top-right';
  telemetry.style.cursor = 'pointer';
  telemetry.title = 'Click to reset peak steering ms';
  telemetry.textContent = 'Units: 0 | FPS: -- | Peak: 0.0ms | Cache: 0/48 | Pending: 0 | 0h/0m';

  const hudDock = document.createElement('div');
  hudDock.className = 'hud-dock';
  const selectionLabel = document.createElement('div');
  selectionLabel.className = 'hud-selection';
  const actionRow = document.createElement('div');
  actionRow.className = 'hud-actions';
  actionRow.style.flexWrap = 'wrap';

  const btnNorth = document.createElement('button');
  btnNorth.type = 'button';
  btnNorth.className = 'hud-btn primary';
  btnNorth.textContent = 'Send North [G]';

  const btnSouth = document.createElement('button');
  btnSouth.type = 'button';
  btnSouth.className = 'hud-btn';
  btnSouth.textContent = 'Send South [F]';

  const btnScatter = document.createElement('button');
  btnScatter.type = 'button';
  btnScatter.className = 'hud-btn';
  btnScatter.textContent = 'Scatter 40 Goals';

  const btnAdd100 = document.createElement('button');
  btnAdd100.type = 'button';
  btnAdd100.className = 'hud-btn';
  btnAdd100.textContent = '+100 Scouts';

  const btnAdd500 = document.createElement('button');
  btnAdd500.type = 'button';
  btnAdd500.className = 'hud-btn';
  btnAdd500.textContent = '+500 Scouts';

  const btnReset = document.createElement('button');
  btnReset.type = 'button';
  btnReset.className = 'hud-btn warn';
  btnReset.textContent = 'Reset 18';

  const budgetSelect = document.createElement('select');
  budgetSelect.className = 'hud-select';
  budgetSelect.title = 'Flow-field per-frame cell build budget';
  const budgetOptions = [
    { value: '600', label: 'Spread: 600 cells/f' },
    { value: '250', label: 'Spread: 250 cells/f' },
    { value: '60', label: 'Spread: 60 cells/f' },
    { value: '0', label: 'Sync (Unbounded)' },
  ];
  for (const opt of budgetOptions) {
    const el = document.createElement('option');
    el.value = opt.value;
    el.textContent = opt.label;
    budgetSelect.appendChild(el);
  }

  const chkFlow = document.createElement('label');
  chkFlow.className = 'hud-check';
  const flowInput = document.createElement('input');
  flowInput.type = 'checkbox';
  flowInput.checked = true;
  chkFlow.append(flowInput, document.createTextNode(' Flow Field'));

  const chkRings = document.createElement('label');
  chkRings.className = 'hud-check';
  const ringsInput = document.createElement('input');
  ringsInput.type = 'checkbox';
  ringsInput.checked = true;
  chkRings.append(ringsInput, document.createTextNode(' Clearance Rings'));

  actionRow.append(btnNorth, btnSouth, btnScatter, btnAdd100, btnAdd500, btnReset, budgetSelect, chkFlow, chkRings);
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
  hudHint.textContent = 'Ctrl+1-9 assign · 1-9 recall (2x center) · G/F move · RMB flow goal (Shift queue) · Tab menu';

  let smoothFps = 60;
  let peakTickMs = 0;
  let lastFrameNow = performance.now();
  let telemetryAccum = 0;

  function syncLabel() {
    const count = selectedIds.filter((id) => id >= 0 && id < world.highWater && world.alive[id] === 1 && world.kind[id] === ProtoKind.SCOUT).length;
    selectionLabel.textContent = `Selected: ${count} / ${scoutIds.length} Scout${scoutIds.length === 1 ? '' : 's'}`;
  }

  function updateTelemetry() {
    const stats = steer.flowCache.getStats();
    telemetry.textContent =
      `Units: ${scoutIds.length} | FPS: ${smoothFps.toFixed(0)} | ` +
      `Peak: ${peakTickMs.toFixed(1)}ms | Cache: ${stats.size}/${stats.maxFields} | ` +
      `Pending: ${stats.pending} | ${stats.hits}h/${stats.misses}m`;
  }

  telemetry.onclick = () => {
    peakTickMs = 0;
    updateTelemetry();
    onStatus('Reset peak steering ms.');
  };

  // Route a group of mobile Scouts via a single shared cached flow field.
  function sendGroupToCell(ids, q, r, { queue = false } = {}) {
    lastGoalQR = [q, r];
    const [gx, gz] = hexToWorld(q, r, HEX_RADIUS);
    const mobileIds = ids.filter((id) => !staticIds.has(id) && (world.flags[id] & EntityFlag.MOBILE) !== 0);
    assignGroupFlowGoal(world, steer, mobileIds, gx, gz, { queue, spread: true });
    updateTelemetry();
  }

  function sendNorth() {
    sendGroupToCell(scoutIds, 0, -5);
    onStatus(`${scoutIds.length} Scouts flowing north through corridor (0,0).`);
  }

  function sendSouth() {
    sendGroupToCell(scoutIds, 0, 5);
    onStatus(`${scoutIds.length} Scouts flowing south through corridor (0,0).`);
  }

  // Assign all current Scouts to up to 40 distinct goals on the same frame across two factions.
  function scatter40Goals() {
    if (scoutIds.length === 0 || scatterCells.length === 0) return;
    peakTickMs = 0;
    const goalCount = Math.min(40, scatterCells.length, scoutIds.length);
    for (let i = 0; i < scoutIds.length; i++) {
      const id = scoutIds[i];
      if (staticIds.has(id) || (world.flags[id] & EntityFlag.MOBILE) === 0) continue;
      const [gq, gr] = scatterCells[i % goalCount];
      const [gx, gz] = hexToWorld(gq, gr, HEX_RADIUS);
      const factionId = i % 2 === 0 ? 'proto' : 'red';
      assignSteeredGoal(world, steer, id, gx, gz, { stopRadius: 0.35, factionId });
    }
    updateTelemetry();
    onStatus(`Scattered ${scoutIds.length} Scouts across ${goalCount} goals (proto/red).`);
  }

  btnNorth.onclick = sendNorth;
  btnSouth.onclick = sendSouth;
  btnScatter.onclick = scatter40Goals;
  btnAdd100.onclick = () => addScouts(100);
  btnAdd500.onclick = () => addScouts(500);
  btnReset.onclick = () => {
    peakTickMs = 0;
    resetTo18();
    onStatus('Reset to 18 Scouts.');
  };
  budgetSelect.onchange = () => {
    const val = Number(budgetSelect.value);
    steer.flowCache.setBuildBudget(val);
    peakTickMs = 0;
    updateTelemetry();
    onStatus(val <= 0 ? 'Flow-field budget: Sync (Unbounded).' : `Flow-field budget: ${val} cells/frame.`);
  };

  const viewport = await mountWorldViewport({
    container,
    tileMap,
    hexFill: 1.0,
    cameraOpts: { target: [0, 0, 0], yaw: 0.22, pitch: 1.02, dist: 23.5, boundsRadius: 15 },
    onStatus,
    hooks: {
      getWorld: () => world,
      getSelection: () => selectedIds,
      setSelection: (ids) => {
        selectedIds = ids.filter((id) => !staticIds.has(id));
        syncLabel();
      },
      getPickRadius: (id) => getProtoRadius(world, id),
      selectFilter: (id) => !staticIds.has(id),
      onControlGroupsChanged: () => viewport.renderControlGroupBar(groupRow),
      onWorldKey: (code, meta) => {
        const e = meta.event || {};
        if (!e.ctrlKey && !e.metaKey && !e.altKey) {
          if (code === 'KeyG') { sendNorth(); return true; }
          if (code === 'KeyF') { sendSouth(); return true; }
        }
        return false;
      },
      onLeftClick: (_hitWorld, pickedId, { e }) => {
        const valid = pickedId >= 0 && !staticIds.has(pickedId);
        if (e.shiftKey) {
          if (valid) {
            selectedIds = selectedIds.includes(pickedId)
              ? selectedIds.filter((id) => id !== pickedId)
              : [...selectedIds, pickedId];
          }
        } else {
          selectedIds = valid ? [pickedId] : [];
        }
        syncLabel();
        return true;
      },
      onRightClick: (hitWorld, _pickedId, { e }) => {
        if (selectedIds.length === 0) return false;
        const [q, r] = worldToHex(hitWorld[0], hitWorld[2], HEX_RADIUS);
        sendGroupToCell(selectedIds, q, r, { queue: e.shiftKey });
        if (e.shiftKey) onStatus('Queued shared flow-field waypoint.');
        return true;
      },
      onFrame: (dt) => {
        const now = performance.now();
        const rawDt = Math.max(0.0001, (now - lastFrameNow) * 0.001);
        lastFrameNow = now;
        smoothFps = smoothFps * 0.9 + Math.min(240, 1 / rawDt) * 0.1;

        const tSteer0 = performance.now();
        tickSteering(world, steer, dt);
        const steerMs = performance.now() - tSteer0;
        if (steerMs > peakTickMs) peakTickMs = steerMs;
        ensureScoutBuffer();
        const counts = packAllInstances(world, buffersByKind);

        const lines = [];
        if (flowInput.checked) {
          appendFlowFieldLines(lines, steer.flowCache.getLastField(), steer.navGrid);
        }
        if (ringsInput.checked) {
          for (const o of steer.navGrid.getObstacles()) {
            appendCircleLines(lines, o.x, 0.05, o.z, o.r, [0.78, 0.34, 0.86, 0.72], 32);
            appendCircleLines(lines, o.x, 0.05, o.z, o.r + scoutArch.steerRadius, [0.95, 0.52, 0.24, 0.35], 32);
          }
        }

        const selSegs = selectedIds.length > 200 ? 10 : 18;
        const selR = scoutArch.steerRadius + 0.08;
        for (let i = 0; i < selectedIds.length; i++) {
          const id = selectedIds[i];
          if (id < 0 || id >= world.highWater || world.alive[id] === 0) continue;
          appendCircleLines(lines, world.x[id], 0.05, world.z[id], selR, [0.29, 0.87, 0.5, 0.85], selSegs);
        }

        telemetryAccum += rawDt;
        if (telemetryAccum >= 0.15) {
          telemetryAccum = 0;
          updateTelemetry();
        }

        return {
          batches: [
            { kind: ProtoKind.BASE, data: buffersByKind.get(ProtoKind.BASE), count: counts.get(ProtoKind.BASE) },
            { kind: ProtoKind.SCOUT, data: buffersByKind.get(ProtoKind.SCOUT), count: counts.get(ProtoKind.SCOUT) },
          ],
          lineFloats: lines.length > 0 ? new Float32Array(lines) : null,
          lightMode: 2,
        };
      },
    },
  });

  viewport.renderer.registerMesh(ProtoKind.SCOUT, normalizeModel(assets.scout), {
    scale: scoutArch.scale,
    brightness: scoutArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.BASE, normalizeModel(assets.base), {
    scale: baseArch.scale,
    brightness: baseArch.brightness,
  });

  viewport.root.append(telemetry, hudDock, hudHint, menuOverlay);

  const syncOverlay = () => {
    menuOverlay.classList.toggle('hidden', !viewport.router.isModeActive('menu'));
  };
  viewport.router.registerGlobalKey((code, meta) => {
    if (code === 'Tab') {
      if (meta.event) meta.event.preventDefault();
      if (viewport.router.isModeActive('menu')) viewport.router.popMode('menu');
      else viewport.router.pushMode('menu');
      syncOverlay();
      onStatus(`Input mode: ${viewport.router.getActiveMode()}.`);
      return true;
    }
    return false;
  });
  viewport.router.registerMode('menu', {
    onKey: (code, meta) => {
      if (code === 'Escape' || code === 'KeyX') {
        if (meta.event) meta.event.preventDefault();
        viewport.router.popMode('menu');
        syncOverlay();
        onStatus('Input mode: world.');
        return true;
      }
      return false;
    },
    blockFallthrough: true,
  });
  menuOverlay.onclick = (e) => {
    if (e.target === menuOverlay) {
      viewport.router.popMode('menu');
      syncOverlay();
      onStatus('Input mode: world.');
    }
  };

  resetTo18();
  updateTelemetry();

  return {
    destroy() {
      viewport.destroy();
    },
  };
}
