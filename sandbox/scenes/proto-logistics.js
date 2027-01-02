// Thin visual/UI sandbox scene composing core/viewport.js with pure headless game/logistics.js.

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
  PROTO_ARCHETYPES,
  getProtoRadius,
} from '../../game/data/proto.js';
import {
  BUILD_BASE_COST,
  createLogisticsSim,
  tickLogistics,
  spawnScouts,
  spawnLooseWave,
  markEntities,
  undraftUnits,
  orderMoveDrafted,
  orderBuildBase,
  flushAllBases,
  applyPrioritiesNow,
  isValidBuildSite,
  getLogisticsSummary,
} from '../../game/logistics.js';

const PRIORITY_STORAGE_KEY = 'hiver:proto:priorities:v1';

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

// Append a dashed ground-plane circle (used for drafted scout outer indicators).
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

// Append a crisp cyan/amber progress arc on the XZ plane showing ratio (0..1).
function appendProgressArcLines(out, cx, y, cz, radius, ratio, color, segments = 24) {
  const clamped = Math.max(0, Math.min(1, ratio));
  const lit = Math.round(clamped * segments);
  const dim = [0.22, 0.28, 0.34, 0.45];
  for (let i = 0; i < segments; i++) {
    const a0 = (i / segments) * Math.PI * 2 - Math.PI * 0.5;
    const a1 = ((i + 1) / segments) * Math.PI * 2 - Math.PI * 0.5;
    const c = i < lit ? color : dim;
    out.push(
      cx + Math.cos(a0) * radius, y, cz + Math.sin(a0) * radius, c[0], c[1], c[2], c[3],
      cx + Math.cos(a1) * radius, y, cz + Math.sin(a1) * radius, c[0], c[1], c[2], c[3],
    );
  }
}

// Count alive entities matching kind inside sim.world.
function countAliveByKind(world, kind) {
  let n = 0;
  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 1 && world.kind[i] === kind) n++;
  }
  return n;
}

