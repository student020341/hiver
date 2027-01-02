// Thin visual/UI sandbox scene composing core/viewport.js with pure headless game/combat-sim.js.

import { INSTANCE_FLOATS, isEntityAlive, packAllInstances } from '../../core/ecs.js';
import { HEX_RADIUS, hexToWorld, worldToHex } from '../../core/hex.js';
import { projectPoint } from '../../core/math.js';
import { normalizeModel } from '../../core/model.js';
import {
  appendCircleLines,
  appendHealthRingLines,
  appendZoneOutlineLines,
} from '../../core/renderer.js';
import { mountWorldViewport } from '../../core/viewport.js';
import { DEFAULT_JOB_ORDER } from '../../core/zones.js';
import {
  ProtoKind,
  ResourceKind,
  PROTO_ARCHETYPES,
  getProtoRadius,
} from '../../game/data/proto.js';
import {
  BUILD_BASE_COST,
  tilesToWorld,
  worldToTiles,
  createCombatSim,
  tickCombatSim,
  spawnUnit,
  spawnLooseDrop,
  markEntities,
  undraftUnits,
  orderMoveDrafted,
  orderAttackDrafted,
  orderAttackMoveDrafted,
  orderGatherDrafted,
  orderHaulDrafted,
  orderDepositDrafted,
  orderDraftedPatrol,
  orderBuildBase,
  trainUnitFromBase,
  applyPrioritiesNow,
  isValidBuildSite,
  getCombatSummary,
} from '../../game/combat-sim.js';

const PRIORITY_STORAGE_KEY = 'hiver:proto:priorities:v1';

const ALL_KINDS = Object.freeze([
  ProtoKind.SCOUT,
  ProtoKind.COMBATANT,
  ProtoKind.BASE,
  ProtoKind.CRYSTAL,
  ProtoKind.LOOSE,
  ProtoKind.DEER,
  ProtoKind.CORPSE,
  ProtoKind.SUPPLY_CACHE,
]);

const JOB_LABELS = Object.freeze({
  combat: 'Combat',
  haul: 'Haul',
  gather: 'Gather',
});

// Load saved per-unit-type priority table from localStorage safely.
function loadSavedPriorities() {
  try {
    const raw = localStorage.getItem(PRIORITY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

// Persist current priority table to localStorage safely.
function savePriorities(data) {
  try {
    localStorage.setItem(PRIORITY_STORAGE_KEY, JSON.stringify(data));
  } catch {}
}

// Append a dashed ground-plane circle (used for drafted unit outer indicators).
function appendDashedCircleLines(out, cx, y, cz, radius, color, segments = 16) {
  for (let i = 0; i < segments; i++) {
    if (i % 2 === 1) continue;
    const a0 = (i / segments) * Math.PI * 2;
    const a1 = ((i + 0.78) / segments) * Math.PI * 2;
    out.push(
      cx + Math.cos(a0) * radius, y, cz + Math.sin(a0) * radius, color[0], color[1], color[2], color[3],
      cx + Math.cos(a1) * radius, y, cz + Math.sin(a1) * radius, color[0], color[1], color[2], color[3],
    );
  }
}

// Append a ground-plane diamond marker centered at (cx, y, cz).
function appendDiamondLines(out, cx, y, cz, radius, color) {
  const pts = [
    [cx, cz - radius],
    [cx + radius, cz],
    [cx, cz + radius],
    [cx - radius, cz],
  ];
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    out.push(
      a[0], y, a[1], color[0], color[1], color[2], color[3],
      b[0], y, b[1], color[0], color[1], color[2], color[3],
    );
  }
}

// Append a single line segment between two 3D points.
function appendSegment(out, x0, y0, z0, x1, y1, z1, color) {
  out.push(
    x0, y0, z0, color[0], color[1], color[2], color[3],
    x1, y1, z1, color[0], color[1], color[2], color[3],
  );
}

// Count alive entities per kind in one pass over sim.world.
function countAllAliveByKind(world, outCounts) {
  outCounts.fill(0);
  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 1) {
      const k = world.kind[i];
      if (k < outCounts.length) outCounts[k]++;
    }
  }
}

// Check if an entity can be targeted by Kill marks or RMB attacks (deer, red units, red bases, caches).
function isHostileOrPrey(world, id) {
  return world.kind[id] === ProtoKind.DEER || world.team[id] === 2;
}

// Check if an entity is selectable by the player.
function isPlayerSelectable(world, id) {
  if (world.team[id] !== 1) return false;
  const k = world.kind[id];
  return k === ProtoKind.SCOUT || k === ProtoKind.COMBATANT || k === ProtoKind.BASE;
}

