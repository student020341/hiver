// Thin M5b Hub & Multi-Map Expedition browser sandbox composing core/viewport.js,
// core/db.js, headless game/expedition.js, and game/combat-sim.js.

import { StorageDB } from '../../core/db.js';
import {
  INSTANCE_FLOATS,
  attachSparseSet,
  createWorld,
  isEntityAlive,
  packAllInstances,
  spawnEntity,
} from '../../core/ecs.js';
import {
  HEX_RADIUS,
  HEX_DIRS,
  elevationToY,
  hexKey,
  hexToWorld,
  worldToHex,
} from '../../core/hex.js';
import { expandMapTiles } from '../../core/map.js';
import { projectPoint } from '../../core/math.js';
import { normalizeModel } from '../../core/model.js';
import {
  appendCircleLines,
  appendHealthRingLines,
  hexCornersXZ,
} from '../../core/renderer.js';
import { mountWorldViewport } from '../../core/viewport.js';
import {
  ProtoKind,
  PROTO_ARCHETYPES,
  TEAM_TINTS,
  getProtoRadius,
} from '../../game/data/proto.js';
import {
  BUILD_BASE_COST,
  tilesToWorld,
  markEntities,
  undraftUnits,
  orderMoveDrafted,
  orderAttackDrafted,
  orderAttackMoveDrafted,
  orderGatherDrafted,
  orderHaulDrafted,
  orderDepositDrafted,
  orderBuildBase,
  trainUnitFromBase,
  isValidBuildSite,
  getCombatSummary,
} from '../../game/combat-sim.js';
import {
  HUB_MAP_ID,
  PROTO_UNIT_COSTS,
  createHubMap,
  createExpedition,
  deployFromHub,
  activateDiscoveredPortal,
  orderUnitsExtractToHub,
  orderUnitsCrossPortal,
  orderUnitsRetreat,
  switchActiveMap,
  tickExpedition,
  previewCloseMap,
  closeFieldMap,
  exportExpeditionState,
  importExpeditionState,
} from '../../game/expedition.js';

const SAVE_DB_NAME = 'hiver_db';
const SAVE_STORE_NAME = 'state';
const SAVE_KEY = 'expedition:v1';
const AUTO_SAVE_INTERVAL_MS = 12000;
const MAX_HUB_PREVIEW_PER_KIND = 32;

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

const SIZE_BOUNDS = Object.freeze({
  small: 24,
  medium: 34,
  large: 44,
});

// Map each pointy-top hex edge i to its matching HEX_DIRS neighbor index.
const EDGE_TO_DIR_INDEX = (() => {
  const dirVecs = HEX_DIRS.map(([dq, dr]) => {
    const [wx, wz] = hexToWorld(dq, dr, 1.0);
    const len = Math.hypot(wx, wz) || 1;
    return [wx / len, wz / len];
  });
  const map = new Int8Array(6);
  for (let i = 0; i < 6; i++) {
    const a0 = (i * Math.PI) / 3 + Math.PI / 6;
    const a1 = (((i + 1) % 6) * Math.PI) / 3 + Math.PI / 6;
    const mx = (Math.cos(a0) + Math.cos(a1)) * 0.5;
    const mz = (Math.sin(a0) + Math.sin(a1)) * 0.5;
    let bestDot = -Infinity;
    let bestIdx = 0;
    for (let d = 0; d < 6; d++) {
      const dot = mx * dirVecs[d][0] + mz * dirVecs[d][1];
      if (dot > bestDot) {
        bestDot = dot;
        bestIdx = d;
      }
    }
    map[i] = bestIdx;
  }
  return map;
})();

const HEX_DIR_UNIT_XZ = HEX_DIRS.map(([dq, dr]) => {
  const [wx, wz] = hexToWorld(dq, dr, 1.0);
  const len = Math.hypot(wx, wz) || 1;
  return [wx / len, wz / len];
});