// Mount the live proto/logistics WebGPU sandbox inside container.
export async function mountProtoLogisticsScene({ container, map, assets, ports = {} }) {
  const onStatus = ports.onStatus || (() => {});
  const scoutArch = PROTO_ARCHETYPES[ProtoKind.SCOUT];
  const baseArch = PROTO_ARCHETYPES[ProtoKind.BASE];
  const crystalArch = PROTO_ARCHETYPES[ProtoKind.CRYSTAL];
  const looseArch = PROTO_ARCHETYPES[ProtoKind.LOOSE];

  const sim = createLogisticsSim(map, {
    priorities: loadSavedPriorities(),
    initialScouts: 10,
    initialCrystal: 50,
    looseGroupCount: 16,
    respawnDelay: 3.0,
    baseStorageCaps: [100, 200],
  });
  const { world } = sim;

  const buffersByKind = new Map([
    [ProtoKind.SCOUT, new Float32Array(64 * INSTANCE_FLOATS)],
    [ProtoKind.BASE, new Float32Array(16 * INSTANCE_FLOATS)],
    [ProtoKind.CRYSTAL, new Float32Array(32 * INSTANCE_FLOATS)],
    [ProtoKind.LOOSE, new Float32Array(128 * INSTANCE_FLOATS)],
  ]);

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
  let toolMode = 'select'; // 'select' | 'mark_gather' | 'mark_haul' | 'unmark' | 'build_base'
  let hoverQR = null;
  let telemetryAccum = 0;

  // ---- Top-right Telemetry Stack ----
  const resStack = document.createElement('div');
  resStack.className = 'res-stack';
  resStack.style.minWidth = '235px';
  resStack.style.gap = '4px';

  const makeRow = (label, valClass = 'res-val') => {
    const row = document.createElement('div');
    row.className = 'res-row';
    const l = document.createElement('span');
    l.className = 'res-label';
    l.textContent = label;
    const v = document.createElement('span');
    v.className = valClass;
    v.textContent = '--';
    row.append(l, v);
    return { row, l, v };
  };

  const bankCrystalRow = makeRow('Bank Crystal');
  const bankMeatRow = makeRow('Bank Meat');
  bankCrystalRow.v.style.color = '#67e8f9';
  bankMeatRow.v.style.color = '#fdba74';

  const basesHost = document.createElement('div');
  basesHost.style.cssText = 'display:flex;flex-direction:column;gap:2px;border-top:1px solid rgba(148,163,184,0.18);padding-top:4px;margin-top:2px;';

  const respawnsHost = document.createElement('div');
  respawnsHost.style.cssText = 'display:flex;flex-direction:column;gap:2px;border-top:1px solid rgba(148,163,184,0.18);padding-top:4px;margin-top:2px;';

  const brainSep = document.createElement('div');
  brainSep.style.cssText = 'border-top:1px solid rgba(148,163,184,0.18);padding-top:4px;margin-top:2px;';
  const brainRow = makeRow('Queue H/Bg/Ov/Rj');
  const redirRow = makeRow('Redirects');
  brainSep.append(brainRow.row, redirRow.row);

  resStack.append(bankCrystalRow.row, bankMeatRow.row, basesHost, respawnsHost, brainSep);

  // ---- Bottom-left Command Dock ----
  const hudDock = document.createElement('div');
  hudDock.className = 'hud-dock';
  hudDock.style.maxWidth = '560px';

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
  const btnMarkGather = mkBtn('Mark Gather [M]');
  const btnMarkHaul = mkBtn('Mark Haul [H]');
  const btnUnmark = mkBtn('Unmark [C]');
  const btnBuildBase = mkBtn(`Build Base [B]`);
  toolRow.append(btnSelect, btnMarkGather, btnMarkHaul, btnUnmark, btnBuildBase);

  const btnUndraft = mkBtn('Undraft [U]');
  const btnFlush = mkBtn('Flush Bases [V]', 'hud-btn primary');
  const btnAddDrops = mkBtn('+50 Drops');
  const btnAddScouts = mkBtn('+20 Scouts');
  const btnPriorities = mkBtn('Priorities [Tab]');
  actionRow.append(btnUndraft, btnFlush, btnAddDrops, btnAddScouts, btnPriorities);

  const autoMarkLabel = document.createElement('label');
  autoMarkLabel.className = 'hud-check';
  const autoMarkInput = document.createElement('input');
  autoMarkInput.type = 'checkbox';
  autoMarkInput.checked = true;
  autoMarkInput.onchange = () => {
    sim.autoMarkRespawns = autoMarkInput.checked;
    onStatus(`Auto-mark respawns: ${sim.autoMarkRespawns ? 'ON' : 'OFF'}.`);
  };
  autoMarkLabel.append(autoMarkInput, document.createTextNode(' Auto-mark respawns'));

  const freeBuildLabel = document.createElement('label');
  freeBuildLabel.className = 'hud-check';
  const freeBuildInput = document.createElement('input');
  freeBuildInput.type = 'checkbox';
  freeBuildInput.checked = true;
  freeBuildLabel.append(freeBuildInput, document.createTextNode(` Free Build (${BUILD_BASE_COST} crystal when off)`));

  toggleRow.append(autoMarkLabel, freeBuildLabel);

  const groupRow = document.createElement('div');
  groupRow.className = 'hud-actions hidden';
  groupRow.style.marginTop = '2px';
  groupRow.style.gap = '4px';

  hudDock.append(selectionLabel, toolRow, actionRow, toggleRow, groupRow);

  const hudHint = document.createElement('div');
  hudHint.className = 'hud-hint';
  hudHint.textContent = 'M gather · H haul · C unmark (drag box) · B build · RMB move/draft · U undraft · V flush · Tab priorities';

  // ---- Tab Priority Drawer ----
  const priorityBackdrop = document.createElement('div');
  priorityBackdrop.className = 'priority-backdrop hidden';

  const priorityCard = document.createElement('div');
  priorityCard.className = 'priority-card';

  const priorityHeader = document.createElement('div');
  priorityHeader.className = 'priority-header';
  const priorityTitleWrap = document.createElement('div');
  const priorityTitle = document.createElement('strong');
  priorityTitle.textContent = 'Scout Job Priorities';
  const epochBadge = document.createElement('span');
  epochBadge.className = 'badge';
  epochBadge.style.marginLeft = '8px';
  epochBadge.textContent = 'Epoch #0';
  priorityTitleWrap.append(priorityTitle, epochBadge);

  const btnCloseDrawer = mkBtn('X');
  priorityHeader.append(priorityTitleWrap, btnCloseDrawer);

  const priorityNote = document.createElement('div');
  priorityNote.className = 'priority-note';
  priorityNote.textContent = 'Top-to-bottom order applies on next idle task (persisted locally). Use Apply Now to interrupt active autonomous scouts immediately.';

  const priorityList = document.createElement('div');
  priorityList.className = 'priority-list';

  const priorityFooter = document.createElement('div');
  priorityFooter.className = 'priority-footer';
  const btnApplyNow = mkBtn('Apply Now', 'hud-btn primary');
  const btnResetPrio = mkBtn('Reset Defaults');
  priorityFooter.append(btnResetPrio, btnApplyNow);

  priorityCard.append(priorityHeader, priorityNote, priorityList, priorityFooter);
  priorityBackdrop.appendChild(priorityCard);

  // Read the current scout priority record directly from sim.zones export snapshot.
  function getScoutPriorityRecord() {
    const exported = sim.zones.exportPriorities();
    const rec = exported.scout;
    if (rec) return { order: [...rec.order], enabled: { ...rec.enabled } };
    return { order: [...DEFAULT_JOB_ORDER], enabled: { combat: true, haul: true, gather: true } };
  }

  // Update scout priorities, persist to localStorage, and redraw drawer rows.
  function updateScoutPriority(next) {
    sim.zones.setUnitTypePriority('scout', next);
    savePriorities(sim.zones.exportPriorities());
    renderPriorityDrawer();
  }

  // Rebuild the reorderable job priority rows inside the Tab drawer.
  function renderPriorityDrawer() {
    const rec = getScoutPriorityRecord();
    epochBadge.textContent = `Epoch #${sim.zones.getPriorityEpoch()}`;
    priorityList.innerHTML = '';

    rec.order.forEach((job, idx) => {
      const row = document.createElement('div');
      row.className = 'priority-row';

      const chkWrap = document.createElement('label');
      chkWrap.className = 'priority-job-label';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = rec.enabled[job] !== false;
      chk.onchange = () => {
        updateScoutPriority({ enabled: { ...rec.enabled, [job]: chk.checked } });
      };
      const rank = document.createElement('span');
      rank.className = 'priority-rank';
      rank.textContent = `${idx + 1}.`;
      const name = document.createElement('span');
      name.textContent = JOB_LABELS[job] || job;
      chkWrap.append(chk, rank, name);

      const controls = document.createElement('div');
      controls.className = 'priority-row-btns';
      const btnUp = mkBtn('↑');
      btnUp.disabled = idx === 0;
      btnUp.onclick = () => {
        const order = [...rec.order];
        [order[idx - 1], order[idx]] = [order[idx], order[idx - 1]];
        updateScoutPriority({ order });
      };
      const btnDown = mkBtn('↓');
      btnDown.disabled = idx === rec.order.length - 1;
      btnDown.onclick = () => {
        const order = [...rec.order];
        [order[idx], order[idx + 1]] = [order[idx + 1], order[idx]];
        updateScoutPriority({ order });
      };
      controls.append(btnUp, btnDown);

      row.append(chkWrap, controls);
      priorityList.appendChild(row);
    });
  }

  // Switch active tool mode and refresh toggle button highlighting.
  function setToolMode(next) {
    toolMode = next;
    btnSelect.classList.toggle('primary', toolMode === 'select');
    btnMarkGather.classList.toggle('primary', toolMode === 'mark_gather');
    btnMarkHaul.classList.toggle('primary', toolMode === 'mark_haul');
    btnUnmark.classList.toggle('warn', toolMode === 'unmark');
    btnBuildBase.classList.toggle('primary', toolMode === 'build_base');
    if (toolMode !== 'build_base') hoverQR = null;
    syncSelectionLabel();

    const modeMsg = {
      select: 'Mode: Select (LMB select, RMB draft & move).',
      mark_gather: 'Mode: Mark Gather (click or drag box over crystal nodes).',
      mark_haul: 'Mode: Mark Haul (click or drag box over loose drops).',
      unmark: 'Mode: Unmark (click or drag box to clear marks).',
      build_base: `Mode: Build Base (click clear hex; ${freeBuildInput.checked ? 'free' : `${BUILD_BASE_COST} crystal`}).`,
    };
    onStatus(modeMsg[toolMode] || '');
  }

  // Filter live scout IDs out of current selection.
  function getSelectedScouts() {
    return selectedIds.filter((id) => isEntityAlive(world, id) && world.kind[id] === ProtoKind.SCOUT);
  }

  function syncSelectionLabel() {
    const summary = getLogisticsSummary(sim);
    const scouts = getSelectedScouts();
    const draftedSel = scouts.filter((id) => sim.zones.isDrafted(id)).length;
    const modeTag = toolMode === 'select' ? '' : ` · [${toolMode.replace('_', ' ').toUpperCase()}]`;
    selectionLabel.textContent =
      `Selected: ${scouts.length} / ${summary.scoutCount} Scouts` +
      ` (${draftedSel} sel / ${summary.draftedCount} total drafted)${modeTag}`;
  }

  function updateTelemetry() {
    const s = getLogisticsSummary(sim);
    bankCrystalRow.v.textContent = String(s.bank.crystal);
    bankMeatRow.v.textContent = String(s.bank.meat);

    basesHost.innerHTML = '';
    for (const b of s.bases) {
      const r = makeRow(b.label);
      r.v.textContent = `${b.stored}/${b.storageCap}` + (b.reserved > 0 ? ` (+${b.reserved} res)` : '');
      basesHost.appendChild(r.row);
    }

    respawnsHost.innerHTML = '';
    for (const g of s.respawnGroups) {
      const label = g.kind === 'loose' ? 'Loose' : 'Crystals';
      const r = makeRow(label);
      if (g.alive === 0 && g.timer > 0) {
        r.v.textContent = `Respawning ${g.timer.toFixed(1)}s`;
        r.v.style.color = '#fde68a';
      } else {
        r.v.textContent = `${g.alive}/${g.total}`;
      }
      respawnsHost.appendChild(r.row);
    }

    const bs = s.brainStats;
    brainRow.v.textContent = `${bs.processedHigh}/${bs.processedBg}/${bs.overaged}/${bs.rejected}`;
    redirRow.v.textContent = String(s.redirects);
    syncSelectionLabel();
  }

  // Match entities inside a screen-space box for custom mark painting.
  function applyCustomBoxMark(box, viewProj, width, height) {
    const minX = Math.min(box.x0, box.x1);
    const maxX = Math.max(box.x0, box.x1);
    const minY = Math.min(box.y0, box.y1);
    const maxY = Math.max(box.y0, box.y1);
    const matched = [];

    for (let i = 0; i < world.highWater; i++) {
      if (world.alive[i] === 0) continue;
      const k = world.kind[i];
      if (toolMode === 'mark_gather' && k !== ProtoKind.CRYSTAL) continue;
      if (toolMode === 'mark_haul' && k !== ProtoKind.LOOSE) continue;
      if (toolMode === 'unmark' && k !== ProtoKind.CRYSTAL && k !== ProtoKind.LOOSE) continue;

      const pt = projectPoint([world.x[i], world.y[i] + 0.25, world.z[i]], viewProj, width, height);
      if (!pt || pt.x < minX || pt.x > maxX || pt.y < minY || pt.y > maxY) continue;
      matched.push(i);
    }

    const markKind = toolMode === 'mark_gather' ? 'gather' : toolMode === 'mark_haul' ? 'haul' : null;
    const changed = markEntities(sim, matched, markKind);
    onStatus(changed > 0
      ? `${markKind ? `Marked ${changed} (${markKind})` : `Cleared ${changed} mark(s)`}.`
      : 'No matching targets in box.');
    updateTelemetry();
  }

  // Undraft selected scouts, or all drafted scouts if none are selected.
  function triggerUndraft() {
    let targets = getSelectedScouts().filter((id) => sim.zones.isDrafted(id));
    if (targets.length === 0) {
      targets = sim.scoutIds.filter((id) => isEntityAlive(world, id) && sim.zones.isDrafted(id));
    }
    const n = undraftUnits(sim, targets);
    onStatus(n > 0 ? `Undrafted ${n} scout(s) -> autonomous.` : 'No drafted scouts to release.');
    updateTelemetry();
  }

  function triggerFlush() {
    const moved = flushAllBases(sim);
    onStatus(`Flushed ${moved.crystal} crystal, ${moved.meat} meat to bank.`);
    updateTelemetry();
  }

  // Wire dock buttons.
  btnSelect.onclick = () => setToolMode('select');
  btnMarkGather.onclick = () => setToolMode(toolMode === 'mark_gather' ? 'select' : 'mark_gather');
  btnMarkHaul.onclick = () => setToolMode(toolMode === 'mark_haul' ? 'select' : 'mark_haul');
  btnUnmark.onclick = () => setToolMode(toolMode === 'unmark' ? 'select' : 'unmark');
  btnBuildBase.onclick = () => setToolMode(toolMode === 'build_base' ? 'select' : 'build_base');

  btnUndraft.onclick = triggerUndraft;
  btnFlush.onclick = triggerFlush;
  btnAddDrops.onclick = () => {
    const ids = spawnLooseWave(sim, 50, { autoMark: true });
    onStatus(`Spawned & marked ${ids.length} loose drops.`);
    updateTelemetry();
  };
  btnAddScouts.onclick = () => {
    const ids = spawnScouts(sim, 20);
    onStatus(`Spawned ${ids.length} autonomous scouts.`);
    updateTelemetry();
  };

  btnApplyNow.onclick = () => {
    const n = applyPrioritiesNow(sim);
    onStatus(`Applied priorities immediately to ${n} autonomous scout(s).`);
    updateTelemetry();
  };
  btnResetPrio.onclick = () => {
    updateScoutPriority({
      order: [...DEFAULT_JOB_ORDER],
      enabled: { combat: true, haul: true, gather: true },
    });
    onStatus('Reset scout priorities to defaults.');
  };

  const viewport = await mountWorldViewport({
    container,
    tileMap: sim.tileMap,
    hexFill: 1.0,
    cameraOpts: { target: [0, 0, 0], yaw: 0.18, pitch: 1.0, dist: 27.0, boundsRadius: 17 },
    onStatus,
    hooks: {
      getWorld: () => world,
      getSelection: () => selectedIds,
      setSelection: (ids) => {
        selectedIds = ids.filter((id) => isEntityAlive(world, id));
        syncSelectionLabel();
      },
      getPickRadius: (id) => getProtoRadius(world, id),
      selectFilter: (id) => world.kind[id] === ProtoKind.SCOUT || world.kind[id] === ProtoKind.BASE,
      isCustomBoxDrag: () => toolMode === 'mark_gather' || toolMode === 'mark_haul' || toolMode === 'unmark',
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
        if (code === 'KeyM') { setToolMode(toolMode === 'mark_gather' ? 'select' : 'mark_gather'); return true; }
        if (code === 'KeyH') { setToolMode(toolMode === 'mark_haul' ? 'select' : 'mark_haul'); return true; }
        if (code === 'KeyC') { setToolMode(toolMode === 'unmark' ? 'select' : 'unmark'); return true; }
        if (code === 'KeyB') { setToolMode(toolMode === 'build_base' ? 'select' : 'build_base'); return true; }
        if (code === 'KeyU') { triggerUndraft(); return true; }
        if (code === 'KeyV') { triggerFlush(); return true; }
        return false;
      },
      onLeftClick: (hitWorld, pickedId, { e }) => {
        if (toolMode === 'mark_gather' || toolMode === 'mark_haul' || toolMode === 'unmark') {
          if (pickedId >= 0) {
            const markKind = toolMode === 'mark_gather' ? 'gather' : toolMode === 'mark_haul' ? 'haul' : null;
            const changed = markEntities(sim, [pickedId], markKind);
            if (changed > 0) onStatus(markKind ? `Marked target (${markKind}).` : 'Cleared mark.');
            updateTelemetry();
          }
          return true;
        }

        if (toolMode === 'build_base') {
          const [q, r] = worldToHex(hitWorld[0], hitWorld[2], HEX_RADIUS);
          const selectedScouts = getSelectedScouts();
          const pool = selectedScouts.length > 0
            ? selectedScouts
            : sim.scoutIds.filter((id) => isEntityAlive(world, id));
          if (pool.length === 0) {
            onStatus('No scout available to build a base.');
            return true;
          }
          // Pick nearest available scout to build site.
          const [bx, bz] = hexToWorld(q, r, HEX_RADIUS);
          let best = pool[0];
          let bestD = Infinity;
          for (const sid of pool) {
            const d = Math.hypot(world.x[sid] - bx, world.z[sid] - bz);
            if (d < bestD) { bestD = d; best = sid; }
          }
          const res = orderBuildBase(sim, best, q, r, { free: freeBuildInput.checked, storageCap: 200 });
          if (res.ok) {
            selectedIds = [best];
            onStatus(`Ordered Scout #${best} to build Base at (${q}, ${r}).`);
            setToolMode('select');
          } else {
            onStatus(`Cannot build here: ${res.reason}`);
          }
          updateTelemetry();
          return true;
        }

        const selectable = pickedId >= 0
          && (world.kind[pickedId] === ProtoKind.SCOUT || world.kind[pickedId] === ProtoKind.BASE);
        if (e.shiftKey) {
          if (selectable) {
            selectedIds = selectedIds.includes(pickedId)
              ? selectedIds.filter((id) => id !== pickedId)
              : [...selectedIds, pickedId];
          }
        } else {
          selectedIds = selectable ? [pickedId] : [];
        }
        syncSelectionLabel();
        return true;
      },
      onRightClick: (hitWorld, _pickedId, { e }) => {
        if (toolMode !== 'select') {
          setToolMode('select');
          return true;
        }
        const scouts = getSelectedScouts();
        if (scouts.length === 0) return false;
        const moved = orderMoveDrafted(sim, scouts, hitWorld[0], hitWorld[2], { queue: Boolean(e.shiftKey) });
        if (moved > 0) {
          onStatus(`Drafted & moving ${moved} scout(s)${e.shiftKey ? ' (queued)' : ''}.`);
        }
        syncSelectionLabel();
        return true;
      },
      onFrame: (dt) => {
        tickLogistics(sim, dt);

        ensureKindBuffer(ProtoKind.SCOUT, countAliveByKind(world, ProtoKind.SCOUT));
        ensureKindBuffer(ProtoKind.BASE, countAliveByKind(world, ProtoKind.BASE));
        ensureKindBuffer(ProtoKind.CRYSTAL, countAliveByKind(world, ProtoKind.CRYSTAL));
        ensureKindBuffer(ProtoKind.LOOSE, countAliveByKind(world, ProtoKind.LOOSE));
        const counts = packAllInstances(world, buffersByKind, sim.tints);

        const lines = [];

        // 1. Zone outlines: loose (warm gold) & harvest crystal (cool cyan).
        if (Array.isArray(map.zones)) {
          for (const z of map.zones) {
            if (z.kind === 'loose') {
              appendZoneOutlineLines(lines, z.cells, 0.04, [0.96, 0.76, 0.24, 0.55]);
            } else if (z.kind === 'harvest') {
              appendZoneOutlineLines(lines, z.cells, 0.04, [0.24, 0.85, 0.98, 0.55]);
            }
          }
        }

        // 2. Mark rings around marked crystals (cyan) and marked loose drops (gold).
        for (const [tid, markKind] of sim.markKinds.entries()) {
          if (!isEntityAlive(world, tid)) continue;
          if (markKind === 'gather') {
            appendCircleLines(lines, world.x[tid], 0.06, world.z[tid], crystalArch.steerRadius + 0.14, [0.22, 0.92, 1.0, 0.92], 18);
          } else if (markKind === 'haul') {
            appendCircleLines(lines, world.x[tid], 0.06, world.z[tid], looseArch.radius + 0.11, [1.0, 0.80, 0.22, 0.92], 12);
          }
        }

        // 3. Base storage rings showing fill ratio.
        for (const base of sim.bases.values()) {
          const total = base.bag.crystal + base.bag.meat;
          const ratio = base.storageCap > 0 ? total / base.storageCap : 0;
          appendHealthRingLines(lines, base.x, 0.07, base.z, baseArch.steerRadius + 0.18, ratio, 28);
        }

        // 4. Drafted scout outer dashed amber rings + active build progress arcs.
        for (let i = 0; i < sim.scoutIds.length; i++) {
          const sid = sim.scoutIds[i];
          if (!isEntityAlive(world, sid)) continue;
          if (sim.zones.isDrafted(sid)) {
            appendDashedCircleLines(lines, world.x[sid], 0.06, world.z[sid], scoutArch.steerRadius + 0.18, [0.98, 0.72, 0.20, 0.95], 16);
          }
          const job = sim.jobs.get(sid);
          if (job && job.buildOrder) {
            const o = job.buildOrder;
            const prog = o.duration > 0 ? o.progress / o.duration : 0;
            appendProgressArcLines(lines, o.x, 0.08, o.z, baseArch.steerRadius, prog, [0.32, 0.94, 0.72, 0.96], 28);
          }
        }

        // 5. Selection rings.
        const selSegs = selectedIds.length > 150 ? 10 : 18;
        for (let i = 0; i < selectedIds.length; i++) {
          const id = selectedIds[i];
          if (!isEntityAlive(world, id)) continue;
          const r = world.kind[id] === ProtoKind.BASE ? baseArch.steerRadius + 0.08 : scoutArch.steerRadius + 0.07;
          appendCircleLines(lines, world.x[id], 0.05, world.z[id], r, [0.29, 0.87, 0.5, 0.9], selSegs);
        }

        // 6. Build-site hover preview ring (green clear, red blocked).
        if (toolMode === 'build_base' && hoverQR) {
          const [hx, hz] = hexToWorld(hoverQR[0], hoverQR[1], HEX_RADIUS);
          const valid = isValidBuildSite(sim, hoverQR[0], hoverQR[1]);
          const col = valid ? [0.29, 0.94, 0.55, 0.95] : [0.98, 0.30, 0.28, 0.95];
          appendCircleLines(lines, hx, 0.09, hz, baseArch.steerRadius, col, 28);
        }

        telemetryAccum += dt;
        if (telemetryAccum >= 0.12) {
          telemetryAccum = 0;
          updateTelemetry();
        }

        return {
          batches: [
            { kind: ProtoKind.BASE, data: buffersByKind.get(ProtoKind.BASE), count: counts.get(ProtoKind.BASE) },
            { kind: ProtoKind.CRYSTAL, data: buffersByKind.get(ProtoKind.CRYSTAL), count: counts.get(ProtoKind.CRYSTAL) },
            { kind: ProtoKind.LOOSE, data: buffersByKind.get(ProtoKind.LOOSE), count: counts.get(ProtoKind.LOOSE) },
            { kind: ProtoKind.SCOUT, data: buffersByKind.get(ProtoKind.SCOUT), count: counts.get(ProtoKind.SCOUT) },
          ],
          lineFloats: lines.length > 0 ? new Float32Array(lines) : null,
          lightMode: 2,
        };
      },
    },
  });

  // Register all 4 normalized meshes on the WebGPU renderer.
  viewport.renderer.registerMesh(ProtoKind.SCOUT, normalizeModel(assets.scout), {
    scale: scoutArch.scale,
    brightness: scoutArch.brightness,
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

  viewport.root.append(resStack, hudDock, hudHint, priorityBackdrop);

  // Sync priority drawer visibility with input-router mode.
  const syncDrawer = () => {
    const open = viewport.router.isModeActive('priority');
    priorityBackdrop.classList.toggle('hidden', !open);
    if (open) renderPriorityDrawer();
  };

  const togglePriorityDrawer = () => {
    if (viewport.router.isModeActive('priority')) {
      viewport.router.popMode('priority');
    } else {
      viewport.router.pushMode('priority');
    }
    syncDrawer();
  };

  btnPriorities.onclick = togglePriorityDrawer;
  btnCloseDrawer.onclick = () => {
    viewport.router.popMode('priority');
    syncDrawer();
  };
  priorityBackdrop.onclick = (e) => {
    if (e.target === priorityBackdrop) {
      viewport.router.popMode('priority');
      syncDrawer();
    }
  };

  viewport.router.registerGlobalKey((code, meta) => {
    if (code === 'Tab') {
      if (meta.event) meta.event.preventDefault();
      togglePriorityDrawer();
      return true;
    }
    return false;
  });

  viewport.router.registerMode('priority', {
    onKey: (code, meta) => {
      if (code === 'Escape' || code === 'KeyX') {
        if (meta.event) meta.event.preventDefault();
        viewport.router.popMode('priority');
        syncDrawer();
        return true;
      }
      return false;
    },
    blockFallthrough: true,
  });

  setToolMode('select');
  renderPriorityDrawer();
  updateTelemetry();

  return {
    destroy() {
      viewport.destroy();
    },
  };
}
