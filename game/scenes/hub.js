// Unified Hub scene with vertical resource HUD, Drone + Linger recruitment, 2-mission selector,
// and returning-squad creep-absorption cutscene (Drones, Lingers, and Field Hives).

import { EntityKind, EntityFlag, createWorld, spawnEntity, destroyEntity, packInstancesByKind, INSTANCE_FLOATS } from '../../core/ecs.js';
import { HEX_RADIUS, hexToWorld } from '../../core/hex.js';
import { projectPoint } from '../../core/math.js';
import { expandMapTiles } from '../../core/map.js';
import { normalizeModel } from '../../core/model.js';
import { recordTx } from '../../core/txlog.js';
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
  LINGER_COST,
  KIND_METRICS,
  populateWorldFromMap,
  countEntitiesByKind,
  getDroneSpawnCost,
  spawnDroneAtStaging,
  absorbUnitIntoHive,
  findOpenZonePoint,
  issueMoveOrder,
  tickMovement,
  pickEntityAtWorld,
  selectEntitiesInScreenBox,
  DRONE_COST,
  HIVE_STORAGE_CAP,
} from '../../core/sim.js';
import {
  createWorldRenderer,
  appendCircleLines,
  appendZoneOutlineLines,
} from '../../core/renderer.js';

// Format large resource counts compactly (k/m/b past 4 digits).
function fmtNum(n) {
  const v = Math.floor(n || 0);
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(1)}b`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}m`;
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

