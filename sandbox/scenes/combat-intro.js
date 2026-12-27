// Standalone Combat Intro sandbox: Lingers + Drone hunt passive Wild Deer, harvest meat carcasses,
// carry multi-resource { crystal, meat } bags into Field Hives, and extract off the pad.

import { EntityKind, EntityFlag, EntityState, createWorld, attachSparseSet, destroyEntity, packInstancesByKind } from '../../core/ecs.js';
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
  DRONE_SPEED,
  LINGER_SPEED,
  DEER_SPEED,
  HIVE_SPEED,
  HIVE_STORAGE_CAP,
  HARVEST_RANGE,
  ATTACK_RANGE,
  DEPOSIT_RANGE,
  COMBAT_STATS,
  KIND_METRICS,
  populateWorldFromMap,
  countEntitiesByKind,
  getOrCreateBag,
  bagTotal,
  addToBag,
  applyThresholdDamage,
  convertDeerToCarcass,
  morphDroneToHive,
  spawnDroneFromHive,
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
  appendHealthRingLines,
  appendZoneOutlineLines,
} from '../../core/renderer.js';

const STATIC_HIVE_R = 0.95;
const DRONE_STEER_R = 0.30;
const LINGER_STEER_R = 0.28;
const DEER_STEER_R = 0.56;
const HIVE_STEER_R = 0.88;

// Format large resource counts compactly (k/m/b past 4 digits) to prevent HUD jitter.
function fmtNum(n) {
  const v = Math.floor(n || 0);
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(1)}b`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}m`;
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

