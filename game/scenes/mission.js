// Unified Mission scene powering Harvest Drop, Hunting Ground, Sandbox loop/smoke, and the full game.
// Combines Tier 1 steering, Hive Root/Uproot/Morph/Revert/Absorb, multi-resource { crystal, meat } bags,
// combat w/ 20% threshold flashes, ground health-arc rings, and smooth 8-step Deer tip-over carcasses.

import { EntityKind, EntityFlag, EntityState, createWorld, attachSparseSet, spawnEntity, destroyEntity, packInstancesByKind, INSTANCE_FLOATS } from '../../core/ecs.js';
import { HEX_RADIUS, hexToWorld } from '../../core/hex.js';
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
  LINGER_COST,
  HIVE_MORPH_COST,
  DRONE_SPEED,
  LINGER_SPEED,
  DEER_SPEED,
  HIVE_SPEED,
  HIVE_STORAGE_CAP,
  HARVEST_RANGE,
  ATTACK_RANGE,
  DEPOSIT_RANGE,
  ABSORB_RANGE,
  COMBAT_STATS,
  KIND_METRICS,
  populateWorldFromMap,
  countEntitiesByKind,
  getDroneSpawnCost,
  getHiveMorphCost,
  spawnDroneFromHive,
  morphDroneToHive,
  revertHiveToDrone,
  absorbUnitIntoHive,
  findNearestHive,
  findNearestHiveWithRoom,
  transferBag,
  getOrCreateBag,
  bagTotal,
  addToBag,
  applyThresholdDamage,
  convertDeerToCarcass,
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
  appendHealthRingLines,
  appendZoneOutlineLines,
} from '../../core/renderer.js';

const DRONE_STEER_R = 0.30;
const LINGER_STEER_R = 0.28;
const DEER_STEER_R = 0.56;
const HIVE_STEER_R = 0.88;
const STATIC_HIVE_R = 0.95;
const CRYSTAL_OBS_R = 0.48;
const DEER_FALL_STEPS = 8;
const DEER_FALL_DUR = 0.55;

// Format large resource counts compactly (k/m/b past 4 digits) to prevent HUD jitter.
function fmtNum(n) {
  const v = Math.floor(n || 0);
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(1)}b`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}m`;
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

