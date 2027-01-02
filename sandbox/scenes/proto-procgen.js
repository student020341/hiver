// Thin M5a browser sandbox composing core/viewport.js with headless game/combat-sim.js
// and seeded Grassy Plains procgen presets (0-4 elevation, d1 slopes, d2+ cliffs, height LOS, portals).

import { INSTANCE_FLOATS, isEntityAlive, packAllInstances } from '../../core/ecs.js';
import {
  HEX_RADIUS,
  HEX_DIRS,
  elevationToY,
  hexKey,
  hexToWorld,
  worldToHex,
} from '../../core/hex.js';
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
  getProtoRadius,
} from '../../game/data/proto.js';
import { buildProtoProceduralMap } from '../../game/data/procgen-presets.js';
import {
  BUILD_BASE_COST,
  tilesToWorld,
  createCombatSim,
  tickCombatSim,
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

// Map each pointy-top hex edge i (connecting corners[i] to corners[(i+1)%6]) to its exact HEX_DIRS index.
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

// Precomputed unit world-space outward normal for each HEX_DIRS neighbor step.
const HEX_DIR_UNIT_XZ = HEX_DIRS.map(([dq, dr]) => {
  const [wx, wz] = hexToWorld(dq, dr, 1.0);
  const len = Math.hypot(wx, wz) || 1;
  return [wx / len, wz / len];
});

// Fetch a JSON model asset relative to the sandbox directory without caching.
async function fetchModelJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url}`);
  return res.json();
}

// Append a single colored 3D line segment to a 7-float-per-vertex buffer array.
function appendSegment(out, x0, y0, z0, x1, y1, z1, color) {
  out.push(
    x0, y0, z0, color[0], color[1], color[2], color[3],
    x1, y1, z1, color[0], color[1], color[2], color[3],
  );
}

// Append a dashed horizontal circle (used for drafted rings and ranged firing previews).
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

// Append a pointy-top hex outline centered at (q, r) lifted to exact tile elevation + yOffset.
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

// Return integer elevation (0..4) for a tileMap lookup at axial (q, r), defaulting to 1.
function getTileElevation(tileMap, q, r) {
  const tile = tileMap.get(hexKey(q, r));
  return tile ? (tile.elevation ?? 1) : 1;
}

// Count how many tiles exist at each integer elevation level 0..4.
function computeElevationCounts(tileMap) {
  const counts = [0, 0, 0, 0, 0];
  for (const tile of tileMap.values()) {
    const e = Math.max(0, Math.min(4, tile.elevation ?? 1));
    counts[e]++;
  }
  return counts;
}

// Build a cached Float32Array of cliff edges (|dElev| >= 2 or water drop) and walkable slope ticks (|dElev| === 1).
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
      // Emit each shared edge once from the higher tile downward.
      if (diff <= 0) continue;

      const a = corners[i];
      const b = corners[(i + 1) % 6];
      const nTopY = elevationToY(nElev);

      if (diff >= 2 || nElev <= 0) {
        // Sheer cliff or drop into water: amber upper rim plus vertical drop posts at corners.
        appendSegment(lines, a[0], topY + 0.06, a[1], b[0], topY + 0.06, b[1], cliffCol);
        appendSegment(lines, a[0], nTopY + 0.05, a[1], b[0], nTopY + 0.05, b[1], cliffDropCol);
        appendSegment(lines, a[0], topY + 0.06, a[1], a[0], nTopY + 0.05, a[1], cliffDropCol);
      } else {
        // Walkable d1 land slope: cyan-mint ticks crossing the shared edge midpoint.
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

// Check if an entity can be targeted by RMB attacks (deer or enemy team 2).
function isHostileOrPrey(world, id) {
  return world.kind[id] === ProtoKind.DEER || world.team[id] === 2;
}

// Check if an entity is selectable by the player.
function isPlayerSelectable(world, id) {
  if (world.team[id] !== 1) return false;
  const k = world.kind[id];
  return k === ProtoKind.SCOUT || k === ProtoKind.COMBATANT || k === ProtoKind.BASE;
}

// Return the potential downhill bonus tiles (0..2) for a shooter standing on elev.
function maxDownhillBonusTiles(elev) {
  return Math.min(2, Math.max(0, elev - 1));
}

// Mount the live proto/procgen WebGPU sandbox scene inside container.
export async function mountProtoProcgenScene({ container, map: _initialMap, txLog, onStatus = () => {} }) {
  const scoutArch = PROTO_ARCHETYPES[ProtoKind.SCOUT];
  const combatArch = PROTO_ARCHETYPES[ProtoKind.COMBATANT];
  const baseArch = PROTO_ARCHETYPES[ProtoKind.BASE];
  const crystalArch = PROTO_ARCHETYPES[ProtoKind.CRYSTAL];
  const looseArch = PROTO_ARCHETYPES[ProtoKind.LOOSE];
  const deerArch = PROTO_ARCHETYPES[ProtoKind.DEER];
  const corpseArch = PROTO_ARCHETYPES[ProtoKind.CORPSE];
  const cacheArch = PROTO_ARCHETYPES[ProtoKind.SUPPLY_CACHE];

  // Load all required Polyp models up front before mounting the viewport.
  const [scoutModel, combatModel, baseModel, mineralModel, looseModel, deerModel] = await Promise.all([
    fetchModelJson('../assets/proto/scout.json'),
    fetchModelJson('../assets/proto/combatant.json'),
    fetchModelJson('../assets/proto/base.json'),
    fetchModelJson('../assets/world/mineral.json'),
    fetchModelJson('../assets/world/loose.json'),
    fetchModelJson('../assets/world/deer.json'),
  ]);

  let seed = 2027;
  let size = 'medium';
  let difficulty = 'skirmish';
  let showCliffOverlay = false;
  let flowBudget = 600;

  let procMap = null;
  let procMeta = null;
  let sim = null;
  let elevCounts = [0, 0, 0, 0, 0];
  let cliffOverlayLines = null;

  let selectedIds = [];
  // 'select' | 'attack_move' | 'mark_gather' | 'mark_haul' | 'unmark' | 'build_base'
  let toolMode = 'select';
  let hoverQR = null;
  let orderRings = [];
  let telemetryAccum = 0;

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

  // Grow a kind's packed instance buffer when live count exceeds current capacity.
  function ensureKindBuffer(kind, needed) {
    const cur = buffersByKind.get(kind);
    const curCap = cur ? Math.floor(cur.length / INSTANCE_FLOATS) : 0;
    if (needed <= curCap) return;
    let nextCap = Math.max(16, curCap || 16);
    while (nextCap < needed) nextCap *= 2;
    buffersByKind.set(kind, new Float32Array(nextCap * INSTANCE_FLOATS));
  }

  // Generate the initial map before creating the viewport so terrain & camera start synced.
  function buildFreshSim() {
    const generated = buildProtoProceduralMap({ seed, size, difficulty });
    procMap = generated.map;
    procMeta = generated.meta;
    sim = createCombatSim(procMap, { txLog, flowBudget });
    sim.steer.flowCache.setBuildBudget(flowBudget);
    elevCounts = computeElevationCounts(sim.tileMap);
    cliffOverlayLines = buildCliffOverlayLines(sim.tileMap);
  }

  buildFreshSim();

  const [startX, startZ] = hexToWorld(procMeta.startCell[0], procMeta.startCell[1], HEX_RADIUS);
  const startY = elevationToY(getTileElevation(sim.tileMap, procMeta.startCell[0], procMeta.startCell[1]));

  // ---- Helper constructors matching sandbox/style.css classes ----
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

  // ---- Top-left Procgen Toolbar ----
  const toolbar = document.createElement('div');
  toolbar.className = 'hud-panel';
  toolbar.style.cssText = [
    'position:absolute',
    'top:12px',
    'left:14px',
    'z-index:16',
    'display:flex',
    'flex-wrap:wrap',
    'align-items:center',
    'gap:6px',
    'max-width:calc(100vw - 320px)',
    'padding:8px 10px',
    'border:1px solid var(--border)',
    'border-radius:8px',
    'background:rgba(21,26,34,0.88)',
    'backdrop-filter:blur(6px)',
    'font-size:12px',
  ].join(';');

  const seedLabel = document.createElement('span');
  seedLabel.className = 'res-label';
  seedLabel.textContent = 'Seed';

  const seedInput = document.createElement('input');
  seedInput.type = 'text';
  seedInput.inputMode = 'numeric';
  seedInput.value = String(seed);
  seedInput.setAttribute('aria-label', 'Procedural map seed');
  seedInput.style.cssText = [
    'width:78px',
    'padding:4px 7px',
    'border:1px solid var(--border)',
    'border-radius:6px',
    'background:var(--bg)',
    'color:var(--text)',
    'font-family:ui-monospace,SFMono-Regular,Menlo,monospace',
    'font-size:12px',
  ].join(';');

  const btnReroll = mkBtn('Reroll');

  const sizeSelect = document.createElement('select');
  sizeSelect.className = 'hud-select';
  sizeSelect.setAttribute('aria-label', 'Map size');
  for (const [val, label] of [
    ['small', 'Small (18×12)'],
    ['medium', 'Medium (26×16)'],
    ['large', 'Large (34×20)'],
  ]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    if (val === size) opt.selected = true;
    sizeSelect.appendChild(opt);
  }

  const diffSelect = document.createElement('select');
  diffSelect.className = 'hud-select';
  diffSelect.setAttribute('aria-label', 'Difficulty');
  for (const [val, label] of [
    ['peaceful', 'Peaceful'],
    ['skirmish', 'Skirmish'],
    ['hard', 'Hard'],
  ]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    if (val === difficulty) opt.selected = true;
    diffSelect.appendChild(opt);
  }

  const btnRegen = mkBtn('Regenerate', 'hud-btn primary');
  const btnCliffToggle = mkBtn('Cliffs/Slopes: OFF');

  const flowLabel = document.createElement('span');
  flowLabel.className = 'res-label';
  flowLabel.textContent = 'Flow';

  const flowSelect = document.createElement('select');
  flowSelect.className = 'hud-select';
  flowSelect.setAttribute('aria-label', 'Flow field build budget');
  for (const [val, label] of [
    ['600', '600'],
    ['250', '250'],
    ['60', '60'],
    ['0', 'Sync (0)'],
  ]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    if (Number(val) === flowBudget) opt.selected = true;
    flowSelect.appendChild(opt);
  }

  toolbar.append(
    seedLabel,
    seedInput,
    btnReroll,
    sizeSelect,
    diffSelect,
    btnRegen,
    btnCliffToggle,
    flowLabel,
    flowSelect,
  );

  // ---- Top-right Live Telemetry Readout ----
  const resStack = document.createElement('div');
  resStack.className = 'res-stack hud-panel';
  resStack.style.minWidth = '264px';
  resStack.style.gap = '4px';

  const bankRow = mkRow('Bank');
  bankRow.v.style.color = '#67e8f9';
  const unitsRow = mkRow('Units (S/C)');
  const portalRow = mkRow('Portals');
  portalRow.v.style.color = '#38bdf8';
  const hoverRow = mkRow('Hover');
  hoverRow.v.className = 'res-val mono';

  const elevRow = mkRow('Elev 0-4');
  elevRow.v.className = 'res-val mono';
  elevRow.v.style.fontSize = '11px';
  elevRow.v.style.color = 'var(--muted)';

  const selElevInfo = document.createElement('div');
  selElevInfo.className = 'mono hidden';
  selElevInfo.style.cssText = 'border-top:1px solid rgba(148,163,184,0.18);padding-top:4px;margin-top:2px;font-size:11px;color:#fde68a;';

  const baseTrainRow = document.createElement('div');
  baseTrainRow.className = 'hud-actions hidden';
  baseTrainRow.style.cssText = 'border-top:1px solid rgba(148,163,184,0.18);padding-top:5px;margin-top:2px;flex-wrap:wrap;gap:6px;';
  const btnTrainScout = mkBtn(`Train Scout (${scoutArch.buildCost}C)`, 'hud-btn primary');
  const btnTrainCombat = mkBtn(`Train Combatant (${combatArch.buildCost}C)`, 'hud-btn primary');
  baseTrainRow.append(btnTrainScout, btnTrainCombat);

  resStack.append(
    bankRow.row,
    unitsRow.row,
    portalRow.row,
    hoverRow.row,
    elevRow.row,
    selElevInfo,
    baseTrainRow,
  );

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
  hudHint.textContent = 'LMB/Drag: Select | RMB: Context Order | F: Attack-Move | M/H/C: Gather/Haul/Clear | B: Build Base | U: Undraft | Ctrl+1-9: Groups';

  // ---- Selection Helpers ----
  function getSelectedUnits() {
    return selectedIds.filter((id) => {
      if (!isEntityAlive(sim.world, id) || sim.world.team[id] !== 1) return false;
      return sim.world.kind[id] === ProtoKind.SCOUT || sim.world.kind[id] === ProtoKind.COMBATANT;
    });
  }

  function getSelectedPlayerBases() {
    return selectedIds.filter((id) => (
      isEntityAlive(sim.world, id)
      && sim.world.team[id] === 1
      && sim.world.kind[id] === ProtoKind.BASE
    ));
  }

  function getSelectedCombatants() {
    return selectedIds.filter((id) => (
      isEntityAlive(sim.world, id)
      && sim.world.team[id] === 1
      && sim.world.kind[id] === ProtoKind.COMBATANT
    ));
  }

  // Sync mode label and control-group dock visibility.
  function syncModeDock() {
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

  // Update top-right telemetry readout, selected Combatant elevation bonus, and Base train buttons.
  function updateTelemetry() {
    const s = getCombatSummary(sim);
    const portalTotal = sim.portals.length;
    const portalDisc = sim.portals.reduce((acc, p) => acc + (p.discovered ? 1 : 0), 0);

    bankRow.v.textContent = `${s.bank.crystal}C`;
    unitsRow.v.textContent = `${s.scoutCount}/${s.combatantCount}`;
    portalRow.v.textContent = `${portalDisc}/${portalTotal} discovered`;
    elevRow.v.textContent = elevCounts.map((c, idx) => `${idx}:${c}`).join(' ');

    if (hoverQR) {
      const tile = sim.tileMap.get(hexKey(hoverQR[0], hoverQR[1]));
      if (tile) {
        const e = tile.elevation ?? 1;
        hoverRow.v.textContent = `(${hoverQR[0]},${hoverQR[1]}) Elev ${e}`;
      } else {
        hoverRow.v.textContent = `(${hoverQR[0]},${hoverQR[1]}) --`;
      }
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

    const selBases = getSelectedPlayerBases();
    baseTrainRow.classList.toggle('hidden', selBases.length === 0);
  }

  // Format concise status summary describing the generated procedural map.
  function announceMapStatus() {
    const portalTotal = sim.portals.length;
    const elevStr = elevCounts.map((c, idx) => `E${idx}=${c}`).join(' ');
    onStatus(
      `Seed ${seed} · ${size} · ${difficulty} · ${elevStr} · ${portalTotal} portal${portalTotal === 1 ? '' : 's'}`,
    );
  }

  // Apply custom mark/unmark box drag matching screen-projected entities.
  function applyCustomBoxMark(box, viewProj, width, height) {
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

  // Undraft selected drafted units, or all player drafted units if none selected.
  function triggerUndraft() {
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

  // Train a Scout or Combatant from the first selected player Base.
  function triggerTrain(kind, label) {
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

  // Issue an attack-move order using the current player unit selection.
  function issueAttackMoveAt(hitWorld, queue) {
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

  // Combine dynamic overlay line floats with the cached cliff/slope Float32Array when toggled on.
  function buildMergedLineFloats(lines) {
    const useCliffs = showCliffOverlay && cliffOverlayLines && cliffOverlayLines.length > 0;
    if (!useCliffs) return lines.length > 0 ? new Float32Array(lines) : null;
    if (lines.length === 0) return cliffOverlayLines;
    const merged = new Float32Array(cliffOverlayLines.length + lines.length);
    merged.set(cliffOverlayLines, 0);
    merged.set(lines, cliffOverlayLines.length);
    return merged;
  }

  const viewport = await mountWorldViewport({
    container,
    tileMap: sim.tileMap,
    hexFill: 1.0,
    cameraOpts: {
      target: [startX, startY, startZ],
      yaw: 0.0,
      pitch: 1.02,
      dist: 24,
      maxDist: 48,
      boundsRadius: SIZE_BOUNDS[size] || 34,
    },
    onStatus,
    hooks: {
      getWorld: () => sim.world,
      getSelection: () => selectedIds,
      setSelection: (ids) => {
        selectedIds = ids.filter((id) => isEntityAlive(sim.world, id));
        updateTelemetry();
      },
      getPickRadius: (id) => getProtoRadius(sim.world, id),
      selectFilter: (id) => isPlayerSelectable(sim.world, id),
      isCustomBoxDrag: () => (
        toolMode === 'mark_gather'
        || toolMode === 'mark_haul'
        || toolMode === 'unmark'
      ),
      onCustomBoxEnd: applyCustomBoxMark,
      onControlGroupsChanged: () => {
        viewport.renderControlGroupBar(groupRow);
        syncModeDock();
      },
      onPointerMove: (hitWorld) => {
        hoverQR = hitWorld ? worldToHex(hitWorld[0], hitWorld[2], HEX_RADIUS) : null;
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
        if (code === 'KeyF') { setToolMode(toolMode === 'attack_move' ? 'select' : 'attack_move'); return true; }
        if (code === 'KeyM') { setToolMode(toolMode === 'mark_gather' ? 'select' : 'mark_gather'); return true; }
        if (code === 'KeyH') { setToolMode(toolMode === 'mark_haul' ? 'select' : 'mark_haul'); return true; }
        if (code === 'KeyC') { setToolMode(toolMode === 'unmark' ? 'select' : 'unmark'); return true; }
        if (code === 'KeyB') { setToolMode(toolMode === 'build_base' ? 'select' : 'build_base'); return true; }
        if (code === 'KeyU') { triggerUndraft(); return true; }
        return false;
      },
      onLeftClick: (hitWorld, pickedId, { e }) => {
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
        if (toolMode === 'attack_move') {
          issueAttackMoveAt(hitWorld, Boolean(e.shiftKey));
          return true;
        }
        if (toolMode !== 'select') {
          setToolMode('select');
          return true;
        }

        const { world } = sim;
        const units = getSelectedUnits();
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

        const moved = orderMoveDrafted(sim, units, hitWorld[0], hitWorld[2], { queue: Boolean(e.shiftKey) });
        if (moved > 0) {
          onStatus(`Moving ${moved} unit(s)${e.shiftKey ? ' (queued)' : ''}.`);
        }
        updateTelemetry();
        return true;
      },
      onFrame: (dt, elapsed) => {
        const { world } = sim;
        tickCombatSim(sim, dt);

        countAllAliveByKind(world, kindCountsScratch);
        for (const k of ALL_KINDS) ensureKindBuffer(k, kindCountsScratch[k]);
        const counts = packAllInstances(world, buffersByKind, sim.tints);

        const lines = [];

        // 1. Evac zone outlines (soft gold) at exact tile elevation.
        if (Array.isArray(procMap?.zones)) {
          for (const z of procMap.zones) {
            if (z.kind !== 'extract' || !Array.isArray(z.cells)) continue;
            for (const [zq, zr] of z.cells) {
              appendHexOutlineAtTile(lines, sim.tileMap, zq, zr, 0.04, 0.92, [0.98, 0.80, 0.28, 0.85]);
            }
          }
        }

        // 2. Perimeter portal zones: muted slate when dormant, glowing cyan + pulse + beacon beam when discovered.
        for (let i = 0; i < sim.portals.length; i++) {
          const p = sim.portals[i];
          const [px, pz] = hexToWorld(p.q, p.r, HEX_RADIUS);
          const py = elevationToY(getTileElevation(sim.tileMap, p.q, p.r));
          if (!p.discovered) {
            appendHexOutlineAtTile(lines, sim.tileMap, p.q, p.r, 0.05, 0.92, [0.48, 0.56, 0.68, 0.62]);
          } else {
            const pulse = 0.5 + 0.5 * Math.sin(elapsed * 3.8 + i * 1.1);
            appendHexOutlineAtTile(lines, sim.tileMap, p.q, p.r, 0.05, 0.94, [0.18, 0.95, 1.0, 0.98]);
            appendCircleLines(lines, px, py + 0.06, pz, 0.42 + pulse * 0.22, [0.35, 0.98, 1.0, 0.55 + pulse * 0.40], 20);
            appendSegment(lines, px, py + 0.04, pz, px, py + 2.2, pz, [0.22, 0.96, 1.0, 0.92]);
          }
        }

        // 3. Economy mark rings lifted to exact entity Y.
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

        // 4. Health rings (damaged or selected) and dashed drafted rings at exact entity Y.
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

        // 5. Selection rings at world.y + 0.05.
        const selSegs = selectedIds.length > 150 ? 10 : 18;
        for (let i = 0; i < selectedIds.length; i++) {
          const id = selectedIds[i];
          if (!isEntityAlive(world, id)) continue;
          const r = (PROTO_ARCHETYPES[world.kind[id]]?.radius ?? 0.4) + 0.08;
          appendCircleLines(lines, world.x[id], world.y[id] + 0.05, world.z[id], r, [0.29, 0.87, 0.5, 0.92], selSegs);
        }

        // 6. Firing range preview circle around a single selected Combatant (plus high-ground bonus ring).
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
            const bonusTiles = maxDownhillBonusTiles(elev);
            const bonusRange = baseRange + tilesToWorld(bonusTiles);
            appendDashedCircleLines(lines, cx, cy, cz, bonusRange, [0.98, 0.86, 0.34, 0.78], 48);
          }
        }

        // 7. Hover hex outline lifted to exact hovered plateau elevation + Build Base preview.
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

        // 8. Ranged attack tracers using exact elevated world Y (+0.45 total above unit feet).
        for (let i = 0; i < sim.tracers.length; i++) {
          const tr = sim.tracers[i];
          const col = tr.team === 2 ? [1.0, 0.30, 0.28, 0.95] : [0.35, 0.95, 1.0, 0.95];
          appendSegment(lines, tr.x0, tr.y0 + 0.1, tr.z0, tr.x1, tr.y1 + 0.1, tr.z1, col);
        }

        // 9. Brief crimson target cues from Attack-Move orders.
        for (let i = orderRings.length - 1; i >= 0; i--) {
          const ring = orderRings[i];
          ring.ttl -= dt;
          if (ring.ttl <= 0) {
            orderRings.splice(i, 1);
            continue;
          }
          const t = 1 - ring.ttl / ring.maxTtl;
          const r = 0.35 + t * 0.95;
          appendCircleLines(lines, ring.x, ring.y + 0.08, ring.z, r, [1.0, 0.28, 0.26, (1 - t) * 0.95], 20);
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

  // Register menu mode so seed editing blocks world hotkeys and camera pan cleanly.
  viewport.router.registerMode('menu', {
    blockFallthrough: true,
  });

  // Register all 8 normalized meshes matching proto-combat-decay.js (including corpse flop & supply cache).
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

  // Rebuild the procedural map, reset selection/groups, swap terrain mesh, and center the camera.
  function regenerateMap() {
    const parsed = Number.parseInt(seedInput.value.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) seed = parsed;
    seedInput.value = String(seed);

    buildFreshSim();
    viewport.setTerrain(sim.tileMap, 1.0);

    const [sx, sz] = hexToWorld(procMeta.startCell[0], procMeta.startCell[1], HEX_RADIUS);
    const sy = elevationToY(getTileElevation(sim.tileMap, procMeta.startCell[0], procMeta.startCell[1]));
    viewport.camera.target[0] = sx;
    viewport.camera.target[1] = sy;
    viewport.camera.target[2] = sz;
    viewport.camera.boundsRadius = SIZE_BOUNDS[size] || 34;
    viewport.camera.maxDist = 48;

    selectedIds = [];
    orderRings = [];
    toolMode = 'select';
    viewport.controlGroups.clear();
    viewport.doubleTap.reset();
    viewport.renderControlGroupBar(groupRow);
    syncModeDock();
    updateTelemetry();
    announceMapStatus();
  }

  // ---- Wire Top Toolbar Controls ----
  seedInput.addEventListener('focus', () => {
    if (!viewport.router.isModeActive('menu')) viewport.router.pushMode('menu');
  });
  seedInput.addEventListener('blur', () => {
    if (viewport.router.isModeActive('menu')) viewport.router.popMode('menu');
  });
  seedInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      regenerateMap();
      seedInput.blur();
    }
  });
  seedInput.addEventListener('keyup', (e) => {
    e.stopPropagation();
  });

  btnReroll.onclick = () => {
    seed = Math.floor(Math.random() * 999999) + 1;
    seedInput.value = String(seed);
    regenerateMap();
  };
  btnRegen.onclick = () => {
    regenerateMap();
  };
  sizeSelect.onchange = () => {
    size = sizeSelect.value;
    regenerateMap();
  };
  diffSelect.onchange = () => {
    difficulty = diffSelect.value;
    regenerateMap();
  };
  btnCliffToggle.onclick = () => {
    showCliffOverlay = !showCliffOverlay;
    btnCliffToggle.textContent = `Cliffs/Slopes: ${showCliffOverlay ? 'ON' : 'OFF'}`;
    btnCliffToggle.classList.toggle('warn', showCliffOverlay);
    onStatus(`Cliff & slope overlay: ${showCliffOverlay ? 'ON' : 'OFF'}.`);
  };
  flowSelect.onchange = () => {
    flowBudget = Number.parseInt(flowSelect.value, 10) || 0;
    sim.steer.flowCache.setBuildBudget(flowBudget);
    onStatus(`Flow build budget set to ${flowBudget === 0 ? 'Sync (0)' : `${flowBudget} cells/frame`}.`);
  };

  btnTrainScout.onclick = () => triggerTrain(ProtoKind.SCOUT, 'Scout');
  btnTrainCombat.onclick = () => triggerTrain(ProtoKind.COMBATANT, 'Combatant');

  viewport.root.append(toolbar, resStack, modeDock, hudHint);

  syncModeDock();
  updateTelemetry();
  announceMapStatus();

  const dispose = () => {
    viewport.destroy();
  };

  return {
    dispose,
    destroy: dispose,
  };
}