// Mount the live Hub WebGPU scene inside container using a validated core/map.js map.
export async function mountHubScene({ container, map, assets, initialState = null, econ = null, missions = null, unlockedCombat = true, ports = {} }) {
  const onLaunch = ports.onLaunch || (() => {});
  const onGuideEvent = ports.onGuideEvent || (() => {});
  const registerGuideTargets = ports.registerGuideTargets || (() => {});
  const isInputBlocked = ports.isInputBlocked || (() => false);
  const onStatus = ports.onStatus || (() => {});
  const txLog = ports.txLog || null;
  const sessionEcon = econ || {};

  const missionList = Array.isArray(missions) && missions.length > 0
    ? missions
    : [{ id: 'missions/mission-0', label: 'Crystal Drop' }];

  const root = document.createElement('div');
  root.className = 'scene-root';

  const canvas = document.createElement('canvas');
  canvas.className = 'scene-canvas';
  root.appendChild(canvas);

  const dragBoxEl = document.createElement('div');
  dragBoxEl.className = 'drag-select-box hidden';
  root.appendChild(dragBoxEl);

  const orbLayer = document.createElement('div');
  orbLayer.className = 'orb-layer';
  root.appendChild(orbLayer);

  // Vertical tabular-nums resource stack matching the unified demo HUD.
  const resStack = document.createElement('div');
  resStack.className = 'res-stack';
  const rowCrystal = document.createElement('div');
  rowCrystal.className = 'res-row';
  const rowMeat = document.createElement('div');
  rowMeat.className = 'res-row';
  const rowSquad = document.createElement('div');
  rowSquad.className = 'res-row';
  const rowFloor = document.createElement('div');
  rowFloor.className = 'res-row';
  resStack.append(rowCrystal, rowMeat, rowSquad, rowFloor);

  const hudBottom = document.createElement('div');
  hudBottom.className = 'hud-dock';
  const selectionLabel = document.createElement('div');
  selectionLabel.className = 'hud-selection';
  const actionRow = document.createElement('div');
  actionRow.className = 'hud-actions';

  const btnSpawnDrone = document.createElement('button');
  btnSpawnDrone.type = 'button';
  btnSpawnDrone.className = 'hud-btn primary';

  const btnSpawnLinger = document.createElement('button');
  btnSpawnLinger.type = 'button';
  btnSpawnLinger.className = 'hud-btn primary';
  btnSpawnLinger.textContent = `Spawn Linger (${LINGER_COST}C) [L]`;

  const btnAbsorb = document.createElement('button');
  btnAbsorb.type = 'button';
  btnAbsorb.className = 'hud-btn hidden';
  btnAbsorb.textContent = 'Absorb [V]';

  const btnRedeploy = document.createElement('button');
  btnRedeploy.type = 'button';
  btnRedeploy.className = 'hud-btn hidden';
  btnRedeploy.textContent = 'Redeploy';

  const missionSelect = document.createElement('select');
  missionSelect.className = 'hud-select';
  for (const m of missionList) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label;
    missionSelect.appendChild(opt);
  }
  if (missionList.length === 1) missionSelect.classList.add('hidden');

  const btnLaunch = document.createElement('button');
  btnLaunch.type = 'button';
  btnLaunch.className = 'hud-btn warn';

  // Bottom-left dock holds only Hub unit creation / selected-unit actions.
  actionRow.append(btnSpawnDrone);
  if (assets.linger && unlockedCombat) actionRow.append(btnSpawnLinger);
  actionRow.append(btnAbsorb);
  hudBottom.append(selectionLabel, actionRow);

  // Global Hub deployment actions live inside Master Tray -> Actions [A].
  const globalActionsEl = document.createElement('div');
  globalActionsEl.className = 'gh-btn-row';
  globalActionsEl.append(btnRedeploy, missionSelect, btnLaunch);

  const hudHint = document.createElement('div');
  hudHint.className = 'hud-hint';
  hudHint.textContent = unlockedCombat
    ? 'Tab: Menu · B/L: spawn · RMB: orders'
    : 'Tab: Menu · B: spawn · RMB: orders';

  const toast = document.createElement('div');
  toast.className = 'hud-toast hidden';

  root.append(resStack, hudBottom, hudHint, toast);
  container.appendChild(root);

  const renderer = await createWorldRenderer(canvas, (msg) => onStatus(`GPU error: ${msg}`));
  const tileMap = expandMapTiles(map);
  renderer.setTerrain(tileMap, 1.0);

  renderer.registerMesh(EntityKind.DRONE, normalizeModel(assets.drone), KIND_METRICS[EntityKind.DRONE]);
  renderer.registerMesh(EntityKind.HIVE, normalizeModel(assets.hive), KIND_METRICS[EntityKind.HIVE]);
  if (assets.linger) {
    renderer.registerMesh(EntityKind.LINGER, normalizeModel(assets.linger), KIND_METRICS[EntityKind.LINGER]);
  }

  const world = createWorld(256);
  const startMinerals = initialState && Number.isFinite(initialState.minerals)
    ? Math.max(0, Math.floor(initialState.minerals))
    : map.economy.startingMinerals;
  const startMeat = initialState && Number.isFinite(initialState.meat)
    ? Math.max(0, Math.floor(initialState.meat))
    : 0;
  const sceneState = { bankMinerals: startMinerals, bankMeat: startMeat };
  populateWorldFromMap(world, map);

  let hiveId = -1;
  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 1 && world.kind[i] === EntityKind.HIVE) { hiveId = i; break; }
  }
  if (hiveId >= 0 && sceneState.bankMinerals > 0) {
    world.stored[hiveId] = sceneState.bankMinerals;
    sceneState.bankMinerals = 0;
  }

  // Hold back newly returned Crystal/Meat visually so HUD counts up only as flying orbs land in the Hive.
  const rcInfo = initialState && initialState.returnCutscene ? initialState.returnCutscene : null;
  const pendingGainC = rcInfo ? Math.max(0, Math.floor(rcInfo.minerals || 0)) : 0;
  const pendingGainM = rcInfo ? Math.max(0, Math.floor(rcInfo.meat || 0)) : 0;
  let dispMinerals = Math.max(0, startMinerals - pendingGainC);
  let dispMeat = Math.max(0, startMeat - pendingGainM);
  const orbs = [];

  // Spawn returning cutscene actors (Drones, Lingers, Hives) marching off the pad into the Hub creep.
  const absorbActors = [];
  if (rcInfo) {
    const rc = rcInfo;
    const visDrones = Math.min(rc.drones || 0, 10);
    const visLingers = Math.min(rc.lingers || 0, 10);
    const visHives = Math.min(rc.hives || 0, 3);
    const padZone = map.zones.find((z) => z.kind === 'staging');
    const padCells = padZone && padZone.cells.length > 0 ? padZone.cells : [[2, 0]];
    const [hx, hz] = hiveId >= 0 ? [world.x[hiveId], world.z[hiveId]] : [0, 0];

    let spawned = 0;
    const addActor = (kind, delay) => {
      const [pq, pr] = padCells[spawned % padCells.length];
      const [bx, bz] = hexToWorld(pq, pr, HEX_RADIUS);
      const a = spawned * 2.39996;
      const spread = 0.22 + (spawned % 4) * 0.14;
      const px = bx + Math.cos(a) * spread;
      const pz = bz + Math.sin(a) * spread;
      const actorId = spawnEntity(world, { kind, flags: 0, x: px, y: 0, z: pz, angle: Math.atan2(hx - px, hz - pz) });
      absorbActors.push({
        id: actorId,
        kind,
        delay,
        speed: kind === EntityKind.HIVE ? 1.1 : kind === EntityKind.LINGER ? 2.9 : 2.3,
        sinking: false,
        sinkT: 0,
        emittedOrbs: false,
      });
      spawned++;
    };
    for (let i = 0; i < visDrones; i++) addActor(EntityKind.DRONE, i * 0.1);
    for (let i = 0; i < visLingers; i++) addActor(EntityKind.LINGER, (visDrones + i) * 0.09);
    for (let i = 0; i < visHives; i++) addActor(EntityKind.HIVE, (visDrones + visLingers + i) * 0.18);
  }

  // Spawn colored parabolic orbs flying from an absorbing actor straight into the central Hub Hive.
  function spawnResourceOrbs(actorX, actorZ, amountC, amountM) {
    const pushBatch = (kind, total, maxOrbs, color) => {
      if (total <= 0) return;
      const count = Math.min(maxOrbs, Math.max(1, Math.ceil(total / 10)));
      const perOrb = Math.floor(total / count);
      let rem = total - perOrb * count;
      for (let i = 0; i < count; i++) {
        const val = perOrb + (rem > 0 ? 1 : 0);
        if (rem > 0) rem--;
        const dot = document.createElement('div');
        dot.className = 'res-orb';
        dot.style.background = color;
        dot.style.boxShadow = `0 0 8px ${color}`;
        orbLayer.appendChild(dot);
        orbs.push({
          el: dot,
          kind,
          val,
          sx: actorX + (Math.random() - 0.5) * 0.35,
          sy: 0.25,
          sz: actorZ + (Math.random() - 0.5) * 0.35,
          t: -i * 0.055,
          dur: 0.48 + Math.random() * 0.14,
          arcH: 0.9 + Math.random() * 0.55,
        });
      }
    };
    pushBatch('crystal', amountC, 4, '#22d3ee');
    pushBatch('meat', amountM, 4, '#d97736');
  }

  // Distribute total incoming Crystal/Meat evenly across the returning visual actors.
  if (absorbActors.length > 0 && (pendingGainC > 0 || pendingGainM > 0)) {
    const n = absorbActors.length;
    const cPer = Math.floor(pendingGainC / n);
    let cRem = pendingGainC - cPer * n;
    const mPer = Math.floor(pendingGainM / n);
    let mRem = pendingGainM - mPer * n;
    for (const a of absorbActors) {
      a.gainC = cPer + (cRem > 0 ? 1 : 0);
      if (cRem > 0) cRem--;
      a.gainM = mPer + (mRem > 0 ? 1 : 0);
      if (mRem > 0) mRem--;
    }
  }

  // Spawn standby surviving roster units waiting on the staging pad.
  const standbyDrones = initialState && Number.isFinite(initialState.standbyDrones) ? Math.max(0, Math.floor(initialState.standbyDrones)) : 0;
  const standbyFreeDrones = initialState && Number.isFinite(initialState.standbyFreeDrones) ? Math.max(0, Math.min(standbyDrones, Math.floor(initialState.standbyFreeDrones))) : 0;
  const standbyLingers = initialState && Number.isFinite(initialState.standbyLingers) ? Math.max(0, Math.floor(initialState.standbyLingers)) : 0;
  let pendingStandby = absorbActors.length > 0 ? { drones: standbyDrones, free: standbyFreeDrones, lingers: standbyLingers } : null;

  function spawnStandbyBatch(dTotal, dFree, lTotal) {
    // Returning standby Drones are already owned/paid for — spawn directly without charging Hub storage.
    for (let i = 0; i < dTotal; i++) {
      const [x, z] = findOpenZonePoint(world, map, 'staging');
      const a = i * 2.39996;
      const r = dTotal > 1 ? 0.22 + (i % 4) * 0.14 : 0;
      const flags = EntityFlag.MOBILE | (i < dFree ? EntityFlag.FREE_BASE : 0);
      spawnEntity(world, {
        kind: EntityKind.DRONE,
        flags,
        x: x + Math.cos(a) * r,
        y: 0,
        z: z + Math.sin(a) * r,
        angle: Math.PI * 0.5,
      });
    }
    for (let i = 0; i < lTotal; i++) {
      const [x, z] = findOpenZonePoint(world, map, 'staging');
      const a = (i + dTotal) * 2.39996;
      const r = 0.28 + ((i + dTotal) % 4) * 0.14;
      spawnEntity(world, { kind: EntityKind.LINGER, flags: EntityFlag.MOBILE, x: x + Math.cos(a) * r, y: 0, z: z + Math.sin(a) * r, angle: Math.PI * 0.5 });
    }
  }
  if (!pendingStandby && (standbyDrones > 0 || standbyLingers > 0)) {
    spawnStandbyBatch(standbyDrones, standbyFreeDrones, standbyLingers);
  }

  // Deliberate Redeploy preset from the last returned squad (spawns only if player can afford it).
  const lastReturned = initialState && initialState.lastReturnedSquad
    ? {
      drones: Math.max(0, Math.floor(initialState.lastReturnedSquad.drones || 0)),
      lingers: Math.max(0, Math.floor(initialState.lastReturnedSquad.lingers || 0)),
    }
    : null;

  let selectedIds = hiveId >= 0 ? [hiveId] : [];
  let lastMoveMarker = null;
  let toastTimer = 0;
  let droneInstBuf = new Float32Array(256 * INSTANCE_FLOATS);
  let lingerInstBuf = new Float32Array(128 * INSTANCE_FLOATS);
  let hiveInstBuf = new Float32Array(16 * INSTANCE_FLOATS);

  const camera = createRtsCamera({ target: [0.4, 0, 0], yaw: 0.45, pitch: 0.9, dist: 14, boundsRadius: 8 });
  const stagingZone = map.zones.find((z) => z.kind === 'staging') || null;
  let latestViewProj = null;
  let latestInvViewProj = null;

  function showToast(msg, ms = 2800) {
    toast.textContent = msg;
    toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add('hidden'), ms);
  }

  function currentMinerals() {
    return hiveId >= 0 ? world.stored[hiveId] : sceneState.bankMinerals;
  }

  // Calculate exact mineral cost to redeploy lastReturned accounting for the free-1 Drone floor.
  function getRedeployCost() {
    if (!lastReturned || (lastReturned.drones + lastReturned.lingers) === 0) return null;
    const curDrones = countEntitiesByKind(world, EntityKind.DRONE);
    const freeSlots = Math.max(0, map.economy.freeDroneFloor - curDrones);
    const paidDrones = Math.max(0, lastReturned.drones - freeSlots);
    return paidDrones * DRONE_COST + lastReturned.lingers * LINGER_COST;
  }

  function pruneSelection() {
    selectedIds = selectedIds.filter((id) => id >= 0 && id < world.highWater && world.alive[id] === 1);
  }

  function syncHud() {
    pruneSelection();
    const minerals = currentMinerals();
    const drones = countEntitiesByKind(world, EntityKind.DRONE);
    const lingers = countEntitiesByKind(world, EntityKind.LINGER);
    const cost = getDroneSpawnCost(world, map.economy.freeDroneFloor);
    const absorbing = absorbActors.length > 0 || orbs.length > 0;
    const redeployCost = getRedeployCost();
    const shownC = absorbing ? dispMinerals : minerals;
    const shownM = absorbing ? dispMeat : sceneState.bankMeat;

    rowCrystal.innerHTML = `<span class="res-label">Crystal</span><span class="res-val${absorbing && pendingGainC > 0 ? ' counting-c' : ''}">${fmtNum(shownC)}</span>`;
    rowMeat.innerHTML = `<span class="res-label">Meat</span><span class="res-val${absorbing && pendingGainM > 0 ? ' counting-m' : ''}">${fmtNum(shownM)}</span>`;
    rowSquad.innerHTML = `<span class="res-label">Squad</span><span class="res-val">${drones}D · ${lingers}L</span>`;
    rowFloor.innerHTML = `<span class="res-label">Floor</span><span class="res-val">${map.economy.freeDroneFloor} Drone</span>`;

    btnSpawnDrone.textContent = absorbing ? 'Absorbing…' : (cost === 0 ? 'Drone (Free) [B]' : `Drone (${cost}C) [B]`);
    btnSpawnDrone.disabled = absorbing || (cost > 0 && minerals < cost);
    btnSpawnLinger.disabled = absorbing || !assets.linger || minerals < LINGER_COST;
    btnRedeploy.classList.toggle('hidden', absorbing || redeployCost === null);
    if (redeployCost !== null) {
      btnRedeploy.textContent = `Redeploy ${lastReturned.drones}D/${lastReturned.lingers}L (${redeployCost}C)`;
      btnRedeploy.disabled = minerals < redeployCost;
    }
    btnLaunch.disabled = absorbing;
    btnLaunch.textContent = `Launch (${drones}D/${lingers}L)`;

    const selUnits = selectedIds.filter((id) => world.kind[id] === EntityKind.DRONE || world.kind[id] === EntityKind.LINGER);
    btnAbsorb.classList.toggle('hidden', absorbing || selUnits.length === 0 || hiveId < 0);
    if (selUnits.length === 1) {
      const uid = selUnits[0];
      const isFree = world.kind[uid] === EntityKind.DRONE && (world.flags[uid] & EntityFlag.FREE_BASE) !== 0;
      const refund = isFree ? 0 : (world.kind[uid] === EntityKind.LINGER ? LINGER_COST : DRONE_COST);
      btnAbsorb.textContent = `Absorb (+${refund}C) [V]`;
      selectionLabel.textContent = `${KIND_METRICS[world.kind[uid]].label} #${uid} (${isFree ? 'Free' : `Paid ${refund}C`})`;
    } else if (selUnits.length > 1) {
      const dC = selUnits.filter((i) => world.kind[i] === EntityKind.DRONE).length;
      const lC = selUnits.filter((i) => world.kind[i] === EntityKind.LINGER).length;
      btnAbsorb.textContent = `Absorb ${selUnits.length} [V]`;
      selectionLabel.textContent = `Selected: ${dC}D · ${lC}L`;
    } else if (selectedIds.length === 1 && world.alive[selectedIds[0]] === 1) {
      const m = KIND_METRICS[world.kind[selectedIds[0]]];
      selectionLabel.textContent = m ? `${m.label} #${selectedIds[0]}` : `Entity #${selectedIds[0]}`;
    } else {
      selectionLabel.textContent = 'Hub Hive ready';
    }
  }

  function handleSpawnDrone() {
    if (absorbActors.length > 0) return;
    const res = spawnDroneAtStaging(world, map, hiveId, sceneState, sessionEcon, txLog);
    if (!res.ok) { showToast(res.reason, 2200); return; }
    selectedIds = [res.id];
    onGuideEvent('spawn_drone');
    showToast(res.wasFree ? 'Spawned free floor Drone.' : `Spawned Drone (-${res.cost}C).`, 1800);
    syncHud();
  }

  function handleSpawnLinger() {
    if (!unlockedCombat || absorbActors.length > 0 || !assets.linger) return;
    const avail = currentMinerals();
    if (avail < LINGER_COST) { showToast(`Need ${LINGER_COST}C (have ${avail}).`, 2000); return; }
    if (hiveId >= 0) world.stored[hiveId] -= LINGER_COST;
    else sceneState.bankMinerals -= LINGER_COST;

    const [x, z] = findOpenZonePoint(world, map, 'staging');
    const a = countEntitiesByKind(world, EntityKind.LINGER) * 2.39996;
    const id = spawnEntity(world, {
      kind: EntityKind.LINGER,
      flags: EntityFlag.MOBILE,
      x: x + Math.cos(a) * 0.28,
      y: 0,
      z: z + Math.sin(a) * 0.28,
      angle: Math.PI * 0.5,
    });
    selectedIds = [id];
    onGuideEvent('spawn_linger');
    recordTx(txLog, 'SPAWN_LINGER', `linger#${id} cost=${LINGER_COST} stored=${currentMinerals()}`);
    showToast(`Spawned Linger (-${LINGER_COST}C).`, 1800);
    syncHud();
  }

  function handleRedeploy() {
    const cost = getRedeployCost();
    if (absorbActors.length > 0 || cost === null) return;
    if (currentMinerals() < cost) { showToast(`Need ${cost}C to redeploy.`, 2200); return; }
    const newIds = [];
    for (let i = 0; i < lastReturned.drones; i++) {
      const r = spawnDroneAtStaging(world, map, hiveId, sceneState, sessionEcon, txLog);
      if (r.ok) newIds.push(r.id);
    }
    for (let i = 0; i < lastReturned.lingers; i++) {
      if (!unlockedCombat || !assets.linger) break;
      if (currentMinerals() < LINGER_COST) break;
      if (hiveId >= 0) world.stored[hiveId] -= LINGER_COST;
      else sceneState.bankMinerals -= LINGER_COST;
      const [x, z] = findOpenZonePoint(world, map, 'staging');
      const a = (i + newIds.length) * 2.39996;
      const id = spawnEntity(world, {
        kind: EntityKind.LINGER,
        flags: EntityFlag.MOBILE,
        x: x + Math.cos(a) * 0.28,
        y: 0,
        z: z + Math.sin(a) * 0.28,
        angle: Math.PI * 0.5,
      });
      newIds.push(id);
    }
    selectedIds = newIds;
    showToast(`Redeployed ${newIds.length} unit(s) (-${cost}C).`, 2200);
    syncHud();
  }

  function handleAbsorb() {
    pruneSelection();
    if (absorbActors.length > 0 || hiveId < 0) return;
    const units = selectedIds.filter((id) => world.kind[id] === EntityKind.DRONE || world.kind[id] === EntityKind.LINGER);
    if (units.length === 0) return;
    let totalRefund = 0;
    let count = 0;
    for (const uid of units) {
      const res = absorbUnitIntoHive(world, uid, hiveId, null, HIVE_STORAGE_CAP, txLog);
      if (res.ok) { totalRefund += res.crystalAdded; count++; }
    }
    if (count > 0) {
      selectedIds = [hiveId];
      showToast(`Absorbed ${count} unit(s) (+${totalRefund}C into Hub).`, 2000);
    }
    syncHud();
  }

  function handleLaunch() {
    if (absorbActors.length > 0) return;
    const drones = countEntitiesByKind(world, EntityKind.DRONE);
    const lingers = countEntitiesByKind(world, EntityKind.LINGER);
    if (drones + lingers <= 0) {
      showToast('Spawn a unit [B/L] before launching.', 2200);
      return;
    }
    let freeDrones = 0;
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 1 && world.kind[i] === EntityKind.DRONE && (world.flags[i] & EntityFlag.FREE_BASE) !== 0) {
        freeDrones++;
      }
    }
    const target = missionSelect.value || missionList[0].id;
    onLaunch({
      from: map.id,
      target,
      drones,
      lingers,
      freeDrones,
      totalUnits: drones + lingers,
      hubMinerals: currentMinerals(),
      hubMeat: sceneState.bankMeat,
    });
  }

  btnSpawnDrone.onclick = handleSpawnDrone;
  btnSpawnLinger.onclick = handleSpawnLinger;
  btnRedeploy.onclick = handleRedeploy;
  btnAbsorb.onclick = handleAbsorb;
  btnLaunch.onclick = handleLaunch;
  missionSelect.onchange = () => {
    onGuideEvent('mission_selected', { id: missionSelect.value });
  };
  registerGuideTargets({
    hub_spawn: () => btnSpawnDrone,
    hub_launch: () => btnLaunch,
    hub_combat_unlock: () => btnSpawnLinger,
    hub_hunt_mission: () => missionSelect,
  }, globalActionsEl);

  const input = createInputController(canvas, {
    rightClickOnDown: true,
    onZoom: (delta) => zoomRtsCamera(camera, delta),
    onOrbit: (dx, dy) => orbitRtsCamera(camera, dx, dy),
    onKey: (code) => {
      if (isInputBlocked()) return;
      if (code === 'KeyB') handleSpawnDrone();
      else if (code === 'KeyL') handleSpawnLinger();
      else if (code === 'KeyV') handleAbsorb();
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
      const found = selectEntitiesInScreenBox(world, box, latestViewProj, canvas.clientWidth, canvas.clientHeight, { includeBuildings: e.altKey });
      selectedIds = e.shiftKey ? [...new Set([...selectedIds, ...found])] : found;
      syncHud();
    },
    onClick: (px, py, button, e) => {
      dragBoxEl.classList.add('hidden');
      const hit = screenToGround(px, py, canvas.clientWidth, canvas.clientHeight, latestInvViewProj, 0);
      if (!hit) return;
      if (button === 0) {
        const picked = pickEntityAtWorld(world, hit[0], hit[2]);
        if (e.shiftKey) {
          if (picked >= 0) selectedIds = selectedIds.includes(picked) ? selectedIds.filter((i) => i !== picked) : [...selectedIds, picked];
        } else {
          selectedIds = picked >= 0 ? [picked] : [];
        }
        syncHud();
      } else if (button === 2 && selectedIds.length > 0) {
        let moved = false;
        for (let i = 0; i < selectedIds.length; i++) {
          const id = selectedIds[i];
          if ((world.flags[id] & EntityFlag.MOBILE) === 0) continue;
          const a = i * 2.39996;
          const r = selectedIds.length > 1 ? 0.25 + Math.sqrt(i) * 0.22 : 0;
          if (issueMoveOrder(world, id, hit[0] + Math.cos(a) * r, hit[2] + Math.sin(a) * r, tileMap)) moved = true;
        }
        if (moved) lastMoveMarker = { x: hit[0], z: hit[2], ttl: 0.7 };
      }
    },
  });

  let rafId = 0;
  let lastMs = performance.now();
  let startMs = lastMs;
  let destroyed = false;

  function frame(nowMs) {
    if (destroyed) return;
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
    lastMs = nowMs;
    const elapsed = (nowMs - startMs) / 1000;

    if (!isInputBlocked()) updateRtsCamera(camera, input.getAxes(), dt);
    tickMovement(world, dt);

    if (absorbActors.length > 0 && hiveId >= 0) {
      const hx = world.x[hiveId];
      const hz = world.z[hiveId];
      let remaining = 0;
      for (const actor of absorbActors) {
        if (actor.id < 0 || world.alive[actor.id] === 0) continue;
        remaining++;
        if (actor.delay > 0) { actor.delay -= dt; continue; }
        if (!actor.sinking) {
          const dx = hx - world.x[actor.id];
          const dz = hz - world.z[actor.id];
          const dist = Math.hypot(dx, dz);
          if (dist <= 0.72) {
            actor.sinking = true;
            world.moveAmt[actor.id] = 0;
            if (!actor.emittedOrbs) {
              actor.emittedOrbs = true;
              spawnResourceOrbs(world.x[actor.id], world.z[actor.id], actor.gainC || 0, actor.gainM || 0);
            }
          }
          else {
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
        if (orbs.length === 0) {
          dispMinerals = currentMinerals();
          dispMeat = sceneState.bankMeat;
          syncHud();
          showToast('Squad absorbed into Hub creep — ready for next drop.', 2600);
        }
      }
    }

    const aspect = Math.max(1, canvas.clientWidth) / Math.max(1, canvas.clientHeight);
    const { viewProj, invViewProj } = getCameraMatrices(camera, aspect, false);
    latestViewProj = viewProj;
    latestInvViewProj = invViewProj;

    // Advance flying resource orbs and increment Hub HUD totals as each orb reaches the Hive spire.
    if (orbs.length > 0 && hiveId >= 0) {
      const tx = world.x[hiveId];
      const ty = 0.85;
      const tz = world.z[hiveId];
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      let landedAny = false;
      for (let i = orbs.length - 1; i >= 0; i--) {
        const orb = orbs[i];
        orb.t += dt / orb.dur;
        if (orb.t < 0) { orb.el.style.opacity = '0'; continue; }
        if (orb.t >= 1) {
          if (orb.kind === 'crystal') dispMinerals = Math.min(currentMinerals(), dispMinerals + orb.val);
          else dispMeat = Math.min(sceneState.bankMeat, dispMeat + orb.val);
          orb.el.remove();
          orbs.splice(i, 1);
          landedAny = true;
          continue;
        }
        const u = orb.t;
        const px = orb.sx + (tx - orb.sx) * u;
        const pz = orb.sz + (tz - orb.sz) * u;
        const py = orb.sy + (ty - orb.sy) * u + Math.sin(u * Math.PI) * orb.arcH;
        const pt = projectPoint([px, py, pz], viewProj, w, h);
        if (pt) {
          orb.el.style.opacity = '1';
          orb.el.style.transform = `translate(${pt.x}px, ${pt.y}px) translate(-50%, -50%)`;
        } else {
          orb.el.style.opacity = '0';
        }
      }
      if (landedAny) {
        if (orbs.length === 0 && absorbActors.length === 0) {
          dispMinerals = currentMinerals();
          dispMeat = sceneState.bankMeat;
          showToast('Squad absorbed into Hub creep — ready for next drop.', 2600);
        }
        syncHud();
      }
    }

    if (droneInstBuf.length < world.cap * INSTANCE_FLOATS) droneInstBuf = new Float32Array(world.cap * INSTANCE_FLOATS);
    if (lingerInstBuf.length < world.cap * INSTANCE_FLOATS) lingerInstBuf = new Float32Array(world.cap * INSTANCE_FLOATS);
    if (hiveInstBuf.length < world.cap * INSTANCE_FLOATS) hiveInstBuf = new Float32Array(world.cap * INSTANCE_FLOATS);

    const droneCount = packInstancesByKind(world, EntityKind.DRONE, droneInstBuf);
    const lingerCount = packInstancesByKind(world, EntityKind.LINGER, lingerInstBuf);
    const hiveCount = packInstancesByKind(world, EntityKind.HIVE, hiveInstBuf);

    const lines = [];
    if (stagingZone) appendZoneOutlineLines(lines, stagingZone.cells, 0.045, [0.35, 0.85, 0.55, 0.72]);
    for (const id of selectedIds) {
      if (id < 0 || id >= world.highWater || world.alive[id] === 0) continue;
      appendCircleLines(lines, world.x[id], 0.05, world.z[id], KIND_METRICS[world.kind[id]]?.radius ?? 0.6, [0.29, 0.87, 0.5, 0.95], 32);
    }
    if (lastMoveMarker) {
      lastMoveMarker.ttl -= dt;
      if (lastMoveMarker.ttl <= 0) lastMoveMarker = null;
      else {
        const p = lastMoveMarker.ttl / 0.7;
        appendCircleLines(lines, lastMoveMarker.x, 0.06, lastMoveMarker.z, 0.2 + (1 - p) * 0.45, [0.45, 0.85, 1.0, p], 20);
      }
    }

    const batches = [
      { kind: EntityKind.HIVE, data: hiveInstBuf, count: hiveCount },
      { kind: EntityKind.DRONE, data: droneInstBuf, count: droneCount },
    ];
    if (lingerCount > 0) batches.push({ kind: EntityKind.LINGER, data: lingerInstBuf, count: lingerCount });

    renderer.render({ viewProj, time: elapsed, batches, lineFloats: lines.length > 0 ? new Float32Array(lines) : null, lightMode: 2 });
    rafId = requestAnimationFrame(frame);
  }

  syncHud();
  if (absorbActors.length > 0 && initialState && initialState.returnCutscene) {
    const rc = initialState.returnCutscene;
    const unlockNote = rc.unlockedCombatNow ? ' — Unlocked Linger [L] & Hunting Ground!' : '';
    const msg = `Absorbing ${rc.drones}D/${rc.lingers || 0}L/${rc.hives}H (+${rc.minerals}C, +${rc.meat || 0}M)${unlockNote}`;
    showToast(msg, rc.unlockedCombatNow ? 4800 : 3200);
    onStatus(msg);
  } else {
    onStatus('Hub ready.');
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