// Mount the unified Mission WebGPU scene inside container using a validated core/map.js map.
export async function mountMissionScene({ container, map, assets, initialSquad = null, econ = null, unlockedCombat = true, ports = {} }) {
  const onExtract = ports.onExtract || (() => {});
  const onGuideEvent = ports.onGuideEvent || (() => {});
  const registerGuideTargets = ports.registerGuideTargets || (() => {});
  const isInputBlocked = ports.isInputBlocked || (() => false);
  let collectedGuideSent = false;
  let depletedGuideSent = false;
  const evacuatingSet = new Set();
  const evacBuffer = { drones: 0, lingers: 0, hives: 0, paidHives: 0, freeDrones: 0, minerals: 0, meat: 0 };
  const onStatus = ports.onStatus || (() => {});
  const txLog = ports.txLog || null;
  const sessionEcon = econ || {};

  const root = document.createElement('div');
  root.className = 'scene-root';

  const canvas = document.createElement('canvas');
  canvas.className = 'scene-canvas';
  root.appendChild(canvas);

  const dragBoxEl = document.createElement('div');
  dragBoxEl.className = 'drag-select-box hidden';
  root.appendChild(dragBoxEl);

  // Vertical tabular-nums resource stack with hover tooltips showing Available | Invested | Total.
  const resStack = document.createElement('div');
  resStack.className = 'res-stack';
  const rowCrystal = document.createElement('div');
  rowCrystal.className = 'res-row';
  const rowMeat = document.createElement('div');
  rowMeat.className = 'res-row';
  const rowSquad = document.createElement('div');
  rowSquad.className = 'res-row';
  const rowNodes = document.createElement('div');
  rowNodes.className = 'res-row';
  const rowPad = document.createElement('div');
  rowPad.className = 'res-row';
  resStack.append(rowCrystal, rowMeat, rowSquad, rowNodes, rowPad);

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

  const btnDeposit = document.createElement('button');
  btnDeposit.type = 'button';
  btnDeposit.className = 'hud-btn';
  btnDeposit.textContent = 'Deposit [G]';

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

  const btnSpawnLinger = document.createElement('button');
  btnSpawnLinger.type = 'button';
  btnSpawnLinger.className = 'hud-btn primary';
  btnSpawnLinger.textContent = `Linger (${LINGER_COST}C) [L]`;

  const btnUnitEvac = document.createElement('button');
  btnUnitEvac.type = 'button';
  btnUnitEvac.className = 'hud-btn warn hidden';
  btnUnitEvac.textContent = 'Evacuate [X]';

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

  // Bottom-left dock holds only selected-unit status & contextual unit actions.
  actionRow.append(btnMorph, btnDeposit, btnAbsorb, btnRoot, btnRevert, btnSpawn, btnSpawnLinger, btnUnitEvac);
  hudBottom.append(selectionLabel, actionRow);

  // Global mission actions live inside Master Tray -> Actions [A].
  const globalActionsEl = document.createElement('div');
  globalActionsEl.className = 'gh-btn-row';
  globalActionsEl.append(btnSelectAll, btnExtract, chkPaths);

  const hudHint = document.createElement('div');
  hudHint.className = 'hud-hint';
  hudHint.textContent = 'Tab: Menu · X: evacuate · RMB: orders';

  const toast = document.createElement('div');
  toast.className = 'hud-toast hidden';

  root.append(resStack, hudBottom, hudHint, toast);
  container.appendChild(root);

  const renderer = await createWorldRenderer(canvas, (msg) => onStatus(`GPU error: ${msg}`));
  const tileMap = expandMapTiles(map);
  renderer.setTerrain(tileMap, 1.0);

  const hasLingerAsset = Boolean(assets.linger);
  const hasDeerAsset = Boolean(assets.deer);
  const DEER_FALL_KEYS = Array.from({ length: DEER_FALL_STEPS }, (_, idx) => 200 + idx);
  const DEER_CARCASS_KEY = DEER_FALL_KEYS[DEER_FALL_STEPS - 1];

  renderer.registerMesh(EntityKind.DRONE, normalizeModel(assets.drone), KIND_METRICS[EntityKind.DRONE]);
  renderer.registerMesh(EntityKind.HIVE, normalizeModel(assets.hive), KIND_METRICS[EntityKind.HIVE]);
  if (assets.mineral) {
    renderer.registerMesh(EntityKind.CRYSTAL, normalizeModel(assets.mineral), KIND_METRICS[EntityKind.CRYSTAL]);
  }
  if (hasLingerAsset) {
    renderer.registerMesh(EntityKind.LINGER, normalizeModel(assets.linger), KIND_METRICS[EntityKind.LINGER]);
  }
  if (hasDeerAsset) {
    const deerModel = normalizeModel(assets.deer);
    renderer.registerMesh(EntityKind.DEER, deerModel, KIND_METRICS[EntityKind.DEER]);
    // Bake 8 progressive tip-over/squash/darken poses so Deer collapse smoothly without changing GPU instance layout.
    for (let s = 0; s < DEER_FALL_STEPS; s++) {
      const t = (s + 1) / DEER_FALL_STEPS;
      renderer.registerMesh(DEER_FALL_KEYS[s], deerModel, {
        ...KIND_METRICS[EntityKind.DEER],
        brightness: 1.0 - t * 0.44,
        rollZ: t * Math.PI * 0.5,
        flattenY: t * 0.42,
        staticPose: true,
      });
    }
  }

  const world = createWorld(256);
  const steer = createSteeringStore(world);
  const hpSet = attachSparseSet(world);
  const maxHpSet = attachSparseSet(world);
  const hpRevealSet = attachSparseSet(world);
  const deathPopSet = attachSparseSet(world);
  const bagSet = attachSparseSet(world, (cap) => new Array(cap));
  const atkCooldown = attachSparseSet(world);
  const wanderHome = attachSparseSet(world, (cap) => new Array(cap));
  const wanderTimer = attachSparseSet(world);
  const rootedSet = new Set();

  // Initialize steering, HP, and cargo bags for an entity by kind.
  function initEntity(id) {
    const kind = world.kind[id];
    const stats = COMBAT_STATS[kind];
    if (stats && stats.maxHp) {
      hpSet.set(id, stats.maxHp);
      maxHpSet.set(id, stats.maxHp);
    }
    if (kind === EntityKind.DRONE) {
      steer.radii.set(id, DRONE_STEER_R);
      steer.speeds.set(id, DRONE_SPEED);
      steer.turnRates.set(id, 11.5);
      getOrCreateBag(bagSet, id);
    } else if (kind === EntityKind.LINGER) {
      steer.radii.set(id, LINGER_STEER_R);
      steer.speeds.set(id, LINGER_SPEED);
      steer.turnRates.set(id, 14.0);
      getOrCreateBag(bagSet, id);
    } else if (kind === EntityKind.DEER) {
      steer.radii.set(id, DEER_STEER_R);
      steer.speeds.set(id, DEER_SPEED);
      steer.turnRates.set(id, 4.5);
      wanderHome.set(id, [world.x[id], world.z[id]]);
      wanderTimer.set(id, 1.5 + (id % 3) * 1.1);
    } else if (kind === EntityKind.HIVE) {
      steer.radii.set(id, HIVE_STEER_R);
      steer.speeds.set(id, HIVE_SPEED);
      steer.turnRates.set(id, 3.4);
      const bag = getOrCreateBag(bagSet, id);
      bag.crystal = world.stored[id];
    }
  }

  // Keep world.stored/cargo mirrored with crystal count so core/sim.js economy rules stay exact.
  function syncBagToWorld(id) {
    const bag = bagSet.get(id);
    if (!bag) return;
    if (world.kind[id] === EntityKind.HIVE) world.stored[id] = bag.crystal;
    else if (world.kind[id] === EntityKind.DRONE) world.cargo[id] = bag.crystal;
  }

  const spawnedIds = populateWorldFromMap(world, map);
  // If launched from the Hub with an explicit squad, replace default Drones/Lingers with exact launched counts.
  if (initialSquad) {
    const padZone = map.zones.find((z) => z.kind === 'extract');
    const anchor = padZone && padZone.cells.length > 0
      ? hexToWorld(padZone.cells[0][0], padZone.cells[0][1], HEX_RADIUS)
      : hexToWorld(-2, 1, HEX_RADIUS);

    if (Number.isFinite(initialSquad.drones) || Number.isFinite(initialSquad.lingers)) {
      for (const id of spawnedIds) {
        if (world.kind[id] === EntityKind.DRONE || world.kind[id] === EntityKind.LINGER) {
          destroyEntity(world, id);
        }
      }
      const dCount = Math.max(0, Math.floor(initialSquad.drones || 0));
      const fCount = Math.max(0, Math.min(dCount, Math.floor(initialSquad.freeDrones || 0)));
      const lCount = Math.max(0, Math.floor(initialSquad.lingers || 0));
      let idx = 0;
      const place = (kind, flags) => {
        const a = idx * 2.39996;
        const r = idx === 0 ? 0 : 0.35 + Math.sqrt(idx) * 0.25;
        idx++;
        const id = spawnEntity(world, {
          kind,
          flags,
          x: anchor[0] + Math.cos(a) * r,
          y: 0,
          z: anchor[1] + Math.sin(a) * r,
        });
        spawnedIds.push(id);
        return id;
      };
      for (let i = 0; i < dCount; i++) {
        place(EntityKind.DRONE, EntityFlag.MOBILE | (i < fCount ? EntityFlag.FREE_BASE : 0));
      }
      for (let i = 0; i < lCount; i++) {
        place(EntityKind.LINGER, EntityFlag.MOBILE);
      }
    }
  }

  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 1) {
      initEntity(i);
      if (world.kind[i] === EntityKind.HIVE) {
        rootedSet.add(i);
        world.flags[i] &= ~EntityFlag.MOBILE;
      }
    }
  }

  // Build static obstacle disk list from live Crystals, Deer carcasses, and rooted Hives.
  function buildObstacles() {
    const obs = [];
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      if (world.kind[i] === EntityKind.CRYSTAL) {
        obs.push({ id: i, x: world.x[i], z: world.z[i], r: CRYSTAL_OBS_R });
      } else if (world.kind[i] === EntityKind.HIVE && rootedSet.has(i)) {
        obs.push({ id: i, x: world.x[i], z: world.z[i], r: STATIC_HIVE_R });
      } else if (world.kind[i] === EntityKind.DEER && (world.flags[i] & EntityFlag.HARVESTABLE) !== 0) {
        obs.push({ id: i, x: world.x[i], z: world.z[i], r: 0.45 });
      }
    }
    return obs;
  }

  let selectedIds = [];
  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 1 && (world.kind[i] === EntityKind.DRONE || world.kind[i] === EntityKind.LINGER)) {
      selectedIds.push(i);
    }
  }

  let orderMarker = null;
  let toastTimer = 0;
  let latestViewProj = null;
  let latestInvViewProj = null;
  const repathCooldown = new Map();
  const repathSeed = new Map();

  const bufs = {
    [EntityKind.DRONE]: new Float32Array(256 * INSTANCE_FLOATS),
    [EntityKind.LINGER]: new Float32Array(128 * INSTANCE_FLOATS),
    [EntityKind.HIVE]: new Float32Array(64 * INSTANCE_FLOATS),
    [EntityKind.CRYSTAL]: new Float32Array(64 * INSTANCE_FLOATS),
    [EntityKind.DEER]: new Float32Array(32 * INSTANCE_FLOATS),
  };
  for (const key of DEER_FALL_KEYS) bufs[key] = new Float32Array(32 * INSTANCE_FLOATS);

  const camera = createRtsCamera({ target: [0, 0, 0], yaw: 0.4, pitch: 0.9, dist: 15.5, boundsRadius: 10 });
  const extractZone = map.zones.find((z) => z.kind === 'extract') || null;

  // Compute an open ring-approach point around targetId biased toward unitId's side.
  function steerToEntityMargin(unitId, targetId, ringDist, obstacles, { queue = false, bumpSeed = false } = {}) {
    const seed = (repathSeed.get(unitId) ?? unitId) + (bumpSeed ? 1 : 0);
    if (bumpSeed) repathSeed.set(unitId, seed);
    const unitR = steer.radii.get(unitId) ?? DRONE_STEER_R;
    const [gx, gz] = pickApproachPoint(
      world.x[unitId],
      world.z[unitId],
      world.x[targetId],
      world.z[targetId],
      ringDist,
      unitR,
      tileMap,
      obstacles,
      seed,
    );
    return assignSteeredGoal(world, steer, unitId, gx, gz, tileMap, obstacles, { queue });
  }

  function pruneSelection() {
    selectedIds = selectedIds.filter((id) => id >= 0 && id < world.highWater && world.alive[id] === 1);
    for (const id of rootedSet) {
      if (id < 0 || id >= world.highWater || world.alive[id] === 0) rootedSet.delete(id);
    }
  }

  function showToast(msg, ms = 2500) {
    toast.textContent = msg;
    toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add('hidden'), ms);
  }

  function countResources() {
    let crystalHeld = 0;
    let meatHeld = 0;
    let crystalNodes = 0;
    let deerAlive = 0;
    let deerMeat = 0;
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      const k = world.kind[i];
      if (k === EntityKind.CRYSTAL) crystalNodes += world.stored[i];
      else if (k === EntityKind.DEER) {
        if ((world.flags[i] & EntityFlag.HARVESTABLE) !== 0) deerMeat += world.stored[i];
        else deerAlive++;
      } else {
        const bag = bagSet.get(i);
        if (bag) {
          crystalHeld += bag.crystal;
          meatHeld += bag.meat;
        }
      }
    }
    return { crystalHeld, meatHeld, crystalNodes, deerAlive, deerMeat };
  }

  function syncHud() {
    pruneSelection();
    const rc = countResources();
    const drones = countEntitiesByKind(world, EntityKind.DRONE);
    const lingers = countEntitiesByKind(world, EntityKind.LINGER);
    const hives = countEntitiesByKind(world, EntityKind.HIVE);
    const ext = buildExtractPayload(world, map, bagSet);
    const totalDronesOut = ext.extracted.drones + evacBuffer.drones;
    const totalLingersOut = ext.extracted.lingers + evacBuffer.lingers;
    const totalHivesOut = ext.extracted.hives + evacBuffer.hives;
    const totalPaidHivesOut = ext.extracted.paidHives + evacBuffer.paidHives;
    const totalFreeDronesOut = (ext.extracted.freeDrones || 0) + evacBuffer.freeDrones;
    const totalMineralsOut = ext.extracted.minerals + evacBuffer.minerals;
    const totalMeatOut = ext.extracted.meat + evacBuffer.meat;
    const padRefund = totalPaidHivesOut * HIVE_MORPH_COST;
    const padCrystalTotal = totalMineralsOut + padRefund;
    const paidDronesOut = Math.max(0, totalDronesOut - totalFreeDronesOut);
    const paidDroneVal = paidDronesOut * DRONE_COST;

    rowCrystal.innerHTML = `<span class="res-label">Crystal</span><span class="res-val">${fmtNum(rc.crystalHeld)}</span>`;
    rowCrystal.title = `Available: ${rc.crystalHeld} | Invested (paid Hives): ${padRefund} | Paid Drones: ${paidDroneVal}`;
    rowMeat.innerHTML = `<span class="res-label">Meat</span><span class="res-val">${fmtNum(rc.meatHeld)}</span>`;
    rowMeat.title = `Available: ${rc.meatHeld} | Invested: 0 | Total: ${rc.meatHeld}`;
    rowSquad.innerHTML = `<span class="res-label">Squad</span><span class="res-val">${drones}D · ${lingers}L · ${hives}H</span>`;
    rowNodes.innerHTML = rc.deerAlive > 0 || rc.deerMeat > 0
      ? `<span class="res-label">Targets</span><span class="res-val">${rc.deerAlive} Deer (${rc.deerMeat}M)</span>`
      : `<span class="res-label">Nodes</span><span class="res-val">${fmtNum(rc.crystalNodes)}C</span>`;
    rowPad.innerHTML = `<span class="res-label">Extracted</span><span class="res-val">${padCrystalTotal}C / ${totalMeatOut}M</span>`;
    rowPad.title = `Evacuated+Pad: ${totalDronesOut}D (${paidDronesOut} paid = ${paidDroneVal}C)/${totalLingersOut}L/${totalHivesOut}H | Stored: ${totalMineralsOut}C + Hive refund: ${padRefund}C = ${padCrystalTotal}C | Meat: ${totalMeatOut}M`;

    const singleId = selectedIds.length === 1 ? selectedIds[0] : -1;
    const singleKind = singleId >= 0 ? world.kind[singleId] : EntityKind.NONE;
    const selectedUnits = selectedIds.filter((id) => world.kind[id] === EntityKind.DRONE || world.kind[id] === EntityKind.LINGER);
    const anyCargo = selectedUnits.some((id) => bagTotal(bagSet.get(id)) > 0);
    const spawnCost = getDroneSpawnCost(world, map.economy.freeDroneFloor);
    const morphCost = getHiveMorphCost(world);

    const isSingleHive = singleKind === EntityKind.HIVE;
    const isRooted = isSingleHive && rootedSet.has(singleId);

    btnMorph.classList.toggle('hidden', singleKind !== EntityKind.DRONE);
    btnMorph.textContent = morphCost === 0 ? 'Morph Hive (Free) [M]' : `Morph Hive (${morphCost}) [M]`;
    btnDeposit.classList.toggle('hidden', !(anyCargo && hives > 0));
    btnAbsorb.classList.toggle('hidden', !(selectedUnits.length > 0 && hives > 0));
    btnRoot.classList.toggle('hidden', !isSingleHive);
    btnRoot.textContent = isRooted ? 'Uproot [U]' : 'Root [U]';
    btnRevert.classList.toggle('hidden', !isSingleHive);
    btnRevert.disabled = !(isSingleHive && world.stored[singleId] === 0 && (bagSet.get(singleId)?.meat || 0) === 0);
    btnSpawn.classList.toggle('hidden', !isSingleHive);
    btnSpawn.textContent = spawnCost === 0 ? 'Spawn Drone (Free) [B]' : `Spawn Drone (${spawnCost}) [B]`;
    btnSpawn.disabled = !(isSingleHive && (spawnCost === 0 || world.stored[singleId] >= spawnCost));
    btnSpawnLinger.classList.toggle('hidden', !(isSingleHive && unlockedCombat && hasLingerAsset));
    const selectedMobile = selectedIds.filter((id) => (world.flags[id] & EntityFlag.MOBILE) !== 0 && world.kind[id] !== EntityKind.DEER);
    btnUnitEvac.classList.toggle('hidden', selectedMobile.length === 0);
    btnUnitEvac.textContent = selectedMobile.length > 1 ? `Evacuate ${selectedMobile.length} [X]` : 'Evacuate [X]';
    btnSpawnLinger.disabled = !(isSingleHive && world.stored[singleId] >= LINGER_COST);
    btnExtract.textContent = selectedMobile.length > 0
      ? `Evacuate ${selectedMobile.length}`
      : `Finish (${padCrystalTotal}C/${totalMeatOut}M)`;
    btnExtract.title = rowPad.title;

    if (selectedIds.length === 0) {
      actionRow.classList.add('hidden');
      selectionLabel.textContent = 'No selection';
      selectionLabel.title = '';
    } else if (singleKind === EntityKind.DRONE || singleKind === EntityKind.LINGER) {
      actionRow.classList.remove('hidden');
      const m = KIND_METRICS[singleKind];
      const st = COMBAT_STATS[singleKind];
      const bag = bagSet.get(singleId) || { crystal: 0, meat: 0 };
      const freeTag = singleKind === EntityKind.DRONE
        ? ((world.flags[singleId] & EntityFlag.FREE_BASE) !== 0 ? 'Free' : 'Paid')
        : 'Paid';
      const hpTxt = hpSet.has(singleId) ? `HP ${Math.ceil(hpSet.get(singleId))}/${maxHpSet.get(singleId)}` : '';
      selectionLabel.textContent = `${m.label} #${singleId} (${freeTag}) · ${hpTxt} · Bag ${bagTotal(bag)}/${st.cargoCap} (${bag.crystal}C/${bag.meat}M)`;
      selectionLabel.title = `Crystal: ${bag.crystal} | Meat: ${bag.meat}`;
    } else if (isSingleHive) {
      actionRow.classList.remove('hidden');
      const bag = bagSet.get(singleId) || { crystal: 0, meat: 0 };
      const isFreeMorph = (world.flags[singleId] & EntityFlag.FREE_MORPH) !== 0;
      const morphVal = isFreeMorph ? 0 : HIVE_MORPH_COST;
      selectionLabel.textContent = `Field Hive #${singleId} (${isRooted ? 'Rooted' : 'Uprooted'} · ${isFreeMorph ? 'Free' : `Paid ${HIVE_MORPH_COST}`}) · ${bag.crystal}C / ${bag.meat}M`;
      selectionLabel.title = `Available crystal: ${bag.crystal} | Invested morph: ${morphVal} | Meat: ${bag.meat}`;
    } else if (singleKind === EntityKind.CRYSTAL) {
      actionRow.classList.add('hidden');
      selectionLabel.textContent = `Mineral Crystal #${singleId} · ${world.stored[singleId]} left`;
    } else if (singleKind === EntityKind.DEER) {
      actionRow.classList.add('hidden');
      const isCarcass = (world.flags[singleId] & EntityFlag.HARVESTABLE) !== 0;
      selectionLabel.textContent = isCarcass
        ? `Deer Carcass #${singleId} · ${world.stored[singleId]} meat left`
        : `Wild Deer #${singleId} · HP ${Math.ceil(hpSet.get(singleId) || 0)}/${maxHpSet.get(singleId) || 50}`;
    } else {
      actionRow.classList.remove('hidden');
      const dC = selectedIds.filter((i) => world.kind[i] === EntityKind.DRONE).length;
      const lC = selectedIds.filter((i) => world.kind[i] === EntityKind.LINGER).length;
      const hC = selectedIds.filter((i) => world.kind[i] === EntityKind.HIVE).length;
      selectionLabel.textContent = `Selected: ${dC}D · ${lC}L${hC ? ` · ${hC}H` : ''}`;
    }
  }

  function handleMorph() {
    pruneSelection();
    if (selectedIds.length !== 1 || world.kind[selectedIds[0]] !== EntityKind.DRONE) return;
    const oldId = selectedIds[0];
    const oldBag = getOrCreateBag(bagSet, oldId);
    const oldMeat = oldBag.meat;
    syncBagToWorld(oldId);
    const res = morphDroneToHive(world, oldId, sessionEcon, txLog);
    if (!res.ok) { showToast(res.reason); return; }
    // Sync any Hive that paid part of the morph cost.
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 1 && world.kind[i] === EntityKind.HIVE && i !== res.id) {
        getOrCreateBag(bagSet, i).crystal = world.stored[i];
      }
    }
    initEntity(res.id);
    const hBag = getOrCreateBag(bagSet, res.id);
    hBag.crystal = res.transferred;
    hBag.meat += oldMeat;
    rootedSet.add(res.id);
    world.flags[res.id] &= ~EntityFlag.MOBILE;
    selectedIds = [res.id];
    onGuideEvent('morph_hive');
    showToast(res.cost > 0 ? `Morphed Field Hive (-${res.cost}C).` : 'Morphed free 1st Field Hive.');
    syncHud();
  }

  function handleToggleRoot() {
    pruneSelection();
    if (selectedIds.length !== 1 || world.kind[selectedIds[0]] !== EntityKind.HIVE) return;
    const id = selectedIds[0];
    if (rootedSet.has(id)) {
      rootedSet.delete(id);
      world.flags[id] |= EntityFlag.MOBILE;
      onGuideEvent('hive_uprooted');
      showToast('Field Hive uprooted.', 1800);
    } else {
      rootedSet.add(id);
      evacuatingSet.delete(id);
      world.flags[id] &= ~EntityFlag.MOBILE;
      world.state[id] = EntityState.IDLE;
      steer.paths.remove(id);
      showToast('Field Hive rooted.', 1800);
    }
    syncHud();
  }

  function handleRevert() {
    pruneSelection();
    if (selectedIds.length !== 1 || world.kind[selectedIds[0]] !== EntityKind.HIVE) return;
    const oldId = selectedIds[0];
    const hBag = getOrCreateBag(bagSet, oldId);
    if (hBag.meat > 0) {
      showToast(`Cannot revert while holding ${hBag.meat} meat.`);
      return;
    }
    syncBagToWorld(oldId);
    const res = revertHiveToDrone(world, oldId, sessionEcon, HIVE_STORAGE_CAP, txLog);
    if (!res.ok) { showToast(res.reason); return; }
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 1 && world.kind[i] === EntityKind.HIVE) {
        getOrCreateBag(bagSet, i).crystal = world.stored[i];
      }
    }
    rootedSet.delete(oldId);
    initEntity(res.id);
    selectedIds = [res.id];
    showToast(`Reverted Field Hive (+${res.refund}C refund).`);
    syncHud();
  }

  function handleSpawn() {
    pruneSelection();
    if (selectedIds.length !== 1 || world.kind[selectedIds[0]] !== EntityKind.HIVE) return;
    const hid = selectedIds[0];
    syncBagToWorld(hid);
    const res = spawnDroneFromHive(world, hid, map.economy.freeDroneFloor, sessionEcon, txLog);
    if (!res.ok) { showToast(res.reason); return; }
    getOrCreateBag(bagSet, hid).crystal = world.stored[hid];
    initEntity(res.id);
    onGuideEvent('spawn_drone_mission');
    showToast(res.wasFree ? 'Spawned free floor Drone.' : `Spawned Drone (-${res.cost}C).`);
    syncHud();
  }

  function handleSpawnLinger() {
    pruneSelection();
    if (!unlockedCombat || !hasLingerAsset) return;
    if (selectedIds.length !== 1 || world.kind[selectedIds[0]] !== EntityKind.HIVE) return;
    const hid = selectedIds[0];
    syncBagToWorld(hid);
    if (world.stored[hid] < LINGER_COST) {
      showToast(`Hive needs ${LINGER_COST}C (has ${world.stored[hid]}).`);
      return;
    }
    world.stored[hid] -= LINGER_COST;
    getOrCreateBag(bagSet, hid).crystal = world.stored[hid];
    const idx = countEntitiesByKind(world, EntityKind.LINGER);
    const a = idx * 2.39996;
    const id = spawnEntity(world, {
      kind: EntityKind.LINGER,
      flags: EntityFlag.MOBILE,
      x: world.x[hid] + Math.cos(a) * 1.25,
      y: 0,
      z: world.z[hid] + Math.sin(a) * 1.25,
      angle: a,
    });
    initEntity(id);
    recordTx(txLog, 'SPAWN_LINGER', `linger#${id} from hive#${hid} cost=${LINGER_COST} stored=${world.stored[hid]}`);
    showToast(`Spawned Linger (-${LINGER_COST}C).`, 1800);
    syncHud();
  }

  // Order all selected Drones and Lingers to absorb into their targeted Hive (or nearest Hive with room).
  function handleAbsorb() {
    pruneSelection();
    const units = selectedIds.filter((id) => world.kind[id] === EntityKind.DRONE || world.kind[id] === EntityKind.LINGER);
    if (units.length === 0) return;
    const obstacles = buildObstacles();
    let ordered = 0;
    for (const id of units) {
      const existing = world.targetId[id];
      const validHive = existing >= 0 && world.alive[existing] === 1 && world.gen[existing] === world.targetGen[id] && world.kind[existing] === EntityKind.HIVE;
      const hiveId = validHive ? existing : findNearestHiveWithRoom(world, bagSet, world.x[id], world.z[id], HIVE_STORAGE_CAP);
      if (hiveId < 0) continue;
      world.targetId[id] = hiveId;
      world.targetGen[id] = world.gen[hiveId];
      steerToEntityMargin(id, hiveId, ABSORB_RANGE - 0.12, obstacles);
      world.state[id] = EntityState.ABSORB;
      ordered++;
    }
    if (ordered > 0) showToast(`${ordered} unit(s) moving to absorb.`, 1800);
    else showToast('No Hive with storage room available.', 2200);
    syncHud();
  }

  // Order all selected units carrying resources to seek the nearest Hive with free space and deposit.
  function handleDeposit() {
    pruneSelection();
    const haulers = selectedIds.filter((id) => (world.kind[id] === EntityKind.DRONE || world.kind[id] === EntityKind.LINGER) && bagTotal(bagSet.get(id)) > 0);
    if (haulers.length === 0) return;
    const obstacles = buildObstacles();
    let ordered = 0;
    for (const id of haulers) {
      const hid = findNearestHiveWithRoom(world, bagSet, world.x[id], world.z[id], HIVE_STORAGE_CAP);
      if (hid < 0) continue;
      // Clear resource node target so unit goes idle after dropping off instead of returning to empty ground.
      world.targetId[id] = -1;
      world.targetGen[id] = 0;
      steerToEntityMargin(id, hid, DEPOSIT_RANGE - 0.12, obstacles);
      world.state[id] = EntityState.RETURN;
      ordered++;
    }
    if (ordered > 0) showToast(`${ordered} unit(s) heading to deposit cargo.`, 1800);
    else showToast('All Hives are full.', 2200);
    syncHud();
  }

  function handleSelectAll() {
    // Match drag-select rules: include mobile units and uprooted Hives, excluding rooted buildings.
    selectedIds = [];
    for (let i = 0; i < world.highWater; i++) {
      const k = world.kind[i];
      if (world.alive[i] === 0) continue;
      if (k === EntityKind.DRONE || k === EntityKind.LINGER || (k === EntityKind.HIVE && (world.flags[i] & EntityFlag.MOBILE) !== 0)) {
        selectedIds.push(i);
      }
    }
    syncHud();
  }

  // Return the world center of the nearest cell in the mission extract zone.
  function findNearestExtractPoint(wx, wz) {
    if (!extractZone || extractZone.cells.length === 0) return null;
    let best = null;
    let bestD = Infinity;
    for (const [q, r] of extractZone.cells) {
      const [px, pz] = hexToWorld(q, r, HEX_RADIUS);
      const d = Math.hypot(px - wx, pz - wz);
      if (d < bestD) { bestD = d; best = [px, pz]; }
    }
    return best;
  }

  // Bank an evacuating unit into evacBuffer and remove it from the active field.
  function bankUnitToEvac(id) {
    const k = world.kind[id];
    const bag = bagSet.get(id);
    const crystal = bag ? bag.crystal : world.stored[id];
    const meat = bag ? bag.meat : 0;
    if (k === EntityKind.DRONE) {
      evacBuffer.drones++;
      if ((world.flags[id] & EntityFlag.FREE_BASE) !== 0) evacBuffer.freeDrones++;
    } else if (k === EntityKind.LINGER) {
      evacBuffer.lingers++;
    } else if (k === EntityKind.HIVE) {
      evacBuffer.hives++;
      if ((world.flags[id] & EntityFlag.FREE_MORPH) === 0) evacBuffer.paidHives++;
      if ((world.flags[id] & EntityFlag.FREE_BASE) !== 0) evacBuffer.freeDrones++;
    }
    evacBuffer.minerals += crystal;
    evacBuffer.meat += meat;
    const label = KIND_METRICS[k]?.label || 'Unit';
    orderMarker = { x: world.x[id], z: world.z[id], color: [0.29, 0.87, 0.5, 1], ttl: 0.7 };
    evacuatingSet.delete(id);
    rootedSet.delete(id);
    steer.paths.remove(id);
    destroyEntity(world, id);
    selectedIds = selectedIds.filter((sid) => sid !== id);
    recordTx(txLog, 'EVAC', `${label}#${id} +${crystal}C/+${meat}M`);
    showToast(`${label} extracted (+${crystal}C${meat ? `/+${meat}M` : ''}).`, 1800);
  }

  // Finish the mission by merging already-evacuated units with any units standing on the pad.
  function finishMissionExtract(ext) {
    const merged = {
      ...ext,
      extracted: {
        drones: ext.extracted.drones + evacBuffer.drones,
        lingers: ext.extracted.lingers + evacBuffer.lingers,
        hives: ext.extracted.hives + evacBuffer.hives,
        paidHives: ext.extracted.paidHives + evacBuffer.paidHives,
        freeDrones: (ext.extracted.freeDrones || 0) + evacBuffer.freeDrones,
        minerals: ext.extracted.minerals + evacBuffer.minerals,
        meat: ext.extracted.meat + evacBuffer.meat,
      },
    };
    onExtract(merged);
  }

  // Order selected mobile units to rush to the nearest extract pad cell.
  function handleEvacuateSelected() {
    pruneSelection();
    const selectedMobile = selectedIds.filter((id) => (world.flags[id] & EntityFlag.MOBILE) !== 0 && world.kind[id] !== EntityKind.DEER);
    if (selectedMobile.length === 0 || !extractZone || extractZone.cells.length === 0) return;
    const obstacles = buildObstacles();
    let ordered = 0;
    for (const id of selectedMobile) {
      const pt = findNearestExtractPoint(world.x[id], world.z[id]);
      if (!pt) continue;
      world.targetId[id] = -1;
      world.targetGen[id] = 0;
      assignSteeredGoal(world, steer, id, pt[0], pt[1], tileMap, obstacles);
      world.state[id] = EntityState.MOVE;
      evacuatingSet.add(id);
      ordered++;
    }
    if (ordered > 0) {
      const [ox, oz] = findNearestExtractPoint(world.x[selectedMobile[0]], world.z[selectedMobile[0]]) || [0, 0];
      orderMarker = { x: ox, z: oz, color: [0.29, 0.87, 0.5, 1], ttl: 0.7 };
      showToast(`${ordered} unit(s) rushing to extract.`, 1800);
      syncHud();
    }
  }

  // Click handler for Actions menu button: evacuate selection if present, else finish/abandon run.
  function handleExtract() {
    pruneSelection();
    const selectedMobile = selectedIds.filter((id) => (world.flags[id] & EntityFlag.MOBILE) !== 0 && world.kind[id] !== EntityKind.DEER);
    if (selectedMobile.length > 0 && extractZone && extractZone.cells.length > 0) {
      handleEvacuateSelected();
      return;
    }

    const ext = buildExtractPayload(world, map, bagSet);
    const totalAlive = countEntitiesByKind(world, EntityKind.DRONE)
      + countEntitiesByKind(world, EntityKind.LINGER)
      + countEntitiesByKind(world, EntityKind.HIVE);
    const leftCount = totalAlive - (ext.extracted.drones + ext.extracted.lingers + ext.extracted.hives);
    if (leftCount > 0) {
      if (!confirm(`${leftCount} unit(s) still on the field will be left behind. Extract now and return to the Hub?`)) {
        return;
      }
    }
    finishMissionExtract(ext);
  }

  btnMorph.onclick = handleMorph;
  btnDeposit.onclick = handleDeposit;
  btnAbsorb.onclick = handleAbsorb;
  btnRoot.onclick = handleToggleRoot;
  btnRevert.onclick = handleRevert;
  btnSpawn.onclick = handleSpawn;
  btnSpawnLinger.onclick = handleSpawnLinger;
  btnUnitEvac.onclick = handleEvacuateSelected;
  btnSelectAll.onclick = handleSelectAll;
  btnExtract.onclick = handleExtract;
  registerGuideTargets({
    mission_morph: () => btnMorph,
    mission_spawn_drone: () => btnSpawn,
    mission_absorb: () => btnAbsorb,
    mission_uproot: () => btnRoot,
    mission_extract: () => (btnUnitEvac.classList.contains('hidden') ? btnExtract : btnUnitEvac),
    hunt_extract: () => (btnUnitEvac.classList.contains('hidden') ? btnExtract : btnUnitEvac),
  }, globalActionsEl);

  const input = createInputController(canvas, {
    rightClickOnDown: true,
    onZoom: (delta) => zoomRtsCamera(camera, delta),
    onOrbit: (dx, dy) => orbitRtsCamera(camera, dx, dy),
    onKey: (code) => {
      if (isInputBlocked()) return;
      if (code === 'KeyM') handleMorph();
      else if (code === 'KeyG') handleDeposit();
      else if (code === 'KeyU') handleToggleRoot();
      else if (code === 'KeyV') handleAbsorb();
      else if (code === 'KeyR') handleRevert();
      else if (code === 'KeyB') handleSpawn();
      else if (code === 'KeyL') handleSpawnLinger();
      else if (code === 'KeyX') handleEvacuateSelected();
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
      } else if (button === 2) {
        pruneSelection();
        if (selectedIds.length === 0) return;
        for (const id of selectedIds) evacuatingSet.delete(id);
        const obstacles = buildObstacles();
        const target = pickEntityAtWorld(world, hit[0], hit[2]);

        if (target >= 0 && world.kind[target] === EntityKind.CRYSTAL) {
          let n = 0;
          for (const id of selectedIds) {
            if (world.kind[id] !== EntityKind.DRONE && world.kind[id] !== EntityKind.LINGER) continue;
            world.targetId[id] = target;
            world.targetGen[id] = world.gen[target];
            world.timer[id] = 0;
            steerToEntityMargin(id, target, HARVEST_RANGE - 0.16, obstacles);
            world.state[id] = EntityState.HARVEST;
            n++;
          }
          if (n > 0) orderMarker = { x: world.x[target], z: world.z[target], color: [0.22, 0.88, 1.0, 1], ttl: 0.7 };
        } else if (target >= 0 && world.kind[target] === EntityKind.DEER) {
          const isCarcass = (world.flags[target] & EntityFlag.HARVESTABLE) !== 0;
          let n = 0;
          for (const id of selectedIds) {
            if (world.kind[id] !== EntityKind.DRONE && world.kind[id] !== EntityKind.LINGER) continue;
            world.targetId[id] = target;
            world.targetGen[id] = world.gen[target];
            world.timer[id] = 0;
            steerToEntityMargin(id, target, isCarcass ? HARVEST_RANGE - 0.16 : ATTACK_RANGE - 0.08, obstacles);
            world.state[id] = isCarcass ? EntityState.HARVEST : EntityState.ATTACK;
            n++;
          }
          if (n > 0) orderMarker = { x: world.x[target], z: world.z[target], color: [1, 0.35, 0.3, 1], ttl: 0.7 };
        } else if (target >= 0 && world.kind[target] === EntityKind.HIVE) {
          // Right-clicking a Hive deposits cargo automatically if carrying any, and remembers the Hive for Absorb [V].
          const queue = Boolean(e.shiftKey);
          for (const id of selectedIds) {
            if (id === target || (world.flags[id] & EntityFlag.MOBILE) === 0) continue;
            const carrying = bagTotal(bagSet.get(id)) > 0;
            world.targetId[id] = target;
            world.targetGen[id] = world.gen[target];
            steerToEntityMargin(id, target, DEPOSIT_RANGE - 0.12, obstacles, { queue });
            if (carrying && !queue && (world.kind[id] === EntityKind.DRONE || world.kind[id] === EntityKind.LINGER)) {
              world.state[id] = EntityState.RETURN;
            }
          }
          orderMarker = { x: world.x[target], z: world.z[target], color: [0.76, 0.36, 0.88, 1], ttl: 0.7 };
          onStatus(`Heading to Hive #${target} — depositing cargo / press V to absorb.`);
        } else if (target >= 0 && (world.kind[target] === EntityKind.DRONE || world.kind[target] === EntityKind.LINGER)) {
          // Right-clicking a friendly unit offloads cargo up to the target unit's remaining capacity.
          let offloaders = 0;
          for (const id of selectedIds) {
            if (id === target || (world.kind[id] !== EntityKind.DRONE && world.kind[id] !== EntityKind.LINGER)) continue;
            if (bagTotal(bagSet.get(id)) <= 0) continue;
            world.targetId[id] = target;
            world.targetGen[id] = world.gen[target];
            steerToEntityMargin(id, target, 0.82, obstacles);
            world.state[id] = EntityState.OFFLOAD;
            offloaders++;
          }
          if (offloaders > 0) {
            orderMarker = { x: world.x[target], z: world.z[target], color: [0.35, 0.9, 0.72, 1], ttl: 0.7 };
            onStatus(`${offloaders} unit(s) offloading cargo to ${KIND_METRICS[world.kind[target]].label} #${target}.`);
          }
        } else if (isWalkableWorld(hit[0], hit[2], tileMap)) {
          const queue = Boolean(e.shiftKey);
          for (let i = 0; i < selectedIds.length; i++) {
            const id = selectedIds[i];
            if ((world.flags[id] & EntityFlag.MOBILE) === 0 || world.kind[id] === EntityKind.DEER) continue;
            if (!queue) { world.targetId[id] = -1; world.targetGen[id] = 0; }
            const a = i * 2.39996;
            const r = selectedIds.length > 1 ? 0.25 + Math.sqrt(i) * 0.26 : 0;
            assignSteeredGoal(world, steer, id, hit[0] + Math.cos(a) * r, hit[2] + Math.sin(a) * r, tileMap, obstacles, { queue });
          }
          orderMarker = { x: hit[0], z: hit[2], color: [0.45, 0.85, 1.0, 1], ttl: 0.65 };
        }
        syncHud();
      }
    },
  });

  function maybeRepath(unitId, targetId, ringDist, desiredState, obstacles, dt) {
    const p = steer.paths.get(unitId);
    if (p && p.length > 0) return;
    const cd = (repathCooldown.get(unitId) ?? 0) - dt;
    if (cd > 0) { repathCooldown.set(unitId, cd); return; }
    repathCooldown.set(unitId, 0.4);
    steerToEntityMargin(unitId, targetId, ringDist, obstacles, { bumpSeed: true });
    world.state[unitId] = desiredState;
  }

  function tickDeerWander(dt, obstacles) {
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0 || world.kind[i] !== EntityKind.DEER || (world.flags[i] & EntityFlag.HARVESTABLE) !== 0) continue;
      if (world.state[i] === EntityState.MOVE) continue;
      const t = (wanderTimer.get(i) ?? 2) - dt;
      if (t <= 0) {
        wanderTimer.set(i, 3.0 + Math.random() * 2.5);
        const home = wanderHome.get(i) || [world.x[i], world.z[i]];
        const a = Math.random() * Math.PI * 2;
        const r = Math.random() * 1.6;
        const nx = home[0] + Math.cos(a) * r;
        const nz = home[1] + Math.sin(a) * r;
        if (isWalkableWorld(nx, nz, tileMap)) assignSteeredGoal(world, steer, i, nx, nz, tileMap, obstacles);
      } else {
        wanderTimer.set(i, t);
      }
    }
  }

  function tickUnits(dt, obstacles) {
    const toDestroy = [];
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      if (world.hurtAmt[i] > 0) world.hurtAmt[i] = Math.max(0, world.hurtAmt[i] - dt * 4.5);
      if (hpRevealSet.has(i)) {
        const nextRev = hpRevealSet.get(i) - dt;
        if (nextRev <= 0) hpRevealSet.remove(i);
        else hpRevealSet.set(i, nextRev);
      }
      if (deathPopSet.has(i)) {
        const nextPop = deathPopSet.get(i) - dt;
        if (nextPop <= 0) { deathPopSet.remove(i); world.y[i] = 0; }
        else deathPopSet.set(i, nextPop);
      }

      const kind = world.kind[i];
      if (kind !== EntityKind.DRONE && kind !== EntityKind.LINGER) continue;
      const stats = COMBAT_STATS[kind];
      const st = world.state[i];
      const cd = Math.max(0, (atkCooldown.get(i) ?? 0) - dt);
      atkCooldown.set(i, cd);

      if (st === EntityState.ATTACK) {
        const tid = world.targetId[i];
        if (tid < 0 || world.alive[tid] === 0 || world.gen[tid] !== world.targetGen[i] || (world.flags[tid] & EntityFlag.HARVESTABLE) !== 0) {
          world.state[i] = EntityState.IDLE;
          steer.paths.remove(i);
          continue;
        }
        const dist = Math.hypot(world.x[tid] - world.x[i], world.z[tid] - world.z[i]);
        if (dist <= ATTACK_RANGE + 0.25) {
          world.angle[i] = Math.atan2(world.x[tid] - world.x[i], world.z[tid] - world.z[i]);
          if (cd <= 0) {
            atkCooldown.set(i, stats.atkInterval);
            world.atkAmt[i] = 1.0;
            const hit = applyThresholdDamage(world, hpSet, maxHpSet, tid, stats.dmg);
            if (hit.hit) hpRevealSet.set(tid, 3.5);
            if (hit.killed) {
              hpRevealSet.remove(tid);
              convertDeerToCarcass(world, tid, hpSet, COMBAT_STATS[EntityKind.DEER].meatDrop);
              deathPopSet.set(tid, DEER_FALL_DUR);
              world.y[tid] = 0;
              recordTx(txLog, 'KILL_DEER', `by ${KIND_METRICS[kind].name}#${i} -> carcass#${tid} meat=60`);
              showToast('Wild Deer down! Right-click carcass to harvest meat.', 2400);
            }
          } else {
            world.atkAmt[i] = Math.max(0, world.atkAmt[i] - dt * 3.5);
          }
        } else {
          maybeRepath(i, tid, ATTACK_RANGE - 0.08, EntityState.ATTACK, obstacles, dt);
          world.atkAmt[i] = Math.max(0, world.atkAmt[i] - dt * 4);
        }
      } else if (st === EntityState.HARVEST) {
        const cid = world.targetId[i];
        const validNode = cid >= 0 && world.alive[cid] === 1 && world.gen[cid] === world.targetGen[i] && (world.flags[cid] & EntityFlag.HARVESTABLE) !== 0;
        if (!validNode) {
          const bag = getOrCreateBag(bagSet, i);
          const hid = bagTotal(bag) > 0 ? findNearestHive(world, world.x[i], world.z[i]) : -1;
          if (hid >= 0) { steerToEntityMargin(i, hid, DEPOSIT_RANGE - 0.12, obstacles); world.state[i] = EntityState.RETURN; }
          else { world.state[i] = EntityState.IDLE; steer.paths.remove(i); }
          world.atkAmt[i] = Math.max(0, world.atkAmt[i] - dt * 4);
          continue;
        }
        const dist = Math.hypot(world.x[cid] - world.x[i], world.z[cid] - world.z[i]);
        if (dist <= HARVEST_RANGE + 0.15) {
          repathCooldown.delete(i);
          world.angle[i] = Math.atan2(world.x[cid] - world.x[i], world.z[cid] - world.z[i]);
          world.timer[i] += dt;
          world.atkAmt[i] = Math.min(1, world.timer[i] / stats.harvestInterval);
          if (world.timer[i] >= stats.harvestInterval) {
            world.timer[i] = 0;
            world.atkAmt[i] = 0;
            const bag = getOrCreateBag(bagSet, i);
            const resKey = world.kind[cid] === EntityKind.DEER ? 'meat' : 'crystal';
            const take = addToBag(bag, resKey, Math.min(stats.harvestChunk, world.stored[cid]), stats.cargoCap);
            if (take > 0 && !collectedGuideSent) {
              collectedGuideSent = true;
              onGuideEvent('resource_collected', { id: resKey });
            }
            syncBagToWorld(i);
            world.stored[cid] -= take;
            if (world.stored[cid] === 0 && !toDestroy.includes(cid)) {
              toDestroy.push(cid);
              if (resKey === 'crystal' && !depletedGuideSent && countEntitiesByKind(world, EntityKind.CRYSTAL) <= 1) {
                depletedGuideSent = true;
                onGuideEvent('crystal_depleted');
              }
            }
            if (bagTotal(bag) >= stats.cargoCap || world.stored[cid] === 0) {
              const hid = findNearestHive(world, world.x[i], world.z[i]);
              if (hid >= 0) { steerToEntityMargin(i, hid, DEPOSIT_RANGE - 0.12, obstacles); world.state[i] = EntityState.RETURN; }
              else { world.state[i] = EntityState.IDLE; steer.paths.remove(i); }
            }
          }
        } else {
          maybeRepath(i, cid, HARVEST_RANGE - 0.16, EntityState.HARVEST, obstacles, dt);
          world.atkAmt[i] = Math.max(0, world.atkAmt[i] - dt * 4);
        }
      } else if (st === EntityState.RETURN) {
        // Prefer explicitly targeted Hive if it still has room; otherwise pick nearest Hive with free capacity.
        const tid = world.targetId[i];
        const explicitHive = tid >= 0 && world.alive[tid] === 1 && world.gen[tid] === world.targetGen[i] && world.kind[tid] === EntityKind.HIVE;
        const explicitBag = explicitHive ? bagSet.get(tid) : null;
        const explicitHasRoom = explicitHive && (explicitBag ? bagTotal(explicitBag) : world.stored[tid]) < HIVE_STORAGE_CAP;
        const hid = explicitHasRoom ? tid : findNearestHiveWithRoom(world, bagSet, world.x[i], world.z[i], HIVE_STORAGE_CAP);
        if (hid < 0) { world.state[i] = EntityState.IDLE; steer.paths.remove(i); continue; }
        const dist = Math.hypot(world.x[hid] - world.x[i], world.z[hid] - world.z[i]);
        if (dist <= DEPOSIT_RANGE) {
          repathCooldown.delete(i);
          const uBag = getOrCreateBag(bagSet, i);
          const hBag = getOrCreateBag(bagSet, hid);
          const moved = transferBag(uBag, hBag, HIVE_STORAGE_CAP);
          syncBagToWorld(i); syncBagToWorld(hid);
          if (moved.total > 0) recordTx(txLog, 'DEPOSIT', `${KIND_METRICS[kind].name}#${i}->hive#${hid} +${moved.crystal}C/+${moved.meat}M stored=${hBag.crystal}C/${hBag.meat}M`);
          const cid = world.targetId[i];
          const isNodeTarget = cid >= 0 && world.alive[cid] === 1 && world.gen[cid] === world.targetGen[i] && (world.flags[cid] & EntityFlag.HARVESTABLE) !== 0;
          if (bagTotal(uBag) > 0) {
            // Partially deposited — automatically seek the next nearest Hive with free space.
            const nextHid = findNearestHiveWithRoom(world, bagSet, world.x[i], world.z[i], HIVE_STORAGE_CAP, hid);
            if (nextHid >= 0) {
              steerToEntityMargin(i, nextHid, DEPOSIT_RANGE - 0.12, obstacles);
              world.state[i] = EntityState.RETURN;
            } else {
              world.state[i] = EntityState.IDLE;
              steer.paths.remove(i);
            }
          } else if (isNodeTarget) {
            steerToEntityMargin(i, cid, HARVEST_RANGE - 0.16, obstacles);
            world.state[i] = EntityState.HARVEST;
            world.timer[i] = 0;
          } else {
            world.state[i] = EntityState.IDLE;
            steer.paths.remove(i);
          }
        } else {
          maybeRepath(i, hid, DEPOSIT_RANGE - 0.12, EntityState.RETURN, obstacles, dt);
        }
      } else if (st === EntityState.OFFLOAD) {
        const tid = world.targetId[i];
        const validDst = tid >= 0 && tid !== i && world.alive[tid] === 1 && world.gen[tid] === world.targetGen[i]
          && (world.kind[tid] === EntityKind.DRONE || world.kind[tid] === EntityKind.LINGER);
        if (!validDst) { world.state[i] = EntityState.IDLE; steer.paths.remove(i); continue; }
        const dist = Math.hypot(world.x[tid] - world.x[i], world.z[tid] - world.z[i]);
        if (dist <= 0.96) {
          repathCooldown.delete(i);
          const srcBag = getOrCreateBag(bagSet, i);
          const dstBag = getOrCreateBag(bagSet, tid);
          const dstCap = COMBAT_STATS[world.kind[tid]]?.cargoCap ?? 20;
          const moved = transferBag(srcBag, dstBag, dstCap);
          syncBagToWorld(i); syncBagToWorld(tid);
          if (moved.total > 0) {
            recordTx(txLog, 'OFFLOAD', `${KIND_METRICS[kind].name}#${i}->${KIND_METRICS[world.kind[tid]].name}#${tid} +${moved.crystal}C/+${moved.meat}M`);
            showToast(`Offloaded ${moved.crystal}C / ${moved.meat}M to ${KIND_METRICS[world.kind[tid]].label} #${tid}.`, 1800);
          }
          world.state[i] = EntityState.IDLE;
          steer.paths.remove(i);
        } else {
          maybeRepath(i, tid, 0.82, EntityState.OFFLOAD, obstacles, dt);
        }
      } else if (st === EntityState.ABSORB) {
        const hid = world.targetId[i];
        const validHive = hid >= 0 && world.alive[hid] === 1 && world.gen[hid] === world.targetGen[i] && world.kind[hid] === EntityKind.HIVE;
        const targetHive = validHive ? hid : findNearestHiveWithRoom(world, bagSet, world.x[i], world.z[i], HIVE_STORAGE_CAP);
        if (targetHive < 0) { world.state[i] = EntityState.IDLE; steer.paths.remove(i); continue; }
        const dist = Math.hypot(world.x[targetHive] - world.x[i], world.z[targetHive] - world.z[i]);
        if (dist <= ABSORB_RANGE) {
          repathCooldown.delete(i);
          const res = absorbUnitIntoHive(world, i, targetHive, bagSet, HIVE_STORAGE_CAP, txLog);
          if (res.ok) {
            onGuideEvent('unit_absorbed');
            showToast(`Absorbed ${KIND_METRICS[res.kind].label} (+${res.crystalAdded}C${res.meatAdded ? `/+${res.meatAdded}M` : ''}).`, 1800);
          } else {
            world.state[i] = EntityState.IDLE;
            showToast(res.reason, 2200);
          }
        } else {
          maybeRepath(i, targetHive, ABSORB_RANGE - 0.12, EntityState.ABSORB, obstacles, dt);
        }
      } else {
        world.atkAmt[i] = Math.max(0, world.atkAmt[i] - dt * 4);
      }
    }
    for (const cid of toDestroy) destroyEntity(world, cid);

    // Check evacuating units arriving at any extract pad cell and bank them into evacBuffer.
    if (evacuatingSet.size > 0 && extractZone && extractZone.cells.length > 0) {
      const doneIds = [];
      for (const id of evacuatingSet) {
        if (world.alive[id] === 0) { doneIds.push(id); continue; }
        for (const [q, r] of extractZone.cells) {
          const [px, pz] = hexToWorld(q, r, HEX_RADIUS);
          if (Math.hypot(world.x[id] - px, world.z[id] - pz) <= 0.85) {
            doneIds.push(id);
            break;
          }
        }
      }
      for (const id of doneIds) {
        if (world.alive[id] === 1) bankUnitToEvac(id);
        else evacuatingSet.delete(id);
      }
      // If every player unit has evacuated off the field, return to the Hub automatically.
      const remaining = countEntitiesByKind(world, EntityKind.DRONE)
        + countEntitiesByKind(world, EntityKind.LINGER)
        + countEntitiesByKind(world, EntityKind.HIVE);
      if (remaining === 0 && (evacBuffer.drones + evacBuffer.lingers + evacBuffer.hives) > 0) {
        finishMissionExtract(buildExtractPayload(world, map, bagSet));
      }
    }
  }

  let rafId = 0;
  let lastMs = performance.now();
  let startMs = lastMs;
  let hudAccum = 0;
  let destroyed = false;

  function frame(nowMs) {
    if (destroyed) return;
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
    lastMs = nowMs;
    const elapsed = (nowMs - startMs) / 1000;

    if (!isInputBlocked()) updateRtsCamera(camera, input.getAxes(), dt);
    const obstacles = buildObstacles();
    if (hasDeerAsset) tickDeerWander(dt, obstacles);

    const savedStates = [];
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      const st = world.state[i];
      if (st === EntityState.ATTACK || st === EntityState.HARVEST || st === EntityState.RETURN || st === EntityState.ABSORB || st === EntityState.OFFLOAD) {
        const tid = st === EntityState.RETURN
          ? findNearestHiveWithRoom(world, bagSet, world.x[i], world.z[i], HIVE_STORAGE_CAP)
          : world.targetId[i];
        const stopD = st === EntityState.ATTACK ? ATTACK_RANGE + 0.2
          : st === EntityState.HARVEST ? HARVEST_RANGE + 0.1
            : st === EntityState.OFFLOAD ? 0.96
              : st === EntityState.ABSORB ? ABSORB_RANGE : DEPOSIT_RANGE;
        if (tid >= 0 && world.alive[tid] === 1 && Math.hypot(world.x[tid] - world.x[i], world.z[tid] - world.z[i]) > stopD) {
          savedStates.push([i, st]);
          world.state[i] = EntityState.MOVE;
        }
      }
    }
    tickSteering(world, steer, obstacles, dt);
    for (const [id, st] of savedStates) {
      if (world.alive[id] === 1) world.state[id] = st;
    }
    tickUnits(dt, obstacles);

    hudAccum += dt;
    if (hudAccum >= 0.15) { hudAccum = 0; syncHud(); }

    const batches = [];
    for (const kind of [EntityKind.CRYSTAL, EntityKind.HIVE, EntityKind.LINGER, EntityKind.DRONE]) {
      if (bufs[kind].length < world.cap * INSTANCE_FLOATS) bufs[kind] = new Float32Array(world.cap * INSTANCE_FLOATS);
      const count = packInstancesByKind(world, kind, bufs[kind]);
      if (count > 0) batches.push({ kind, data: bufs[kind], count });
    }
    if (hasDeerAsset) {
      let liveDeerN = 0;
      const fallCounts = new Int32Array(DEER_FALL_STEPS);
      for (let i = 0; i < world.highWater; i++) {
        if (world.alive[i] === 0 || world.kind[i] !== EntityKind.DEER) continue;
        const isCarcass = (world.flags[i] & EntityFlag.HARVESTABLE) !== 0;
        let targetBuf;
        let idx;
        if (!isCarcass) { targetBuf = bufs[EntityKind.DEER]; idx = liveDeerN++; }
        else if (deathPopSet.has(i)) {
          const rawP = 1 - Math.max(0, Math.min(1, deathPopSet.get(i) / DEER_FALL_DUR));
          const step = Math.min(DEER_FALL_STEPS - 1, Math.floor((rawP * rawP) * DEER_FALL_STEPS));
          targetBuf = bufs[DEER_FALL_KEYS[step]];
          idx = fallCounts[step]++;
        } else { targetBuf = bufs[DEER_CARCASS_KEY]; idx = fallCounts[DEER_FALL_STEPS - 1]++; }
        const o = idx * INSTANCE_FLOATS;
        targetBuf[o] = world.x[i]; targetBuf[o + 1] = world.y[i]; targetBuf[o + 2] = world.z[i];
        targetBuf[o + 3] = world.angle[i]; targetBuf[o + 4] = world.moveAmt[i]; targetBuf[o + 5] = world.atkAmt[i];
        targetBuf[o + 6] = world.hurtAmt[i]; targetBuf[o + 7] = world.phase[i];
        targetBuf[o + 8] = 1; targetBuf[o + 9] = 1; targetBuf[o + 10] = 1; targetBuf[o + 11] = 1;
      }
      if (liveDeerN > 0) batches.push({ kind: EntityKind.DEER, data: bufs[EntityKind.DEER], count: liveDeerN });
      for (let s = 0; s < DEER_FALL_STEPS; s++) {
        if (fallCounts[s] > 0) batches.push({ kind: DEER_FALL_KEYS[s], data: bufs[DEER_FALL_KEYS[s]], count: fallCounts[s] });
      }
    }

    const aspect = Math.max(1, canvas.clientWidth) / Math.max(1, canvas.clientHeight);
    const { viewProj, invViewProj } = getCameraMatrices(camera, aspect, false);
    latestViewProj = viewProj;
    latestInvViewProj = invViewProj;

    const lines = [];
    if (extractZone) appendZoneOutlineLines(lines, extractZone.cells, 0.045, [0.98, 0.72, 0.22, 0.85]);
    for (const id of rootedSet) {
      if (world.alive[id] === 1) appendCircleLines(lines, world.x[id], 0.04, world.z[id], STATIC_HIVE_R, [0.68, 0.28, 0.72, 0.65], 32);
    }
    if (pathsInput.checked) {
      steer.paths.forEach((id, path) => {
        if (!path || path.length === 0 || world.alive[id] === 0) return;
        const col = world.state[id] === EntityState.ABSORB ? [0.76, 0.36, 0.88, 0.72]
          : world.state[id] === EntityState.ATTACK ? [1, 0.35, 0.3, 0.65]
            : world.kind[id] === EntityKind.HIVE ? [0.98, 0.75, 0.2, 0.85] : [0.22, 0.88, 1.0, 0.35];
        let px = world.x[id], pz = world.z[id];
        for (const wp of path) {
          lines.push(px, 0.14, pz, col[0], col[1], col[2], col[3], wp[0], 0.14, wp[1], col[0], col[1], col[2], col[3]);
          px = wp[0]; pz = wp[1];
        }
      });
    }

    const selectedSet = new Set(selectedIds);
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      if (world.kind[i] === EntityKind.DEER && (world.flags[i] & EntityFlag.HARVESTABLE) !== 0) {
        appendHealthRingLines(lines, world.x[i], 0.05, world.z[i], 0.68, world.stored[i] / COMBAT_STATS[EntityKind.DEER].meatDrop, 24);
      }
      const bag = bagSet.get(i);
      if (bag && (world.kind[i] === EntityKind.DRONE || world.kind[i] === EntityKind.LINGER)) {
        if (bag.meat > 0) appendCircleLines(lines, world.x[i], 0.22, world.z[i], 0.24, [0.96, 0.38, 0.34, 0.95], 16);
        else if (bag.crystal > 0) appendCircleLines(lines, world.x[i], 0.22, world.z[i], 0.24, [0.18, 0.88, 1.0, 0.95], 16);
      }
      const isSel = selectedSet.has(i);
      if (!isSel && !hpRevealSet.has(i)) continue;
      const r = KIND_METRICS[world.kind[i]]?.radius ?? 0.45;
      if (hpSet.has(i) && maxHpSet.has(i)) {
        appendHealthRingLines(lines, world.x[i], 0.05, world.z[i], r, hpSet.get(i) / maxHpSet.get(i), 24);
      } else if (isSel) {
        appendCircleLines(lines, world.x[i], 0.05, world.z[i], r, [0.29, 0.87, 0.5, 0.95], 24);
      }
    }
    if (orderMarker) {
      orderMarker.ttl -= dt;
      if (orderMarker.ttl <= 0) orderMarker = null;
      else {
        const p = orderMarker.ttl / 0.7;
        appendCircleLines(lines, orderMarker.x, 0.06, orderMarker.z, 0.22 + (1 - p) * 0.48, [orderMarker.color[0], orderMarker.color[1], orderMarker.color[2], p], 20);
      }
    }

    renderer.render({ viewProj, time: elapsed, batches, lineFloats: lines.length > 0 ? new Float32Array(lines) : null, lightMode: 2 });
    rafId = requestAnimationFrame(frame);
  }

  syncHud();
  onStatus(`${map.title} active.`);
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
