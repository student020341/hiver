// Hub MVP scene mounted by sandbox (with stub ports) or the full game (with real transitions/saves).

import { EntityKind, EntityFlag, createWorld, spawnEntity, destroyEntity, packInstancesByKind } from '../../core/ecs.js';
import { expandMapTiles, buildZoneLookup } from '../../core/map.js';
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
import {
  KIND_METRICS,
  populateWorldFromMap,
  countEntitiesByKind,
  getDroneSpawnCost,
  spawnDroneAtStaging,
  issueMoveOrder,
  tickMovement,
  pickEntityAtWorld,
  buildLaunchPayload,
} from '../../core/sim.js';
import {
  createWorldRenderer,
  appendCircleLines,
  appendZoneOutlineLines,
} from '../../core/renderer.js';

// Mount the live Hub WebGPU scene inside container using an already-validated core/map.js map.
export async function mountHubScene({ container, map, assets, initialState = null, econ = null, ports = {} }) {
  const onLaunch = ports.onLaunch || (() => {});
  const onStatus = ports.onStatus || (() => {});
  const txLog = ports.txLog || null;
  const sessionEcon = econ || { freeDroneDebt: 0, freeHiveDebt: 0 };

  const root = document.createElement('div');
  root.className = 'scene-root';

  const canvas = document.createElement('canvas');
  canvas.className = 'scene-canvas';
  root.appendChild(canvas);

  // Compact translucent HUD floating over the full-viewport canvas.
  const hudTop = document.createElement('div');
  hudTop.className = 'hud-pill hud-top-right';
  const statMinerals = document.createElement('span');
  const statDrones = document.createElement('span');
  const statFloor = document.createElement('span');
  hudTop.append(statMinerals, statDrones, statFloor);

  const hudBottom = document.createElement('div');
  hudBottom.className = 'hud-dock';
  const selectionLabel = document.createElement('div');
  selectionLabel.className = 'hud-selection';
  const actionRow = document.createElement('div');
  actionRow.className = 'hud-actions';

  const btnSpawn = document.createElement('button');
  btnSpawn.type = 'button';
  btnSpawn.className = 'hud-btn primary';

  const btnLaunch = document.createElement('button');
  btnLaunch.type = 'button';
  btnLaunch.className = 'hud-btn';
  btnLaunch.textContent = 'Launch Mission 0';

  actionRow.append(btnSpawn, btnLaunch);
  hudBottom.append(selectionLabel, actionRow);

  const hudHint = document.createElement('div');
  hudHint.className = 'hud-hint';
  hudHint.textContent = 'WASD pan · Wheel zoom · Q/E or mid-drag orbit · LMB select · RMB move · B spawn Drone';

  const toast = document.createElement('div');
  toast.className = 'hud-toast hidden';

  root.append(hudTop, hudBottom, hudHint, toast);
  container.appendChild(root);

  const renderer = await createWorldRenderer(canvas, (msg) => onStatus(`GPU error: ${msg}`));
  const tileMap = expandMapTiles(map);
  const zoneLookup = buildZoneLookup(map);
  renderer.setTerrain(tileMap);

  const droneModel = normalizeModel(assets.drone);
  const hiveModel = normalizeModel(assets.hive);
  renderer.registerMesh(EntityKind.DRONE, droneModel, KIND_METRICS[EntityKind.DRONE]);
  renderer.registerMesh(EntityKind.HIVE, hiveModel, KIND_METRICS[EntityKind.HIVE]);

  const world = createWorld(256);
  const startMinerals = initialState && Number.isFinite(initialState.minerals)
    ? Math.max(0, Math.floor(initialState.minerals))
    : map.economy.startingMinerals;
  const sceneState = { bankMinerals: startMinerals };
  populateWorldFromMap(world, map);

  // Locate the central Hub Hive entity so spawning and storage readouts stay bound to it.
  let hiveId = -1;
  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 1 && world.kind[i] === EntityKind.HIVE) {
      hiveId = i;
      break;
    }
  }
  if (hiveId >= 0 && sceneState.bankMinerals > 0) {
    world.stored[hiveId] = sceneState.bankMinerals;
    sceneState.bankMinerals = 0;
  }

  // Spawn returning cutscene entities that march from the staging pad into the Hub Hive and melt into the creep.
  const absorbActors = [];
  if (initialState && initialState.returnCutscene) {
    const rc = initialState.returnCutscene;
    const visDrones = Math.min(rc.drones || 0, 10);
    const visHives = Math.min(rc.hives || 0, 3);
    const padZone = map.zones.find((z) => z.kind === 'staging');
    const padCells = padZone && padZone.cells.length > 0 ? padZone.cells : [[2, 0]];
    const totalVis = visDrones + visHives;
    const [hx, hz] = hiveId >= 0 ? [world.x[hiveId], world.z[hiveId]] : [0, 0];

    // Spawn each visual actor on the staging pad and record its sink animation state.
    let spawned = 0;
    const addActor = (kind, delay) => {
      const [pq, pr] = padCells[spawned % padCells.length];
      const baseAngle = spawned * 2.39996;
      const spread = totalVis > 1 ? 0.2 + (spawned % 4) * 0.14 : 0;
      const px = pq * 1.73205 + pr * 0.86602 + Math.cos(baseAngle) * spread;
      const pz = pr * 1.5 + Math.sin(baseAngle) * spread;
      const actorId = spawnEntity(world, {
        kind,
        flags: 0,
        x: px,
        y: 0,
        z: pz,
        angle: Math.atan2(hx - px, hz - pz),
      });
      absorbActors.push({
        id: actorId,
        kind,
        delay,
        speed: kind === EntityKind.HIVE ? 1.1 : 2.3,
        sinking: false,
        sinkT: 0,
      });
      spawned++;
    };

    for (let i = 0; i < visDrones; i++) addActor(EntityKind.DRONE, i * 0.12);
    for (let i = 0; i < visHives; i++) addActor(EntityKind.HIVE, (visDrones + i) * 0.2);
  }

  // Spawn standby surviving roster Drones waiting at the staging pad (preserving FREE_BASE count).
  const standbyDrones = initialState && Number.isFinite(initialState.standbyDrones)
    ? Math.max(0, Math.floor(initialState.standbyDrones))
    : 0;
  const standbyFreeDrones = initialState && Number.isFinite(initialState.standbyFreeDrones)
    ? Math.max(0, Math.min(standbyDrones, Math.floor(initialState.standbyFreeDrones)))
    : 0;
  let pendingStandbyDrones = absorbActors.length > 0 ? standbyDrones : 0;
  let pendingStandbyFree = absorbActors.length > 0 ? standbyFreeDrones : 0;
  function spawnStandbyBatch(total, freeCount) {
    for (let i = 0; i < total; i++) {
      const res = spawnDroneAtStaging(world, map, hiveId, { bankMinerals: 0 }, null, null);
      if (res.ok) {
        if (i < freeCount) world.flags[res.id] |= EntityFlag.FREE_BASE;
        else world.flags[res.id] &= ~EntityFlag.FREE_BASE;
      }
    }
  }
  if (absorbActors.length === 0 && standbyDrones > 0) {
    spawnStandbyBatch(standbyDrones, standbyFreeDrones);
  }

  let selectedId = hiveId;
  let lastMoveMarker = null;
  let toastTimer = 0;
  let droneInstBuf = new Float32Array(256 * 8);
  let hiveInstBuf = new Float32Array(16 * 8);

  const camera = createRtsCamera({ target: [0.4, 0, 0], yaw: 0.45, pitch: 0.9, dist: 14, boundsRadius: 8 });
  const stagingZone = map.zones.find((z) => z.kind === 'staging') || null;
  let latestInvViewProj = null;

  // Show a short non-blocking status toast in the corner of the scene.
  function showToast(msg, ms = 3200) {
    toast.textContent = msg;
    toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add('hidden'), ms);
  }

  // Refresh HUD counters and button labels to mirror the current ECS state.
  function syncHud() {
    const minerals = hiveId >= 0 ? world.stored[hiveId] : sceneState.bankMinerals;
    const drones = countEntitiesByKind(world, EntityKind.DRONE);
    const cost = getDroneSpawnCost(world, map.economy.freeDroneFloor);

    statMinerals.textContent = `Minerals: ${minerals}`;
    statDrones.textContent = `Drones: ${drones}`;
    statFloor.textContent = `Floor: ${map.economy.freeDroneFloor}`;

    const absorbing = absorbActors.length > 0;
    btnSpawn.textContent = absorbing
      ? 'Absorbing squad…'
      : cost === 0 ? 'Spawn Drone (Free) [B]' : `Spawn Drone (${cost}) [B]`;
    btnSpawn.disabled = absorbing || (cost > 0 && minerals < cost);
    btnLaunch.disabled = absorbing;
    btnLaunch.textContent = drones > 0 ? `Launch Mission 0 (${drones})` : 'Launch Mission 0 (0)';

    if (selectedId >= 0 && world.alive[selectedId] === 1) {
      const m = KIND_METRICS[world.kind[selectedId]];
      selectionLabel.textContent = m ? `${m.label} #${selectedId}` : `Entity #${selectedId}`;
    } else {
      selectionLabel.textContent = 'No selection';
    }
  }

  // Spawn a Drone at the staging pad and briefly select it so movement orders work right away.
  function handleSpawnDrone() {
    const res = spawnDroneAtStaging(world, map, hiveId, sceneState, sessionEcon, txLog);
    if (!res.ok) {
      showToast(res.reason, 2200);
      onStatus(res.reason);
      return;
    }
    selectedId = res.id;
    const msg = res.wasFree ? 'Spawned free floor Drone on staging pad.' : `Spawned Drone (-${res.cost} minerals).`;
    showToast(msg, 2200);
    onStatus(msg);
    syncHud();
  }

  // Emit the outbound squad payload to the host (sandbox logs it; loop/game transitions scenes).
  function handleLaunch() {
    const payload = buildLaunchPayload(world, map, 'missions/mission-0');
    const minerals = hiveId >= 0 ? world.stored[hiveId] : sceneState.bankMinerals;
    let freeDrones = 0;
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 1 && world.kind[i] === EntityKind.DRONE && (world.flags[i] & EntityFlag.FREE_BASE) !== 0) {
        freeDrones++;
      }
    }
    if (payload.totalUnits <= 0) {
      showToast('Spawn a Drone [B] before launching.', 2200);
      return;
    }
    onLaunch({ ...payload, freeDrones, hubMinerals: minerals });
    showToast(`Launch payload: ${payload.totalUnits} unit(s) → ${payload.target}`, 3600);
  }

  btnSpawn.onclick = handleSpawnDrone;
  btnLaunch.onclick = handleLaunch;

  const input = createInputController(canvas, {
    onZoom: (delta) => zoomRtsCamera(camera, delta),
    onOrbit: (dx, dy) => orbitRtsCamera(camera, dx, dy),
    onKey: (code) => {
      if (code === 'KeyB') handleSpawnDrone();
    },
    onClick: (px, py, button) => {
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      const hit = screenToGround(px, py, w, h, latestInvViewProj, 0);
      if (!hit) return;

      if (button === 0) {
        selectedId = pickEntityAtWorld(world, hit[0], hit[2]);
        syncHud();
      } else if (button === 2 && selectedId >= 0) {
        if ((world.flags[selectedId] & EntityFlag.MOBILE) !== 0) {
          const ok = issueMoveOrder(world, selectedId, hit[0], hit[2], tileMap);
          if (ok) {
            lastMoveMarker = { x: hit[0], z: hit[2], ttl: 0.7 };
          } else {
            showToast('Tile not walkable.', 1200);
          }
        }
      }
    },
  });

  // Ensure staging zone lookup stays used cleanly if future rules highlight zone hover.
  void zoneLookup;

  let rafId = 0;
  let lastMs = performance.now();
  let startMs = lastMs;
  let destroyed = false;

  // Main render + simulation loop driven by requestAnimationFrame.
  function frame(nowMs) {
    if (destroyed) return;
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
    lastMs = nowMs;
    const elapsed = (nowMs - startMs) / 1000;

    updateRtsCamera(camera, input.getAxes(), dt);
    tickMovement(world, dt);

    // Advance return-to-Hub creep absorption cutscene actors (walk to Hive, then sink into ground).
    if (absorbActors.length > 0 && hiveId >= 0) {
      const hx = world.x[hiveId];
      const hz = world.z[hiveId];
      let remaining = 0;
      for (const actor of absorbActors) {
        if (actor.id < 0 || world.alive[actor.id] === 0) continue;
        remaining++;
        if (actor.delay > 0) {
          actor.delay -= dt;
          continue;
        }
        if (!actor.sinking) {
          const dx = hx - world.x[actor.id];
          const dz = hz - world.z[actor.id];
          const dist = Math.hypot(dx, dz);
          if (dist <= 0.72) {
            actor.sinking = true;
            world.moveAmt[actor.id] = 0;
          } else {
            const mv = Math.min(dist, actor.speed * dt);
            world.x[actor.id] += (dx / dist) * mv;
            world.z[actor.id] += (dz / dist) * mv;
            world.angle[actor.id] = Math.atan2(dx, dz);
            world.moveAmt[actor.id] = Math.min(1, world.moveAmt[actor.id] + dt * 5);
          }
        } else {
          actor.sinkT += dt * 1.4;
          world.y[actor.id] = -actor.sinkT * 0.75;
          if (actor.sinkT >= 1.0) {
            destroyEntity(world, actor.id);
            actor.id = -1;
            remaining--;
          }
        }
      }
      if (remaining === 0) {
        absorbActors.length = 0;
        if (pendingStandbyDrones > 0) {
          spawnStandbyBatch(pendingStandbyDrones, pendingStandbyFree);
          pendingStandbyDrones = 0;
          pendingStandbyFree = 0;
        }
        syncHud();
        showToast('Returning squad absorbed into Hub creep — ready to redeploy.', 2800);
      }
    }

    // Grow instance packing buffers if entity capacity doubled.
    if (droneInstBuf.length < world.cap * 8) droneInstBuf = new Float32Array(world.cap * 8);
    if (hiveInstBuf.length < world.cap * 8) hiveInstBuf = new Float32Array(world.cap * 8);

    const droneCount = packInstancesByKind(world, EntityKind.DRONE, droneInstBuf);
    const hiveCount = packInstancesByKind(world, EntityKind.HIVE, hiveInstBuf);

    const aspect = Math.max(1, canvas.clientWidth) / Math.max(1, canvas.clientHeight);
    const { viewProj, invViewProj } = getCameraMatrices(camera, aspect, false);
    latestInvViewProj = invViewProj;

    const lines = [];
    if (stagingZone) {
      appendZoneOutlineLines(lines, stagingZone.cells, 0.045, [0.35, 0.85, 0.55, 0.72]);
    }
    if (selectedId >= 0 && world.alive[selectedId] === 1) {
      const m = KIND_METRICS[world.kind[selectedId]];
      const ringR = m ? m.radius : 0.65;
      appendCircleLines(lines, world.x[selectedId], 0.05, world.z[selectedId], ringR, [0.29, 0.87, 0.5, 0.95], 36);
    }
    if (lastMoveMarker) {
      lastMoveMarker.ttl -= dt;
      if (lastMoveMarker.ttl <= 0) {
        lastMoveMarker = null;
      } else {
        const p = lastMoveMarker.ttl / 0.7;
        const r = 0.2 + (1 - p) * 0.45;
        appendCircleLines(lines, lastMoveMarker.x, 0.06, lastMoveMarker.z, r, [0.45, 0.85, 1.0, p], 20);
      }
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

  syncHud();
  if (absorbActors.length > 0 && initialState && initialState.returnCutscene) {
    const rc = initialState.returnCutscene;
    const msg = `Absorbing ${rc.drones}D/${rc.hives}H (+${rc.minerals} minerals) into Hub creep…`;
    showToast(msg, 3400);
    onStatus(msg);
  } else {
    onStatus('Hub MVP active — press B to spawn the free Drone.');
  }
  rafId = requestAnimationFrame(frame);

  return {
    destroy() {
      destroyed = true;
      cancelAnimationFrame(rafId);
      clearTimeout(toastTimer);
      input.destroy();
      renderer.destroy();
      root.remove();
    },
  };
}