// Check if a DOM event originates from an editable input/select so drawer shortcuts don't interrupt typing.
function isTypingTarget(e) {
  const tag = e?.target?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

// Mount the live proto/combat-decay WebGPU sandbox inside container.
export async function mountProtoCombatDecayScene({ container, map, assets, ports = {} }) {
  const onStatus = ports.onStatus || (() => {});
  const scoutArch = PROTO_ARCHETYPES[ProtoKind.SCOUT];
  const combatArch = PROTO_ARCHETYPES[ProtoKind.COMBATANT];
  const baseArch = PROTO_ARCHETYPES[ProtoKind.BASE];
  const crystalArch = PROTO_ARCHETYPES[ProtoKind.CRYSTAL];
  const looseArch = PROTO_ARCHETYPES[ProtoKind.LOOSE];
  const deerArch = PROTO_ARCHETYPES[ProtoKind.DEER];
  const corpseArch = PROTO_ARCHETYPES[ProtoKind.CORPSE];
  const cacheArch = PROTO_ARCHETYPES[ProtoKind.SUPPLY_CACHE];

  const sim = createCombatSim(map, {
    populateDefault: true,
    initialCrystal: 150,
    autoMarkCorpses: false,
    decaySpeedMultiplier: 1,
  });
  const savedPriorities = loadSavedPriorities();
  if (savedPriorities) sim.zones.importPriorities(savedPriorities);
  const { world } = sim;

  const buffersByKind = new Map([
    [ProtoKind.SCOUT, new Float32Array(64 * INSTANCE_FLOATS)],
    [ProtoKind.COMBATANT, new Float32Array(64 * INSTANCE_FLOATS)],
    [ProtoKind.BASE, new Float32Array(16 * INSTANCE_FLOATS)],
    [ProtoKind.CRYSTAL, new Float32Array(32 * INSTANCE_FLOATS)],
    [ProtoKind.LOOSE, new Float32Array(128 * INSTANCE_FLOATS)],
    [ProtoKind.DEER, new Float32Array(32 * INSTANCE_FLOATS)],
    [ProtoKind.CORPSE, new Float32Array(64 * INSTANCE_FLOATS)],
    [ProtoKind.SUPPLY_CACHE, new Float32Array(16 * INSTANCE_FLOATS)],
  ]);
  const kindCountsScratch = new Int32Array(16);

  // Grow a kind's packed instance Float32Array buffer whenever live count exceeds capacity.
  function ensureKindBuffer(kind, needed) {
    const cur = buffersByKind.get(kind);
    const curCap = cur ? Math.floor(cur.length / INSTANCE_FLOATS) : 0;
    if (needed <= curCap) return;
    let nextCap = Math.max(16, curCap || 16);
    while (nextCap < needed) nextCap *= 2;
    buffersByKind.set(kind, new Float32Array(nextCap * INSTANCE_FLOATS));
  }

  let selectedIds = [];
  let selectedWaypointId = null;
  let renameWaypointId = null;
  // 'select' | 'attack_move' | 'mark_kill' | 'mark_gather' | 'mark_haul' | 'unmark' | 'waypoint' | 'draft_patrol' | 'build_base'
  let toolMode = 'select';
  let hoverQR = null;
  let draftPatrolPoints = [];
  let orderRings = []; // brief crimson target cues from Attack-Move clicks
  let activeDrawerTab = 'priorities'; // 'priorities' | 'waypoints' | 'patrols' | 'route_builder'
  let routeDraft = null; // { id: number|null, name, mode, unitCap, leashTiles, waypointIds }
  let telemetryAccum = 0;

  // ---- Top-right Telemetry Stack ----
  const resStack = document.createElement('div');
  resStack.className = 'res-stack';
  resStack.style.minWidth = '248px';
  resStack.style.gap = '4px';

  const makeRow = (label) => {
    const row = document.createElement('div');
    row.className = 'res-row';
    const l = document.createElement('span');
    l.className = 'res-label';
    l.textContent = label;
    const v = document.createElement('span');
    v.className = 'res-val';
    v.textContent = '--';
    row.append(l, v);
    return { row, l, v };
  };

  const bankRow = makeRow('Bank C / M');
  const basesRow = makeRow('Player Bases');
  const armyRow = makeRow('Army S / C / Dr');
  const fieldRow = makeRow('Deer / Crp / Ls');
  const redRow = makeRow('Red Enc / Gar');
  const brainRow = makeRow('Queue P | R (H/Bg)');
  const mergeRow = makeRow('Merges L / C');

  bankRow.v.style.color = '#67e8f9';
  redRow.v.style.color = '#fca5a5';

  const sep1 = document.createElement('div');
  sep1.style.cssText = 'border-top:1px solid rgba(148,163,184,0.18);padding-top:4px;margin-top:2px;display:flex;flex-direction:column;gap:3px;';
  sep1.append(armyRow.row, fieldRow.row, redRow.row);

  const sep2 = document.createElement('div');
  sep2.style.cssText = 'border-top:1px solid rgba(148,163,184,0.18);padding-top:4px;margin-top:2px;display:flex;flex-direction:column;gap:3px;';
  sep2.append(brainRow.row, mergeRow.row);

  resStack.append(bankRow.row, basesRow.row, sep1, sep2);

  // ---- Bottom-left Command Dock ----
  const hudDock = document.createElement('div');
  hudDock.className = 'hud-dock';
  hudDock.style.maxWidth = '720px';

  const selectionLabel = document.createElement('div');
  selectionLabel.className = 'hud-selection';

  const toolRow = document.createElement('div');
  toolRow.className = 'hud-actions';
  toolRow.style.flexWrap = 'wrap';

  const actionRow = document.createElement('div');
  actionRow.className = 'hud-actions';
  actionRow.style.flexWrap = 'wrap';

  const toggleRow = document.createElement('div');
  toggleRow.className = 'hud-actions';
  toggleRow.style.flexWrap = 'wrap';
  toggleRow.style.gap = '12px';

  const mkBtn = (text, cls = 'hud-btn') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = text;
    return b;
  };

  const btnSelect = mkBtn('Select [Esc]');
  const btnAttackMove = mkBtn('Attack-Move [F]');
  const btnMarkGather = mkBtn('Mark Gather [M]');
  const btnMarkHaul = mkBtn('Mark Haul [H]');
  const btnUnmark = mkBtn('Unmark [C]');
  const btnWaypoint = mkBtn('Waypoint [T]');
  const btnDraftPatrol = mkBtn('Draft Patrol [P]');
  const btnCommitPatrol = mkBtn('Start Patrol (0)', 'hud-btn primary hidden');
  const btnBuildBase = mkBtn('Build Base [B]');
  toolRow.append(
    btnSelect, btnAttackMove, btnMarkGather, btnMarkHaul,
    btnUnmark, btnWaypoint, btnDraftPatrol, btnCommitPatrol, btnBuildBase,
  );

  const btnTrainScout = mkBtn(`Train Scout (${scoutArch.buildCost}C)`);
  const btnTrainCombat = mkBtn(`Train Combatant (${combatArch.buildCost}C)`);
  const btnUndraft = mkBtn('Undraft [U]');
  const btnAddScouts = mkBtn('+10 Scouts');
  const btnAddCombats = mkBtn('+10 Combatants');
  const btnAddDrops = mkBtn('+50 Drops');
  const btnDrawer = mkBtn('Priorities & Patrols [Tab]');
  actionRow.append(
    btnTrainScout, btnTrainCombat, btnUndraft,
    btnAddScouts, btnAddCombats, btnAddDrops, btnDrawer,
  );

  const mkCheck = (labelText, checked, onChange) => {
    const wrap = document.createElement('label');
    wrap.className = 'hud-check';
    const inp = document.createElement('input');
    inp.type = 'checkbox';
    inp.checked = checked;
    inp.onchange = () => onChange(inp.checked);
    wrap.append(inp, document.createTextNode(` ${labelText}`));
    return { wrap, inp };
  };

  const chkFastDecay = mkCheck('Fast Decay 10x', false, (checked) => {
    sim.decaySpeedMultiplier = checked ? 10 : 1;
    onStatus(`Corpse decay speed: ${sim.decaySpeedMultiplier}x.`);
  });
  const chkAutoCorpse = mkCheck('Auto-mark Corpses', false, (checked) => {
    sim.autoMarkCorpses = checked;
    onStatus(`Auto-mark corpses: ${sim.autoMarkCorpses ? 'ON' : 'OFF'}.`);
  });
  const chkFreeBuild = mkCheck(`Free Build (${BUILD_BASE_COST}C off)`, true, (checked) => {
    onStatus(`Free Build: ${checked ? 'ON' : `OFF (${BUILD_BASE_COST} crystal)`}.`);
  });
  toggleRow.append(chkFastDecay.wrap, chkAutoCorpse.wrap, chkFreeBuild.wrap);

  const groupRow = document.createElement('div');
  groupRow.className = 'hud-actions hidden';
  groupRow.style.marginTop = '2px';
  groupRow.style.gap = '4px';

  hudDock.append(selectionLabel, toolRow, actionRow, toggleRow, groupRow);

  const hudHint = document.createElement('div');
  hudHint.className = 'hud-hint';
  hudHint.textContent = 'F atk-move · M gather · H haul · C unmark · T waypoint · N rename · Del del wp · P patrol · B build · RMB move/attack/gather · U undraft · Tab drawer';

  // ---- Selected Waypoint Banner ----
  const wpBanner = document.createElement('div');
  wpBanner.className = 'wp-banner hidden';
  const wpBannerText = document.createElement('span');
  const wpBannerCoords = document.createElement('span');
  wpBannerCoords.className = 'mono';
  const wpBannerRename = mkBtn('Rename [N]', 'hud-btn warn');
  const wpBannerDelete = mkBtn('Delete [Del]', 'hud-btn danger');
  const wpBannerClose = mkBtn('×');
  wpBanner.append(wpBannerText, wpBannerCoords, wpBannerRename, wpBannerDelete, wpBannerClose);

  // ---- Quick Floating Waypoint Rename Box ----
  const renamePop = document.createElement('div');
  renamePop.className = 'wp-rename-pop hidden';
  const renameTitle = document.createElement('div');
  renameTitle.className = 'wp-rename-pop-title';
  renameTitle.textContent = 'Rename Waypoint';
  const renameInput = document.createElement('input');
  renameInput.type = 'text';
  renameInput.className = 'drawer-input';
  renameInput.placeholder = 'Waypoint name...';
  const renameActions = document.createElement('div');
  renameActions.className = 'wp-rename-pop-actions';
  const btnRenameCancel = mkBtn('Cancel');
  const btnRenameSave = mkBtn('Save', 'hud-btn primary');
  renameActions.append(btnRenameCancel, btnRenameSave);
  renamePop.append(renameTitle, renameInput, renameActions);

  // ---- 4-Screen Command Drawer ----
  const drawerBackdrop = document.createElement('div');
  drawerBackdrop.className = 'priority-backdrop hidden';

  const drawerCard = document.createElement('div');
  drawerCard.className = 'priority-card drawer-card';

  const drawerHeader = document.createElement('div');
  drawerHeader.className = 'priority-header';
  const drawerTitleWrap = document.createElement('div');
  const drawerTitle = document.createElement('strong');
  drawerTitle.textContent = 'Command Drawer';
  const epochBadge = document.createElement('span');
  epochBadge.className = 'badge';
  epochBadge.style.marginLeft = '8px';
  epochBadge.textContent = 'Epoch #0';
  drawerTitleWrap.append(drawerTitle, epochBadge);
  const btnCloseDrawer = mkBtn('X');
  drawerHeader.append(drawerTitleWrap, btnCloseDrawer);

  const drawerTabs = document.createElement('div');
  drawerTabs.className = 'drawer-tabs';
  const tabPriorities = mkBtn('Priorities', 'hud-btn drawer-tab active');
  const tabWaypoints = mkBtn('Waypoints', 'hud-btn drawer-tab');
  const tabPatrols = mkBtn('Patrols', 'hud-btn drawer-tab');
  drawerTabs.append(tabPriorities, tabWaypoints, tabPatrols);

  const drawerBody = document.createElement('div');
  drawerBody.className = 'drawer-body';

  const drawerFooter = document.createElement('div');
  drawerFooter.className = 'priority-footer';
  const btnResetPrio = mkBtn('Reset Defaults');
  const btnApplyNow = mkBtn('Apply Now', 'hud-btn primary');
  drawerFooter.append(btnResetPrio, btnApplyNow);

  drawerCard.append(drawerHeader, drawerTabs, drawerBody, drawerFooter);
  drawerBackdrop.appendChild(drawerCard);

  // ---- Selection Helpers ----
  function getSelectedUnits() {
    return selectedIds.filter((id) => {
      if (!isEntityAlive(world, id) || world.team[id] !== 1) return false;
      return world.kind[id] === ProtoKind.SCOUT || world.kind[id] === ProtoKind.COMBATANT;
    });
  }

  function getSelectedCombatUnits() {
    return selectedIds.filter((id) => isEntityAlive(world, id) && world.team[id] === 1 && world.kind[id] === ProtoKind.COMBATANT);
  }

  function getActivePlayerBase() {
    const selBase = selectedIds.find((id) => isEntityAlive(world, id) && world.team[id] === 1 && world.kind[id] === ProtoKind.BASE);
    if (selBase !== undefined) return selBase;
    for (const bid of sim.playerBases) {
      if (isEntityAlive(world, bid)) return bid;
    }
    return -1;
  }

  function getSpawnAnchor() {
    const baseId = getActivePlayerBase();
    if (baseId >= 0) return [world.x[baseId] + 2.0, world.z[baseId]];
    return [-16, 0];
  }

  // ---- Priority Helpers ----
  function getUnitPriorityRecord(unitType) {
    const exported = sim.zones.exportPriorities();
    const rec = exported[unitType];
    if (rec) return { order: [...rec.order], enabled: { ...rec.enabled } };
    return { order: [...DEFAULT_JOB_ORDER], enabled: { combat: true, haul: true, gather: true } };
  }

  function updateUnitPriority(unitType, next) {
    sim.zones.setUnitTypePriority(unitType, next);
    savePriorities(sim.zones.exportPriorities());
    renderDrawerContent();
  }

  // Build one reorderable job priority card for 'scout' or 'combatant'.
  function buildPriorityCard(unitType, title, capabilityFlags) {
    const rec = getUnitPriorityRecord(unitType);
    const section = document.createElement('div');
    section.className = 'drawer-section';

    const head = document.createElement('div');
    head.className = 'drawer-section-head';
    head.textContent = title;
    section.appendChild(head);

    const list = document.createElement('div');
    list.className = 'priority-list';

    rec.order.forEach((job, idx) => {
      const supported = capabilityFlags[job] !== false;
      const row = document.createElement('div');
      row.className = supported ? 'priority-row' : 'priority-row disabled-cap';

      const chkWrap = document.createElement('label');
      chkWrap.className = 'priority-job-label';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.disabled = !supported;
      chk.checked = supported && rec.enabled[job] !== false;
      chk.onchange = () => {
        updateUnitPriority(unitType, { enabled: { ...rec.enabled, [job]: chk.checked } });
      };
      const rank = document.createElement('span');
      rank.className = 'priority-rank';
      rank.textContent = `${idx + 1}.`;
      const name = document.createElement('span');
      name.textContent = supported ? (JOB_LABELS[job] || job) : `${JOB_LABELS[job] || job} (N/A)`;
      chkWrap.append(chk, rank, name);

      const controls = document.createElement('div');
      controls.className = 'priority-row-btns';
      const btnUp = mkBtn('↑');
      btnUp.disabled = !supported || idx === 0;
      btnUp.onclick = () => {
        const order = [...rec.order];
        [order[idx - 1], order[idx]] = [order[idx], order[idx - 1]];
        updateUnitPriority(unitType, { order });
      };
      const btnDown = mkBtn('↓');
      btnDown.disabled = !supported || idx === rec.order.length - 1;
      btnDown.onclick = () => {
        const order = [...rec.order];
        [order[idx], order[idx + 1]] = [order[idx + 1], order[idx]];
        updateUnitPriority(unitType, { order });
      };
      controls.append(btnUp, btnDown);
      row.append(chkWrap, controls);
      list.appendChild(row);
    });

    section.appendChild(list);
    return section;
  }

  // Sync the on-screen selected Waypoint Banner.
  function syncWaypointBanner() {
    const wp = selectedWaypointId !== null ? sim.zones.getWaypoint(selectedWaypointId) : null;
    if (!wp) {
      selectedWaypointId = null;
      wpBanner.classList.add('hidden');
      return;
    }
    wpBannerText.textContent = `Waypoint: "${wp.name}"`;
    wpBannerCoords.textContent = `(${wp.q}, ${wp.r})`;
    wpBanner.classList.remove('hidden');
  }

  // Convert stored world leashRadius to rounded integer hex tiles (min 1).
  function leashToTiles(leashRadius) {
    return Math.max(1, Math.round(worldToTiles(leashRadius)));
  }

  // Open the Route Builder screen for a new draft or existing route.
  function openRouteBuilder(route = null) {
    if (route) {
      routeDraft = {
        id: route.id,
        name: route.name,
        mode: route.mode === 'ping-pong' ? 'ping-pong' : 'loop',
        unitCap: route.unitCap,
        leashTiles: leashToTiles(route.leashRadius),
        waypointIds: [...route.waypointIds],
      };
    } else {
      const routes = sim.zones.listPatrolRoutes();
      routeDraft = {
        id: null,
        name: `Patrol ${routes.length + 1}`,
        mode: 'ping-pong',
        unitCap: 2,
        leashTiles: 4,
        waypointIds: [],
      };
    }
    activeDrawerTab = 'route_builder';
    renderDrawerContent();
  }

  // ---- 4-Screen Drawer Renderer ----
  function renderDrawerContent() {
    epochBadge.textContent = `Epoch #${sim.zones.getPriorityEpoch()}`;
    const isBuilder = activeDrawerTab === 'route_builder';
    drawerTabs.classList.toggle('hidden', isBuilder);
    tabPriorities.classList.toggle('active', activeDrawerTab === 'priorities');
    tabWaypoints.classList.toggle('active', activeDrawerTab === 'waypoints');
    tabPatrols.classList.toggle('active', activeDrawerTab === 'patrols');
    drawerFooter.classList.toggle('hidden', activeDrawerTab !== 'priorities');
    drawerBody.innerHTML = '';

    // Screen 1: Priorities
    if (activeDrawerTab === 'priorities') {
      const note = document.createElement('div');
      note.className = 'priority-note';
      note.textContent = 'Top-to-bottom job order persisted locally per unit type. Combatants cannot gather deposits or corpses. Click Apply Now to re-evaluate active autonomous units immediately.';

      const grid = document.createElement('div');
      grid.className = 'drawer-grid-2';
      grid.append(
        buildPriorityCard('scout', 'Scout', { combat: true, haul: true, gather: true }),
        buildPriorityCard('combatant', 'Combatant', { combat: true, haul: true, gather: false }),
      );
      drawerBody.append(note, grid);
      return;
    }

    // Screen 2: Waypoints
    if (activeDrawerTab === 'waypoints') {
      const waypoints = sim.zones.listWaypoints();
      const wpSection = document.createElement('div');
      wpSection.className = 'drawer-section';
      const wpHead = document.createElement('div');
      wpHead.className = 'drawer-section-head';
      wpHead.innerHTML = `<span>Placed Waypoints (${waypoints.length})</span><span class="muted" style="font-weight:400;text-transform:none;">Press T in world to place</span>`;
      wpSection.appendChild(wpHead);

      if (waypoints.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'priority-note';
        empty.textContent = 'No waypoints yet. Close drawer and press [T] to click-place named waypoints.';
        wpSection.appendChild(empty);
      } else {
        for (const wp of waypoints) {
          const row = document.createElement('div');
          row.className = 'wp-row';

          const inp = document.createElement('input');
          inp.type = 'text';
          inp.className = 'drawer-input';
          inp.value = wp.name;
          inp.onchange = () => {
            const next = inp.value.trim() || wp.name;
            sim.zones.renameWaypoint(wp.id, next);
            inp.value = next;
            syncWaypointBanner();
            onStatus(`Renamed waypoint to "${next}".`);
          };

          const coords = document.createElement('span');
          coords.className = 'mono muted';
          coords.textContent = `(${wp.q}, ${wp.r})`;

          const btnLocate = mkBtn('Locate', 'hud-btn primary');
          btnLocate.style.padding = '3px 7px';
          btnLocate.onclick = () => {
            selectedWaypointId = wp.id;
            selectedIds = [];
            syncWaypointBanner();
            syncSelectionLabel();
            viewport.camera.target[0] = wp.x;
            viewport.camera.target[2] = wp.z;
            viewport.router.popMode('drawer');
            syncDrawer();
            onStatus(`Located waypoint "${wp.name}" (${wp.q}, ${wp.r}).`);
          };

          const btnDel = mkBtn('Delete', 'hud-btn danger');
          btnDel.style.padding = '3px 7px';
          btnDel.onclick = () => {
            sim.zones.removeWaypoint(wp.id);
            if (selectedWaypointId === wp.id) selectedWaypointId = null;
            syncWaypointBanner();
            onStatus(`Deleted waypoint "${wp.name}".`);
            renderDrawerContent();
          };

          row.append(inp, coords, btnLocate, btnDel);
          wpSection.appendChild(row);
        }
      }

      drawerBody.append(wpSection);
      return;
    }

    // Screen 3: Patrols overview
    if (activeDrawerTab === 'patrols') {
      const routes = sim.zones.listPatrolRoutes();
      const routeSection = document.createElement('div');
      routeSection.className = 'drawer-section';
      const routeHead = document.createElement('div');
      routeHead.className = 'drawer-section-head';
      const routeTitle = document.createElement('span');
      routeTitle.textContent = `Patrol Routes (${routes.length})`;
      const btnNewRoute = mkBtn('+ New Route', 'hud-btn primary');
      btnNewRoute.style.padding = '2px 8px';
      btnNewRoute.onclick = () => openRouteBuilder(null);
      routeHead.append(routeTitle, btnNewRoute);
      routeSection.appendChild(routeHead);

      if (routes.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'priority-note';
        empty.textContent = 'No patrol routes yet. Click "+ New Route" to build one from placed waypoints.';
        routeSection.appendChild(empty);
      } else {
        for (const route of routes) {
          const card = document.createElement('div');
          card.className = 'route-card';
          if (!route.enabled) card.style.opacity = '0.68';

          const rTop = document.createElement('div');
          rTop.className = 'route-head';
          const nameEl = document.createElement('strong');
          nameEl.style.flex = '1';
          nameEl.textContent = route.enabled ? route.name : `${route.name} (Paused)`;

          const badges = document.createElement('div');
          badges.className = 'route-badges';
          const modeBadge = document.createElement('span');
          modeBadge.className = 'badge mode-badge';
          modeBadge.textContent = route.mode === 'ping-pong' ? 'Ping-Pong' : 'Loop';
          const memBadge = document.createElement('span');
          memBadge.className = 'badge';
          memBadge.textContent = `${route.members.size}/${route.unitCap}`;
          const leashBadge = document.createElement('span');
          leashBadge.className = 'badge leash-badge';
          const lTiles = leashToTiles(route.leashRadius);
          leashBadge.textContent = `Leash: ${lTiles} ${lTiles === 1 ? 'tile' : 'tiles'}`;
          badges.append(modeBadge, memBadge, leashBadge);
          rTop.append(nameEl, badges);

          const chain = document.createElement('div');
          chain.className = 'route-chain-preview';
          const names = route.waypointIds
            .map((wpId) => sim.zones.getWaypoint(wpId)?.name)
            .filter(Boolean);
          chain.textContent = names.length > 0 ? names.join(' → ') : 'No waypoints assigned';

          const actions = document.createElement('div');
          actions.className = 'route-controls';
          const btnToggle = mkBtn(route.enabled ? 'Enabled' : 'Paused', route.enabled ? 'hud-btn primary' : 'hud-btn warn');
          btnToggle.style.padding = '2px 8px';
          btnToggle.onclick = () => {
            const nextEnabled = !route.enabled;
            const released = sim.zones.setPatrolRouteEnabled(route.id, nextEnabled);
            applyPrioritiesNow(sim);
            onStatus(nextEnabled
              ? `Enabled patrol route "${route.name}".`
              : `Paused patrol route "${route.name}" (released ${released.length} unit(s)).`);
            renderDrawerContent();
            updateTelemetry();
          };

          const btnAssign = mkBtn('Assign Selected', 'hud-btn primary');
          btnAssign.style.padding = '2px 8px';
          btnAssign.onclick = () => {
            const selectedCombatIds = getSelectedCombatUnits();
            const pool = selectedCombatIds.length > 0 ? selectedCombatIds : getSelectedUnits();
            if (pool.length === 0) {
              onStatus('Select player unit(s) first to assign to a patrol route.');
              return;
            }
            const res = sim.zones.assignUnitsToPatrol(route.id, pool);
            for (const uid of res.assigned) sim.draftedPatrols.delete(uid);
            applyPrioritiesNow(sim);
            onStatus(
              `Assigned ${res.assigned.length} unit(s) to "${route.name}"` +
              (res.swappedOut.length > 0 ? ` (swapped out ${res.swappedOut.length} auto-filled)` : '') +
              ` — cap ${res.newCap}.`,
            );
            renderDrawerContent();
            updateTelemetry();
          };

          const btnEdit = mkBtn('Edit');
          btnEdit.style.padding = '2px 8px';
          btnEdit.onclick = () => openRouteBuilder(route);

          const btnDelRoute = mkBtn('Delete', 'hud-btn danger');
          btnDelRoute.style.padding = '2px 8px';
          btnDelRoute.onclick = () => {
            sim.zones.deletePatrolRoute(route.id);
            applyPrioritiesNow(sim);
            onStatus(`Deleted route "${route.name}".`);
            renderDrawerContent();
          };
          actions.append(btnToggle, btnAssign, btnEdit, btnDelRoute);

          card.append(rTop, chain, actions);
          routeSection.appendChild(card);
        }
      }

      drawerBody.append(routeSection);
      return;
    }

    // Screen 4: Dedicated Route Builder
    if (!routeDraft) {
      activeDrawerTab = 'patrols';
      renderDrawerContent();
      return;
    }
    const waypoints = sim.zones.listWaypoints();
    const builder = document.createElement('div');
    builder.className = 'drawer-section';

    const bHead = document.createElement('div');
    bHead.className = 'builder-header';
    const btnBack = mkBtn('← Back to Patrols');
    btnBack.onclick = () => {
      routeDraft = null;
      activeDrawerTab = 'patrols';
      renderDrawerContent();
    };
    const bTitle = document.createElement('strong');
    bTitle.textContent = routeDraft.id === null ? 'New Patrol Route' : 'Edit Patrol Route';
    bHead.append(btnBack, bTitle);
    builder.appendChild(bHead);

    const nameField = document.createElement('label');
    nameField.className = 'builder-field';
    nameField.append(document.createTextNode('Route Name'));
    const nameInp = document.createElement('input');
    nameInp.type = 'text';
    nameInp.className = 'drawer-input';
    nameInp.value = routeDraft.name;
    nameInp.oninput = () => { routeDraft.name = nameInp.value; };
    nameField.appendChild(nameInp);
    builder.appendChild(nameField);

    const row = document.createElement('div');
    row.className = 'builder-field-row';

    const modeWrap = document.createElement('span');
    modeWrap.className = 'route-stepper';
    modeWrap.append(document.createTextNode('Mode'));
    const btnLoop = mkBtn('Loop', routeDraft.mode === 'loop' ? 'hud-btn primary' : 'hud-btn');
    btnLoop.onclick = () => { routeDraft.mode = 'loop'; renderDrawerContent(); };
    const btnPP = mkBtn('Ping-Pong', routeDraft.mode === 'ping-pong' ? 'hud-btn primary' : 'hud-btn');
    btnPP.onclick = () => { routeDraft.mode = 'ping-pong'; renderDrawerContent(); };
    modeWrap.append(btnLoop, btnPP);

    const capWrap = document.createElement('span');
    capWrap.className = 'route-stepper';
    capWrap.append(document.createTextNode('Cap'));
    const capDec = mkBtn('-');
    capDec.onclick = () => { routeDraft.unitCap = Math.max(0, routeDraft.unitCap - 1); renderDrawerContent(); };
    const capVal = document.createElement('strong');
    capVal.style.color = 'var(--text)';
    capVal.textContent = String(routeDraft.unitCap);
    const capInc = mkBtn('+');
    capInc.onclick = () => { routeDraft.unitCap += 1; renderDrawerContent(); };
    capWrap.append(capDec, capVal, capInc);

    const leashWrap = document.createElement('span');
    leashWrap.className = 'route-stepper';
    leashWrap.append(document.createTextNode('Leash'));
    const leashDec = mkBtn('-');
    leashDec.onclick = () => { routeDraft.leashTiles = Math.max(1, routeDraft.leashTiles - 1); renderDrawerContent(); };
    const leashVal = document.createElement('strong');
    leashVal.style.color = 'var(--text)';
    leashVal.textContent = `${routeDraft.leashTiles} ${routeDraft.leashTiles === 1 ? 'tile' : 'tiles'}`;
    const leashInc = mkBtn('+');
    leashInc.onclick = () => { routeDraft.leashTiles += 1; renderDrawerContent(); };
    leashWrap.append(leashDec, leashVal, leashInc);

    row.append(modeWrap, capWrap, leashWrap);
    builder.appendChild(row);

    const wpLabel = document.createElement('div');
    wpLabel.className = 'builder-field';
    wpLabel.append(document.createTextNode(`Ordered Waypoints (${routeDraft.waypointIds.length})`));

    const chips = document.createElement('div');
    chips.className = 'route-wp-chips';
    routeDraft.waypointIds.forEach((wpId, idx) => {
      const wp = sim.zones.getWaypoint(wpId);
      if (!wp) return;
      const chip = document.createElement('span');
      chip.className = 'route-wp-chip';
      chip.append(document.createTextNode(`${idx + 1}. ${wp.name}`));

      const btnUp = document.createElement('button');
      btnUp.type = 'button';
      btnUp.className = 'chip-move';
      btnUp.textContent = '↑';
      btnUp.disabled = idx === 0;
      btnUp.onclick = () => {
        const arr = routeDraft.waypointIds;
        [arr[idx - 1], arr[idx]] = [arr[idx], arr[idx - 1]];
        renderDrawerContent();
      };

      const btnDown = document.createElement('button');
      btnDown.type = 'button';
      btnDown.className = 'chip-move';
      btnDown.textContent = '↓';
      btnDown.disabled = idx === routeDraft.waypointIds.length - 1;
      btnDown.onclick = () => {
        const arr = routeDraft.waypointIds;
        [arr[idx], arr[idx + 1]] = [arr[idx + 1], arr[idx]];
        renderDrawerContent();
      };

      const btnRm = document.createElement('button');
      btnRm.type = 'button';
      btnRm.textContent = '×';
      btnRm.onclick = () => {
        routeDraft.waypointIds.splice(idx, 1);
        renderDrawerContent();
      };

      chip.append(btnUp, btnDown, btnRm);
      chips.appendChild(chip);
    });

    if (waypoints.length > 0) {
      const sel = document.createElement('select');
      sel.className = 'drawer-input';
      sel.style.padding = '2px 6px';
      const ph = document.createElement('option');
      ph.value = '';
      ph.textContent = '+ Add Waypoint...';
      sel.appendChild(ph);
      for (const wp of waypoints) {
        const opt = document.createElement('option');
        opt.value = String(wp.id);
        opt.textContent = `${wp.name} (${wp.q}, ${wp.r})`;
        sel.appendChild(opt);
      }
      sel.onchange = () => {
        const wpId = Number(sel.value);
        if (!Number.isInteger(wpId) || wpId <= 0) return;
        routeDraft.waypointIds.push(wpId);
        renderDrawerContent();
      };
      chips.appendChild(sel);
    } else {
      const hint = document.createElement('span');
      hint.className = 'muted';
      hint.style.fontSize = '12px';
      hint.textContent = 'No waypoints placed yet — press [T] in world to add some.';
      chips.appendChild(hint);
    }
    wpLabel.appendChild(chips);
    builder.appendChild(wpLabel);

    const bFoot = document.createElement('div');
    bFoot.className = 'priority-footer';
    const btnCancelBuild = mkBtn('Cancel');
    btnCancelBuild.onclick = () => {
      routeDraft = null;
      activeDrawerTab = 'patrols';
      renderDrawerContent();
    };
    const btnSaveRoute = mkBtn('Save Route', 'hud-btn primary');
    btnSaveRoute.onclick = () => {
      const payload = {
        name: (routeDraft.name || '').trim() || 'Patrol Route',
        waypointIds: [...routeDraft.waypointIds],
        mode: routeDraft.mode,
        unitCap: routeDraft.unitCap,
        leashRadius: tilesToWorld(routeDraft.leashTiles),
      };
      if (routeDraft.id === null) {
        const created = sim.zones.createPatrolRoute(payload);
        onStatus(`Created patrol route "${created.name}".`);
      } else {
        const updated = sim.zones.updatePatrolRoute(routeDraft.id, payload);
        if (updated) onStatus(`Saved patrol route "${updated.name}".`);
      }
      routeDraft = null;
      activeDrawerTab = 'patrols';
      applyPrioritiesNow(sim);
      renderDrawerContent();
    };
    bFoot.append(btnCancelBuild, btnSaveRoute);
    builder.appendChild(bFoot);

    drawerBody.append(builder);
  }

  tabPriorities.onclick = () => {
    activeDrawerTab = 'priorities';
    renderDrawerContent();
  };
  tabWaypoints.onclick = () => {
    activeDrawerTab = 'waypoints';
    renderDrawerContent();
  };
  tabPatrols.onclick = () => {
    activeDrawerTab = 'patrols';
    renderDrawerContent();
  };

  // ---- Tool Modes & Actions ----
  function syncCommitPatrolBtn() {
    btnCommitPatrol.classList.toggle('hidden', toolMode !== 'draft_patrol');
    btnCommitPatrol.textContent = `Start Patrol (${draftPatrolPoints.length})`;
  }

  function setToolMode(next) {
    toolMode = next;
    btnSelect.classList.toggle('primary', toolMode === 'select');
    btnAttackMove.classList.toggle('danger', toolMode === 'attack_move');
    btnMarkGather.classList.toggle('primary', toolMode === 'mark_gather');
    btnMarkHaul.classList.toggle('warn', toolMode === 'mark_haul');
    btnUnmark.classList.toggle('warn', toolMode === 'unmark');
    btnWaypoint.classList.toggle('primary', toolMode === 'waypoint');
    btnDraftPatrol.classList.toggle('primary', toolMode === 'draft_patrol');
    btnBuildBase.classList.toggle('primary', toolMode === 'build_base');

    if (toolMode !== 'build_base') hoverQR = null;
    if (toolMode !== 'draft_patrol') draftPatrolPoints = [];
    syncCommitPatrolBtn();
    syncSelectionLabel();

    const modeMsg = {
      select: 'Mode: Select (LMB select, RMB move or attack).',
      attack_move: 'Mode: Attack-Move (LMB ground to advance & engage hostiles en route).',
      mark_gather: 'Mode: Mark Gather (click or drag box over crystals & corpses).',
      mark_haul: 'Mode: Mark Haul (click or drag box over loose drops).',
      unmark: 'Mode: Unmark (click or drag box to clear marks).',
      waypoint: 'Mode: Waypoint (click ground hex to place or rename a waypoint).',
      draft_patrol: 'Mode: Draft Patrol (click points, then RMB / Enter / Start Patrol).',
      build_base: `Mode: Build Base (click clear hex; ${chkFreeBuild.inp.checked ? 'free' : `${BUILD_BASE_COST}C`}).`,
    };
    onStatus(modeMsg[toolMode] || '');
  }

  function commitDraftPatrol() {
    const units = getSelectedUnits();
    if (draftPatrolPoints.length === 0) {
      setToolMode('select');
      return;
    }
    if (units.length === 0) {
      onStatus('Select player unit(s) before starting a drafted patrol.');
      setToolMode('select');
      return;
    }
    const count = orderDraftedPatrol(sim, units, draftPatrolPoints);
    const ptCount = draftPatrolPoints.length;
    setToolMode('select');
    onStatus(`Drafted patrol started for ${count} unit(s) across ${ptCount} point(s).`);
    updateTelemetry();
  }

  function syncSelectionLabel() {
    const s = getCombatSummary(sim);
    const selUnits = getSelectedUnits();
    const draftedSel = selUnits.filter((id) => sim.zones.isDrafted(id)).length;
    const modeTag = toolMode === 'select' ? '' : ` · [${toolMode.replace('_', ' ').toUpperCase()}]`;
    selectionLabel.textContent =
      `Selected: ${selUnits.length} unit(s) (${draftedSel} drafted / ${s.draftedCount} total)` +
      ` · ${s.scoutCount}S ${s.combatantCount}C${modeTag}`;
  }

  function updateTelemetry() {
    const s = getCombatSummary(sim);
    bankRow.v.textContent = `${s.bank.crystal}C / ${s.bank.meat}M`;
    basesRow.v.textContent = `${s.playerBases.length} active`;
    armyRow.v.textContent = `${s.scoutCount} / ${s.combatantCount} / ${s.draftedCount}`;
    fieldRow.v.textContent = `${s.deerCount} / ${s.corpseCount} / ${s.looseCount}`;
    redRow.v.textContent = `${s.encampmentsAlive} / ${s.encampmentGarrison}`;
    const bp = s.brainStats.proto;
    const br = s.brainStats.red;
    brainRow.v.textContent = `${bp.processedHigh}/${bp.processedBg} | ${br.processedHigh}/${br.processedBg}`;
    mergeRow.v.textContent = `${s.mergeCounts.loose} / ${s.mergeCounts.corpse}`;
    syncSelectionLabel();
  }

  // Match entities inside a screen-space box for custom mark/unmark painting.
  function applyCustomBoxMark(box, viewProj, width, height) {
    const minX = Math.min(box.x0, box.x1);
    const maxX = Math.max(box.x0, box.x1);
    const minY = Math.min(box.y0, box.y1);
    const maxY = Math.max(box.y0, box.y1);
    const matched = [];

    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      const k = world.kind[i];
      if (toolMode === 'mark_gather' && k !== ProtoKind.CRYSTAL && k !== ProtoKind.CORPSE) continue;
      if (toolMode === 'mark_haul' && k !== ProtoKind.LOOSE) continue;
      if (toolMode === 'unmark' && !sim.markKinds.has(i)) continue;

      const pt = projectPoint([world.x[i], world.y[i] + 0.25, world.z[i]], viewProj, width, height);
      if (!pt || pt.x < minX || pt.x > maxX || pt.y < minY || pt.y > maxY) continue;
      matched.push(i);
    }

    const markKind = toolMode === 'mark_gather'
      ? 'gather'
      : toolMode === 'mark_haul'
        ? 'haul'
        : null;
    const changed = markEntities(sim, matched, markKind);
    onStatus(changed > 0
      ? `${markKind ? `Marked ${changed} (${markKind})` : `Cleared ${changed} mark(s)`}.`
      : 'No matching targets in box.');
    updateTelemetry();
  }

  function triggerUndraft() {
    let targets = getSelectedUnits().filter((id) => sim.zones.isDrafted(id));
    if (targets.length === 0) {
      targets = [];
      for (let id = 0; id < world.highWater; id++) {
        if (world.alive[id] === 1 && world.team[id] === 1 && sim.zones.isDrafted(id)) targets.push(id);
      }
    }
    const n = undraftUnits(sim, targets);
    onStatus(n > 0 ? `Undrafted ${n} unit(s) -> autonomous.` : 'No drafted units to release.');
    updateTelemetry();
  }

  function triggerTrain(kind, label) {
    const baseId = getActivePlayerBase();
    if (baseId < 0) {
      onStatus('No alive player Base to train from.');
      return;
    }
    const res = trainUnitFromBase(sim, baseId, kind);
    if (res.ok) onStatus(`Trained ${label} #${res.id}.`);
    else onStatus(`Cannot train ${label}: ${res.reason}.`);
    updateTelemetry();
  }

  // Wire dock buttons.
  btnSelect.onclick = () => setToolMode('select');
  btnAttackMove.onclick = () => setToolMode(toolMode === 'attack_move' ? 'select' : 'attack_move');
  btnMarkGather.onclick = () => setToolMode(toolMode === 'mark_gather' ? 'select' : 'mark_gather');
  btnMarkHaul.onclick = () => setToolMode(toolMode === 'mark_haul' ? 'select' : 'mark_haul');
  btnUnmark.onclick = () => setToolMode(toolMode === 'unmark' ? 'select' : 'unmark');
  btnWaypoint.onclick = () => setToolMode(toolMode === 'waypoint' ? 'select' : 'waypoint');
  btnDraftPatrol.onclick = () => setToolMode(toolMode === 'draft_patrol' ? 'select' : 'draft_patrol');
  btnCommitPatrol.onclick = commitDraftPatrol;
  btnBuildBase.onclick = () => setToolMode(toolMode === 'build_base' ? 'select' : 'build_base');

  btnTrainScout.onclick = () => triggerTrain(ProtoKind.SCOUT, 'Scout');
  btnTrainCombat.onclick = () => triggerTrain(ProtoKind.COMBATANT, 'Combatant');
  btnUndraft.onclick = triggerUndraft;
  btnAddScouts.onclick = () => {
    const [ax, az] = getSpawnAnchor();
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      spawnUnit(sim, ProtoKind.SCOUT, 1, ax + Math.cos(a) * 1.4, az + Math.sin(a) * 1.4);
    }
    onStatus('Spawned +10 Scouts.');
    updateTelemetry();
  };
  btnAddCombats.onclick = () => {
    const [ax, az] = getSpawnAnchor();
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      spawnUnit(sim, ProtoKind.COMBATANT, 1, ax + 1.2 + Math.cos(a) * 1.4, az + Math.sin(a) * 1.4);
    }
    onStatus('Spawned +10 Combatants.');
    updateTelemetry();
  };
  btnAddDrops.onclick = () => {
    const [ax, az] = getSpawnAnchor();
    for (let i = 0; i < 50; i++) {
      const a = i * 2.39996323;
      const rad = 1.6 + Math.sqrt(i) * 0.48;
      const res = i % 3 === 0 ? ResourceKind.MEAT : ResourceKind.CRYSTAL;
      spawnLooseDrop(sim, ax + 4.5 + Math.cos(a) * rad, az + Math.sin(a) * rad, res, 10, { isStatic: false });
    }
    onStatus('Spawned +50 dynamic loose drops (watch pile merges!).');
    updateTelemetry();
  };

  btnApplyNow.onclick = () => {
    const n = applyPrioritiesNow(sim);
    onStatus(`Applied priorities immediately to ${n} autonomous unit(s).`);
    updateTelemetry();
  };
  btnResetPrio.onclick = () => {
    sim.zones.setUnitTypePriority('scout', {
      order: [...DEFAULT_JOB_ORDER],
      enabled: { combat: true, haul: true, gather: true },
    });
    sim.zones.setUnitTypePriority('combatant', {
      order: [...DEFAULT_JOB_ORDER],
      enabled: { combat: true, haul: true, gather: true },
    });
    savePriorities(sim.zones.exportPriorities());
    renderDrawerContent();
    onStatus('Reset Scout & Combatant priorities to defaults.');
  };

  const viewport = await mountWorldViewport({
    container,
    tileMap: sim.tileMap,
    hexFill: 1.0,
    cameraOpts: { target: [-4, 0, 0], yaw: 0.0, pitch: 1.05, dist: 28, maxDist: 56, boundsRadius: 34 },
    onStatus,
    hooks: {
      getWorld: () => world,
      getSelection: () => selectedIds,
      setSelection: (ids) => {
        selectedIds = ids.filter((id) => isEntityAlive(world, id));
        syncSelectionLabel();
      },
      getPickRadius: (id) => getProtoRadius(world, id),
      selectFilter: (id) => isPlayerSelectable(world, id),
      isCustomBoxDrag: () => (
        toolMode === 'mark_gather'
        || toolMode === 'mark_haul'
        || toolMode === 'unmark'
      ),
      onCustomBoxEnd: applyCustomBoxMark,
      onControlGroupsChanged: () => viewport.renderControlGroupBar(groupRow),
      onPointerMove: (hitWorld) => {
        if (toolMode !== 'build_base' || !hitWorld) {
          hoverQR = null;
          return;
        }
        hoverQR = worldToHex(hitWorld[0], hitWorld[2], HEX_RADIUS);
      },
      onWorldKey: (code, meta) => {
        const e = meta.event || {};
        if (e.ctrlKey || e.metaKey || e.altKey) return false;
        if (code === 'Escape') {
          if (toolMode !== 'select') {
            setToolMode('select');
            return true;
          }
          return false;
        }
        if (code === 'Enter' && toolMode === 'draft_patrol') {
          commitDraftPatrol();
          return true;
        }
        if (code === 'KeyF') { setToolMode(toolMode === 'attack_move' ? 'select' : 'attack_move'); return true; }
        if (code === 'KeyM') { setToolMode(toolMode === 'mark_gather' ? 'select' : 'mark_gather'); return true; }
        if (code === 'KeyH') { setToolMode(toolMode === 'mark_haul' ? 'select' : 'mark_haul'); return true; }
        if (code === 'KeyC') { setToolMode(toolMode === 'unmark' ? 'select' : 'unmark'); return true; }
        if (code === 'KeyT') { setToolMode(toolMode === 'waypoint' ? 'select' : 'waypoint'); return true; }
        if (code === 'KeyN' && selectedWaypointId !== null) {
          openQuickRename(selectedWaypointId);
          return true;
        }
        if ((code === 'Delete' || code === 'Backspace') && selectedWaypointId !== null) {
          if (e.preventDefault) e.preventDefault();
          deleteSelectedWaypoint();
          return true;
        }
        if (code === 'KeyP') { setToolMode(toolMode === 'draft_patrol' ? 'select' : 'draft_patrol'); return true; }
        if (code === 'KeyB') { setToolMode(toolMode === 'build_base' ? 'select' : 'build_base'); return true; }
        if (code === 'KeyU') { triggerUndraft(); return true; }
        return false;
      },
      onLeftClick: (hitWorld, pickedId, { e }) => {
        if (toolMode === 'attack_move') {
          const units = getSelectedUnits();
          if (units.length === 0) {
            onStatus('Select player unit(s) before issuing Attack-Move.');
            setToolMode('select');
            return true;
          }
          const moved = orderAttackMoveDrafted(sim, units, hitWorld[0], hitWorld[2], { queue: Boolean(e.shiftKey) });
          if (moved > 0) {
            orderRings.push({ x: hitWorld[0], z: hitWorld[2], ttl: 0.7, maxTtl: 0.7 });
            onStatus(`Attack-Moving ${moved} unit(s)${e.shiftKey ? ' (queued)' : ''}.`);
          }
          setToolMode('select');
          updateTelemetry();
          return true;
        }

        if (toolMode === 'mark_gather' || toolMode === 'mark_haul' || toolMode === 'unmark') {
          if (pickedId >= 0) {
            const valid = (toolMode === 'mark_gather' && (world.kind[pickedId] === ProtoKind.CRYSTAL || world.kind[pickedId] === ProtoKind.CORPSE))
              || (toolMode === 'mark_haul' && world.kind[pickedId] === ProtoKind.LOOSE)
              || (toolMode === 'unmark' && sim.markKinds.has(pickedId));
            if (valid) {
              const markKind = toolMode === 'mark_gather'
                ? 'gather'
                : toolMode === 'mark_haul'
                  ? 'haul'
                  : null;
              const changed = markEntities(sim, [pickedId], markKind);
              if (changed > 0) onStatus(markKind ? `Marked target (${markKind}).` : 'Cleared mark.');
              updateTelemetry();
            }
          }
          return true;
        }

        if (toolMode === 'waypoint') {
          const [q, r] = worldToHex(hitWorld[0], hitWorld[2], HEX_RADIUS);
          const existing = sim.zones.findWaypointAt(q, r);
          if (existing) {
            selectedWaypointId = existing.id;
            selectedIds = [];
            syncWaypointBanner();
            syncSelectionLabel();
            onStatus(`Waypoint "${existing.name}" already exists at (${q}, ${r}) — press Enter to rename or Esc to keep.`);
            openQuickRename(existing.id, e?.clientX, e?.clientY);
            return true;
          }
          const [wx, wz] = hexToWorld(q, r, HEX_RADIUS);
          const count = sim.zones.listWaypoints().length + 1;
          const wp = sim.zones.addWaypoint(`Post ${count}`, q, r, wx, wz);
          selectedWaypointId = wp.id;
          selectedIds = [];
          syncWaypointBanner();
          syncSelectionLabel();
          onStatus(`Placed waypoint "${wp.name}" at (${q}, ${r}).`);
          openQuickRename(wp.id, e?.clientX, e?.clientY);
          return true;
        }

        if (toolMode === 'draft_patrol') {
          draftPatrolPoints.push([hitWorld[0], hitWorld[2]]);
          syncCommitPatrolBtn();
          onStatus(`Added patrol point #${draftPatrolPoints.length} (RMB / Enter / Start Patrol to commit).`);
          return true;
        }

        if (toolMode === 'build_base') {
          const [q, r] = worldToHex(hitWorld[0], hitWorld[2], HEX_RADIUS);
          const selected = getSelectedUnits();
          const pool = selected.length > 0 ? selected : (() => {
            const all = [];
            for (let id = 0; id < world.highWater; id++) {
              if (world.alive[id] === 1 && world.team[id] === 1 && world.kind[id] === ProtoKind.SCOUT) all.push(id);
            }
            return all;
          })();
          const res = orderBuildBase(sim, pool, q, r, { free: chkFreeBuild.inp.checked });
          if (res.ok) {
            selectedIds = [res.builderId];
            onStatus(`Ordered Scout #${res.builderId} to build Base at (${q}, ${r}).`);
            setToolMode('select');
          } else {
            onStatus(`Cannot build here: ${res.reason}.`);
          }
          updateTelemetry();
          return true;
        }

        const selectable = pickedId >= 0 && isPlayerSelectable(world, pickedId);
        if (e.shiftKey) {
          if (selectable) {
            selectedWaypointId = null;
            selectedIds = selectedIds.includes(pickedId)
              ? selectedIds.filter((id) => id !== pickedId)
              : [...selectedIds, pickedId];
          }
        } else if (selectable) {
          selectedWaypointId = null;
          selectedIds = [pickedId];
        } else {
          selectedIds = [];
          const [q, r] = worldToHex(hitWorld[0], hitWorld[2], HEX_RADIUS);
          const wp = sim.zones.findWaypointAt(q, r);
          selectedWaypointId = wp ? wp.id : null;
          if (wp) onStatus(`Selected waypoint "${wp.name}" (${wp.q}, ${wp.r}) — [N] rename · [Del] delete.`);
        }
        syncWaypointBanner();
        syncSelectionLabel();
        return true;
      },
      onRightClick: (hitWorld, pickedId, { e }) => {
        if (toolMode === 'draft_patrol') {
          commitDraftPatrol();
          return true;
        }
        if (toolMode !== 'select') {
          setToolMode('select');
          return true;
        }
        const units = getSelectedUnits();
        if (units.length === 0) return false;
        if (pickedId >= 0 && isHostileOrPrey(world, pickedId)) {
          const n = orderAttackDrafted(sim, units, pickedId);
          if (n > 0) onStatus(`Attacking target #${pickedId} with ${n} unit(s).`);
          syncSelectionLabel();
          return true;
        }
        if (pickedId >= 0 && (world.kind[pickedId] === ProtoKind.CRYSTAL || world.kind[pickedId] === ProtoKind.CORPSE)) {
          const n = orderGatherDrafted(sim, units, pickedId);
          if (n > 0) {
            const label = world.kind[pickedId] === ProtoKind.CORPSE ? 'corpse' : 'crystal';
            onStatus(`Drafted gather-haul loop on ${label} #${pickedId} (${n} gatherer(s)).`);
            syncSelectionLabel();
            return true;
          }
        }
        if (pickedId >= 0 && world.kind[pickedId] === ProtoKind.LOOSE) {
          const n = orderHaulDrafted(sim, units, pickedId);
          if (n > 0) {
            onStatus(`Drafted haul on loose pile #${pickedId} (${n} unit(s)).`);
            syncSelectionLabel();
            return true;
          }
        }
        if (pickedId >= 0 && world.kind[pickedId] === ProtoKind.BASE && world.team[pickedId] === 1) {
          const n = orderDepositDrafted(sim, units, pickedId);
          if (n > 0) {
            onStatus(`Depositing cargo at Base #${pickedId} (${n} unit(s)).`);
            syncSelectionLabel();
            return true;
          }
        }
        const moved = orderMoveDrafted(sim, units, hitWorld[0], hitWorld[2], { queue: Boolean(e.shiftKey) });
        if (moved > 0) {
          onStatus(`Drafted & moving ${moved} unit(s)${e.shiftKey ? ' (queued)' : ''}.`);
        }
        syncSelectionLabel();
        return true;
      },
      onFrame: (dt) => {
        tickCombatSim(sim, dt);

        countAllAliveByKind(world, kindCountsScratch);
        for (const k of ALL_KINDS) ensureKindBuffer(k, kindCountsScratch[k]);
        const counts = packAllInstances(world, buffersByKind, sim.tints);

        const lines = [];

        // 1. Subtle zone outlines matching horizontal scenario layout.
        if (Array.isArray(map.zones)) {
          for (const z of map.zones) {
            if (z.kind === 'harvest') appendZoneOutlineLines(lines, z.cells, 0.03, [0.24, 0.85, 0.98, 0.40]);
            else if (z.kind === 'loose') appendZoneOutlineLines(lines, z.cells, 0.03, [0.96, 0.76, 0.24, 0.40]);
            else if (z.kind === 'spawn') appendZoneOutlineLines(lines, z.cells, 0.03, [0.82, 0.68, 0.48, 0.28]);
          }
        }

        // 2. Named Waypoints (diamond, double white/gold when selected) & Patrol Route polylines.
        for (const wp of sim.zones.listWaypoints()) {
          if (wp.id === selectedWaypointId) {
            appendDiamondLines(lines, wp.x, 0.11, wp.z, 0.50, [1.0, 0.90, 0.42, 1.0]);
            appendDiamondLines(lines, wp.x, 0.12, wp.z, 0.64, [1.0, 1.0, 1.0, 0.96]);
          } else {
            appendDiamondLines(lines, wp.x, 0.09, wp.z, 0.42, [0.35, 0.92, 0.82, 0.92]);
          }
        }
        for (const route of sim.zones.listPatrolRoutes()) {
          const ids = route.waypointIds;
          const col = route.enabled ? [0.32, 0.88, 0.78, 0.55] : [0.50, 0.56, 0.64, 0.25];
          for (let i = 0; i < ids.length - 1; i++) {
            const a = sim.zones.getWaypoint(ids[i]);
            const b = sim.zones.getWaypoint(ids[i + 1]);
            if (a && b) appendSegment(lines, a.x, 0.08, a.z, b.x, 0.08, b.z, col);
          }
          if (route.mode === 'loop' && ids.length > 2) {
            const a = sim.zones.getWaypoint(ids[ids.length - 1]);
            const b = sim.zones.getWaypoint(ids[0]);
            if (a && b) appendSegment(lines, a.x, 0.08, a.z, b.x, 0.08, b.z, col);
          }
        }

        // 3. Drafted Patrol [P] clicked point chain preview.
        if (toolMode === 'draft_patrol' && draftPatrolPoints.length > 0) {
          for (let i = 0; i < draftPatrolPoints.length; i++) {
            const [px, pz] = draftPatrolPoints[i];
            appendDiamondLines(lines, px, 0.11, pz, 0.34, [0.98, 0.82, 0.24, 0.95]);
            if (i > 0) {
              const [qx, qz] = draftPatrolPoints[i - 1];
              appendSegment(lines, qx, 0.10, qz, px, 0.10, pz, [0.98, 0.82, 0.24, 0.82]);
            }
          }
        }

        // 4. Economy mark rings (cyan Gather, gold Haul).
        for (const [tid, markKind] of sim.markKinds.entries()) {
          if (!isEntityAlive(world, tid)) continue;
          const r = (PROTO_ARCHETYPES[world.kind[tid]]?.radius ?? 0.45) + 0.16;
          if (markKind === 'gather') {
            appendCircleLines(lines, world.x[tid], 0.06, world.z[tid], r, [0.22, 0.92, 1.0, 0.92], 18);
          } else if (markKind === 'haul') {
            appendCircleLines(lines, world.x[tid], 0.06, world.z[tid], r, [1.0, 0.80, 0.22, 0.92], 12);
          }
        }

        // 5. Ground HP rings on damaged entities (hp < maxHp) and selected player units/bases.
        const selectedSet = new Set(selectedIds);
        for (let id = 0; id < world.highWater; id++) {
          if (world.alive[id] === 0) continue;
          const maxHp = sim.maxHp.get(id);
          if (!maxHp || maxHp <= 0) continue;
          const hp = sim.hp.get(id) ?? maxHp;
          const isSelected = selectedSet.has(id);
          if (hp < maxHp || isSelected) {
            const baseR = PROTO_ARCHETYPES[world.kind[id]]?.radius ?? 0.4;
            appendHealthRingLines(lines, world.x[id], 0.08, world.z[id], baseR + 0.15, hp / maxHp, isSelected ? 22 : 16);
          }
          // Drafted outer dashed amber ring on player units.
          if (world.team[id] === 1 && sim.zones.isDrafted(id)) {
            const baseR = PROTO_ARCHETYPES[world.kind[id]]?.steerRadius ?? 0.34;
            appendDashedCircleLines(lines, world.x[id], 0.06, world.z[id], baseR + 0.22, [0.98, 0.72, 0.20, 0.95], 16);
          }
        }

        // 6. Selection rings (green).
        const selSegs = selectedIds.length > 150 ? 10 : 18;
        for (let i = 0; i < selectedIds.length; i++) {
          const id = selectedIds[i];
          if (!isEntityAlive(world, id)) continue;
          const r = (PROTO_ARCHETYPES[world.kind[id]]?.radius ?? 0.4) + 0.08;
          appendCircleLines(lines, world.x[id], 0.05, world.z[id], r, [0.29, 0.87, 0.5, 0.92], selSegs);
        }

        // 7. Build Base [B] hex preview ring.
        if (toolMode === 'build_base' && hoverQR) {
          const [hx, hz] = hexToWorld(hoverQR[0], hoverQR[1], HEX_RADIUS);
          const valid = isValidBuildSite(sim, hoverQR[0], hoverQR[1]);
          const col = valid ? [0.29, 0.94, 0.55, 0.95] : [0.98, 0.30, 0.28, 0.95];
          appendCircleLines(lines, hx, 0.10, hz, baseArch.steerRadius, col, 28);
        }

        // 8. Ranged tracers elevated at y = 0.28.
        for (let i = 0; i < sim.tracers.length; i++) {
          const tr = sim.tracers[i];
          const col = tr.team === 2 ? [1.0, 0.30, 0.28, 0.95] : [0.35, 0.95, 1.0, 0.95];
          appendSegment(lines, tr.x0, 0.28, tr.z0, tr.x1, 0.28, tr.z1, col);
        }

        // 9. Brief crimson target ring cues from Attack-Move orders.
        for (let i = orderRings.length - 1; i >= 0; i--) {
          const ring = orderRings[i];
          ring.ttl -= dt;
          if (ring.ttl <= 0) {
            orderRings.splice(i, 1);
            continue;
          }
          const t = 1 - ring.ttl / ring.maxTtl;
          const r = 0.35 + t * 0.95;
          appendCircleLines(lines, ring.x, 0.11, ring.z, r, [1.0, 0.28, 0.26, (1 - t) * 0.95], 20);
        }

        telemetryAccum += dt;
        if (telemetryAccum >= 0.12) {
          telemetryAccum = 0;
          updateTelemetry();
        }

        return {
          batches: [
            { kind: ProtoKind.BASE, data: buffersByKind.get(ProtoKind.BASE), count: counts.get(ProtoKind.BASE) },
            { kind: ProtoKind.SUPPLY_CACHE, data: buffersByKind.get(ProtoKind.SUPPLY_CACHE), count: counts.get(ProtoKind.SUPPLY_CACHE) },
            { kind: ProtoKind.CRYSTAL, data: buffersByKind.get(ProtoKind.CRYSTAL), count: counts.get(ProtoKind.CRYSTAL) },
            { kind: ProtoKind.CORPSE, data: buffersByKind.get(ProtoKind.CORPSE), count: counts.get(ProtoKind.CORPSE) },
            { kind: ProtoKind.LOOSE, data: buffersByKind.get(ProtoKind.LOOSE), count: counts.get(ProtoKind.LOOSE) },
            { kind: ProtoKind.DEER, data: buffersByKind.get(ProtoKind.DEER), count: counts.get(ProtoKind.DEER) },
            { kind: ProtoKind.SCOUT, data: buffersByKind.get(ProtoKind.SCOUT), count: counts.get(ProtoKind.SCOUT) },
            { kind: ProtoKind.COMBATANT, data: buffersByKind.get(ProtoKind.COMBATANT), count: counts.get(ProtoKind.COMBATANT) },
          ],
          lineFloats: lines.length > 0 ? new Float32Array(lines) : null,
          lightMode: 2,
        };
      },
    },
  });

  // Register all 8 normalized meshes on the WebGPU renderer.
  viewport.renderer.registerMesh(ProtoKind.SCOUT, normalizeModel(assets.scout), {
    scale: scoutArch.scale,
    brightness: scoutArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.COMBATANT, normalizeModel(assets.combatant), {
    scale: combatArch.scale,
    brightness: combatArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.BASE, normalizeModel(assets.base), {
    scale: baseArch.scale,
    brightness: baseArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.CRYSTAL, normalizeModel(assets.mineral), {
    scale: crystalArch.scale,
    brightness: crystalArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.LOOSE, normalizeModel(assets.loose), {
    scale: looseArch.scale,
    brightness: looseArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.DEER, normalizeModel(assets.deer), {
    scale: deerArch.scale,
    brightness: deerArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.CORPSE, normalizeModel(assets.loose), {
    scale: corpseArch.scale,
    flattenY: 0.45,
    brightness: corpseArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.SUPPLY_CACHE, normalizeModel(assets.base), {
    scale: cacheArch.scale,
    brightness: cacheArch.brightness,
  });

  viewport.root.append(resStack, hudDock, hudHint, wpBanner, renamePop, drawerBackdrop);

  // ---- Quick Floating Waypoint Rename Controller ----
  function closeQuickRename() {
    renameWaypointId = null;
    renamePop.classList.add('hidden');
    if (viewport.router.isModeActive('rename')) viewport.router.popMode('rename');
  }

  function saveQuickRename() {
    if (renameWaypointId !== null) {
      const wp = sim.zones.getWaypoint(renameWaypointId);
      if (wp) {
        const next = renameInput.value.trim() || wp.name;
        sim.zones.renameWaypoint(wp.id, next);
        syncWaypointBanner();
        if (viewport.router.isModeActive('drawer')) renderDrawerContent();
        onStatus(`Renamed waypoint to "${next}".`);
      }
    }
    closeQuickRename();
  }

  function openQuickRename(wpId, clientX = null, clientY = null) {
    const wp = sim.zones.getWaypoint(wpId);
    if (!wp) return;
    renameWaypointId = wpId;
    renameInput.value = wp.name;
    const rect = viewport.root.getBoundingClientRect();
    let left = Math.max(12, Math.round((rect.width - 240) / 2));
    let top = 62;
    if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
      left = Math.max(12, Math.min(rect.width - 252, Math.round(clientX - rect.left - 120)));
      top = Math.max(12, Math.min(rect.height - 110, Math.round(clientY - rect.top + 14)));
    }
    renamePop.style.left = `${left}px`;
    renamePop.style.top = `${top}px`;
    renamePop.classList.remove('hidden');
    if (!viewport.router.isModeActive('rename')) viewport.router.pushMode('rename');
    requestAnimationFrame(() => {
      renameInput.focus();
      renameInput.select();
    });
  }

  btnRenameSave.onclick = saveQuickRename;
  btnRenameCancel.onclick = closeQuickRename;
  renameInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      saveQuickRename();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      closeQuickRename();
    }
  });
  function deleteSelectedWaypoint() {
    if (selectedWaypointId === null) return;
    const wp = sim.zones.getWaypoint(selectedWaypointId);
    if (!wp) return;
    const name = wp.name;
    if (renameWaypointId === wp.id && viewport.router.isModeActive('rename')) closeQuickRename();
    sim.zones.removeWaypoint(wp.id);
    selectedWaypointId = null;
    syncWaypointBanner();
    if (viewport.router.isModeActive('drawer')) renderDrawerContent();
    onStatus(`Deleted waypoint "${name}".`);
  }

  wpBannerRename.onclick = () => {
    if (selectedWaypointId !== null) openQuickRename(selectedWaypointId);
  };
  wpBannerDelete.onclick = deleteSelectedWaypoint;
  wpBannerClose.onclick = () => {
    selectedWaypointId = null;
    syncWaypointBanner();
  };

  // Sync Tab drawer visibility with input-router 'drawer' mode.
  const syncDrawer = () => {
    const open = viewport.router.isModeActive('drawer');
    drawerBackdrop.classList.toggle('hidden', !open);
    if (open) renderDrawerContent();
  };

  const toggleDrawer = () => {
    if (viewport.router.isModeActive('rename')) closeQuickRename();
    if (viewport.router.isModeActive('drawer')) viewport.router.popMode('drawer');
    else viewport.router.pushMode('drawer');
    syncDrawer();
  };

  btnDrawer.onclick = toggleDrawer;
  btnCloseDrawer.onclick = () => {
    viewport.router.popMode('drawer');
    syncDrawer();
  };
  drawerBackdrop.onclick = (e) => {
    if (e.target === drawerBackdrop) {
      viewport.router.popMode('drawer');
      syncDrawer();
    }
  };

  viewport.router.registerGlobalKey((code, meta) => {
    if (code === 'Tab') {
      if (meta.event) meta.event.preventDefault();
      toggleDrawer();
      return true;
    }
    return false;
  });

  viewport.router.registerMode('rename', {
    onKey: (code, meta) => {
      if (code === 'Escape') {
        if (meta.event) meta.event.preventDefault();
        closeQuickRename();
        return true;
      }
      if (code === 'Enter') {
        if (meta.event) meta.event.preventDefault();
        saveQuickRename();
        return true;
      }
      return false;
    },
    blockFallthrough: true,
  });

  viewport.router.registerMode('drawer', {
    onKey: (code, meta) => {
      if (code === 'Escape' || (code === 'KeyX' && !isTypingTarget(meta.event))) {
        if (meta.event) meta.event.preventDefault();
        if (activeDrawerTab === 'route_builder') {
          routeDraft = null;
          activeDrawerTab = 'patrols';
          renderDrawerContent();
          return true;
        }
        viewport.router.popMode('drawer');
        syncDrawer();
        return true;
      }
      return false;
    },
    blockFallthrough: true,
  });

  setToolMode('select');
  syncWaypointBanner();
  renderDrawerContent();
  updateTelemetry();

  return {
    destroy() {
      viewport.destroy();
    },
  };
}
