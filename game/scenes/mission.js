// Mission scene mounted by sandbox (isolated or loop) and the full game (with real extraction/saves).
// Uses Tier 1 steering, explicit Hive Root/Uproot toggling, and capacity/freeDebt-checked Drone absorption.

import { EntityKind, EntityFlag, EntityState, createWorld, spawnEntity, destroyEntity, packInstancesByKind } from '../../core/ecs.js';
import { HEX_RADIUS, hexToWorld, worldToHex } from '../../core/hex.js';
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
  DRONE_COST,
  DRONE_SPEED,
  HIVE_SPEED,
  DRONE_CARGO_CAP,
  HIVE_STORAGE_CAP,
  HARVEST_CHUNK,
  HARVEST_INTERVAL,
  HARVEST_RANGE,
  DEPOSIT_RANGE,
  ABSORB_RANGE,
  KIND_METRICS,
  populateWorldFromMap,
  countEntitiesByKind,
  getDroneSpawnCost,
  getHiveMorphCost,
  spawnDroneFromHive,
  morphDroneToHive,
  revertHiveToDrone,
  absorbDroneIntoHive,
  findNearestHive,
  pickEntityAtWorld,
  selectEntitiesInScreenBox,
  buildExtractPayload,
  isWalkableWorld,
} from '../../core/sim.js';
import {
  createSteeringStore,
  assignSteeredGoal,
  tickSteering,
  pickApproachPoint,
} from '../../core/steering.js';
import {
  createWorldRenderer,
  appendCircleLines,
  appendZoneOutlineLines,
} from '../../core/renderer.js';

const DRONE_STEER_R = 0.30;
const HIVE_STEER_R = 0.88;
const STATIC_HIVE_R = 0.95;
const CRYSTAL_OBS_R = 0.48;