// Mount the live Combat Intro WebGPU scene inside container.
export async function mountCombatIntroScene({ container, map, assets, ports = {} }) {
  const onExtract = ports.onExtract || (() => {});
  const onStatus = ports.onStatus || (() => {});
  const txLog = ports.txLog || null;

  const root = document.createElement('div');
  root.className = 'scene-root';

  const canvas = document.createElement('canvas');
  canvas.className = 'scene-canvas';
  root.appendChild(canvas);

  const dragBoxEl = document.createElement('div');
  dragBoxEl.className = 'drag-select-box hidden';
  root.appendChild(dragBoxEl);

  // Vertical resource readout stack with tabular numerals (roadmap layout!).
  const resStack = document.createElement('div');
  resStack.className = 'res-stack';
  const rowMeat = document.createElement('div');
  rowMeat.className = 'res-row';
  const rowCrystal = document.createElement('div');
  rowCrystal.className = 'res-row';
  const rowArmy = document.createElement('div');
  rowArmy.className = 'res-row';
  const rowDeer = document.createElement('div');
  rowDeer.className = 'res-row';
  resStack.append(rowMeat, rowCrystal, rowArmy, rowDeer);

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

  const btnRoot = document.createElement('button');
  btnRoot.type = 'button';
  btnRoot.className = 'hud-btn warn';
  btnRoot.textContent = 'Uproot [U]';

  const btnSpawn = document.createElement('button');
  btnSpawn.type = 'button';
  btnSpawn.className = 'hud-btn primary';
  btnSpawn.textContent = 'Spawn Drone [B]';

  const btnExtract = document.createElement('button');
  btnExtract.type = 'button';
  btnExtract.className = 'hud-btn warn';
  btnExtract.textContent = 'Extract [X]';

  actionRow.append(btnMorph, btnRoot, btnSpawn, btnExtract);
  hudBottom.append(selectionLabel, actionRow);

  const hudHint = document.createElement('div');
  hudHint.className = 'hud-hint';
  hudHint.textContent = 'RMB Wild Deer to hunt · RMB red carcass to harvest meat (Drones & Lingers) · M morph · X extract';

  const toast = document.createElement('div');
  toast.className = 'hud-toast hidden';

  root.append(resStack, hudBottom, hudHint, toast);
  container.appendChild(root);

  const renderer = await createWorldRenderer(canvas, (msg) => onStatus(`GPU error: ${msg}`));
  const tileMap = expandMapTiles(map);
  renderer.setTerrain(tileMap, 0.965);

  const deerModel = normalizeModel(assets.deer);
  const DEER_FALL_STEPS = 8;
  const DEER_FALL_KEYS = Array.from({ length: DEER_FALL_STEPS }, (_, idx) => 200 + idx);
  const DEER_CARCASS_KEY = DEER_FALL_KEYS[DEER_FALL_STEPS - 1];
  renderer.registerMesh(EntityKind.DRONE, normalizeModel(assets.drone), KIND_METRICS[EntityKind.DRONE]);
  renderer.registerMesh(EntityKind.LINGER, normalizeModel(assets.linger), KIND_METRICS[EntityKind.LINGER]);
  renderer.registerMesh(EntityKind.DEER, deerModel, KIND_METRICS[EntityKind.DEER]);
  // Bake progressive tip-over/squash/darken poses so Deer collapse smoothly over 0.55s
  // without resizing the shared 32-byte GPU Instance struct used by polyp and living armies.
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
  renderer.registerMesh(EntityKind.HIVE, normalizeModel(assets.hive), KIND_METRICS[EntityKind.HIVE]);

  const world = createWorld(128);
  const steer = createSteeringStore(world);
  const hpSet = attachSparseSet(world);
  const maxHpSet = attachSparseSet(world);
  const hpRevealSet = attachSparseSet(world); // seconds remaining to keep ring visible after HP change
  const deathPopSet = attachSparseSet(world); // brief drop-and-settle timer hiding pose swap on kill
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
      getOrCreateBag(bagSet, id);
    }
  }

  const spawned = populateWorldFromMap(world, map);
  for (const id of spawned) initEntity(id);
  let selectedIds = spawned.filter((id) => world.kind[id] === EntityKind.LINGER || world.kind[id] === EntityKind.DRONE);

  let orderMarker = null;
  let toastTimer = 0;
  const repathCooldown = new Map();
  const repathSeed = new Map();
  const extractZone = map.zones.find((z) => z.kind === 'extract') || null;
  const camera = createRtsCamera({ target: [-0.2, 0, 0], yaw: 0.38, pitch: 0.92, dist: 16.5, boundsRadius: 10 });
  let latestViewProj = null;
  let latestInvViewProj = null;

  const bufs = {
    [EntityKind.DRONE]: new Float32Array(64 * 8),
    [EntityKind.LINGER]: new Float32Array(64 * 8),
    [EntityKind.DEER]: new Float32Array(32 * 8),
    [EntityKind.HIVE]: new Float32Array(32 * 8),
  };
  for (const key of DEER_FALL_KEYS) bufs[key] = new Float32Array(32 * 8);
  const DEER_FALL_DUR = 0.55;

  function showToast(msg, ms = 2400) {
    toast.textContent = msg;
    toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add('hidden'), ms);
  }

  function buildObstacles() {
    const obs = [];
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      if (world.kind[i] === EntityKind.HIVE && rootedSet.has(i)) {
        obs.push({ id: i, x: world.x[i], z: world.z[i], r: STATIC_HIVE_R });
      } else if (world.kind[i] === EntityKind.DEER && (world.flags[i] & EntityFlag.HARVESTABLE) !== 0) {
        obs.push({ id: i, x: world.x[i], z: world.z[i], r: 0.45 });
      }
    }
    return obs;
  }

  function steerToEntityMargin(unitId, targetId, ringDist, obstacles, { bumpSeed = false } = {}) {
    const seed = (repathSeed.get(unitId) ?? unitId) + (bumpSeed ? 1 : 0);
    if (bumpSeed) repathSeed.set(unitId, seed);
    const unitR = steer.radii.get(unitId) ?? 0.3;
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
    return assignSteeredGoal(world, steer, unitId, gx, gz, tileMap, obstacles);
  }

  function pruneSelection() {
    selectedIds = selectedIds.filter((id) => id >= 0 && id < world.highWater && world.alive[id] === 1);
    for (const id of rootedSet) {
      if (id < 0 || id >= world.highWater || world.alive[id] === 0) rootedSet.delete(id);
    }
  }

  function countLiveDeer() {
    let alive = 0;
    let carcasses = 0;
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0 || world.kind[i] !== EntityKind.DEER) continue;
      if ((world.flags[i] & EntityFlag.HARVESTABLE) !== 0) carcasses++;
      else alive++;
    }
    return { alive, carcasses };
  }

  function syncHud() {
    pruneSelection();
    const ext = buildExtractPayload(world, map, bagSet);
    const { alive: liveDeer, carcasses } = countLiveDeer();
    const drones = countEntitiesByKind(world, EntityKind.DRONE);
    const lingers = countEntitiesByKind(world, EntityKind.LINGER);

    // Sum total available meat & crystal held across live units and Hives.
    let totalMeat = 0;
    let totalCrystal = 0;
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      const bag = bagSet.get(i);
      if (bag) {
        totalMeat += bag.meat;
        totalCrystal += bag.crystal;
      }
    }

    rowMeat.innerHTML = `<span class="res-label">Meat</span><span class="res-val">${fmtNum(totalMeat)}</span>`;
    rowMeat.title = `Available: ${totalMeat} | Invested: 0 | Total: ${totalMeat}`;
    rowCrystal.innerHTML = `<span class="res-label">Crystal</span><span class="res-val">${fmtNum(totalCrystal)}</span>`;
    rowCrystal.title = `Available: ${totalCrystal} | Invested: ${ext.extracted.paidHives * 50} | Total: ${totalCrystal + ext.extracted.paidHives * 50}`;
    rowArmy.innerHTML = `<span class="res-label">Squad</span><span class="res-val">${drones}D · ${lingers}L</span>`;
    rowDeer.innerHTML = `<span class="res-label">Deer</span><span class="res-val">${liveDeer} (${carcasses} meat)</span>`;

    const singleId = selectedIds.length === 1 ? selectedIds[0] : -1;
    const singleKind = singleId >= 0 ? world.kind[singleId] : EntityKind.NONE;
    const isSingleHive = singleKind === EntityKind.HIVE;
    btnMorph.classList.toggle('hidden', singleKind !== EntityKind.DRONE);
    btnRoot.classList.toggle('hidden', !isSingleHive);
    btnRoot.textContent = rootedSet.has(singleId) ? 'Uproot [U]' : 'Root [U]';
    btnSpawn.classList.toggle('hidden', !isSingleHive);
    btnExtract.textContent = `Extract (${ext.extracted.meat}M / ${ext.extracted.minerals}C) [X]`;

    if (selectedIds.length === 0) {
      selectionLabel.textContent = 'No selection';
    } else if (singleId >= 0) {
      const m = KIND_METRICS[singleKind];
      const hp = hpSet.has(singleId) ? ` · HP ${Math.ceil(hpSet.get(singleId))}/${maxHpSet.get(singleId)}` : '';
      const bag = bagSet.get(singleId);
      const st = COMBAT_STATS[singleKind];
      const bagTxt = bag && st && st.cargoCap
        ? ` · Bag ${bagTotal(bag)}/${st.cargoCap} (${bag.meat}M/${bag.crystal}C)`
        : (isSingleHive && bag ? ` · Stored ${bag.meat}M/${bag.crystal}C` : '');
      const carcassTxt = singleKind === EntityKind.DEER && (world.flags[singleId] & EntityFlag.HARVESTABLE) !== 0
        ? ` · Meat left ${world.stored[singleId]}`
        : '';
      selectionLabel.textContent = `${m ? m.label : 'Unit'} #${singleId}${hp}${bagTxt}${carcassTxt}`;
    } else {
      const dC = selectedIds.filter((i) => world.kind[i] === EntityKind.DRONE).length;
      const lC = selectedIds.filter((i) => world.kind[i] === EntityKind.LINGER).length;
      selectionLabel.textContent = `Selected: ${dC}D · ${lC}L`;
    }
  }

  function handleMorph() {
    pruneSelection();
    if (selectedIds.length !== 1 || world.kind[selectedIds[0]] !== EntityKind.DRONE) return;
    const oldId = selectedIds[0];
    const oldBag = getOrCreateBag(bagSet, oldId);
    const res = morphDroneToHive(world, oldId, null, txLog);
    if (!res.ok) { showToast(res.reason); return; }
    initEntity(res.id);
    const hBag = getOrCreateBag(bagSet, res.id);
    hBag.meat += oldBag.meat;
    hBag.crystal += oldBag.crystal;
    rootedSet.add(res.id);
    world.flags[res.id] &= ~EntityFlag.MOBILE;
    selectedIds = [res.id];
    showToast('Morphed rooted Field Hive.');
    syncHud();
  }

  function handleToggleRoot() {
    pruneSelection();
    if (selectedIds.length !== 1 || world.kind[selectedIds[0]] !== EntityKind.HIVE) return;
    const id = selectedIds[0];
    if (rootedSet.has(id)) {
      rootedSet.delete(id);
      world.flags[id] |= EntityFlag.MOBILE;
      showToast('Hive uprooted.');
    } else {
      rootedSet.add(id);
      world.flags[id] &= ~EntityFlag.MOBILE;
      world.state[id] = EntityState.IDLE;
      steer.paths.remove(id);
      showToast('Hive rooted.');
    }
    syncHud();
  }

  function handleSpawn() {
    pruneSelection();
    if (selectedIds.length !== 1 || world.kind[selectedIds[0]] !== EntityKind.HIVE) return;
    const res = spawnDroneFromHive(world, selectedIds[0], map.economy.freeDroneFloor, null, txLog);
    if (!res.ok) { showToast(res.reason); return; }
    initEntity(res.id);
    showToast(res.wasFree ? 'Spawned free Drone.' : 'Spawned Drone.');
    syncHud();
  }

  function handleExtract() {
    const payload = buildExtractPayload(world, map, bagSet);
    onExtract(payload);
    showToast(
      `Extracted ${payload.extracted.drones}D/${payload.extracted.lingers}L/${payload.extracted.hives}H (${payload.extracted.meat}M, ${payload.extracted.minerals}C).`,
      3600,
    );
  }

  btnMorph.onclick = handleMorph;
  btnRoot.onclick = handleToggleRoot;
  btnSpawn.onclick = handleSpawn;
  btnExtract.onclick = handleExtract;

  const input = createInputController(canvas, {
    onZoom: (delta) => zoomRtsCamera(camera, delta),
    onOrbit: (dx, dy) => orbitRtsCamera(camera, dx, dy),
    onKey: (code) => {
      if (code === 'KeyM') handleMorph();
      else if (code === 'KeyU') handleToggleRoot();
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
        const obstacles = buildObstacles();
        const target = pickEntityAtWorld(world, hit[0], hit[2]);

        if (target >= 0 && world.kind[target] === EntityKind.DEER) {
          const isCarcass = (world.flags[target] & EntityFlag.HARVESTABLE) !== 0;
          let count = 0;
          for (const id of selectedIds) {
            if (world.kind[id] !== EntityKind.DRONE && world.kind[id] !== EntityKind.LINGER) continue;
            world.targetId[id] = target;
            world.targetGen[id] = world.gen[target];
            world.timer[id] = 0;
            steerToEntityMargin(id, target, isCarcass ? HARVEST_RANGE - 0.16 : ATTACK_RANGE - 0.08, obstacles);
            world.state[id] = isCarcass ? EntityState.HARVEST : EntityState.ATTACK;
            count++;
          }
          if (count > 0) {
            orderMarker = { x: world.x[target], z: world.z[target], color: isCarcass ? [0.98, 0.42, 0.32, 1] : [1, 0.3, 0.3, 1], ttl: 0.7 };
            onStatus(isCarcass ? `Harvesting meat carcass (${count}).` : `Hunting Wild Deer #${target} (${count}).`);
          }
        } else if (isWalkableWorld(hit[0], hit[2], tileMap)) {
          for (let i = 0; i < selectedIds.length; i++) {
            const id = selectedIds[i];
            if ((world.flags[id] & EntityFlag.MOBILE) === 0 || world.kind[id] === EntityKind.DEER) continue;
            const a = i * 2.39996;
            const r = selectedIds.length > 1 ? 0.25 + Math.sqrt(i) * 0.26 : 0;
            assignSteeredGoal(world, steer, id, hit[0] + Math.cos(a) * r, hit[2] + Math.sin(a) * r, tileMap, obstacles, { queue: Boolean(e.shiftKey) });
          }
          orderMarker = { x: hit[0], z: hit[2], color: [0.45, 0.85, 1.0, 1], ttl: 0.6 };
        }
        syncHud();
      }
    },
  });

  // Gentle passive grazing drift for living Wild Deer.
  function tickDeerWander(dt, obstacles) {
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0 || world.kind[i] !== EntityKind.DEER) continue;
      if ((world.flags[i] & EntityFlag.HARVESTABLE) !== 0) continue;
      if (world.state[i] === EntityState.MOVE) continue;
      const t = (wanderTimer.get(i) ?? 2) - dt;
      if (t <= 0) {
        wanderTimer.set(i, 3.0 + Math.random() * 2.5);
        const home = wanderHome.get(i) || [world.x[i], world.z[i]];
        const a = Math.random() * Math.PI * 2;
        const r = Math.random() * 1.6;
        const nx = home[0] + Math.cos(a) * r;
        const nz = home[1] + Math.sin(a) * r;
        if (isWalkableWorld(nx, nz, tileMap)) {
          assignSteeredGoal(world, steer, i, nx, nz, tileMap, obstacles);
        }
      } else {
        wanderTimer.set(i, t);
      }
    }
  }

  // Advance attacks, 20%-threshold hurt flashes, carcass conversion, and meat harvesting/deposits.
  function tickCombatAndHarvest(dt, obstacles) {
    const toDestroy = [];
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      // Decay hurt flash and damage-reveal ring timers cleanly.
      if (world.hurtAmt[i] > 0) world.hurtAmt[i] = Math.max(0, world.hurtAmt[i] - dt * 4.5);
      if (hpRevealSet.has(i)) {
        const nextRev = hpRevealSet.get(i) - dt;
        if (nextRev <= 0) hpRevealSet.remove(i);
        else hpRevealSet.set(i, nextRev);
      }
      if (deathPopSet.has(i)) {
        const nextPop = deathPopSet.get(i) - dt;
        if (nextPop <= 0) {
          deathPopSet.remove(i);
          world.y[i] = 0;
        } else {
          deathPopSet.set(i, nextPop);
        }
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
          world.atkAmt[i] = Math.max(0, world.atkAmt[i] - dt * 4);
          continue;
        }
        const dist = Math.hypot(world.x[tid] - world.x[i], world.z[tid] - world.z[i]);
        if (dist <= ATTACK_RANGE + 0.25) {
          world.angle[i] = Math.atan2(world.x[tid] - world.x[i], world.z[tid] - world.z[i]);
          if (cd <= 0) {
            atkCooldown.set(i, stats.atkInterval);
            world.atkAmt[i] = 1.0;
            const hit = applyThresholdDamage(world, hpSet, maxHpSet, tid, stats.dmg);
            // Reveal the damaged target's ground health ring for 3.5 seconds even when unselected.
            if (hit.hit) hpRevealSet.set(tid, 3.5);
            if (hit.killed) {
              hpRevealSet.remove(tid);
              convertDeerToCarcass(world, tid, hpSet, COMBAT_STATS[EntityKind.DEER].meatDrop);
              // Ease smoothly from upright (0 deg) through 8 baked fall poses to the final darkened carcass.
              deathPopSet.set(tid, DEER_FALL_DUR);
              world.y[tid] = 0;
              recordTx(txLog, 'KILL_DEER', `by ${KIND_METRICS[kind].name}#${i} -> carcass#${tid} meat=60`);
              showToast('Wild Deer down! Right-click the carcass to harvest meat.', 2600);
            }
          } else {
            world.atkAmt[i] = Math.max(0, world.atkAmt[i] - dt * 3.5);
          }
        } else {
          const p = steer.paths.get(i);
          if (!p || p.length === 0) {
            const rc = (repathCooldown.get(i) ?? 0) - dt;
            if (rc <= 0) {
              repathCooldown.set(i, 0.35);
              steerToEntityMargin(i, tid, ATTACK_RANGE - 0.08, obstacles, { bumpSeed: true });
              world.state[i] = EntityState.ATTACK;
            } else {
              repathCooldown.set(i, rc);
            }
          }
          world.atkAmt[i] = Math.max(0, world.atkAmt[i] - dt * 4);
        }
      } else if (st === EntityState.HARVEST) {
        const cid = world.targetId[i];
        if (cid < 0 || world.alive[cid] === 0 || world.gen[cid] !== world.targetGen[i] || (world.flags[cid] & EntityFlag.HARVESTABLE) === 0) {
          const bag = getOrCreateBag(bagSet, i);
          const hid = bagTotal(bag) > 0 ? findNearestHive(world, world.x[i], world.z[i]) : -1;
          if (hid >= 0) {
            steerToEntityMargin(i, hid, DEPOSIT_RANGE - 0.12, obstacles);
            world.state[i] = EntityState.RETURN;
          } else {
            world.state[i] = EntityState.IDLE;
            steer.paths.remove(i);
          }
          world.atkAmt[i] = Math.max(0, world.atkAmt[i] - dt * 4);
          continue;
        }
        const dist = Math.hypot(world.x[cid] - world.x[i], world.z[cid] - world.z[i]);
        if (dist <= HARVEST_RANGE + 0.15) {
          world.angle[i] = Math.atan2(world.x[cid] - world.x[i], world.z[cid] - world.z[i]);
          world.timer[i] += dt;
          world.atkAmt[i] = Math.min(1, world.timer[i] / stats.harvestInterval);
          if (world.timer[i] >= stats.harvestInterval) {
            world.timer[i] = 0;
            world.atkAmt[i] = 0;
            const bag = getOrCreateBag(bagSet, i);
            const take = addToBag(bag, 'meat', Math.min(stats.harvestChunk, world.stored[cid]), stats.cargoCap);
            world.stored[cid] -= take;
            if (world.stored[cid] === 0 && !toDestroy.includes(cid)) toDestroy.push(cid);
            if (bagTotal(bag) >= stats.cargoCap || world.stored[cid] === 0) {
              const hid = findNearestHive(world, world.x[i], world.z[i]);
              if (hid >= 0) {
                steerToEntityMargin(i, hid, DEPOSIT_RANGE - 0.12, obstacles);
                world.state[i] = EntityState.RETURN;
              } else {
                world.state[i] = EntityState.IDLE;
                steer.paths.remove(i);
              }
            }
          }
        } else {
          const p = steer.paths.get(i);
          if (!p || p.length === 0) {
            steerToEntityMargin(i, cid, HARVEST_RANGE - 0.16, obstacles, { bumpSeed: true });
            world.state[i] = EntityState.HARVEST;
          }
          world.atkAmt[i] = Math.max(0, world.atkAmt[i] - dt * 4);
        }
      } else if (st === EntityState.RETURN) {
        const hid = findNearestHive(world, world.x[i], world.z[i]);
        if (hid < 0) { world.state[i] = EntityState.IDLE; continue; }
        const dist = Math.hypot(world.x[hid] - world.x[i], world.z[hid] - world.z[i]);
        if (dist <= DEPOSIT_RANGE) {
          const uBag = getOrCreateBag(bagSet, i);
          const hBag = getOrCreateBag(bagSet, hid);
          const room = Math.max(0, HIVE_STORAGE_CAP - bagTotal(hBag));
          const dropM = Math.min(uBag.meat, room);
          hBag.meat += dropM;
          uBag.meat -= dropM;
          if (dropM > 0) recordTx(txLog, 'DEPOSIT_MEAT', `${KIND_METRICS[kind].name}#${i}->hive#${hid} +${dropM} meat=${hBag.meat}`);
          const cid = world.targetId[i];
          if (bagTotal(uBag) === 0 && cid >= 0 && world.alive[cid] === 1 && (world.flags[cid] & EntityFlag.HARVESTABLE) !== 0) {
            steerToEntityMargin(i, cid, HARVEST_RANGE - 0.16, obstacles);
            world.state[i] = EntityState.HARVEST;
            world.timer[i] = 0;
          } else {
            world.state[i] = EntityState.IDLE;
            steer.paths.remove(i);
          }
        } else {
          const p = steer.paths.get(i);
          if (!p || p.length === 0) {
            steerToEntityMargin(i, hid, DEPOSIT_RANGE - 0.12, obstacles, { bumpSeed: true });
            world.state[i] = EntityState.RETURN;
          }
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

  function frame(nowMs) {
    if (destroyed) return;
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
    lastMs = nowMs;
    const elapsed = (nowMs - startMs) / 1000;

    updateRtsCamera(camera, input.getAxes(), dt);
    const obstacles = buildObstacles();
    tickDeerWander(dt, obstacles);

    const savedStates = [];
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      const st = world.state[i];
      if (st === EntityState.ATTACK || st === EntityState.HARVEST || st === EntityState.RETURN) {
        const tid = st === EntityState.RETURN ? findNearestHive(world, world.x[i], world.z[i]) : world.targetId[i];
        const stopD = st === EntityState.ATTACK ? ATTACK_RANGE + 0.2 : st === EntityState.HARVEST ? HARVEST_RANGE + 0.1 : DEPOSIT_RANGE;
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
    tickCombatAndHarvest(dt, obstacles);

    hudAccum += dt;
    if (hudAccum >= 0.15) {
      hudAccum = 0;
      syncHud();
    }

    const batches = [];
    for (const kind of [EntityKind.HIVE, EntityKind.LINGER, EntityKind.DRONE]) {
      const count = packInstancesByKind(world, kind, bufs[kind]);
      if (count > 0) batches.push({ kind, data: bufs[kind], count });
    }
    // Split live upright Deer, mid-fall Deer poses, and final resting carcasses across their static batches.
    let liveDeerN = 0;
    const fallCounts = new Int32Array(DEER_FALL_STEPS);
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0 || world.kind[i] !== EntityKind.DEER) continue;
      const isCarcass = (world.flags[i] & EntityFlag.HARVESTABLE) !== 0;
      let targetBuf;
      let idx;
      if (!isCarcass) {
        targetBuf = bufs[EntityKind.DEER];
        idx = liveDeerN++;
      } else if (deathPopSet.has(i)) {
        const rawP = 1 - Math.max(0, Math.min(1, deathPopSet.get(i) / DEER_FALL_DUR));
        // Ease-out curve accelerates the tip-over naturally like gravity catching the body.
        const eased = rawP * rawP;
        const step = Math.min(DEER_FALL_STEPS - 1, Math.floor(eased * DEER_FALL_STEPS));
        targetBuf = bufs[DEER_FALL_KEYS[step]];
        idx = fallCounts[step]++;
      } else {
        targetBuf = bufs[DEER_CARCASS_KEY];
        idx = fallCounts[DEER_FALL_STEPS - 1]++;
      }
      const o = idx * 8;
      targetBuf[o] = world.x[i];
      targetBuf[o + 1] = world.y[i];
      targetBuf[o + 2] = world.z[i];
      targetBuf[o + 3] = world.angle[i];
      targetBuf[o + 4] = world.moveAmt[i];
      targetBuf[o + 5] = world.atkAmt[i];
      targetBuf[o + 6] = world.hurtAmt[i];
      targetBuf[o + 7] = world.phase[i];
    }
    if (liveDeerN > 0) batches.push({ kind: EntityKind.DEER, data: bufs[EntityKind.DEER], count: liveDeerN });
    for (let s = 0; s < DEER_FALL_STEPS; s++) {
      if (fallCounts[s] > 0) batches.push({ kind: DEER_FALL_KEYS[s], data: bufs[DEER_FALL_KEYS[s]], count: fallCounts[s] });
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
    // Red/amber harvest ring marks dead Deer meat carcasses clearly.
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      if (world.kind[i] === EntityKind.DEER && (world.flags[i] & EntityFlag.HARVESTABLE) !== 0) {
        const meatRatio = Math.max(0, Math.min(1, world.stored[i] / COMBAT_STATS[EntityKind.DEER].meatDrop));
        appendHealthRingLines(lines, world.x[i], 0.05, world.z[i], 0.68, meatRatio, 24);
      }
      const bag = bagSet.get(i);
      if (bag && bag.meat > 0 && (world.kind[i] === EntityKind.DRONE || world.kind[i] === EntityKind.LINGER)) {
        appendCircleLines(lines, world.x[i], 0.2, world.z[i], 0.24, [0.96, 0.38, 0.34, 0.95], 16);
      }
    }
    // Draw ground health-arc rings on selected units or any unit damaged within the last 3.5s.
    const selectedSet = new Set(selectedIds);
    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      const isSel = selectedSet.has(i);
      const isRevealed = hpRevealSet.has(i);
      if (!isSel && !isRevealed) continue;
      const r = KIND_METRICS[world.kind[i]]?.radius ?? 0.4;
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
  onStatus('Combat Intro active — right-click a Wild Deer to hunt!');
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