// Fetch a JSON model asset relative to sandbox/ without caching.
async function fetchModelJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url}`);
  return res.json();
}

// Capitalize the first character of a label string.
function capitalize(str) {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}

// Format a unit counts map like { scout: 2, combatant: 1 } into compact text.
function formatCounts(counts) {
  const s = counts?.scout || 0;
  const c = counts?.combatant || 0;
  if (s === 0 && c === 0) return 'Empty';
  const parts = [];
  if (s > 0) parts.push(`${s}S`);
  if (c > 0) parts.push(`${c}C`);
  return parts.join(' ');
}

// Check whether a value looks like a valid v1 expedition snapshot.
function isValidSavedExpedition(saved) {
  return Boolean(
    saved
    && typeof saved === 'object'
    && saved.version === 1
    && saved.hub
    && typeof saved.hub === 'object'
    && Array.isArray(saved.maps),
  );
}

// Append a single colored 3D line segment to a 7-float-per-vertex array.
function appendSegment(out, x0, y0, z0, x1, y1, z1, color) {
  out.push(
    x0, y0, z0, color[0], color[1], color[2], color[3],
    x1, y1, z1, color[0], color[1], color[2], color[3],
  );
}

// Append a dashed horizontal circle (drafted units and ranged previews).
function appendDashedCircleLines(out, cx, y, cz, radius, color, segments = 20) {
  for (let i = 0; i < segments; i++) {
    if (i % 2 === 1) continue;
    const a0 = (i / segments) * Math.PI * 2;
    const a1 = ((i + 0.72) / segments) * Math.PI * 2;
    out.push(
      cx + Math.cos(a0) * radius, y, cz + Math.sin(a0) * radius, color[0], color[1], color[2], color[3],
      cx + Math.cos(a1) * radius, y, cz + Math.sin(a1) * radius, color[0], color[1], color[2], color[3],
    );
  }
}

// Append a pointy-top hex outline at (q, r) lifted to exact tile elevation + yOffset.
function appendHexOutlineAtTile(out, tileMap, q, r, yOffset, radiusScale, color) {
  const tile = tileMap.get(hexKey(q, r));
  const y = elevationToY(tile ? (tile.elevation ?? 1) : 1) + yOffset;
  const [cx, cz] = hexToWorld(q, r, HEX_RADIUS);
  const corners = hexCornersXZ(cx, cz, HEX_RADIUS * radiusScale);
  for (let i = 0; i < 6; i++) {
    const a = corners[i];
    const b = corners[(i + 1) % 6];
    appendSegment(out, a[0], y, a[1], b[0], y, b[1], color);
  }
}

// Return integer elevation (0..4) for a tileMap cell, defaulting to 1.
function getTileElevation(tileMap, q, r) {
  const tile = tileMap.get(hexKey(q, r));
  return tile ? (tile.elevation ?? 1) : 1;
}

// Count tiles across integer elevation bands 0..4.
function computeElevationCounts(tileMap) {
  const counts = [0, 0, 0, 0, 0];
  for (const tile of tileMap.values()) {
    const e = Math.max(0, Math.min(4, tile.elevation ?? 1));
    counts[e]++;
  }
  return counts;
}

// Build cached Float32Array of cliff edges (|dElev| >= 2 or water drop) and d1 walkable slopes.
function buildCliffOverlayLines(tileMap) {
  const lines = [];
  const cliffCol = [1.0, 0.62, 0.14, 0.96];
  const cliffDropCol = [0.98, 0.42, 0.12, 0.72];
  const slopeCol = [0.32, 0.96, 0.76, 0.78];

  for (const tile of tileMap.values()) {
    const elev = tile.elevation ?? 1;
    const topY = elevationToY(elev);
    const [cx, cz] = hexToWorld(tile.q, tile.r, HEX_RADIUS);
    const corners = hexCornersXZ(cx, cz, HEX_RADIUS * 0.985);

    for (let i = 0; i < 6; i++) {
      const dirIdx = EDGE_TO_DIR_INDEX[i];
      const [dq, dr] = HEX_DIRS[dirIdx];
      const neighbor = tileMap.get(hexKey(tile.q + dq, tile.r + dr));
      if (!neighbor) continue;
      const nElev = neighbor.elevation ?? 1;
      const diff = elev - nElev;
      if (diff <= 0) continue;

      const a = corners[i];
      const b = corners[(i + 1) % 6];
      const nTopY = elevationToY(nElev);
      if (diff >= 2 || nElev <= 0) {
        appendSegment(lines, a[0], topY + 0.06, a[1], b[0], topY + 0.06, b[1], cliffCol);
        appendSegment(lines, a[0], nTopY + 0.05, a[1], b[0], nTopY + 0.05, b[1], cliffDropCol);
        appendSegment(lines, a[0], topY + 0.06, a[1], a[0], nTopY + 0.05, a[1], cliffDropCol);
      } else {
        const [nx, nz] = HEX_DIR_UNIT_XZ[dirIdx];
        const mx = (a[0] + b[0]) * 0.5;
        const mz = (a[1] + b[1]) * 0.5;
        const ex = b[0] - a[0];
        const ez = b[1] - a[1];
        for (const offset of [-0.22, 0, 0.22]) {
          const px = mx + ex * offset;
          const pz = mz + ez * offset;
          appendSegment(
            lines,
            px - nx * 0.16, topY + 0.06, pz - nz * 0.16,
            px + nx * 0.16, nTopY + 0.06, pz + nz * 0.16,
            slopeCol,
          );
        }
      }
    }
  }
  return new Float32Array(lines);
}

// Count alive entities per kind in one pass over world.
function countAllAliveByKind(world, outCounts) {
  outCounts.fill(0);
  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 1) {
      const k = world.kind[i];
      if (k < outCounts.length) outCounts[k]++;
    }
  }
}

// Return true if entity can be attacked via RMB (deer or team 2).
function isHostileOrPrey(world, id) {
  return world.kind[id] === ProtoKind.DEER || world.team[id] === 2;
}

// Return true if entity belongs to player and can be selected.
function isPlayerSelectable(world, id) {
  if (world.team[id] !== 1) return false;
  const k = world.kind[id];
  return k === ProtoKind.SCOUT || k === ProtoKind.COMBATANT || k === ProtoKind.BASE;
}

// Return max downhill bonus tiles (0..2) for a shooter standing on elev.
function maxDownhillBonusTiles(elev) {
  return Math.min(2, Math.max(0, elev - 1));
}

// Summarize player unit count and local bank crystal for a MapEntry (live or compacted).
function summarizeEntryForTab(exp, entry) {
  if (entry.mapId === exp.activeMapId && exp.activeSim) {
    const sim = exp.activeSim;
    let units = 0;
    for (let id = 0; id < sim.world.highWater; id++) {
      if (sim.world.alive[id] === 0 || sim.world.team[id] !== 1) continue;
      const k = sim.world.kind[id];
      if (k === ProtoKind.SCOUT || k === ProtoKind.COMBATANT) units++;
    }
    return { units, bank: sim.bank.crystal, underAttack: false };
  }
  const c = entry.compact;
  let units = (c?.playerCounts?.scout || 0) + (c?.playerCounts?.combatant || 0);
  let bank = c?.bank || 0;
  for (let i = 0; i < entry.incomingArrivals.length; i++) {
    units++;
    bank += entry.incomingArrivals[i].transitCrystal || 0;
  }
  return {
    units,
    bank,
    underAttack: Boolean(c?.underAttack),
  };
}

// Find a perimeter portal matching a ground click hex or nearby world coordinate.
function findPortalAtClick(sim, hitWorld) {
  if (!sim || !Array.isArray(sim.portals) || sim.portals.length === 0) return null;
  const [hq, hr] = worldToHex(hitWorld[0], hitWorld[2], HEX_RADIUS);
  for (let i = 0; i < sim.portals.length; i++) {
    const p = sim.portals[i];
    if (p.q === hq && p.r === hr) return p;
  }
  let best = null;
  let bestDist = HEX_RADIUS * 1.1;
  for (let i = 0; i < sim.portals.length; i++) {
    const p = sim.portals[i];
    const [px, pz] = hexToWorld(p.q, p.r, HEX_RADIUS);
    const d = Math.hypot(hitWorld[0] - px, hitWorld[2] - pz);
    if (d <= bestDist) {
      bestDist = d;
      best = p;
    }
  }
  return best;
}

// Build the lightweight 3D staging ECS world representing the Vault Base and drafted loadout on the Hub pad.
function buildHubStagingWorld(tileMap, loadoutCounts) {
  const world = createWorld(128);
  const tints = attachSparseSet(world, (cap) => new Array(cap));
  const baseY = elevationToY(getTileElevation(tileMap, 0, 0));

  const baseId = spawnEntity(world, {
    kind: ProtoKind.BASE,
    team: 1,
    flags: PROTO_ARCHETYPES[ProtoKind.BASE].flags,
    x: 0,
    y: baseY,
    z: 0,
  });
  tints.set(baseId, TEAM_TINTS[1]);

  const scoutCount = Math.min(MAX_HUB_PREVIEW_PER_KIND, Math.max(0, loadoutCounts.scout || 0));
  const combatCount = Math.min(MAX_HUB_PREVIEW_PER_KIND, Math.max(0, loadoutCounts.combatant || 0));

  // Arrange Scouts on the left arc and Combatants on the right arc facing forward (+Z).
  const spawnArc = (kind, count, startAngle, arcDir) => {
    const arch = PROTO_ARCHETYPES[kind];
    for (let i = 0; i < count; i++) {
      const ring = Math.floor(i / 6);
      const slot = i % 6;
      const radius = 2.05 + ring * 0.95;
      const angle = startAngle + arcDir * slot * 0.34;
      const x = Math.cos(angle) * radius;
      const z = Math.sin(angle) * radius;
      const id = spawnEntity(world, {
        kind,
        team: 1,
        flags: arch.flags,
        x,
        y: baseY,
        z,
        angle: Math.atan2(x * 0.15, 1.0),
      });
      tints.set(id, TEAM_TINTS[1]);
    }
  };

  spawnArc(ProtoKind.SCOUT, scoutCount, Math.PI * 0.62, 1);
  spawnArc(ProtoKind.COMBATANT, combatCount, Math.PI * 0.38, -1);

  return { world, tints };
}

// Mount the live proto/hub-loop WebGPU sandbox scene inside container.
export async function mountProtoHubLoopScene({ container, map: _initialMap, txLog, onStatus = () => {} }) {
  const scoutArch = PROTO_ARCHETYPES[ProtoKind.SCOUT];
  const combatArch = PROTO_ARCHETYPES[ProtoKind.COMBATANT];
  const baseArch = PROTO_ARCHETYPES[ProtoKind.BASE];
  const crystalArch = PROTO_ARCHETYPES[ProtoKind.CRYSTAL];
  const looseArch = PROTO_ARCHETYPES[ProtoKind.LOOSE];
  const deerArch = PROTO_ARCHETYPES[ProtoKind.DEER];
  const corpseArch = PROTO_ARCHETYPES[ProtoKind.CORPSE];
  const cacheArch = PROTO_ARCHETYPES[ProtoKind.SUPPLY_CACHE];

  // Load all 6 Polyp models up front matching proto-procgen.js.
  const [scoutModel, combatModel, baseModel, mineralModel, looseModel, deerModel] = await Promise.all([
    fetchModelJson('../assets/proto/scout.json'),
    fetchModelJson('../assets/proto/combatant.json'),
    fetchModelJson('../assets/proto/base.json'),
    fetchModelJson('../assets/world/mineral.json'),
    fetchModelJson('../assets/world/loose.json'),
    fetchModelJson('../assets/world/deer.json'),
  ]);

  // Inject minimal pulsing alert animation style scoped to this scene.
  const styleEl = document.createElement('style');
  styleEl.textContent = `
    @keyframes hub-alert-pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(1.18); }
    }
    .hub-alert-dot {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 15px;
      height: 15px;
      margin-left: 5px;
      border-radius: 999px;
      background: #ef4444;
      color: #fff;
      font-weight: 800;
      font-size: 10px;
      line-height: 1;
      animation: hub-alert-pulse 0.9s ease-in-out infinite;
    }
    .hub-tab-active {
      border-color: var(--accent) !important;
      background: rgba(74, 222, 128, 0.18) !important;
      color: var(--text) !important;
    }
    .hub-slot-row {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px 6px;
      border: 1px solid rgba(148,163,184,0.18);
      border-radius: 6px;
      background: rgba(14,17,22,0.55);
      cursor: pointer;
    }
    .hub-slot-row:hover {
      border-color: var(--accent);
      background: rgba(27,34,45,0.85);
    }
    .hub-slot-row.selected {
      border-color: var(--accent);
      background: rgba(74,222,128,0.12);
    }
  `;
  document.head.appendChild(styleEl);

  // Restore saved expedition state from IndexedDB when present, otherwise start fresh in Hub.
  const db = new StorageDB(SAVE_DB_NAME, SAVE_STORE_NAME);
  let exp = null;
  let restoredFromSave = false;
  try {
    const saved = await db.get(SAVE_KEY);
    if (isValidSavedExpedition(saved)) {
      exp = importExpeditionState(saved);
      exp.txLog = txLog || null;
      restoredFromSave = true;
    }
  } catch {
    // IndexedDB unavailable or corrupt — fall back cleanly to a fresh Hub run.
  }
  if (!exp) {
    exp = createExpedition({ vaultCrystal: 250, startingSeed: 2027, txLog: txLog || null });
  }

  const hubMap = createHubMap();
  const hubTileMap = expandMapTiles(hubMap);

  const initialSlot0 = exp.hub.loadouts.listSlots()[0]?.counts || { scout: 2, combatant: 1 };
  let draftLoadout = {
    scout: initialSlot0.scout || 0,
    combatant: initialSlot0.combatant || 0,
  };
  let selectedSlotIdx = 0;
  let launchSeed = exp.startingSeed || 2027;
  let launchSize = exp.expeditionSize || 'medium';
  let launchDifficulty = 'peaceful';

  let hubStaging = buildHubStagingWorld(hubTileMap, draftLoadout);

  // Active field-map transient state.
  let elevCounts = [0, 0, 0, 0, 0];
  let cliffOverlayLines = null;
  let showCliffOverlay = false;
  let selectedIds = [];
  // 'select' | 'attack_move' | 'mark_gather' | 'mark_haul' | 'unmark' | 'build_base'
  let toolMode = 'select';
  let hoverQR = null;
  let orderRings = [];
  let activePortalCardId = null;

  let telemetryAccum = 0;
  let tabRefreshAccum = 0;
  let lastVaultCrystal = exp.hub.vaultCrystal;
  let lastFreeDebt = exp.hub.freeDebt;
  let lastPortalSig = '';
  let lastTabMapIdsSig = '';
  let modalOpen = false;
  let modalMode = null; // 'close' | 'new-run'
  let modalTargetMapId = null;
  let saveInFlight = false;
  let disposed = false;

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

  // Grow a kind's packed instance buffer when live count exceeds capacity.
  function ensureKindBuffer(kind, needed) {
    const cur = buffersByKind.get(kind);
    const curCap = cur ? Math.floor(cur.length / INSTANCE_FLOATS) : 0;
    if (needed <= curCap) return;
    let nextCap = Math.max(16, curCap || 16);
    while (nextCap < needed) nextCap *= 2;
    buffersByKind.set(kind, new Float32Array(nextCap * INSTANCE_FLOATS));
  }

  // Persist compact expedition JSON to IndexedDB without blocking the frame loop.
  async function persistState(reason = 'auto') {
    if (disposed || saveInFlight) return false;
    saveInFlight = true;
    try {
      const snapshot = exportExpeditionState(exp);
      await db.set(SAVE_KEY, snapshot);
      if (reason !== 'auto') {
        const kb = (JSON.stringify(snapshot).length / 1024).toFixed(1);
        onStatus(`Saved expedition (${kb} KB).`);
      }
      return true;
    } catch (err) {
      if (reason !== 'auto') onStatus(`Save failed: ${err.message}`);
      return false;
    } finally {
      saveInFlight = false;
    }
  }

  // Return active field sim when viewing a field map, otherwise null.
  function getActiveSim() {
    return exp.activeMapId >= 1 ? exp.activeSim : null;
  }

  // Return active tileMap for ground rendering and elevated overlays.
  function getActiveTileMap() {
    const sim = getActiveSim();
    return sim ? sim.tileMap : hubTileMap;
  }

  // ---- Small DOM factory helpers ----
  const mkBtn = (text, cls = 'hud-btn') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = text;
    return b;
  };

  const mkRow = (label) => {
    const row = document.createElement('div');
    row.className = 'res-row hud-row';
    const l = document.createElement('span');
    l.className = 'res-label';
    l.textContent = label;
    const v = document.createElement('span');
    v.className = 'res-val';
    v.textContent = '--';
    row.append(l, v);
    return { row, l, v };
  };

  // ---- Shared Top Map Switcher Bar ----
  const topBar = document.createElement('div');
  topBar.className = 'hud-panel';
  topBar.style.cssText = [
    'position:absolute',
    'top:8px',
    'left:12px',
    'right:12px',
    'z-index:22',
    'display:flex',
    'flex-wrap:wrap',
    'align-items:center',
    'justify-content:space-between',
    'gap:8px',
    'padding:6px 10px',
    'border:1px solid var(--border)',
    'border-radius:8px',
    'background:rgba(21,26,34,0.92)',
    'backdrop-filter:blur(6px)',
    'font-size:12px',
    'pointer-events:auto',
  ].join(';');

  const tabStrip = document.createElement('div');
  tabStrip.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:6px;';

  const hubTabBtn = mkBtn('[0] Hub · Vault: 250C');
  const fieldTabButtons = new Map();

  const barActions = document.createElement('div');
  barActions.style.cssText = 'display:flex;align-items:center;gap:6px;';
  const btnCloseMap = mkBtn('Close Map', 'hud-btn warn hidden');
  const btnSaveNow = mkBtn('Save');
  const btnResetSave = mkBtn('Reset Save');
  barActions.append(btnCloseMap, btnSaveNow, btnResetSave);
  topBar.append(tabStrip, barActions);

  // ---- Hub Drawer (visible in Hub mode only) ----
  const hubDrawer = document.createElement('div');
  hubDrawer.className = 'hud-panel';
  hubDrawer.style.cssText = [
    'position:absolute',
    'top:56px',
    'left:12px',
    'z-index:18',
    'width:336px',
    'max-height:calc(100vh - 72px)',
    'overflow-y:auto',
    'display:flex',
    'flex-direction:column',
    'gap:10px',
    'padding:12px',
    'border:1px solid var(--border)',
    'border-radius:8px',
    'background:rgba(21,26,34,0.92)',
    'backdrop-filter:blur(6px)',
    'font-size:12px',
    'pointer-events:auto',
  ].join(';');

  const hubHeader = document.createElement('div');
  hubHeader.style.cssText = 'display:flex;align-items:baseline;justify-content:space-between;gap:8px;';
  const hubTitle = document.createElement('div');
  hubTitle.style.cssText = 'font-weight:700;font-size:14px;color:var(--text);';
  hubTitle.textContent = 'Hub Staging & Loadouts';
  const hubVaultReadout = document.createElement('div');
  hubVaultReadout.className = 'mono';
  hubVaultReadout.style.color = '#67e8f9';
  hubHeader.append(hubTitle, hubVaultReadout);

  const slotListEl = document.createElement('div');
  slotListEl.style.cssText = 'display:flex;flex-direction:column;gap:4px;';

  // Staging editor steppers.
  const editorBox = document.createElement('div');
  editorBox.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:8px;border:1px solid var(--border);border-radius:6px;background:rgba(14,17,22,0.6);';

  const makeStepperRow = (label, cost, key) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;';
    const nameEl = document.createElement('span');
    nameEl.textContent = `${label} (${cost}C)`;
    const controls = document.createElement('div');
    controls.style.cssText = 'display:flex;align-items:center;gap:6px;';
    const btnMinus = mkBtn('-');
    btnMinus.style.padding = '2px 9px';
    const countEl = document.createElement('span');
    countEl.className = 'mono';
    countEl.style.cssText = 'min-width:22px;text-align:center;font-weight:700;';
    const btnPlus = mkBtn('+');
    btnPlus.style.padding = '2px 9px';
    controls.append(btnMinus, countEl, btnPlus);
    row.append(nameEl, controls);

    btnMinus.onclick = () => {
      draftLoadout[key] = Math.max(0, (draftLoadout[key] || 0) - 1);
      onDraftLoadoutChanged();
    };
    btnPlus.onclick = () => {
      draftLoadout[key] = (draftLoadout[key] || 0) + 1;
      onDraftLoadoutChanged();
    };
    return { row, countEl };
  };

  const scoutStepper = makeStepperRow('Scout', PROTO_UNIT_COSTS.scout, 'scout');
  const combatStepper = makeStepperRow('Combatant', PROTO_UNIT_COSTS.combatant, 'combatant');

  const evalBanner = document.createElement('div');
  evalBanner.className = 'mono';
  evalBanner.style.cssText = 'padding:6px 8px;border-radius:6px;font-size:11px;line-height:1.35;border:1px solid var(--border);';

  editorBox.append(scoutStepper.row, combatStepper.row, evalBanner);

  // Launch Map 1 section.
  const launchBox = document.createElement('div');
  launchBox.style.cssText = 'display:flex;flex-direction:column;gap:7px;padding-top:8px;border-top:1px solid rgba(148,163,184,0.2);';
  const launchTitle = document.createElement('div');
  launchTitle.style.cssText = 'font-weight:600;color:var(--text);font-size:12px;';
  launchTitle.textContent = 'Launch Map 1';

  const seedRow = document.createElement('div');
  seedRow.style.cssText = 'display:flex;align-items:center;gap:6px;';
  const seedLbl = document.createElement('span');
  seedLbl.className = 'res-label';
  seedLbl.textContent = 'Seed';
  const seedInput = document.createElement('input');
  seedInput.type = 'text';
  seedInput.inputMode = 'numeric';
  seedInput.value = String(launchSeed);
  seedInput.setAttribute('aria-label', 'Expedition seed');
  seedInput.style.cssText = 'flex:1;min-width:72px;padding:4px 7px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;';
  const btnSeedReroll = mkBtn('Reroll');
  seedRow.append(seedLbl, seedInput, btnSeedReroll);

  const optsRow = document.createElement('div');
  optsRow.style.cssText = 'display:flex;gap:6px;';
  const launchSizeSelect = document.createElement('select');
  launchSizeSelect.className = 'hud-select';
  launchSizeSelect.style.flex = '1';
  launchSizeSelect.setAttribute('aria-label', 'Expedition size');
  for (const [val, label] of [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    if (val === launchSize) opt.selected = true;
    launchSizeSelect.appendChild(opt);
  }
  const launchDiffSelect = document.createElement('select');
  launchDiffSelect.className = 'hud-select';
  launchDiffSelect.style.flex = '1';
  launchDiffSelect.setAttribute('aria-label', 'Starting difficulty');
  for (const [val, label] of [['peaceful', 'Peaceful'], ['skirmish', 'Skirmish']]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    if (val === launchDifficulty) opt.selected = true;
    launchDiffSelect.appendChild(opt);
  }
  optsRow.append(launchSizeSelect, launchDiffSelect);

  const launchBtnRow = document.createElement('div');
  launchBtnRow.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;';
  const btnDeploy = mkBtn('Deploy to Map 1', 'hud-btn primary');
  btnDeploy.style.flex = '1';
  const btnResumeMap1 = mkBtn('Resume Map 1', 'hud-btn primary hidden');
  btnResumeMap1.style.flex = '1';
  launchBtnRow.append(btnResumeMap1, btnDeploy);

  launchBox.append(launchTitle, seedRow, optsRow, launchBtnRow);
  hubDrawer.append(hubHeader, slotListEl, editorBox, launchBox);

  // ---- Field Map Telemetry Panel (top-right, visible on field maps) ----
  const resStack = document.createElement('div');
  resStack.className = 'res-stack hud-panel hidden';
  resStack.style.top = '56px';
  resStack.style.right = '12px';
  resStack.style.minWidth = '276px';
  resStack.style.maxWidth = '310px';
  resStack.style.gap = '4px';
  resStack.style.pointerEvents = 'auto';

  const mapMetaRow = mkRow('Map');
  mapMetaRow.v.className = 'res-val mono';
  const bankRow = mkRow('Local Bank');
  bankRow.v.style.color = '#67e8f9';
  const unitsRow = mkRow('Units (S/C)');
  const hoverRow = mkRow('Hover');
  hoverRow.v.className = 'res-val mono';
  const elevRow = mkRow('Elev 0-4');
  elevRow.v.className = 'res-val mono';
  elevRow.v.style.fontSize = '11px';
  elevRow.v.style.color = 'var(--muted)';

  const selElevInfo = document.createElement('div');
  selElevInfo.className = 'mono hidden';
  selElevInfo.style.cssText = 'border-top:1px solid rgba(148,163,184,0.18);padding-top:4px;margin-top:2px;font-size:11px;color:#fde68a;';

  const fieldExitRow = document.createElement('div');
  fieldExitRow.className = 'hud-actions';
  fieldExitRow.style.cssText = 'border-top:1px solid rgba(148,163,184,0.18);padding-top:5px;margin-top:2px;flex-wrap:wrap;gap:6px;';
  const btnExtract = mkBtn('[X] Extract to Hub', 'hud-btn');
  const btnRetreat = mkBtn('[R] Retreat', 'hud-btn');
  const btnCliffToggle = mkBtn('Cliffs: OFF', 'hud-btn');
  fieldExitRow.append(btnExtract, btnRetreat, btnCliffToggle);

  const baseTrainRow = document.createElement('div');
  baseTrainRow.className = 'hud-actions hidden';
  baseTrainRow.style.cssText = 'border-top:1px solid rgba(148,163,184,0.18);padding-top:5px;margin-top:2px;flex-wrap:wrap;gap:6px;';
  const btnTrainScout = mkBtn(`Train Scout (${scoutArch.buildCost}C)`, 'hud-btn primary');
  const btnTrainCombat = mkBtn(`Train Combatant (${combatArch.buildCost}C)`, 'hud-btn primary');
  baseTrainRow.append(btnTrainScout, btnTrainCombat);

  const portalsHeader = document.createElement('div');
  portalsHeader.style.cssText = 'border-top:1px solid rgba(148,163,184,0.18);padding-top:5px;margin-top:2px;font-weight:600;font-size:11px;color:#38bdf8;';
  portalsHeader.textContent = 'Portals';
  const portalsListEl = document.createElement('div');
  portalsListEl.style.cssText = 'display:flex;flex-direction:column;gap:4px;';

  resStack.append(
    mapMetaRow.row,
    bankRow.row,
    unitsRow.row,
    hoverRow.row,
    elevRow.row,
    selElevInfo,
    fieldExitRow,
    baseTrainRow,
    portalsHeader,
    portalsListEl,
  );

  // ---- Floating Portal Card ----
  const portalCard = document.createElement('div');
  portalCard.className = 'hud-panel hidden';
  portalCard.style.cssText = [
    'position:absolute',
    'left:50%',
    'bottom:54px',
    'transform:translateX(-50%)',
    'z-index:24',
    'min-width:290px',
    'max-width:420px',
    'padding:10px 12px',
    'border:1px solid #38bdf8',
    'border-radius:8px',
    'background:rgba(15,23,36,0.94)',
    'backdrop-filter:blur(6px)',
    'font-size:12px',
    'pointer-events:auto',
    'display:flex',
    'flex-direction:column',
    'gap:8px',
  ].join(';');

  const portalCardTitle = document.createElement('div');
  portalCardTitle.className = 'mono';
  portalCardTitle.style.cssText = 'font-weight:700;color:#7dd3fc;';
  const portalCardBody = document.createElement('div');
  portalCardBody.style.cssText = 'color:var(--text);font-size:12px;';
  const portalCardBtns = document.createElement('div');
  portalCardBtns.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end;';
  portalCard.append(portalCardTitle, portalCardBody, portalCardBtns);

  // ---- Bottom-left Mode Status & Control Groups Dock ----
  const modeDock = document.createElement('div');
  modeDock.className = 'hud-dock hidden';
  modeDock.style.minWidth = 'auto';
  modeDock.style.gap = '6px';
  const modeBadge = document.createElement('div');
  modeBadge.className = 'hud-selection hidden';
  modeBadge.style.fontSize = '11px';
  const groupRow = document.createElement('div');
  groupRow.className = 'hud-actions hidden';
  groupRow.style.gap = '4px';
  modeDock.append(modeBadge, groupRow);

  // ---- Bottom-right Hotkey Legend ----
  const hudHint = document.createElement('div');
  hudHint.className = 'hud-hint';
  hudHint.textContent = 'LMB/Drag: Select | RMB: Order / Portal | X: Extract | R: Retreat | F: Attack-Move | M/H/C: Gather/Haul/Clear | B: Build Base | U: Undraft | Ctrl+1-9: Groups';

  // ---- Abandon Warning / New Run Confirmation Modal ----
  const modalOverlay = document.createElement('div');
  modalOverlay.className = 'hidden';
  modalOverlay.style.cssText = [
    'position:absolute',
    'inset:0',
    'z-index:40',
    'display:flex',
    'align-items:center',
    'justify-content:center',
    'background:rgba(6,9,14,0.72)',
    'backdrop-filter:blur(4px)',
    'pointer-events:auto',
  ].join(';');

  const modalCard = document.createElement('div');
  modalCard.style.cssText = [
    'width:min(460px, 92vw)',
    'max-height:80vh',
    'overflow-y:auto',
    'padding:16px',
    'border:1px solid #f87171',
    'border-radius:10px',
    'background:var(--surface)',
    'display:flex',
    'flex-direction:column',
    'gap:10px',
    'box-shadow:0 16px 40px rgba(0,0,0,0.55)',
  ].join(';');

  const modalTitle = document.createElement('div');
  modalTitle.style.cssText = 'font-weight:700;font-size:15px;color:#fca5a5;';
  const modalDesc = document.createElement('div');
  modalDesc.style.cssText = 'font-size:12px;color:var(--muted);line-height:1.4;';
  const modalList = document.createElement('div');
  modalList.className = 'mono';
  modalList.style.cssText = 'display:flex;flex-direction:column;gap:4px;padding:8px;border:1px solid var(--border);border-radius:6px;background:rgba(14,17,22,0.7);font-size:11px;';
  const modalTotals = document.createElement('div');
  modalTotals.className = 'mono';
  modalTotals.style.cssText = 'font-weight:700;color:#fca5a5;font-size:12px;';
  const modalActions = document.createElement('div');
  modalActions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:4px;';
  const btnModalCancel = mkBtn('Cancel');
  const btnModalConfirm = mkBtn('Confirm Abandon & Close', 'hud-btn warn');
  modalActions.append(btnModalCancel, btnModalConfirm);
  modalCard.append(modalTitle, modalDesc, modalList, modalTotals, modalActions);
  modalOverlay.appendChild(modalCard);

  // ---- Selection Helpers ----
  function getSelectedUnits() {
    const sim = getActiveSim();
    if (!sim) return [];
    return selectedIds.filter((id) => (
      isEntityAlive(sim.world, id)
      && sim.world.team[id] === 1
      && (sim.world.kind[id] === ProtoKind.SCOUT || sim.world.kind[id] === ProtoKind.COMBATANT)
    ));
  }

  function getSelectedPlayerBases() {
    const sim = getActiveSim();
    if (!sim) return [];
    return selectedIds.filter((id) => (
      isEntityAlive(sim.world, id)
      && sim.world.team[id] === 1
      && sim.world.kind[id] === ProtoKind.BASE
    ));
  }

  function getSelectedCombatants() {
    const sim = getActiveSim();
    if (!sim) return [];
    return selectedIds.filter((id) => (
      isEntityAlive(sim.world, id)
      && sim.world.team[id] === 1
      && sim.world.kind[id] === ProtoKind.COMBATANT
    ));
  }

  // Sync mode label and control-group dock visibility.
  function syncModeDock() {
    if (exp.activeMapId === HUB_MAP_ID) {
      modeDock.classList.add('hidden');
      return;
    }
    const hasGroups = !groupRow.classList.contains('hidden');
    if (toolMode === 'select') {
      modeBadge.classList.add('hidden');
    } else {
      const labels = {
        attack_move: 'Mode: Attack-Move (LMB/RMB target, Esc cancel)',
        mark_gather: 'Mode: Mark Gather (click/drag crystals & corpses)',
        mark_haul: 'Mode: Mark Haul (click/drag loose drops)',
        unmark: 'Mode: Clear Marks (click/drag marked items)',
        build_base: `Mode: Build Base (${BUILD_BASE_COST}C, click clear hex)`,
      };
      modeBadge.textContent = labels[toolMode] || '';
      modeBadge.classList.remove('hidden');
    }
    modeDock.classList.toggle('hidden', modeBadge.classList.contains('hidden') && !hasGroups);
  }

  function setToolMode(next) {
    toolMode = next;
    syncModeDock();
    const modeMsg = {
      select: 'Mode: Select.',
      attack_move: 'Attack-Move: LMB or RMB target to advance & engage.',
      mark_gather: 'Mark Gather: click or drag box over crystals & corpses.',
      mark_haul: 'Mark Haul: click or drag box over loose drops.',
      unmark: 'Clear Marks: click or drag box over marked targets.',
      build_base: `Build Base: click clear hex (${BUILD_BASE_COST}C).`,
    };
    if (modeMsg[next]) onStatus(modeMsg[next]);
  }

  // ---- Mount Viewport ----
  const viewport = await mountWorldViewport({
    container,
    tileMap: hubTileMap,
    hexFill: 1.0,
    cameraOpts: {
      target: [0, elevationToY(1), 0],
      yaw: 0.0,
      pitch: 1.02,
      dist: 16,
      maxDist: 36,
      boundsRadius: 16,
    },
    onStatus,
    hooks: {
      getWorld: () => (getActiveSim()?.world || hubStaging.world),
      getSelection: () => selectedIds,
      setSelection: (ids) => {
        const sim = getActiveSim();
        if (!sim) {
          selectedIds = [];
          return;
        }
        selectedIds = ids.filter((id) => isEntityAlive(sim.world, id));
        updateTelemetry();
      },
      getPickRadius: (id) => {
        const sim = getActiveSim();
        return sim ? getProtoRadius(sim.world, id) : 0.4;
      },
      selectFilter: (id) => {
        const sim = getActiveSim();
        return Boolean(sim && isPlayerSelectable(sim.world, id));
      },
      isCustomBoxDrag: () => Boolean(getActiveSim()) && (
        toolMode === 'mark_gather'
        || toolMode === 'mark_haul'
        || toolMode === 'unmark'
      ),
      onCustomBoxEnd: (box, viewProj, width, height) => {
        const sim = getActiveSim();
        if (!sim) return;
        const { world } = sim;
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

        const markKind = toolMode === 'mark_gather' ? 'gather' : (toolMode === 'mark_haul' ? 'haul' : null);
        const changed = markEntities(sim, matched, markKind);
        onStatus(changed > 0
          ? `${markKind ? `Marked ${changed} (${markKind})` : `Cleared ${changed} mark(s)`}.`
          : 'No matching targets in box.');
        updateTelemetry();
      },
      onControlGroupsChanged: () => {
        viewport.renderControlGroupBar(groupRow);
        syncModeDock();
      },
      onPointerMove: (hitWorld) => {
        hoverQR = hitWorld ? worldToHex(hitWorld[0], hitWorld[2], HEX_RADIUS) : null;
      },
      onWorldKey: (code, meta) => {
        if (exp.activeMapId === HUB_MAP_ID) return false;
        const e = meta.event || {};
        if (e.ctrlKey || e.metaKey || e.altKey) return false;
        if (code === 'Escape') {
          if (activePortalCardId !== null) {
            setActivePortalCard(null);
            return true;
          }
          if (toolMode !== 'select') {
            setToolMode('select');
            return true;
          }
          return false;
        }
        if (code === 'KeyF') { setToolMode(toolMode === 'attack_move' ? 'select' : 'attack_move'); return true; }
        if (code === 'KeyM') { setToolMode(toolMode === 'mark_gather' ? 'select' : 'mark_gather'); return true; }
        if (code === 'KeyH') { setToolMode(toolMode === 'mark_haul' ? 'select' : 'mark_haul'); return true; }
        if (code === 'KeyC') { setToolMode(toolMode === 'unmark' ? 'select' : 'unmark'); return true; }
        if (code === 'KeyB') { setToolMode(toolMode === 'build_base' ? 'select' : 'build_base'); return true; }
        if (code === 'KeyU') { triggerUndraft(); return true; }
        if (code === 'KeyX') { triggerExtract(); return true; }
        if (code === 'KeyR') { triggerRetreat(); return true; }
        return false;
      },
      onLeftClick: (hitWorld, pickedId, { e }) => {
        const sim = getActiveSim();
        if (!sim) return false;
        const { world } = sim;

        if (toolMode === 'attack_move') {
          issueAttackMoveAt(hitWorld, Boolean(e.shiftKey));
          return true;
        }

        if (toolMode === 'mark_gather' || toolMode === 'mark_haul' || toolMode === 'unmark') {
          if (pickedId >= 0) {
            const valid = (toolMode === 'mark_gather' && (world.kind[pickedId] === ProtoKind.CRYSTAL || world.kind[pickedId] === ProtoKind.CORPSE))
              || (toolMode === 'mark_haul' && world.kind[pickedId] === ProtoKind.LOOSE)
              || (toolMode === 'unmark' && sim.markKinds.has(pickedId));
            if (valid) {
              const markKind = toolMode === 'mark_gather' ? 'gather' : (toolMode === 'mark_haul' ? 'haul' : null);
              const changed = markEntities(sim, [pickedId], markKind);
              if (changed > 0) onStatus(markKind ? `Marked target (${markKind}).` : 'Cleared mark.');
              updateTelemetry();
            }
          }
          return true;
        }

        if (toolMode === 'build_base') {
          const [q, r] = worldToHex(hitWorld[0], hitWorld[2], HEX_RADIUS);
          const selected = getSelectedUnits();
          const pool = selected.length > 0 ? selected : (() => {
            const scouts = [];
            for (let id = 0; id < world.highWater; id++) {
              if (world.alive[id] === 1 && world.team[id] === 1 && world.kind[id] === ProtoKind.SCOUT) scouts.push(id);
            }
            return scouts;
          })();
          const res = orderBuildBase(sim, pool, q, r, { free: false });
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
        if (!selectable) {
          const portal = findPortalAtClick(sim, hitWorld);
          if (portal) {
            setActivePortalCard(portal.id);
            return true;
          }
          if (activePortalCardId !== null) setActivePortalCard(null);
        }

        if (e.shiftKey) {
          if (selectable) {
            selectedIds = selectedIds.includes(pickedId)
              ? selectedIds.filter((id) => id !== pickedId)
              : [...selectedIds, pickedId];
          }
        } else {
          selectedIds = selectable ? [pickedId] : [];
        }
        updateTelemetry();
        return true;
      },
      onRightClick: (hitWorld, pickedId, { e }) => {
        const sim = getActiveSim();
        if (!sim) return false;

        if (toolMode === 'attack_move') {
          issueAttackMoveAt(hitWorld, Boolean(e.shiftKey));
          return true;
        }
        if (toolMode !== 'select') {
          setToolMode('select');
          return true;
        }

        const { world } = sim;
        const entry = exp.maps.get(exp.activeMapId);
        const units = getSelectedUnits();

        // Check portal interaction before ground move so RMB crosses linked portals cleanly.
        const portal = findPortalAtClick(sim, hitWorld);
        if (portal && entry) {
          const link = entry.portalLinks[portal.id];
          if (link && link.targetMapId !== null && units.length > 0) {
            const res = orderUnitsCrossPortal(exp, units, portal.id);
            if (res.ok && res.count > 0) {
              onStatus(`Sending ${res.count} unit(s) through ${portal.id} -> Map ${res.targetMapId}.`);
              updateTelemetry();
              return true;
            }
          } else if (portal.discovered && link && link.targetMapId === null) {
            setActivePortalCard(portal.id);
            return true;
          }
        }

        if (units.length === 0) return false;

        if (pickedId >= 0 && isHostileOrPrey(world, pickedId)) {
          const n = orderAttackDrafted(sim, units, pickedId);
          if (n > 0) onStatus(`Attacking target #${pickedId} with ${n} unit(s).`);
          updateTelemetry();
          return true;
        }
        if (pickedId >= 0 && (world.kind[pickedId] === ProtoKind.CRYSTAL || world.kind[pickedId] === ProtoKind.CORPSE)) {
          const n = orderGatherDrafted(sim, units, pickedId);
          if (n > 0) {
            const label = world.kind[pickedId] === ProtoKind.CORPSE ? 'corpse' : 'crystal';
            onStatus(`Drafted gather-haul loop on ${label} #${pickedId} (${n} gatherer(s)).`);
            updateTelemetry();
            return true;
          }
        }
        if (pickedId >= 0 && world.kind[pickedId] === ProtoKind.LOOSE) {
          const n = orderHaulDrafted(sim, units, pickedId);
          if (n > 0) {
            onStatus(`Drafted haul on loose pile #${pickedId} (${n} unit(s)).`);
            updateTelemetry();
            return true;
          }
        }
        if (pickedId >= 0 && world.kind[pickedId] === ProtoKind.BASE && world.team[pickedId] === 1) {
          const n = orderDepositDrafted(sim, units, pickedId);
          if (n > 0) {
            onStatus(`Depositing cargo at Base #${pickedId} (${n} unit(s)).`);
            updateTelemetry();
            return true;
          }
        }

        // Plain ground order cancels any stale transit assignment on those units.
        if (entry) {
          for (let i = 0; i < units.length; i++) entry.pendingTransits.delete(units[i]);
        }

        const moved = orderMoveDrafted(sim, units, hitWorld[0], hitWorld[2], { queue: Boolean(e.shiftKey) });
        if (moved > 0) onStatus(`Moving ${moved} unit(s)${e.shiftKey ? ' (queued)' : ''}.`);
        updateTelemetry();
        return true;
      },
      onFrame: (dt, elapsed) => {
        if (!modalOpen) {
          tickExpedition(exp, dt);
        }

        // Refresh top switcher immediately if vault/debt changed from an off-pad extraction.
        if (exp.hub.vaultCrystal !== lastVaultCrystal || exp.hub.freeDebt !== lastFreeDebt) {
          lastVaultCrystal = exp.hub.vaultCrystal;
          lastFreeDebt = exp.hub.freeDebt;
          refreshTopSwitcher();
          if (exp.activeMapId === HUB_MAP_ID) refreshHubLoadoutEval();
        }

        tabRefreshAccum += dt;
        if (tabRefreshAccum >= 0.35) {
          tabRefreshAccum = 0;
          refreshTopSwitcher();
        }

        const sim = getActiveSim();
        if (!sim) {
          // ---- Hub Staging Preview Frame ----
          const { world, tints } = hubStaging;
          for (let id = 0; id < world.highWater; id++) {
            if (world.alive[id] === 0) continue;
            if (world.kind[id] === ProtoKind.SCOUT || world.kind[id] === ProtoKind.COMBATANT) {
              world.moveAmt[id] = 0.08 + 0.06 * Math.sin(elapsed * 2.2 + world.phase[id]);
            }
          }
          countAllAliveByKind(world, kindCountsScratch);
          for (const k of ALL_KINDS) ensureKindBuffer(k, kindCountsScratch[k]);
          const counts = packAllInstances(world, buffersByKind, tints);

          const lines = [];
          for (const z of hubMap.zones || []) {
            const col = z.kind === 'extract'
              ? [0.98, 0.80, 0.28, 0.92]
              : [0.28, 0.86, 0.98, 0.68];
            for (const [zq, zr] of z.cells) {
              appendHexOutlineAtTile(lines, hubTileMap, zq, zr, 0.05, 0.92, col);
            }
          }
          if (hoverQR && hubTileMap.has(hexKey(hoverQR[0], hoverQR[1]))) {
            appendHexOutlineAtTile(lines, hubTileMap, hoverQR[0], hoverQR[1], 0.06, 0.96, [0.92, 0.96, 1.0, 0.62]);
          }

          return {
            batches: [
              { kind: ProtoKind.BASE, data: buffersByKind.get(ProtoKind.BASE), count: counts.get(ProtoKind.BASE) },
              { kind: ProtoKind.SCOUT, data: buffersByKind.get(ProtoKind.SCOUT), count: counts.get(ProtoKind.SCOUT) },
              { kind: ProtoKind.COMBATANT, data: buffersByKind.get(ProtoKind.COMBATANT), count: counts.get(ProtoKind.COMBATANT) },
            ],
            lineFloats: lines.length > 0 ? new Float32Array(lines) : null,
            lightMode: 2,
          };
        }

        // ---- Live Field Map Frame ----
        const { world } = sim;
        const entry = exp.maps.get(exp.activeMapId);

        countAllAliveByKind(world, kindCountsScratch);
        for (const k of ALL_KINDS) ensureKindBuffer(k, kindCountsScratch[k]);
        const counts = packAllInstances(world, buffersByKind, sim.tints);

        const lines = [];

        // 1. Gold Evac pad outline (startCell).
        if (entry?.startCell) {
          appendHexOutlineAtTile(lines, sim.tileMap, entry.startCell[0], entry.startCell[1], 0.05, 0.92, [0.98, 0.80, 0.28, 0.92]);
        }

        // 2. Teal Return Portal outline on Map 2+ (parentMapId >= 1).
        if (entry && entry.parentMapId >= 1) {
          const pad = entry.returnPortalCell || entry.startCell;
          if (pad) {
            appendHexOutlineAtTile(lines, sim.tileMap, pad[0], pad[1], 0.08, 0.78, [0.16, 0.88, 0.82, 0.95]);
          }
        }

        // 3. Perimeter portals: dormant (slate), discovered locked (cyan), unlocked linked (emerald + double ring).
        for (let i = 0; i < sim.portals.length; i++) {
          const p = sim.portals[i];
          const link = entry?.portalLinks?.[p.id];
          const isUnlocked = Boolean(link && link.targetMapId !== null);
          const [px, pz] = hexToWorld(p.q, p.r, HEX_RADIUS);
          const py = elevationToY(getTileElevation(sim.tileMap, p.q, p.r));
          const pulse = 0.5 + 0.5 * Math.sin(elapsed * 3.8 + i * 1.1);

          if (isUnlocked) {
            appendHexOutlineAtTile(lines, sim.tileMap, p.q, p.r, 0.05, 0.95, [0.22, 0.95, 0.55, 0.98]);
            appendCircleLines(lines, px, py + 0.06, pz, 0.44 + pulse * 0.16, [0.25, 0.98, 0.60, 0.68 + pulse * 0.28], 22);
            appendCircleLines(lines, px, py + 0.07, pz, 0.78, [0.18, 0.90, 0.48, 0.82], 24);
            appendSegment(lines, px, py + 0.04, pz, px, py + 2.6, pz, [0.22, 0.98, 0.56, 0.95]);
          } else if (p.discovered) {
            appendHexOutlineAtTile(lines, sim.tileMap, p.q, p.r, 0.05, 0.94, [0.18, 0.95, 1.0, 0.98]);
            appendCircleLines(lines, px, py + 0.06, pz, 0.42 + pulse * 0.22, [0.35, 0.98, 1.0, 0.55 + pulse * 0.40], 20);
            appendSegment(lines, px, py + 0.04, pz, px, py + 2.2, pz, [0.22, 0.96, 1.0, 0.92]);
          } else {
            appendHexOutlineAtTile(lines, sim.tileMap, p.q, p.r, 0.05, 0.92, [0.48, 0.56, 0.68, 0.62]);
          }
        }

        // 4. Pending transit indicator rings on units marching to Evac / Retreat / Portal.
        if (entry && entry.pendingTransits.size > 0) {
          const pulse = 0.5 + 0.5 * Math.sin(elapsed * 6.0);
          for (const [uid, tr] of entry.pendingTransits.entries()) {
            if (!isEntityAlive(world, uid)) continue;
            const r = (PROTO_ARCHETYPES[world.kind[uid]]?.radius ?? 0.4) + 0.24 + pulse * 0.08;
            const col = tr.mode === 'extract'
              ? [0.98, 0.82, 0.24, 0.96]
              : (tr.mode === 'retreat' ? [0.18, 0.90, 0.86, 0.96] : [0.22, 0.96, 0.56, 0.96]);
            appendCircleLines(lines, world.x[uid], world.y[uid] + 0.08, world.z[uid], r, col, 16);
          }
        }

        // 5. Economy mark rings.
        for (const [tid, markKind] of sim.markKinds.entries()) {
          if (!isEntityAlive(world, tid)) continue;
          const r = (PROTO_ARCHETYPES[world.kind[tid]]?.radius ?? 0.45) + 0.16;
          const my = world.y[tid] + 0.06;
          if (markKind === 'gather') {
            appendCircleLines(lines, world.x[tid], my, world.z[tid], r, [0.22, 0.92, 1.0, 0.92], 18);
          } else if (markKind === 'haul') {
            appendCircleLines(lines, world.x[tid], my, world.z[tid], r, [1.0, 0.80, 0.22, 0.92], 12);
          }
        }

        // 6. Health rings & dashed drafted rings.
        const selectedSet = new Set(selectedIds);
        for (let id = 0; id < world.highWater; id++) {
          if (world.alive[id] === 0) continue;
          const maxHp = sim.maxHp.get(id);
          if (!maxHp || maxHp <= 0) continue;
          const hp = sim.hp.get(id) ?? maxHp;
          const isSelected = selectedSet.has(id);
          const baseY = world.y[id];
          if (hp < maxHp || isSelected) {
            const baseR = PROTO_ARCHETYPES[world.kind[id]]?.radius ?? 0.4;
            appendHealthRingLines(lines, world.x[id], baseY + 0.06, world.z[id], baseR + 0.15, hp / maxHp, isSelected ? 22 : 16);
          }
          if (world.team[id] === 1 && sim.zones.isDrafted(id)) {
            const baseR = PROTO_ARCHETYPES[world.kind[id]]?.steerRadius ?? 0.34;
            appendDashedCircleLines(lines, world.x[id], baseY + 0.05, world.z[id], baseR + 0.22, [0.98, 0.72, 0.20, 0.95], 16);
          }
        }

        // 7. Selection rings.
        const selSegs = selectedIds.length > 150 ? 10 : 18;
        for (let i = 0; i < selectedIds.length; i++) {
          const id = selectedIds[i];
          if (!isEntityAlive(world, id)) continue;
          const r = (PROTO_ARCHETYPES[world.kind[id]]?.radius ?? 0.4) + 0.08;
          appendCircleLines(lines, world.x[id], world.y[id] + 0.05, world.z[id], r, [0.29, 0.87, 0.5, 0.92], selSegs);
        }

        // 8. Firing range preview for single selected Combatant.
        const selCombatants = getSelectedCombatants();
        if (selCombatants.length === 1) {
          const cid = selCombatants[0];
          const cx = world.x[cid];
          const cy = world.y[cid] + 0.06;
          const cz = world.z[cid];
          const baseRange = combatArch.attackRange ?? 5.5;
          appendDashedCircleLines(lines, cx, cy, cz, baseRange, [0.55, 0.86, 0.98, 0.48], 40);
          const [cq, cr] = worldToHex(cx, cz, HEX_RADIUS);
          const elev = getTileElevation(sim.tileMap, cq, cr);
          if (elev >= 2) {
            const bonusRange = baseRange + tilesToWorld(maxDownhillBonusTiles(elev));
            appendDashedCircleLines(lines, cx, cy, cz, bonusRange, [0.98, 0.86, 0.34, 0.78], 48);
          }
        }

        // 9. Hover hex outline & Build Base preview.
        if (hoverQR) {
          const hoverTile = sim.tileMap.get(hexKey(hoverQR[0], hoverQR[1]));
          if (hoverTile) {
            if (toolMode === 'build_base') {
              const [hx, hz] = hexToWorld(hoverQR[0], hoverQR[1], HEX_RADIUS);
              const hy = elevationToY(hoverTile.elevation ?? 1) + 0.08;
              const valid = isValidBuildSite(sim, hoverQR[0], hoverQR[1]);
              const col = valid ? [0.29, 0.94, 0.55, 0.95] : [0.98, 0.30, 0.28, 0.95];
              appendCircleLines(lines, hx, hy, hz, baseArch.steerRadius, col, 28);
            } else {
              appendHexOutlineAtTile(lines, sim.tileMap, hoverQR[0], hoverQR[1], 0.06, 0.96, [0.92, 0.96, 1.0, 0.72]);
            }
          }
        }

        // 10. Ranged attack tracers.
        for (let i = 0; i < sim.tracers.length; i++) {
          const tr = sim.tracers[i];
          const col = tr.team === 2 ? [1.0, 0.30, 0.28, 0.95] : [0.35, 0.95, 1.0, 0.95];
          appendSegment(lines, tr.x0, tr.y0 + 0.1, tr.z0, tr.x1, tr.y1 + 0.1, tr.z1, col);
        }

        // 11. Expanding crimson order rings for Attack-Move.
        for (let i = orderRings.length - 1; i >= 0; i--) {
          const ring = orderRings[i];
          ring.ttl -= dt;
          if (ring.ttl <= 0) {
            orderRings.splice(i, 1);
            continue;
          }
          const t = 1 - ring.ttl / ring.maxTtl;
          appendCircleLines(lines, ring.x, ring.y + 0.08, ring.z, 0.35 + t * 0.95, [1.0, 0.28, 0.26, (1 - t) * 0.95], 20);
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
          lineFloats: buildMergedLineFloats(lines),
          lightMode: 2,
        };
      },
    },
  });

  // Register menu mode to isolate camera pan & hotkeys while typing in inputs or confirming modals.
  viewport.router.registerMode('menu', { blockFallthrough: true });

  // Keep router 'menu' mode synchronized with modal visibility and focused text inputs.
  function syncMenuMode() {
    if (disposed) return;
    const activeEl = document.activeElement;
    const typingInHub = Boolean(activeEl && hubDrawer.contains(activeEl) && activeEl.tagName === 'INPUT');
    const wantMenu = modalOpen || typingInHub;
    if (wantMenu && !viewport.router.isModeActive('menu')) {
      viewport.router.pushMode('menu');
    } else if (!wantMenu && viewport.router.isModeActive('menu')) {
      viewport.router.popMode('menu');
    }
  }

  // Wire input focus/key isolation for any text input inside the Hub drawer.
  function bindTextInputIsolation(inputEl, onEnter = null) {
    inputEl.addEventListener('focus', syncMenuMode);
    inputEl.addEventListener('blur', () => setTimeout(syncMenuMode, 0));
    inputEl.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && onEnter) {
        e.preventDefault();
        onEnter();
      }
    });
    inputEl.addEventListener('keyup', (e) => e.stopPropagation());
  }

  // Register all 8 normalized meshes matching proto-procgen.js.
  viewport.renderer.registerMesh(ProtoKind.SCOUT, normalizeModel(scoutModel), {
    scale: scoutArch.scale,
    brightness: scoutArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.COMBATANT, normalizeModel(combatModel), {
    scale: combatArch.scale,
    brightness: combatArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.BASE, normalizeModel(baseModel), {
    scale: baseArch.scale,
    brightness: baseArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.CRYSTAL, normalizeModel(mineralModel), {
    scale: crystalArch.scale,
    brightness: crystalArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.LOOSE, normalizeModel(looseModel), {
    scale: looseArch.scale,
    brightness: looseArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.DEER, normalizeModel(deerModel), {
    scale: deerArch.scale,
    brightness: deerArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.CORPSE, normalizeModel(looseModel), {
    scale: corpseArch.scale,
    flattenY: 0.45,
    brightness: corpseArch.brightness,
  });
  viewport.renderer.registerMesh(ProtoKind.SUPPLY_CACHE, normalizeModel(baseModel), {
    scale: cacheArch.scale,
    brightness: cacheArch.brightness,
  });

  // Combine dynamic overlay lines with cached cliff/slope lines when toggled on.
  function buildMergedLineFloats(lines) {
    const useCliffs = showCliffOverlay && cliffOverlayLines && cliffOverlayLines.length > 0;
    if (!useCliffs) return lines.length > 0 ? new Float32Array(lines) : null;
    if (lines.length === 0) return cliffOverlayLines;
    const merged = new Float32Array(cliffOverlayLines.length + lines.length);
    merged.set(cliffOverlayLines, 0);
    merged.set(lines, cliffOverlayLines.length);
    return merged;
  }

  // ---- Action Helpers ----
  function issueAttackMoveAt(hitWorld, queue) {
    const sim = getActiveSim();
    if (!sim) return;
    const units = getSelectedUnits();
    if (units.length === 0) {
      onStatus('Select player unit(s) before issuing Attack-Move.');
      setToolMode('select');
      return;
    }
    const moved = orderAttackMoveDrafted(sim, units, hitWorld[0], hitWorld[2], { queue });
    if (moved > 0) {
      const [gq, gr] = worldToHex(hitWorld[0], hitWorld[2], HEX_RADIUS);
      const gy = elevationToY(getTileElevation(sim.tileMap, gq, gr));
      orderRings.push({ x: hitWorld[0], y: gy, z: hitWorld[2], ttl: 0.7, maxTtl: 0.7 });
      onStatus(`Attack-Moving ${moved} unit(s)${queue ? ' (queued)' : ''}.`);
    }
    setToolMode('select');
    updateTelemetry();
  }

  function triggerUndraft() {
    const sim = getActiveSim();
    if (!sim) return;
    const { world } = sim;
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
    const sim = getActiveSim();
    if (!sim) return;
    const bases = getSelectedPlayerBases();
    if (bases.length === 0) {
      onStatus('Select a player Base to train units.');
      return;
    }
    const res = trainUnitFromBase(sim, bases[0], kind);
    if (res.ok) onStatus(`Trained ${label} #${res.id}.`);
    else onStatus(`Cannot train ${label}: ${res.reason}.`);
    updateTelemetry();
  }

  function triggerExtract() {
    const units = getSelectedUnits();
    if (units.length === 0) {
      onStatus('Select player mobile unit(s) to Extract to Hub.');
      return;
    }
    const res = orderUnitsExtractToHub(exp, units);
    if (res.ok && res.count > 0) {
      onStatus(`Extracting ${res.count} unit(s) -> Evac pad (Hub).`);
    } else {
      onStatus(`Extract failed: ${res.reason || 'no eligible units'}.`);
    }
    updateTelemetry();
  }

  function triggerRetreat() {
    const units = getSelectedUnits();
    if (units.length === 0) {
      onStatus('Select player mobile unit(s) to Retreat.');
      return;
    }
    const res = orderUnitsRetreat(exp, units);
    if (res.ok && res.count > 0) {
      const destLabel = res.targetMapId === HUB_MAP_ID ? 'Hub' : `Map ${res.targetMapId}`;
      onStatus(`Retreating ${res.count} unit(s) -> ${destLabel}.`);
    } else {
      onStatus(`Retreat failed: ${res.reason || 'no eligible units'}.`);
    }
    updateTelemetry();
  }

  function triggerOpenPortal(portalId) {
    const res = activateDiscoveredPortal(exp, exp.activeMapId, portalId);
    if (!res.ok) {
      onStatus(`Cannot open portal: ${res.reason}.`);
      return;
    }
    onStatus(res.alreadyOpen
      ? `Portal ${portalId} already linked -> Map ${res.targetMapId}.`
      : `Opened ${portalId} -> Map ${res.targetMapId} allocated.`);
    refreshTopSwitcher();
    updateTelemetry(true);
    setActivePortalCard(portalId);
    persistState('open-portal');
  }

  // ---- UI Rendering & Sync Functions ----
  function onDraftLoadoutChanged() {
    scoutStepper.countEl.textContent = String(draftLoadout.scout || 0);
    combatStepper.countEl.textContent = String(draftLoadout.combatant || 0);
    hubStaging = buildHubStagingWorld(hubTileMap, draftLoadout);
    refreshHubLoadoutEval();
  }

  function refreshHubLoadoutEval() {
    const ev = exp.hub.loadouts.evaluateLoadout(draftLoadout, exp.hub.vaultCrystal, exp.hub.freeDebt);
    const debtSuffix = exp.hub.freeDebt > 0 ? ` · Debt ${exp.hub.freeDebt}C` : '';
    hubVaultReadout.textContent = `Vault: ${exp.hub.vaultCrystal}C${debtSuffix}`;
    hubVaultReadout.style.color = exp.hub.freeDebt > 0 ? '#fcd34d' : '#67e8f9';

    if (ev.usesFreeFloor) {
      evalBanner.textContent = `Cost: ${ev.totalCost}C · Soft-Lock Floor Active: 1 Free Scout (+${ev.addedDebt}C debt)`;
      evalBanner.style.color = '#fde68a';
      evalBanner.style.borderColor = '#f59e0b';
      evalBanner.style.background = 'rgba(245, 158, 11, 0.14)';
      btnDeploy.disabled = false;
    } else if (!ev.canAfford && ev.shortfall > 0) {
      evalBanner.textContent = `Cost: ${ev.totalCost}C · Shortfall: ${ev.shortfall}C`;
      evalBanner.style.color = '#fca5a5';
      evalBanner.style.borderColor = '#ef4444';
      evalBanner.style.background = 'rgba(239, 68, 68, 0.14)';
      btnDeploy.disabled = true;
    } else if (!ev.canAfford) {
      evalBanner.textContent = 'Cost: 0C · Add at least 1 unit to deploy';
      evalBanner.style.color = 'var(--muted)';
      evalBanner.style.borderColor = 'var(--border)';
      evalBanner.style.background = 'rgba(14, 17, 22, 0.5)';
      btnDeploy.disabled = true;
    } else {
      evalBanner.textContent = `Cost: ${ev.totalCost}C · Ready to deploy (${formatCounts(ev.grantedCounts)})`;
      evalBanner.style.color = '#86efac';
      evalBanner.style.borderColor = '#4ade80';
      evalBanner.style.background = 'rgba(74, 222, 128, 0.12)';
      btnDeploy.disabled = false;
    }

    const hasMap1 = exp.maps.has(1);
    btnResumeMap1.classList.toggle('hidden', !hasMap1);
    btnDeploy.textContent = hasMap1 ? 'Deploy New Run' : 'Deploy to Map 1';
    btnDeploy.classList.toggle('primary', !hasMap1);
    btnDeploy.classList.toggle('warn', hasMap1);
  }

  function renderLoadoutSlots() {
    if (hubDrawer.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') {
      document.activeElement.blur();
    }
    slotListEl.innerHTML = '';
    const slots = exp.hub.loadouts.listSlots();

    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      const row = document.createElement('div');
      row.className = `hub-slot-row${i === selectedSlotIdx ? ' selected' : ''}`;

      const idxBadge = document.createElement('span');
      idxBadge.className = 'mono muted';
      idxBadge.style.minWidth = '18px';
      idxBadge.textContent = `${slot.index}:`;

      const summary = document.createElement('span');
      summary.className = 'mono';
      summary.style.cssText = 'color:#93c5fd;white-space:nowrap;font-size:11px;';
      summary.textContent = formatCounts(slot.counts);

      if (slot.kind === 'preset') {
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.value = slot.name;
        nameInput.maxLength = 22;
        nameInput.setAttribute('aria-label', `Preset ${slot.index + 1} name`);
        nameInput.style.cssText = 'flex:1;min-width:60px;padding:2px 6px;border:1px solid var(--border);border-radius:4px;background:var(--bg);color:var(--text);font-size:11px;';
        nameInput.addEventListener('click', (ev) => ev.stopPropagation());
        bindTextInputIsolation(nameInput, () => {
          exp.hub.loadouts.savePreset(slot.index, nameInput.value, draftLoadout);
          nameInput.blur();
          renderLoadoutSlots();
          persistState('save-slot');
        });

        const btnSaveSlot = mkBtn('Save');
        btnSaveSlot.style.padding = '2px 7px';
        btnSaveSlot.style.fontSize = '11px';
        btnSaveSlot.onclick = (ev) => {
          ev.stopPropagation();
          exp.hub.loadouts.savePreset(slot.index, nameInput.value, draftLoadout);
          selectedSlotIdx = slot.index;
          renderLoadoutSlots();
          onStatus(`Saved Slot ${slot.index}: "${nameInput.value.trim() || slot.name}" (${formatCounts(draftLoadout)}).`);
          persistState('save-slot');
        };
        row.append(idxBadge, nameInput, summary, btnSaveSlot);
      } else {
        const label = document.createElement('span');
        label.style.cssText = 'flex:1;color:var(--muted);font-size:11px;font-style:italic;';
        label.textContent = slot.name;
        row.append(idxBadge, label, summary);
      }

      row.onclick = () => {
        selectedSlotIdx = slot.index;
        draftLoadout = {
          scout: slot.counts.scout || 0,
          combatant: slot.counts.combatant || 0,
        };
        renderLoadoutSlots();
        onDraftLoadoutChanged();
        onStatus(`Loaded "${slot.name}" (${formatCounts(draftLoadout)}).`);
      };
      slotListEl.appendChild(row);
    }
    syncMenuMode();
  }

  // Update the top switcher bar without destroying existing tab buttons unless the map list changes.
  function refreshTopSwitcher() {
    const debtText = exp.hub.freeDebt > 0 ? ` · Debt: ${exp.hub.freeDebt}C` : '';
    hubTabBtn.textContent = `[0] Hub · Vault: ${exp.hub.vaultCrystal}C${debtText}`;
    hubTabBtn.classList.toggle('hub-tab-active', exp.activeMapId === HUB_MAP_ID);
    btnCloseMap.classList.toggle('hidden', exp.activeMapId < 1);

    const sortedEntries = [...exp.maps.values()].sort((a, b) => a.mapId - b.mapId);
    const sig = sortedEntries.map((m) => m.mapId).join(',');

    if (sig !== lastTabMapIdsSig) {
      lastTabMapIdsSig = sig;
      fieldTabButtons.clear();
      tabStrip.innerHTML = '';
      tabStrip.appendChild(hubTabBtn);
      for (const entry of sortedEntries) {
        const btn = mkBtn('');
        const labelEl = document.createElement('span');
        const alertEl = document.createElement('span');
        alertEl.className = 'hub-alert-dot hidden';
        alertEl.textContent = '!';
        alertEl.title = 'Under attack!';
        btn.append(labelEl, alertEl);
        btn.onclick = () => {
          if (exp.activeMapId === entry.mapId) return;
          const res = switchActiveMap(exp, entry.mapId);
          if (!res.ok) {
            onStatus(`Could not switch to Map ${entry.mapId}: ${res.reason}`);
            return;
          }
          syncViewToActiveMap();
          persistState('switch');
        };
        fieldTabButtons.set(entry.mapId, { btn, labelEl, alertEl });
        tabStrip.appendChild(btn);
      }
    }

    for (const entry of sortedEntries) {
      const ref = fieldTabButtons.get(entry.mapId);
      if (!ref) continue;
      const info = summarizeEntryForTab(exp, entry);
      const isActive = exp.activeMapId === entry.mapId;
      ref.labelEl.textContent = `[M${entry.mapId}] G${entry.depth} · ${capitalize(entry.difficulty)} · ${info.units}u · ${info.bank}C`;
      ref.btn.classList.toggle('hub-tab-active', isActive);
      ref.alertEl.classList.toggle('hidden', isActive || !info.underAttack);
    }
  }

  // Show/hide or update the floating Portal Card for a portal on the active field map.
  function setActivePortalCard(portalId) {
    activePortalCardId = portalId;
    const sim = getActiveSim();
    const entry = exp.maps.get(exp.activeMapId);
    if (!sim || !entry || !portalId) {
      portalCard.classList.add('hidden');
      return;
    }
    const portal = sim.portals.find((p) => p.id === portalId);
    const link = entry.portalLinks?.[portalId];
    if (!portal || !link) {
      portalCard.classList.add('hidden');
      return;
    }

    portalCardTitle.textContent = `Portal ${portal.id} · Gen ${link.depth} · ${capitalize(link.difficulty)} · ${capitalize(link.size)} · Seed ${link.seed}`;
    portalCardBtns.innerHTML = '';

    if (link.targetMapId !== null) {
      portalCard.style.borderColor = '#4ade80';
      portalCardBody.textContent = `Unlocked and linked to Map ${link.targetMapId}. RMB portal with units selected or use buttons below.`;
      const btnSend = mkBtn('Send Selected', 'hud-btn primary');
      btnSend.onclick = () => {
        const units = getSelectedUnits();
        if (units.length === 0) {
          onStatus('Select player mobile unit(s) to send through the portal.');
          return;
        }
        const res = orderUnitsCrossPortal(exp, units, portal.id);
        if (res.ok && res.count > 0) {
          onStatus(`Sending ${res.count} unit(s) through ${portal.id} -> Map ${res.targetMapId}.`);
        }
        updateTelemetry();
      };
      const btnSwitch = mkBtn(`Switch to Map ${link.targetMapId}`, 'hud-btn');
      btnSwitch.onclick = () => {
        switchActiveMap(exp, link.targetMapId);
        syncViewToActiveMap();
        persistState('switch');
      };
      portalCardBtns.append(btnSend, btnSwitch);
    } else if (portal.discovered) {
      portalCard.style.borderColor = '#38bdf8';
      portalCardBody.textContent = 'Discovered locked portal. Open it to allocate the linked child map permanently.';
      const btnOpen = mkBtn('Open Portal', 'hud-btn primary');
      btnOpen.onclick = () => triggerOpenPortal(portal.id);
      portalCardBtns.appendChild(btnOpen);
    } else {
      portalCard.style.borderColor = 'var(--border)';
      portalCardBody.textContent = 'Dormant portal. Move a friendly unit within 3 hex tiles to discover its branch.';
    }

    const btnDismiss = mkBtn('Close');
    btnDismiss.onclick = () => setActivePortalCard(null);
    portalCardBtns.appendChild(btnDismiss);
    portalCard.classList.remove('hidden');
  }

  // Render the Portals Summary inside the telemetry panel only when status signature changes.
  function refreshPortalsSummary(force = false) {
    const sim = getActiveSim();
    const entry = exp.maps.get(exp.activeMapId);
    if (!sim || !entry) return;
    const sig = sim.portals.map((p) => {
      const link = entry.portalLinks?.[p.id];
      return `${p.id}:${p.discovered ? 1 : 0}:${link?.targetMapId ?? 'x'}`;
    }).join('|');
    if (!force && sig === lastPortalSig) return;
    lastPortalSig = sig;
    portalsListEl.innerHTML = '';

    if (sim.portals.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted mono';
      empty.style.fontSize = '11px';
      empty.textContent = 'No perimeter portals.';
      portalsListEl.appendChild(empty);
      return;
    }

    for (const p of sim.portals) {
      const link = entry.portalLinks?.[p.id];
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:4px;font-size:11px;';
      const lbl = document.createElement('span');
      lbl.className = 'mono';
      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:3px;';

      if (link && link.targetMapId !== null) {
        lbl.style.color = '#86efac';
        lbl.textContent = `${p.id} -> M${link.targetMapId}`;
        const btnSend = mkBtn('Send');
        btnSend.style.padding = '1px 6px';
        btnSend.style.fontSize = '10px';
        btnSend.onclick = () => {
          const units = getSelectedUnits();
          if (units.length === 0) {
            onStatus('Select player mobile unit(s) first.');
            return;
          }
          const res = orderUnitsCrossPortal(exp, units, p.id);
          if (res.ok && res.count > 0) {
            onStatus(`Sending ${res.count} unit(s) through ${p.id} -> Map ${res.targetMapId}.`);
          }
        };
        const btnGo = mkBtn('Go');
        btnGo.style.padding = '1px 6px';
        btnGo.style.fontSize = '10px';
        btnGo.onclick = () => {
          switchActiveMap(exp, link.targetMapId);
          syncViewToActiveMap();
          persistState('switch');
        };
        actions.append(btnSend, btnGo);
      } else if (p.discovered && link) {
        lbl.style.color = '#7dd3fc';
        lbl.textContent = `${p.id}: Discovered`;
        const btnOpen = mkBtn('Open', 'hud-btn primary');
        btnOpen.style.padding = '1px 6px';
        btnOpen.style.fontSize = '10px';
        btnOpen.onclick = () => triggerOpenPortal(p.id);
        actions.appendChild(btnOpen);
      } else {
        lbl.style.color = 'var(--muted)';
        lbl.textContent = `${p.id}: Dormant`;
      }

      row.append(lbl, actions);
      portalsListEl.appendChild(row);
    }

    if (activePortalCardId) setActivePortalCard(activePortalCardId);
  }

  // Update field telemetry readout and buttons.
  function updateTelemetry(forcePortals = false) {
    const sim = getActiveSim();
    const entry = exp.maps.get(exp.activeMapId);
    if (!sim || !entry) return;

    const s = getCombatSummary(sim);
    mapMetaRow.v.textContent = `M${entry.mapId} · G${entry.depth} · ${capitalize(entry.difficulty)} · #${entry.seed}`;
    bankRow.v.textContent = `${s.bank.crystal}C`;
    unitsRow.v.textContent = `${s.scoutCount}/${s.combatantCount}`;
    elevRow.v.textContent = elevCounts.map((c, idx) => `${idx}:${c}`).join(' ');

    if (hoverQR) {
      const tile = sim.tileMap.get(hexKey(hoverQR[0], hoverQR[1]));
      hoverRow.v.textContent = tile
        ? `(${hoverQR[0]},${hoverQR[1]}) Elev ${tile.elevation ?? 1}`
        : `(${hoverQR[0]},${hoverQR[1]}) --`;
    } else {
      hoverRow.v.textContent = '--';
    }

    const selCombatants = getSelectedCombatants();
    if (selCombatants.length > 0) {
      const leadId = selCombatants[0];
      const [cq, cr] = worldToHex(sim.world.x[leadId], sim.world.z[leadId], HEX_RADIUS);
      const elev = getTileElevation(sim.tileMap, cq, cr);
      const bonus = maxDownhillBonusTiles(elev);
      const prefix = selCombatants.length === 1 ? 'Combatant' : `Combatant #1 (${selCombatants.length} sel)`;
      selElevInfo.textContent = `${prefix}: Elev ${elev}, up to +${bonus} tile${bonus === 1 ? '' : 's'} downhill`;
      selElevInfo.classList.remove('hidden');
    } else {
      selElevInfo.classList.add('hidden');
    }

    baseTrainRow.classList.toggle('hidden', getSelectedPlayerBases().length === 0);
    let retreatTarget = entry.parentMapId;
    for (const link of Object.values(entry.portalLinks || {})) {
      if (link.targetMapId !== null && link.targetMapId < exp.activeMapId && link.targetMapId < retreatTarget) {
        retreatTarget = link.targetMapId;
      }
    }
    btnRetreat.textContent = retreatTarget === HUB_MAP_ID ? '[R] Retreat (Hub)' : `[R] Retreat (M${retreatTarget})`;
    refreshPortalsSummary(forcePortals);
  }

  // Synchronize viewport terrain, camera focus, selection, control groups, and mode panels to exp.activeMapId.
  function syncViewToActiveMap() {
    selectedIds = [];
    orderRings = [];
    toolMode = 'select';
    activePortalCardId = null;
    lastPortalSig = '';
    portalCard.classList.add('hidden');
    viewport.controlGroups.clear();
    viewport.doubleTap.reset();
    viewport.renderControlGroupBar(groupRow);

    if (exp.activeMapId === HUB_MAP_ID) {
      viewport.setTerrain(hubTileMap, 1.0);
      viewport.camera.target[0] = 0;
      viewport.camera.target[1] = elevationToY(1);
      viewport.camera.target[2] = 0;
      viewport.camera.dist = 16;
      viewport.camera.maxDist = 36;
      viewport.camera.boundsRadius = 16;
      hubStaging = buildHubStagingWorld(hubTileMap, draftLoadout);

      hubDrawer.classList.remove('hidden');
      resStack.classList.add('hidden');
      modeDock.classList.add('hidden');
      hudHint.textContent = 'Hub Staging | Adjust loadout & deploy to Map 1 | Click open map tabs above to switch';
      renderLoadoutSlots();
      onDraftLoadoutChanged();
      onStatus(`Hub · Vault: ${exp.hub.vaultCrystal}C${exp.hub.freeDebt > 0 ? ` · Debt: ${exp.hub.freeDebt}C` : ''}`);
    } else {
      const sim = exp.activeSim;
      const entry = exp.maps.get(exp.activeMapId);
      viewport.setTerrain(sim.tileMap, 1.0);
      elevCounts = computeElevationCounts(sim.tileMap);
      cliffOverlayLines = buildCliffOverlayLines(sim.tileMap);

      const pad = entry.startCell || [0, 0];
      const [sx, sz] = hexToWorld(pad[0], pad[1], HEX_RADIUS);
      const sy = elevationToY(getTileElevation(sim.tileMap, pad[0], pad[1]));
      viewport.camera.target[0] = sx;
      viewport.camera.target[1] = sy;
      viewport.camera.target[2] = sz;
      viewport.camera.dist = 24;
      viewport.camera.maxDist = 48;
      viewport.camera.boundsRadius = SIZE_BOUNDS[entry.size] || 34;

      hubDrawer.classList.add('hidden');
      resStack.classList.remove('hidden');
      hudHint.textContent = 'LMB/Drag: Select | RMB: Order / Portal | X: Extract | R: Retreat | F: Attack-Move | M/H/C: Gather/Haul/Clear | B: Build Base | U: Undraft | Ctrl+1-9: Groups';
      syncModeDock();
      updateTelemetry(true);
      onStatus(`Map ${entry.mapId} · Gen ${entry.depth} · ${capitalize(entry.difficulty)} · Seed ${entry.seed}`);
    }

    refreshTopSwitcher();
    syncMenuMode();
  }

  // ---- Modal Helpers ----
  function closeModal() {
    modalOpen = false;
    modalMode = null;
    modalTargetMapId = null;
    modalOverlay.classList.add('hidden');
    syncMenuMode();
  }

  function openAbandonModal(targetMapId) {
    const preview = previewCloseMap(exp, targetMapId);
    modalMode = 'close';
    modalTargetMapId = targetMapId;
    modalTitle.textContent = `Abandon & Close Map ${targetMapId}?`;
    modalDesc.textContent = 'Closing this map also closes all linked descendant branch maps. Any unextracted units and local bank crystal will be lost.';
    modalList.innerHTML = '';
    for (const item of preview.affectedMaps) {
      const e = exp.maps.get(item.mapId);
      const line = document.createElement('div');
      line.textContent = `Map #${item.mapId} · Gen ${e?.depth ?? '?'} · ${item.unitsCount} unit(s) · ${item.bank}C local bank`;
      modalList.appendChild(line);
    }
    modalTotals.textContent = `Total Lost: ${preview.totalLostUnits} unit(s) · ${preview.totalLostBank}C crystal`;
    btnModalConfirm.textContent = 'Confirm Abandon & Close';
    modalOpen = true;
    modalOverlay.classList.remove('hidden');
    syncMenuMode();
  }

  function openNewRunWarningModal() {
    const preview = previewCloseMap(exp, 1);
    modalMode = 'new-run';
    modalTargetMapId = 1;
    modalTitle.textContent = 'Replace Active Expedition?';
    modalDesc.textContent = 'Deploying a new run from Map 1 will abandon the currently open run and any unextracted units or local bank crystal.';
    modalList.innerHTML = '';
    for (const item of preview.affectedMaps) {
      const e = exp.maps.get(item.mapId);
      const line = document.createElement('div');
      line.textContent = `Map #${item.mapId} · Gen ${e?.depth ?? '?'} · ${item.unitsCount} unit(s) · ${item.bank}C local bank`;
      modalList.appendChild(line);
    }
    modalTotals.textContent = `Total Lost: ${preview.totalLostUnits} unit(s) · ${preview.totalLostBank}C crystal`;
    btnModalConfirm.textContent = 'Abandon & Deploy New Run';
    modalOpen = true;
    modalOverlay.classList.remove('hidden');
    syncMenuMode();
  }

  function executeDeployFromHub() {
    const parsed = Number.parseInt(seedInput.value.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) launchSeed = parsed;
    seedInput.value = String(launchSeed);
    const res = deployFromHub(exp, {
      loadoutCounts: { ...draftLoadout },
      seed: launchSeed,
      size: launchSize,
      difficulty: launchDifficulty,
    });
    if (!res.ok) {
      onStatus(`Deploy failed: ${res.reason}.`);
      refreshHubLoadoutEval();
      return;
    }
    syncViewToActiveMap();
    if (res.usedFreeFloor) {
      onStatus('Deployed Map 1 with Soft-Lock Floor: 1 Free Scout (+50C debt).');
    } else {
      onStatus(`Deployed Map 1 (${formatCounts(res.grantedCounts)}) · Seed ${launchSeed}.`);
    }
    persistState('deploy');
  }

  // ---- Wire Controls ----
  hubTabBtn.onclick = () => {
    if (exp.activeMapId === HUB_MAP_ID) return;
    switchActiveMap(exp, HUB_MAP_ID);
    syncViewToActiveMap();
    persistState('switch');
  };

  btnCloseMap.onclick = () => {
    if (exp.activeMapId < 1) return;
    const preview = previewCloseMap(exp, exp.activeMapId);
    if (preview.requiresWarning) {
      openAbandonModal(exp.activeMapId);
      return;
    }
    const res = closeFieldMap(exp, exp.activeMapId, { force: true });
    if (res.ok) {
      syncViewToActiveMap();
      onStatus(`Closed map(s): ${res.closedMapIds.map((id) => `M${id}`).join(', ')}.`);
      persistState('close');
    }
  };

  btnSaveNow.onclick = () => persistState('manual');

  btnResetSave.onclick = async () => {
    closeModal();
    try {
      await db.delete(SAVE_KEY);
    } catch {
      // Ignore storage deletion failure during reset.
    }
    exp = createExpedition({ vaultCrystal: 250, startingSeed: 2027, txLog: txLog || null });
    const defSlot = exp.hub.loadouts.listSlots()[0]?.counts || { scout: 2, combatant: 1 };
    draftLoadout = { scout: defSlot.scout || 0, combatant: defSlot.combatant || 0 };
    selectedSlotIdx = 0;
    launchSeed = 2027;
    launchSize = 'medium';
    launchDifficulty = 'peaceful';
    seedInput.value = String(launchSeed);
    launchSizeSelect.value = launchSize;
    launchDiffSelect.value = launchDifficulty;
    lastVaultCrystal = exp.hub.vaultCrystal;
    lastFreeDebt = exp.hub.freeDebt;
    lastTabMapIdsSig = '';
    syncViewToActiveMap();
    onStatus('Reset save: fresh Hub (Vault 250C).');
  };

  bindTextInputIsolation(seedInput, () => {
    const parsed = Number.parseInt(seedInput.value.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) launchSeed = parsed;
    seedInput.value = String(launchSeed);
    seedInput.blur();
  });
  btnSeedReroll.onclick = () => {
    launchSeed = Math.floor(Math.random() * 999999) + 1;
    seedInput.value = String(launchSeed);
  };
  launchSizeSelect.onchange = () => { launchSize = launchSizeSelect.value; };
  launchDiffSelect.onchange = () => { launchDifficulty = launchDiffSelect.value; };

  btnResumeMap1.onclick = () => {
    if (!exp.maps.has(1)) return;
    switchActiveMap(exp, 1);
    syncViewToActiveMap();
    persistState('switch');
  };
  btnDeploy.onclick = () => {
    if (exp.maps.has(1)) {
      const preview = previewCloseMap(exp, 1);
      if (preview.requiresWarning) {
        openNewRunWarningModal();
        return;
      }
    }
    executeDeployFromHub();
  };

  btnExtract.onclick = triggerExtract;
  btnRetreat.onclick = triggerRetreat;
  btnCliffToggle.onclick = () => {
    showCliffOverlay = !showCliffOverlay;
    btnCliffToggle.textContent = `Cliffs: ${showCliffOverlay ? 'ON' : 'OFF'}`;
    btnCliffToggle.classList.toggle('warn', showCliffOverlay);
    onStatus(`Cliff & slope overlay: ${showCliffOverlay ? 'ON' : 'OFF'}.`);
  };
  btnTrainScout.onclick = () => triggerTrain(ProtoKind.SCOUT, 'Scout');
  btnTrainCombat.onclick = () => triggerTrain(ProtoKind.COMBATANT, 'Combatant');

  btnModalCancel.onclick = closeModal;
  btnModalConfirm.onclick = () => {
    const mode = modalMode;
    const targetId = modalTargetMapId;
    closeModal();
    if (mode === 'close' && targetId !== null) {
      const res = closeFieldMap(exp, targetId, { force: true });
      if (res.ok) {
        syncViewToActiveMap();
        onStatus(`Abandoned and closed: ${res.closedMapIds.map((id) => `M${id}`).join(', ')}.`);
        persistState('close');
      }
    } else if (mode === 'new-run') {
      executeDeployFromHub();
    }
  };

  viewport.root.append(topBar, hubDrawer, resStack, portalCard, modeDock, hudHint, modalOverlay);

  // Start periodic compact auto-save timer.
  const autoSaveTimer = setInterval(() => {
    persistState('auto');
  }, AUTO_SAVE_INTERVAL_MS);

  syncViewToActiveMap();
  if (restoredFromSave) {
    onStatus(`Restored expedition from IndexedDB (${exp.maps.size} open map${exp.maps.size === 1 ? '' : 's'}).`);
  }

  const dispose = () => {
    disposed = true;
    clearInterval(autoSaveTimer);
    if (viewport.router.isModeActive('menu')) viewport.router.popMode('menu');
    styleEl.remove();
    viewport.destroy();
  };

  return {
    dispose,
    destroy: dispose,
  };
}