// Mount the live Mission WebGPU scene inside container using a validated core/map.js map.
export async function mountMissionScene({ container, map, assets, initialSquad = null, econ = null, ports = {} }) {
  const onExtract = ports.onExtract || (() => {});
  const onStatus = ports.onStatus || (() => {});
  const txLog = ports.txLog || null;
  const sessionEcon = econ || { freeDroneDebt: 0, freeHiveDebt: 0 };

  const root = document.createElement('div');
  root.className = 'scene-root';

  const canvas = document.createElement('canvas');
  canvas.className = 'scene-canvas';
  root.appendChild(canvas);

  const dragBoxEl = document.createElement('div');
  dragBoxEl.className = 'drag-select-box hidden';
  root.appendChild(dragBoxEl);

  const hudTop = document.createElement('div');
  hudTop.className = 'hud-pill hud-top-right';
  const statCrystal = document.createElement('span');
  const statDrones = document.createElement('span');
  const statHives = document.createElement('span');
  const statPad = document.createElement('span');
  hudTop.append(statCrystal, statDrones, statHives, statPad);

  const hudBottom = document.createElement('div');
  hudBottom.className = 'hud-dock';
  const selectionLabel = document.createElement('div');
  selectionLabel.className = 'hud-selection';
  const actionRow = document.createElement('div');
  actionRow.className = 'hud-actions';

  const btnMorph = document.createElement('button');
  btnMorph.type = 'button';
  btnMorph.className = 'hud-btn primary';
  btnMorph.textContent = 'Morph Hive [M]';

  const btnAbsorb = document.createElement('button');
  btnAbsorb.type = 'button';
  btnAbsorb.className = 'hud-btn';
  btnAbsorb.textContent = 'Absorb [V]';

  const btnRoot = document.createElement('button');
  btnRoot.type = 'button';
  btnRoot.className = 'hud-btn warn';
  btnRoot.textContent = 'Uproot [U]';

  const btnRevert = document.createElement('button');
  btnRevert.type = 'button';
  btnRevert.className = 'hud-btn';
  btnRevert.textContent = 'Revert [R]';

  const btnSpawn = document.createElement('button');
  btnSpawn.type = 'button';
  btnSpawn.className = 'hud-btn primary';
  btnSpawn.textContent = `Spawn (${DRONE_COST}) [B]`;

  const btnSelectAll = document.createElement('button');
  btnSelectAll.type = 'button';
  btnSelectAll.className = 'hud-btn';
  btnSelectAll.textContent = 'Select All';

  const btnExtract = document.createElement('button');
  btnExtract.type = 'button';
  btnExtract.className = 'hud-btn warn';
  btnExtract.textContent = 'Extract [X]';

  const chkPaths = document.createElement('label');
  chkPaths.className = 'hud-check';
  const pathsInput = document.createElement('input');
  pathsInput.type = 'checkbox';
  pathsInput.checked = true;
  chkPaths.append(pathsInput, document.createTextNode(' Paths'));

  actionRow.append(btnMorph, btnAbsorb, btnRoot, btnRevert, btnSpawn, btnSelectAll, btnExtract, chkPaths);
  hudBottom.append(selectionLabel, actionRow);

  const hudHint = document.createElement('div');
  hudHint.className = 'hud-hint';
  hudHint.textContent = 'Shift+LMB/drag add · Shift+RMB queue · M morph · U root/uproot · V absorb · B spawn · X extract';

  const toast = document.createElement('div');
  toast.className = 'hud-toast hidden';

  root.append(hudTop, hudBottom, hudHint, toast);
  container.appendChild(root);

  const renderer = await createWorldRenderer(canvas, (msg) => onStatus(`GPU error: ${msg}`));
  const tileMap = expandMapTiles(map);
  renderer.setTerrain(tileMap, 0.965);

  renderer.registerMesh(EntityKind.DRONE, normalizeModel(assets.drone), KIND_METRICS[EntityKind.DRONE]);
  renderer.registerMesh(EntityKind.HIVE, normalizeModel(assets.hive), KIND_METRICS[EntityKind.HIVE]);
  renderer.registerMesh(EntityKind.CRYSTAL, normalizeModel(assets.mineral), KIND_METRICS[EntityKind.CRYSTAL]);

  const world = createWorld(256);
  const steer = createSteeringStore(world);
  const spawnedIds = populateWorldFromMap(world, map);

  // Register a unit inside the steering SparseSets with its movement weight and turn rate.
  function registerSteered(id, kind) {
    if (kind === EntityKind.DRONE) {
      steer.radii.set(id, DRONE_STEER_R);
      steer.speeds.set(id, DRONE_SPEED);
      steer.turnRates.set(id, 11.5);
    } else if (kind === EntityKind.HIVE) {
      steer.radii.set(id, HIVE_STEER_R);
      steer.speeds.set(id, HIVE_SPEED);
      steer.turnRates.set(id, 3.4);
    }
  }

  // If launched from the Hub with an explicit squad count, match that exact Drone count and FREE_BASE flags.
  if (initialSquad && Number.isFinite(initialSquad.drones)) {
    const desired = Math.max(1, Math.floor(initialSquad.drones));
    const freeCount = Math.max(0, Math.min(desired, Math.floor(initialSquad.freeDrones || 0)));
    const existingDrones = spawnedIds.filter((id) => world.kind[id] === EntityKind.DRONE);
    const anchor = existingDrones.length > 0
      ? [world.x[existingDrones[0]], world.z[existingDrones[0]]]
      : hexToWorld(-2, 1, HEX_RADIUS);
    for (let i = existingDrones.length; i < desired; i++) {
      const a = i * 2.39996;
      const r = 0.25 + Math.sqrt(i) * 0.24;
      const id = spawnEntity(world, {
        kind: EntityKind.DRONE,
        flags: EntityFlag.MOBILE,
        x: anchor[0] + Math.cos(a) * r,
        y: 0,
        z: anchor[1] + Math.sin(a) * r,
      });
      existingDrones.push(id);
      spawnedIds.push(id);
    }
    for (let i = 0; i < existingDrones.length; i++) {
      if (i < freeCount) world.flags[existingDrones[i]] |= EntityFlag.FREE_BASE;
      else world.flags[existingDrones[i]] &= ~EntityFlag.FREE_BASE;
    }
  }

  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 1 && (world.kind[i] === EntityKind.DRONE || world.kind[i] === EntityKind.HIVE)) {
      registerSteered(i, world.kind[i]);
    }
  }

  // Track which Hives are rooted (stationary obstacle + creep margin ring + excluded from normal drag).
  const rootedSet = new Set();
  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 1 && world.kind[i] === EntityKind.HIVE) {
      rootedSet.add(i);
      world.flags[i] &= ~EntityFlag.MOBILE;
    }
  }

  // Build static obstacle disk list from live Crystals and rooted Hives.
  function buildObstacles() {
    const obs = [];
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      if (world.kind[i] === EntityKind.CRYSTAL) {
        obs.push({ id: i, x: world.x[i], z: world.z[i], r: CRYSTAL_OBS_R });
      } else if (world.kind[i] === EntityKind.HIVE && rootedSet.has(i)) {
        obs.push({ id: i, x: world.x[i], z: world.z[i], r: STATIC_HIVE_R });
      }
    }
    return obs;
  }

  let selectedIds = spawnedIds.filter((id) => world.kind[id] === EntityKind.DRONE);
  let orderMarker = null;
  let toastTimer = 0;
  let droneInstBuf = new Float32Array(256 * 8);
  let hiveInstBuf = new Float32Array(64 * 8);
  let crystalInstBuf = new Float32Array(64 * 8);

  const camera = createRtsCamera({ target: [0, 0, 0], yaw: 0.4, pitch: 0.9, dist: 15, boundsRadius: 9 });
  const extractZone = map.zones.find((z) => z.kind === 'extract') || null;
  let latestViewProj = null;
  let latestInvViewProj = null;
  const repathCooldown = new Map();
  const repathSeed = new Map();

  // Compute an open ring-approach point around targetId biased toward droneId's current side.
  function steerToEntityMargin(droneId, targetId, ringDist, obstacles, { queue = false, bumpSeed = false } = {}) {
    const seedBase = repathSeed.get(droneId) ?? droneId;
    const seed = bumpSeed ? seedBase + 1 : seedBase;
    if (bumpSeed) repathSeed.set(droneId, seed);
    const unitR = steer.radii.get(droneId) ?? DRONE_STEER_R;
    const [gx, gz] = pickApproachPoint(
      world.x[droneId],
      world.z[droneId],
      world.x[targetId],
      world.z[targetId],
      ringDist,
      unitR,
      tileMap,
      obstacles,
      seed,
    );
    return assignSteeredGoal(world, steer, droneId, gx, gz, tileMap, obstacles, { queue });
  }

  // Prune dead IDs from the current selection and rootedSet.
  function pruneSelection() {
    selectedIds = selectedIds.filter((id) => id >= 0 && id < world.highWater && world.alive[id] === 1);
    for (const id of rootedSet) {
      if (id < 0 || id >= world.highWater || world.alive[id] === 0) rootedSet.delete(id);
    }
  }

  // Show a short non-blocking feedback toast.
  function showToast(msg, ms = 2600) {
    toast.textContent = msg;
    toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add('hidden'), ms);
  }

  // Sum remaining minerals across all active Crystal nodes.
  function totalCrystalMinerals() {
    let sum = 0;
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 1 && world.kind[i] === EntityKind.CRYSTAL) sum += world.stored[i];
    }
    return sum;
  }

  // Update the selection readout and context action button states.
  function syncHud() {
    pruneSelection();
    const crystalLeft = totalCrystalMinerals();
    const drones = countEntitiesByKind(world, EntityKind.DRONE);
    const hives = countEntitiesByKind(world, EntityKind.HIVE);
    const ext = buildExtractPayload(world, map);

    const padRefund = ext.extracted.paidHives * 50;
    const padTotal = ext.extracted.minerals + padRefund;
    statCrystal.textContent = `Crystal: ${crystalLeft}`;
    statDrones.textContent = `Drones: ${drones}`;
    statHives.textContent = `Hives: ${hives}`;
    statPad.textContent = `On Pad: ${ext.extracted.drones}D/${ext.extracted.hives}H (${padTotal})`;
    statPad.title = `Available (stored/cargo): ${ext.extracted.minerals} | Invested (paid Hive refund): ${padRefund} | Total on extract: ${padTotal}`;

    const singleId = selectedIds.length === 1 ? selectedIds[0] : -1;
    const singleKind = singleId >= 0 ? world.kind[singleId] : EntityKind.NONE;
    const selectedDrones = selectedIds.filter((id) => world.kind[id] === EntityKind.DRONE);
    const freeFloor = map.economy.freeDroneFloor;
    const spawnCost = getDroneSpawnCost(world, freeFloor);
    const morphCost = getHiveMorphCost(world);

    const hasHive = hives > 0;
    const canMorph = singleKind === EntityKind.DRONE;
    const canAbsorb = selectedDrones.length > 0 && hasHive;
    const isSingleHive = singleKind === EntityKind.HIVE;
    const isRooted = isSingleHive && rootedSet.has(singleId);

    btnMorph.classList.toggle('hidden', !canMorph);
    btnMorph.textContent = morphCost === 0 ? 'Morph Hive (Free) [M]' : `Morph Hive (${morphCost}) [M]`;
    btnAbsorb.classList.toggle('hidden', !canAbsorb);
    btnRoot.classList.toggle('hidden', !isSingleHive);
    btnRoot.textContent = isRooted ? 'Uproot [U]' : 'Root [U]';
    btnRevert.classList.toggle('hidden', !isSingleHive);
    btnRevert.disabled = !(isSingleHive && world.stored[singleId] === 0);
    btnSpawn.classList.toggle('hidden', !isSingleHive);
    btnSpawn.textContent = spawnCost === 0 ? 'Spawn (Free) [B]' : `Spawn (${spawnCost}) [B]`;
    btnSpawn.disabled = !(isSingleHive && (spawnCost === 0 || world.stored[singleId] >= spawnCost));
    btnExtract.textContent = `Extract (${padTotal}) [X]`;
    btnExtract.title = `Stored/cargo: ${ext.extracted.minerals} | Paid Hive refund: ${padRefund} | Total: ${padTotal}`;

    if (selectedIds.length === 0) {
      selectionLabel.textContent = 'No selection';
      selectionLabel.title = '';
    } else if (singleKind === EntityKind.DRONE) {
      const stateNames = ['Idle', 'Moving', 'Harvesting', 'Returning', 'Morphing', 'Absorbing'];
      const st = stateNames[world.state[singleId]] || 'Idle';
      const isFree = (world.flags[singleId] & EntityFlag.FREE_BASE) !== 0;
      selectionLabel.textContent = `Drone #${singleId} (${isFree ? 'Free' : 'Paid'}) · ${st} · Cargo ${world.cargo[singleId]}/${DRONE_CARGO_CAP}`;
      selectionLabel.title = `Cargo: ${world.cargo[singleId]} | Absorb refund: ${isFree ? 0 : DRONE_COST}`;
    } else if (isSingleHive) {
      const isFreeMorph = (world.flags[singleId] & EntityFlag.FREE_MORPH) !== 0;
      const morphVal = isFreeMorph ? 0 : 50;
      const totalVal = world.stored[singleId] + morphVal;
      selectionLabel.textContent = `Field Hive #${singleId} (${isRooted ? 'Rooted' : 'Uprooted'} · ${isFreeMorph ? 'Free' : 'Paid 50'}) · Stored ${world.stored[singleId]}/${HIVE_STORAGE_CAP}`;
      selectionLabel.title = `Available: ${world.stored[singleId]} | Invested (morph): ${morphVal} | Total value: ${totalVal}`;
    } else if (singleKind === EntityKind.CRYSTAL) {
      selectionLabel.textContent = `Mineral Crystal #${singleId} · ${world.stored[singleId]} left`;
      selectionLabel.title = '';
    } else {
      const hCount = selectedIds.filter((id) => world.kind[id] === EntityKind.HIVE).length;
      selectionLabel.textContent = `Selected: ${selectedDrones.length} Drone(s)${hCount ? `, ${hCount} Hive(s)` : ''}`;
      selectionLabel.title = '';
    }
  }

  function handleMorph() {
    pruneSelection();
    if (selectedIds.length !== 1 || world.kind[selectedIds[0]] !== EntityKind.DRONE) return;
    const res = morphDroneToHive(world, selectedIds[0], sessionEcon, txLog);
    if (!res.ok) { showToast(res.reason); return; }
    // Newly morphed Field Hives start rooted with their creep-margin ring active.
    rootedSet.add(res.id);
    world.flags[res.id] &= ~EntityFlag.MOBILE;
    registerSteered(res.id, EntityKind.HIVE);
    selectedIds = [res.id];
    const costNote = res.cost > 0 ? ` (-${res.cost} minerals)` : ' (free 1st Hive)';
    const msg = res.transferred > 0
      ? `Morphed Field Hive${costNote}, +${res.transferred} stored.`
      : `Morphed Field Hive${costNote}.`;
    showToast(msg);
    onStatus(msg);
    syncHud();
  }

  function handleToggleRoot() {
    pruneSelection();
    if (selectedIds.length !== 1 || world.kind[selectedIds[0]] !== EntityKind.HIVE) return;
    const id = selectedIds[0];
    if (rootedSet.has(id)) {
      rootedSet.delete(id);
      world.flags[id] |= EntityFlag.MOBILE;
      showToast('Field Hive uprooted (mobile + drag-selectable).', 2000);
    } else {
      rootedSet.add(id);
      world.flags[id] &= ~EntityFlag.MOBILE;
      world.state[id] = EntityState.IDLE;
      steer.paths.remove(id);
      showToast('Field Hive rooted (creep margin active).', 2000);
    }
    syncHud();
  }

  function handleRevert() {
    pruneSelection();
    if (selectedIds.length !== 1 || world.kind[selectedIds[0]] !== EntityKind.HIVE) return;
    const oldId = selectedIds[0];
    const res = revertHiveToDrone(world, oldId, sessionEcon, HIVE_STORAGE_CAP, txLog);
    if (!res.ok) { showToast(res.reason); return; }
    rootedSet.delete(oldId);
    registerSteered(res.id, EntityKind.DRONE);
    selectedIds = [res.id];
    const debtNote = res.debtPaid > 0 ? `, ${res.debtPaid} paid freebie debt` : '';
    showToast(`Reverted Field Hive (+${res.refund} refund${debtNote}).`);
    syncHud();
  }

  function handleSpawn() {
    pruneSelection();
    if (selectedIds.length !== 1 || world.kind[selectedIds[0]] !== EntityKind.HIVE) return;
    const res = spawnDroneFromHive(world, selectedIds[0], map.economy.freeDroneFloor, sessionEcon, txLog);
    if (!res.ok) { showToast(res.reason); return; }
    registerSteered(res.id, EntityKind.DRONE);
    showToast(res.wasFree ? 'Spawned free floor Drone.' : `Spawned Drone (-${res.cost} local Hive minerals).`);
    syncHud();
  }

  // Order selected Drone(s) to approach their targeted Hive (or nearest Hive) and absorb on arrival.
  function handleAbsorb() {
    pruneSelection();
    const drones = selectedIds.filter((id) => world.kind[id] === EntityKind.DRONE);
    if (drones.length === 0) return;

    const obstacles = buildObstacles();
    let ordered = 0;
    for (const id of drones) {
      const existing = world.targetId[id];
      const hasValidHive = existing >= 0
        && world.alive[existing] === 1
        && world.gen[existing] === world.targetGen[id]
        && world.kind[existing] === EntityKind.HIVE;
      const hiveId = hasValidHive ? existing : findNearestHive(world, world.x[id], world.z[id]);
      if (hiveId < 0) continue;

      world.targetId[id] = hiveId;
      world.targetGen[id] = world.gen[hiveId];
      steerToEntityMargin(id, hiveId, ABSORB_RANGE - 0.12, obstacles);
      world.state[id] = EntityState.ABSORB;
      ordered++;
    }
    if (ordered > 0) {
      showToast(`${ordered} Drone(s) moving to absorb into Hive.`, 2000);
      onStatus(`Ordered ${ordered} Drone(s) to absorb.`);
    } else {
      showToast('No Hive available to absorb into.', 2000);
    }
    syncHud();
  }

  function handleSelectAll() {
    const all = [];
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 1 && (world.kind[i] === EntityKind.DRONE || world.kind[i] === EntityKind.HIVE)) {
        all.push(i);
      }
    }
    selectedIds = all;
    showToast(`Selected ${all.length} unit(s)/Hive(s).`, 1600);
    syncHud();
  }

  function handleExtract() {
    const payload = buildExtractPayload(world, map);
    onExtract(payload);
    showToast(
      `Extracted ${payload.extracted.drones}D/${payload.extracted.hives}H (${payload.extracted.minerals} minerals).`,
      3600,
    );
  }

  btnMorph.onclick = handleMorph;
  btnAbsorb.onclick = handleAbsorb;
  btnRoot.onclick = handleToggleRoot;
  btnRevert.onclick = handleRevert;
  btnSpawn.onclick = handleSpawn;
  btnSelectAll.onclick = handleSelectAll;
  btnExtract.onclick = handleExtract;

  const input = createInputController(canvas, {
    onZoom: (delta) => zoomRtsCamera(camera, delta),
    onOrbit: (dx, dy) => orbitRtsCamera(camera, dx, dy),
    onKey: (code) => {
      if (code === 'KeyM') handleMorph();
      else if (code === 'KeyU') handleToggleRoot();
      else if (code === 'KeyV') handleAbsorb();
      else if (code === 'KeyR') handleRevert();
      else if (code === 'KeyB') handleSpawn();
      else if (code === 'KeyX') handleExtract();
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
      );
      if (e.shiftKey) {
        const merged = new Set(selectedIds);
        for (const id of found) merged.add(id);
        selectedIds = [...merged];
      } else {
        selectedIds = found;
      }
      syncHud();
    },
    onClick: (px, py, button, e) => {
      dragBoxEl.classList.add('hidden');
      const hit = screenToGround(px, py, canvas.clientWidth, canvas.clientHeight, latestInvViewProj, 0);
      if (!hit) return;

      if (button === 0) {
        const picked = pickEntityAtWorld(world, hit[0], hit[2]);
        if (e.shiftKey) {
          if (picked >= 0) {
            selectedIds = selectedIds.includes(picked)
              ? selectedIds.filter((id) => id !== picked)
              : [...selectedIds, picked];
          }
        } else {
          selectedIds = picked >= 0 ? [picked] : [];
        }
        syncHud();
      } else if (button === 2) {
        pruneSelection();
        if (selectedIds.length === 0) return;
        const obstacles = buildObstacles();
        const target = pickEntityAtWorld(world, hit[0], hit[2]);

        if (target >= 0 && world.kind[target] === EntityKind.CRYSTAL) {
          let assigned = 0;
          for (const id of selectedIds) {
            if (world.kind[id] !== EntityKind.DRONE) continue;
            world.targetId[id] = target;
            world.targetGen[id] = world.gen[target];
            world.timer[id] = 0;
            steerToEntityMargin(id, target, HARVEST_RANGE - 0.18, obstacles);
            world.state[id] = EntityState.HARVEST;
            assigned++;
          }
          if (assigned > 0) {
            orderMarker = { x: world.x[target], z: world.z[target], color: [0.22, 0.88, 1.0, 1], ttl: 0.7 };
            onStatus(`Harvest order issued to ${assigned} Drone(s).`);
          }
        } else if (target >= 0 && world.kind[target] === EntityKind.HIVE) {
          // Right-clicking a Hive approaches its margin from the unit's side; pressing V upgrades the order to Absorb.
          let assigned = 0;
          const queue = Boolean(e.shiftKey);
          for (let i = 0; i < selectedIds.length; i++) {
            const id = selectedIds[i];
            if (id === target || (world.flags[id] & EntityFlag.MOBILE) === 0) continue;
            world.targetId[id] = target;
            world.targetGen[id] = world.gen[target];
            const ok = steerToEntityMargin(id, target, DEPOSIT_RANGE - 0.12, obstacles, { queue });
            if (ok) assigned++;
          }
          if (assigned > 0) {
            orderMarker = { x: world.x[target], z: world.z[target], color: [0.76, 0.36, 0.88, 1], ttl: 0.7 };
            onStatus(`Heading to Hive #${target} — press V to absorb on arrival.`);
          }
        } else if (isWalkableWorld(hit[0], hit[2], tileMap)) {
          let moved = 0;
          const queue = Boolean(e.shiftKey);
          for (let i = 0; i < selectedIds.length; i++) {
            const id = selectedIds[i];
            if ((world.flags[id] & EntityFlag.MOBILE) === 0) continue;
            if (!queue) {
              world.targetId[id] = -1;
              world.targetGen[id] = 0;
            }
            const a = i * 2.39996;
            const r = selectedIds.length > 1 ? 0.25 + Math.sqrt(i) * 0.26 : 0;
            const tx = hit[0] + Math.cos(a) * r;
            const tz = hit[2] + Math.sin(a) * r;
            const ok = assignSteeredGoal(world, steer, id, tx, tz, tileMap, obstacles, { queue });
            if (ok) moved++;
          }
          if (moved > 0) {
            orderMarker = { x: hit[0], z: hit[2], color: [0.45, 0.85, 1.0, 1], ttl: 0.7 };
          }
        } else {
          showToast('Tile not walkable.', 1200);
        }
        syncHud();
      }
    },
  });

  // Update Drone harvest/deposit/absorb timers alongside Tier 1 steering with cooldown-throttled fan-out repathing.
  function maybeRepathToMargin(droneId, targetId, ringDist, desiredState, obstacles, dt) {
    const p = steer.paths.get(droneId);
    if (p && p.length > 0) return;
    const cd = (repathCooldown.get(droneId) ?? 0) - dt;
    if (cd > 0) {
      repathCooldown.set(droneId, cd);
      return;
    }
    repathCooldown.set(droneId, 0.45);
    steerToEntityMargin(droneId, targetId, ringDist, obstacles, { bumpSeed: true });
    world.state[droneId] = desiredState;
  }

  function tickHarvestAndDeposit(dt, obstacles) {
    const toDestroy = [];
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0 || world.kind[i] !== EntityKind.DRONE) continue;
      const st = world.state[i];

      if (st === EntityState.HARVEST) {
        const cid = world.targetId[i];
        if (cid < 0 || world.alive[cid] === 0 || world.gen[cid] !== world.targetGen[i] || world.kind[cid] !== EntityKind.CRYSTAL) {
          const hiveId = world.cargo[i] > 0 ? findNearestHive(world, world.x[i], world.z[i]) : -1;
          if (hiveId >= 0) {
            steerToEntityMargin(i, hiveId, DEPOSIT_RANGE - 0.12, obstacles);
            world.state[i] = EntityState.RETURN;
          } else {
            world.state[i] = EntityState.IDLE;
            steer.paths.remove(i);
          }
          world.atkAmt[i] = Math.max(0, world.atkAmt[i] - dt * 4);
          continue;
        }
        const dist = Math.hypot(world.x[cid] - world.x[i], world.z[cid] - world.z[i]);
        if (dist <= HARVEST_RANGE) {
          repathCooldown.delete(i);
          world.timer[i] += dt;
          world.atkAmt[i] = Math.min(1, world.timer[i] / HARVEST_INTERVAL);
          if (world.timer[i] >= HARVEST_INTERVAL) {
            world.timer[i] = 0;
            world.atkAmt[i] = 0;
            const room = Math.max(0, DRONE_CARGO_CAP - world.cargo[i]);
            const take = Math.min(HARVEST_CHUNK, room, world.stored[cid]);
            if (take > 0) {
              world.cargo[i] += take;
              world.stored[cid] -= take;
              if (world.stored[cid] === 0 && !toDestroy.includes(cid)) toDestroy.push(cid);
            }
            if (world.cargo[i] >= DRONE_CARGO_CAP || world.stored[cid] === 0) {
              const hiveId = findNearestHive(world, world.x[i], world.z[i]);
              if (hiveId >= 0) {
                steerToEntityMargin(i, hiveId, DEPOSIT_RANGE - 0.12, obstacles);
                world.state[i] = EntityState.RETURN;
              } else {
                world.state[i] = EntityState.IDLE;
                steer.paths.remove(i);
              }
            }
          }
        } else {
          maybeRepathToMargin(i, cid, HARVEST_RANGE - 0.18, EntityState.HARVEST, obstacles, dt);
          world.atkAmt[i] = Math.max(0, world.atkAmt[i] - dt * 4);
        }
      } else if (st === EntityState.RETURN) {
        const hiveId = findNearestHive(world, world.x[i], world.z[i]);
        if (hiveId < 0) {
          world.state[i] = EntityState.IDLE;
          continue;
        }
        const dist = Math.hypot(world.x[hiveId] - world.x[i], world.z[hiveId] - world.z[i]);
        if (dist <= DEPOSIT_RANGE) {
          repathCooldown.delete(i);
          const room = Math.max(0, HIVE_STORAGE_CAP - world.stored[hiveId]);
          const drop = Math.min(world.cargo[i], room);
          world.stored[hiveId] += drop;
          world.cargo[i] -= drop;
          if (drop > 0) recordTx(txLog, 'DEPOSIT', `drone#${i}->hive#${hiveId} +${drop} stored=${world.stored[hiveId]}`);
          const cid = world.targetId[i];
          if (world.cargo[i] === 0 && cid >= 0 && world.alive[cid] === 1 && world.gen[cid] === world.targetGen[i] && world.kind[cid] === EntityKind.CRYSTAL) {
            steerToEntityMargin(i, cid, HARVEST_RANGE - 0.18, obstacles);
            world.state[i] = EntityState.HARVEST;
            world.timer[i] = 0;
          } else {
            world.state[i] = EntityState.IDLE;
            steer.paths.remove(i);
          }
        } else {
          maybeRepathToMargin(i, hiveId, DEPOSIT_RANGE - 0.12, EntityState.RETURN, obstacles, dt);
        }
      } else if (st === EntityState.ABSORB) {
        const hid = world.targetId[i];
        const validHive = hid >= 0 && world.alive[hid] === 1 && world.gen[hid] === world.targetGen[i] && world.kind[hid] === EntityKind.HIVE;
        const targetHive = validHive ? hid : findNearestHive(world, world.x[i], world.z[i]);
        if (targetHive < 0) {
          world.state[i] = EntityState.IDLE;
          steer.paths.remove(i);
          continue;
        }
        const dist = Math.hypot(world.x[targetHive] - world.x[i], world.z[targetHive] - world.z[i]);
        if (dist <= ABSORB_RANGE) {
          repathCooldown.delete(i);
          const res = absorbDroneIntoHive(world, i, targetHive, sessionEcon, HIVE_STORAGE_CAP, txLog);
          if (res.ok) {
            const debtNote = res.debtPaid > 0 ? `, ${res.debtPaid} paid debt` : '';
            showToast(`Absorbed Drone (+${res.totalAdded} minerals${debtNote}).`, 1800);
          } else {
            world.state[i] = EntityState.IDLE;
            steer.paths.remove(i);
            showToast(res.reason, 2400);
          }
        } else {
          world.targetId[i] = targetHive;
          world.targetGen[i] = world.gen[targetHive];
          maybeRepathToMargin(i, targetHive, ABSORB_RANGE - 0.12, EntityState.ABSORB, obstacles, dt);
        }
      } else {
        world.atkAmt[i] = Math.max(0, world.atkAmt[i] - dt * 4);
      }
    }
    for (const cid of toDestroy) destroyEntity(world, cid);
  }

  let rafId = 0;
  let lastMs = performance.now();
  let startMs = lastMs;
  let hudAccum = 0;
  let destroyed = false;

  // Main render + steered mission simulation loop.
  function frame(nowMs) {
    if (destroyed) return;
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
    lastMs = nowMs;
    const elapsed = (nowMs - startMs) / 1000;

    updateRtsCamera(camera, input.getAxes(), dt);
    const obstacles = buildObstacles();
    // Temporarily tick steering for MOVE/HARVEST/RETURN while keeping HARVEST/RETURN state intact.
    const savedStates = [];
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 1 && world.kind[i] === EntityKind.DRONE) {
        const st = world.state[i];
        if (st === EntityState.HARVEST || st === EntityState.RETURN || st === EntityState.ABSORB) {
          let targetId = -1;
          let stopDist = DEPOSIT_RANGE;
          if (st === EntityState.HARVEST) {
            targetId = world.targetId[i];
            stopDist = HARVEST_RANGE;
          } else if (st === EntityState.RETURN) {
            targetId = findNearestHive(world, world.x[i], world.z[i]);
            stopDist = DEPOSIT_RANGE;
          } else {
            const hid = world.targetId[i];
            const validHive = hid >= 0 && world.alive[hid] === 1 && world.gen[hid] === world.targetGen[i] && world.kind[hid] === EntityKind.HIVE;
            targetId = validHive ? hid : findNearestHive(world, world.x[i], world.z[i]);
            stopDist = ABSORB_RANGE;
          }
          const far = targetId >= 0 && world.alive[targetId] === 1
            && Math.hypot(world.x[targetId] - world.x[i], world.z[targetId] - world.z[i]) > stopDist;
          if (far) {
            savedStates.push([i, st]);
            world.state[i] = EntityState.MOVE;
          }
        }
      }
    }
    tickSteering(world, steer, obstacles, dt);
    for (const [id, st] of savedStates) {
      if (world.alive[id] === 1) world.state[id] = st;
    }
    tickHarvestAndDeposit(dt, obstacles);

    hudAccum += dt;
    if (hudAccum >= 0.15) {
      hudAccum = 0;
      syncHud();
    }

    if (droneInstBuf.length < world.cap * 8) droneInstBuf = new Float32Array(world.cap * 8);
    if (hiveInstBuf.length < world.cap * 8) hiveInstBuf = new Float32Array(world.cap * 8);
    if (crystalInstBuf.length < world.cap * 8) crystalInstBuf = new Float32Array(world.cap * 8);

    const droneCount = packInstancesByKind(world, EntityKind.DRONE, droneInstBuf);
    const hiveCount = packInstancesByKind(world, EntityKind.HIVE, hiveInstBuf);
    const crystalCount = packInstancesByKind(world, EntityKind.CRYSTAL, crystalInstBuf);

    const aspect = Math.max(1, canvas.clientWidth) / Math.max(1, canvas.clientHeight);
    const { viewProj, invViewProj } = getCameraMatrices(camera, aspect, false);
    latestViewProj = viewProj;
    latestInvViewProj = invViewProj;

    const lines = [];
    if (extractZone) {
      appendZoneOutlineLines(lines, extractZone.cells, 0.045, [0.98, 0.72, 0.22, 0.85]);
    }
    // Rooted Hives display their purple creep-margin ring.
    for (const id of rootedSet) {
      if (world.alive[id] === 0) continue;
      appendCircleLines(lines, world.x[id], 0.04, world.z[id], STATIC_HIVE_R, [0.68, 0.28, 0.72, 0.65], 32);
    }
    if (pathsInput.checked) {
      steer.paths.forEach((id, path) => {
        if (!path || path.length === 0 || world.alive[id] === 0) return;
        const col = world.state[id] === EntityState.ABSORB
          ? [0.76, 0.36, 0.88, 0.72]
          : world.kind[id] === EntityKind.HIVE ? [0.98, 0.75, 0.2, 0.85] : [0.22, 0.88, 1.0, 0.35];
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
      const r = world.kind[id] === EntityKind.HIVE ? HIVE_STEER_R : DRONE_STEER_R + 0.08;
      appendCircleLines(lines, world.x[id], 0.05, world.z[id], r, [0.29, 0.87, 0.5, 0.95], 28);
    }
    // Cyan floating ring marks Drones carrying mineral cargo.
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0 || world.kind[i] !== EntityKind.DRONE || world.cargo[i] === 0) continue;
      appendCircleLines(lines, world.x[i], 0.22, world.z[i], 0.24, [0.18, 0.88, 1.0, 0.95], 16);
    }
    if (orderMarker) {
      orderMarker.ttl -= dt;
      if (orderMarker.ttl <= 0) {
        orderMarker = null;
      } else {
        const p = orderMarker.ttl / 0.7;
        const r = 0.2 + (1 - p) * 0.5;
        appendCircleLines(lines, orderMarker.x, 0.06, orderMarker.z, r, [orderMarker.color[0], orderMarker.color[1], orderMarker.color[2], p], 20);
      }
    }

    renderer.render({
      viewProj,
      time: elapsed,
      batches: [
        { kind: EntityKind.CRYSTAL, data: crystalInstBuf, count: crystalCount },
        { kind: EntityKind.HIVE, data: hiveInstBuf, count: hiveCount },
        { kind: EntityKind.DRONE, data: droneInstBuf, count: droneCount },
      ],
      lineFloats: lines.length > 0 ? new Float32Array(lines) : null,
      lightMode: 2,
    });

    rafId = requestAnimationFrame(frame);
  }

  syncHud();
  onStatus('Mission 0 active — steering, Root/Uproot [U], and Absorb [V] enabled.');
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
