// Reusable game Guide HUD built on pure core/unlocks.js:
// 4-edge persistent nub (hideable), Tab/click Master Tray w/ persistent last subpanel,
// X-to-clear inside Tray, global Actions subpanel, opposite-edge System Wiki,
// steady outline + fading wave ring (incl. chip-focus for read-only tips), and collision-aware chip placement.

import { createUnlockEngine } from '../../core/unlocks.js';

const PREF_KEY = 'hiver:game:hud';

export const GAME_GUIDE_ENTRIES = [
  {
    id: 'tip_peek_wiki',
    title: 'How Tips & Wiki Work',
    group: 'global',
    tags: ['ui', 'controls'],
    key: '?',
    focusWiki: true,
    summary: 'Anytime a glowing tip appears, click its ? button (or press ?) to jump straight to that entry in this System Wiki. Highlighted entries stay pinned at the top until you finish the step.',
    where: 'Active tip chip -> ? (or press ?)',
    unlockOn: { type: 'initial' },
    dismissOn: { type: 'event', event: 'peek_intro_read' },
    cueLabel: 'Click ? to read tips',
  },
  {
    id: 'hub_spawn',
    title: 'Spawn Your First Drone',
    group: 'hub',
    tags: ['hub', 'units'],
    key: 'B',
    summary: 'Your first Drone is always free when you have none. Click Spawn Drone or press B to deploy it onto the staging pad.',
    where: 'Hub dock -> Drone (Free) [B]',
    unlockOn: { type: 'event', event: 'peek_intro_read' },
    dismissOn: { type: 'event', event: 'spawn_drone' },
    cueLabel: 'Spawn Drone [B]',
  },
  {
    id: 'hub_controls_tip',
    title: 'Camera & Right-Click Orders',
    group: 'hub',
    tags: ['hub', 'controls'],
    key: 'C',
    inControls: true,
    summary: 'Move the camera with WASD, orbit with Q/E (or middle-drag), and zoom with the wheel. Use Right-Click (RMB) to move selected units, mine crystals, or hunt.',
    where: 'Menu [Tab] -> Controls [C]',
    unlockOn: { type: 'event', event: 'spawn_drone' },
    dismissOn: { type: 'event', event: 'tray_panel_opened', id: 'controls' },
    cueLabel: 'Camera & RMB [C]',
  },
  {
    id: 'hub_launch',
    title: 'Launch Crystal Drop',
    group: 'hub',
    tags: ['hub', 'missions'],
    key: 'A',
    inActions: true,
    summary: 'Open the Menu Tray (Tab or click Menu), select Actions [A], and click Launch to deploy into your first mission.',
    where: 'Menu [Tab] -> Actions [A] -> Launch',
    unlockOn: { type: 'event', event: 'tray_panel_opened', id: 'controls' },
    dismissOn: { type: 'event', event: 'launch_mission' },
    cueLabel: 'Launch mission',
  },
  {
    id: 'tip_clear_ui',
    title: 'Clear Open Panels',
    group: 'global',
    tags: ['ui', 'controls'],
    key: 'X',
    focusWiki: true,
    summary: 'Open the Menu Tray (Tab) and press X to close the tray, panels, and Wiki all at once (Esc peels one layer back). The tray remembers your last open panel when toggled with Tab.',
    where: 'Open Menu [Tab] -> press X to close all',
    unlockOn: { type: 'event', event: 'tray_panel_opened' },
    dismissOn: { type: 'event', event: 'tray_cleared' },
    cueLabel: 'Tab menu -> X closes all',
  },
  {
    id: 'mission_morph',
    title: 'Morph Your First Field Hive',
    group: 'mission',
    tags: ['missions', 'buildings'],
    key: 'M',
    summary: 'Your first Field Hive is free! Select your Drone and press M (or click Morph Hive) near the blue Crystal so Drones can store all 150C instead of just 20C.',
    where: 'Crystal Drop -> Select Drone -> Morph Hive [M]',
    unlockOn: { type: 'event', event: 'entered_mission', id: 'crystal-drop' },
    dismissOn: { type: 'event', event: 'morph_hive' },
    cueLabel: 'Select Drone -> Morph [M]',
  },
  {
    id: 'mission_spawn_drone',
    title: 'Spawn a Free Drone',
    group: 'mission',
    tags: ['missions', 'units'],
    key: 'B',
    summary: 'With your Field Hive selected, press B (or click Spawn Drone) to deploy a free replacement Drone onto the field.',
    where: 'Crystal Drop -> Field Hive -> Spawn Drone [B]',
    unlockOn: { type: 'event', event: 'morph_hive' },
    dismissOn: { type: 'event', event: 'spawn_drone_mission' },
    cueLabel: 'Spawn free Drone [B]',
  },
  {
    id: 'mission_harvest',
    title: 'Harvest & Haul Crystal',
    group: 'mission',
    tags: ['missions', 'controls'],
    key: 'RMB',
    focusWiki: true,
    summary: 'Select your Drone and right-click the blue Crystal. It automatically mines and hauls trips back to the Field Hive until the node is empty.',
    where: 'Crystal Drop -> RMB on Crystal',
    unlockOn: { type: 'event', event: 'spawn_drone_mission' },
    dismissOn: { type: 'event', event: 'resource_collected', id: 'crystal' },
    cueLabel: 'Tip: RMB Crystal to mine',
  },
  {
    id: 'mission_absorb',
    title: 'Absorb Drones Into Hive',
    group: 'mission',
    tags: ['missions', 'units'],
    key: 'V',
    summary: 'Once the crystal is cleared, select your Drones and press V (Absorb) so they fold cleanly into the Field Hive.',
    where: 'Crystal Drop -> Select Drones -> Absorb [V]',
    unlockOn: {
      type: 'all',
      of: [
        { type: 'event', event: 'entered_mission', id: 'crystal-drop' },
        { type: 'event', event: 'crystal_depleted' },
      ],
    },
    dismissOn: { type: 'event', event: 'unit_absorbed' },
    cueLabel: 'Absorb Drones [V]',
  },
  {
    id: 'mission_uproot',
    title: 'Uproot the Field Hive',
    group: 'mission',
    tags: ['missions', 'buildings'],
    key: 'U',
    summary: 'Hives stay rooted until you uproot them. Select your Field Hive and press U so it can crawl onto the extraction pad.',
    where: 'Crystal Drop -> Select Hive -> Uproot [U]',
    unlockOn: { type: 'event', event: 'unit_absorbed' },
    dismissOn: { type: 'event', event: 'hive_uprooted' },
    cueLabel: 'Uproot Hive [U]',
  },
  {
    id: 'mission_extract',
    title: 'Evacuate on the Green Pad',
    group: 'mission',
    tags: ['missions', 'economy'],
    key: 'X',
    summary: 'With your uprooted Hive (or mobile units) selected, click Evacuate [X] (or press X) to rush to the green pad. Press X with nothing selected (or Menu -> Actions -> Finish) to end early.',
    where: 'Unit dock -> Evacuate [X]',
    unlockOn: { type: 'event', event: 'hive_uprooted' },
    dismissOn: { type: 'event', event: 'extract' },
    cueLabel: 'Evacuate Hive [X]',
  },
  {
    id: 'hub_combat_unlock',
    title: 'New Unit: Linger',
    group: 'hub',
    tags: ['hub', 'units', 'combat'],
    key: 'L',
    summary: 'Your first return unlocked Lingers (25C) — fast melee hunters that can also carry small meat loads. Summon one or more before heading into the Hunting Ground.',
    where: 'Hub dock -> Spawn Linger [L]',
    unlockOn: { type: 'event', event: 'combat_unlocked' },
    dismissOn: { type: 'event', event: 'spawn_linger' },
    cueLabel: 'New: Linger [L]',
  },
  {
    id: 'hub_hunt_mission',
    title: 'New Mission: Hunting Ground',
    group: 'hub',
    tags: ['hub', 'missions', 'combat'],
    key: 'A',
    inActions: true,
    summary: 'Spawn a free Drone [B] alongside your Lingers, then open Menu -> Actions [A] and switch the mission picker to Hunting Ground before launching.',
    where: 'Menu [Tab] -> Actions [A] -> Mission picker',
    unlockOn: { type: 'event', event: 'spawn_linger' },
    dismissOn: { type: 'event', event: 'mission_selected', id: 'hunting-ground' },
    cueLabel: 'Bring Drone + pick Hunt',
  },
  {
    id: 'hunt_intro',
    title: 'Hunt & Store Meat',
    group: 'mission',
    tags: ['missions', 'combat'],
    key: 'RMB',
    focusWiki: true,
    summary: 'Hunting Ground has no crystals. Right-click Deer with your Lingers to hunt them into meat carcasses, and morph a Drone into a Field Hive [M] so you can store all the meat before evacuating.',
    where: 'Hunting Ground -> RMB Deer · Morph Drone [M]',
    unlockOn: { type: 'event', event: 'entered_mission', id: 'hunting-ground' },
    dismissOn: { type: 'event', event: 'resource_collected', id: 'meat' },
    cueLabel: 'Tip: Hunt + Morph Hive [M]',
  },
  {
    id: 'hunt_extract',
    title: 'Return With Meat',
    group: 'mission',
    tags: ['missions', 'economy'],
    key: 'X',
    summary: 'Once your units or Field Hive hold meat, select mobile units and click Evacuate [X] (or press X) to haul your harvest back to the Hub.',
    where: 'Unit dock -> Evacuate [X]',
    unlockOn: {
      type: 'all',
      of: [
        { type: 'event', event: 'entered_mission', id: 'hunting-ground' },
        { type: 'event', event: 'resource_collected', id: 'meat' },
      ],
    },
    dismissOn: { type: 'event', event: 'extract' },
    cueLabel: 'Evacuate meat [X]',
  },
  {
    id: 'demo_complete',
    title: 'Demo Complete!',
    group: 'hub',
    tags: ['hub', 'demo'],
    key: '?',
    focusWiki: true,
    summary: 'You finished the hiver demo loop: harvested Crystal, built a Field Hive, recruited Lingers, hunted wild Deer, and hauled meat back home. Keep redeploying, replay tips in Settings, or explore sandbox scenarios anytime.',
    where: 'System Wiki -> Demo Complete',
    unlockOn: { type: 'event', event: 'demo_finished' },
    dismissOn: { type: 'event', event: 'demo_complete_read' },
    cueLabel: 'Demo complete! Read ?',
  },
];

// Compute intersection area between two screen rects.
function overlapArea(a, b) {
  const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return x * y;
}

// Check if target is a text entry control so shortcuts don't hijack typing.
function isTypingTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    if (!raw) return { anchor: 'top', hideNub: false };
    const parsed = JSON.parse(raw);
    const validAnchor = ['bottom', 'top', 'left', 'right'].includes(parsed.anchor) ? parsed.anchor : 'top';
    return { anchor: validAnchor, hideNub: Boolean(parsed.hideNub) };
  } catch {
    return { anchor: 'top', hideNub: false };
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  } catch {}
}

// Choose the first viewport-clamped chip slot that minimizes overlap with target and obstacles.
function placeChipAvoidRects(chipEl, target, obstacles, vw, vh) {
  const cw = Math.max(60, chipEl.offsetWidth || 130);
  const ch = Math.max(24, chipEl.offsetHeight || 28);
  const margin = 8;
  const gap = 10;

  const tRect = {
    left: target.left - 6,
    top: target.top - 6,
    right: target.left + target.width + 6,
    bottom: target.top + target.height + 6,
  };
  const cx = (tRect.left + tRect.right) * 0.5;
  const cy = (tRect.top + tRect.bottom) * 0.5;

  const rawCandidates = [
    { left: cx - cw * 0.5, top: tRect.top - gap - ch },
    { left: cx - cw * 0.5, top: tRect.bottom + gap },
    { left: tRect.right + gap, top: cy - ch * 0.5 },
    { left: tRect.left - gap - cw, top: cy - ch * 0.5 },
  ];

  let best = null;
  let bestScore = Infinity;
  const allObstacles = [tRect, ...obstacles];

  for (let i = 0; i < rawCandidates.length; i++) {
    const raw = rawCandidates[i];
    const left = Math.max(margin, Math.min(vw - cw - margin, raw.left));
    const top = Math.max(margin, Math.min(vh - ch - margin, raw.top));
    const rect = { left, top, right: left + cw, bottom: top + ch };
    let score = (Math.abs(left - raw.left) + Math.abs(top - raw.top)) * 0.5 + i * 0.1;
    for (const obs of allObstacles) {
      score += overlapArea(rect, obs) * 4;
    }
    if (score < bestScore) {
      bestScore = score;
      best = { left, top };
    }
  }

  chipEl.style.left = `${Math.round(best.left)}px`;
  chipEl.style.top = `${Math.round(best.top)}px`;
  chipEl.style.transform = 'none';
}

// Mount the persistent Guide HUD overlay into document.body (or provided host).
export function createGuideHud({
  host = document.body,
  initialState = null,
  onPersist = () => {},
  onResetSave = () => {},
} = {}) {
  const engine = createUnlockEngine(GAME_GUIDE_ENTRIES);
  if (initialState) engine.importState(initialState);

  const prefs = loadPrefs();
  const state = {
    trayOpen: false,
    activePanel: null, // 'actions' | 'controls' | 'settings' | null
    lastPanel: null, // remembered across Tab close/reopen until cleared with X
    wikiOpen: false,
    wikiTag: 'all',
    wikiSearch: '',
    wikiFocusId: null,
    anchor: prefs.anchor,
    hideNub: prefs.hideNub,
    visible: false,
    currentScene: 'hub',
    lastCueKey: '',
    cueCooldownUntil: 0,
    targets: new Map(), // unlockId -> () => HTMLElement | null
    actionsEl: null,
  };

  const root = document.createElement('div');
  root.className = 'gh-root hidden';
  root.dataset.anchor = state.anchor;

  const nub = document.createElement('button');
  nub.type = 'button';
  nub.className = 'gh-nub';
  nub.setAttribute('aria-label', 'Open Menu (Tab)');
  nub.innerHTML = '<span class="gh-nub-dot"></span><span class="gh-nub-label">Menu</span><kbd>Tab</kbd>';

  const tray = document.createElement('aside');
  tray.className = 'gh-tray';
  tray.setAttribute('aria-label', 'Master Tray');

  const traySubpanel = document.createElement('div');
  traySubpanel.className = 'gh-subpanel hidden';

  const trayBar = document.createElement('div');
  trayBar.className = 'gh-tray-bar';

  const trayActions = document.createElement('div');
  trayActions.className = 'gh-tray-actions';

  const btnActions = document.createElement('button');
  btnActions.type = 'button';
  btnActions.className = 'gh-tray-btn';
  btnActions.innerHTML = '<span>Actions</span><kbd>A</kbd>';
  btnActions.onclick = () => toggleSubpanel('actions');

  const btnControls = document.createElement('button');
  btnControls.type = 'button';
  btnControls.className = 'gh-tray-btn';
  btnControls.innerHTML = '<span>Controls</span><kbd>C</kbd>';
  btnControls.onclick = () => toggleSubpanel('controls');

  const btnWiki = document.createElement('button');
  btnWiki.type = 'button';
  btnWiki.className = 'gh-tray-btn';
  btnWiki.innerHTML = '<span>Wiki</span><kbd>W</kbd>';
  btnWiki.onclick = () => toggleWiki();

  const btnSettings = document.createElement('button');
  btnSettings.type = 'button';
  btnSettings.className = 'gh-tray-btn';
  btnSettings.innerHTML = '<span>Settings</span><kbd>S</kbd>';
  btnSettings.onclick = () => toggleSubpanel('settings');

  const btnClose = document.createElement('button');
  btnClose.type = 'button';
  btnClose.className = 'gh-icon-btn';
  btnClose.title = 'Close tray (Tab / Esc)';
  btnClose.textContent = '×';
  btnClose.onclick = () => closeTray();

  trayActions.append(btnActions, btnControls, btnWiki, btnSettings);
  trayBar.append(trayActions, btnClose);
  tray.append(traySubpanel, trayBar);

  // Opposite-edge slide-in System Wiki drawer.
  const wiki = document.createElement('aside');
  wiki.className = 'gh-wiki';
  wiki.setAttribute('aria-label', 'System Wiki');
  wiki.innerHTML = `
    <div class="gh-wiki-head">
      <div>
        <h2>System Wiki</h2>
        <span class="gh-wiki-count muted">0 unlocked</span>
      </div>
      <button type="button" class="gh-icon-btn" data-role="close" aria-label="Close wiki">×</button>
    </div>
    <input type="search" class="gh-wiki-search" placeholder="Search unlocked tips…" aria-label="Search wiki" />
    <div class="gh-wiki-tags"></div>
    <div class="gh-wiki-list"></div>
    <div class="gh-wiki-foot muted">Esc closes · X (Tray) clears all · ? opens active cue</div>
  `;
  const wikiCountEl = wiki.querySelector('.gh-wiki-count');
  const wikiSearchEl = wiki.querySelector('.gh-wiki-search');
  const wikiTagsEl = wiki.querySelector('.gh-wiki-tags');
  const wikiListEl = wiki.querySelector('.gh-wiki-list');
  wiki.querySelector('[data-role="close"]').onclick = () => {
    state.wikiOpen = false;
    state.wikiFocusId = null;
    syncUI();
  };
  wikiSearchEl.oninput = () => {
    state.wikiSearch = wikiSearchEl.value;
    renderWiki();
  };

  // Highlight ring + collision-aware micro cue chip.
  const cueLayer = document.createElement('div');
  cueLayer.className = 'gh-cue-layer hidden';

  const cueRing = document.createElement('div');
  cueRing.className = 'gh-cue-ring';

  const cueChip = document.createElement('div');
  cueChip.className = 'gh-cue-chip';

  cueChip.title = 'Open Wiki entry (?)';
  cueChip.onclick = (e) => {
    e.stopPropagation();
    if (performance.now() < state.cueCooldownUntil) return;
    const active = getCurrentActiveHighlight();
    if (active) openWiki(active.id);
  };

  const cueText = document.createElement('span');
  const cuePeekBtn = document.createElement('button');
  cuePeekBtn.type = 'button';
  cuePeekBtn.className = 'gh-cue-btn';
  cuePeekBtn.title = 'Open Wiki entry (?)';
  cuePeekBtn.textContent = '?';
  cuePeekBtn.onclick = (e) => {
    e.stopPropagation();
    if (performance.now() < state.cueCooldownUntil) return;
    const active = getCurrentActiveHighlight();
    if (active) openWiki(active.id);
  };

  cueChip.append(cueText, cuePeekBtn);
  cueLayer.append(cueRing, cueChip);

  root.append(nub, tray, wiki, cueLayer);
  host.appendChild(root);

  function persist() {
    onPersist(engine.exportState());
  }

  function isEntryRelevant(entry) {
    if (!entry) return false;
    if (entry.group === 'global') return true;
    if (entry.group === 'hub' && state.currentScene !== 'hub') return false;
    if (entry.group === 'mission' && state.currentScene === 'hub') return false;
    if (entry.id.startsWith('hunt_') && state.currentScene !== 'hunting-ground') return false;
    if (entry.id.startsWith('mission_') && state.currentScene !== 'crystal-drop') return false;
    return true;
  }

  function getCurrentActiveHighlight() {
    const tips = engine.getSnapshot().tipOrder;
    for (let i = tips.length - 1; i >= 0; i--) {
      const id = tips[i];
      if (!engine.isHighlighted(id)) continue;
      const entry = engine.getEntry(id);
      if (isEntryRelevant(entry)) return entry;
    }
    return null;
  }

  function openTray() {
    state.trayOpen = true;
    if (!state.activePanel && state.lastPanel) {
      state.activePanel = state.lastPanel;
    }
    syncUI();
  }

  function closeTray() {
    if (state.activePanel) state.lastPanel = state.activePanel;
    state.trayOpen = false;
    state.activePanel = null;
    syncUI();
  }

  function clearOpenPanels() {
    state.trayOpen = false;
    state.activePanel = null;
    state.lastPanel = null;
    state.wikiOpen = false;
    state.wikiFocusId = null;
    engine.emit('tray_cleared');
    persist();
    syncUI();
  }

  function toggleTray() {
    if (state.trayOpen) closeTray();
    else openTray();
  }

  function toggleSubpanel(panelId) {
    if (!state.trayOpen) state.trayOpen = true;
    if (state.activePanel === panelId) {
      state.activePanel = null;
      state.lastPanel = null;
    } else {
      state.activePanel = panelId;
      state.lastPanel = panelId;
      engine.emit('tray_panel_opened', { id: panelId });
      persist();
    }
    syncUI();
  }

  function openWiki(focusId = null) {
    state.wikiOpen = true;
    const active = getCurrentActiveHighlight();
    state.wikiFocusId = focusId || (active ? active.id : null);
    if (focusId === 'tip_peek_wiki') {
      const r = engine.emit('peek_intro_read');
      if (r.dismissed.length > 0 && r.unlocked.length > 0) {
        state.cueCooldownUntil = performance.now() + 1000;
      }
    } else if (focusId === 'demo_complete') {
      engine.emit('demo_complete_read');
    }
    // Keep unfinished task highlights alive across Wiki close/reopen until the task itself is done.
    engine.emit('tray_panel_opened', { id: 'wiki' });
    persist();
    renderWiki();
    syncUI();
  }

  function toggleWiki() {
    if (state.wikiOpen) {
      state.wikiOpen = false;
      state.wikiFocusId = null;
      syncUI();
    } else {
      openWiki(null);
    }
  }

  function renderSubpanel() {
    if (!state.activePanel || !state.trayOpen) {
      traySubpanel.classList.add('hidden');
      traySubpanel.innerHTML = '';
      return;
    }
    traySubpanel.classList.remove('hidden');

    if (state.activePanel === 'actions') {
      traySubpanel.innerHTML = '';
      const head = document.createElement('div');
      head.className = 'gh-sub-head';
      head.innerHTML = `<span>${state.currentScene === 'hub' ? 'Hub Actions' : 'Mission Actions'}</span><kbd>A</kbd>`;
      traySubpanel.appendChild(head);
      if (state.actionsEl) {
        traySubpanel.appendChild(state.actionsEl);
      } else {
        const empty = document.createElement('p');
        empty.className = 'muted';
        empty.textContent = 'No global actions for this view.';
        traySubpanel.appendChild(empty);
      }
      return;
    }

    if (state.activePanel === 'controls') {
      traySubpanel.innerHTML = `
        <div class="gh-sub-head"><span>Controls</span><kbd>C</kbd></div>
        <p class="muted" style="margin:0;font-size:11px;line-height:1.4;">An open Menu Tray uses its own control mode and pauses camera/game keys. Press <kbd>Tab</kbd> or <kbd>X</kbd> to return to World controls.</p>
        <div class="gh-key-grid">
          <kbd>Tab</kbd><span>Toggle Menu Tray (remembers last)</span>
          <kbd>A (Tray)</kbd><span>Global Actions</span>
          <kbd>W (Tray)</kbd><span>System Wiki</span>
          <kbd>S (Tray)</kbd><span>Settings</span>
          <kbd>X (Tray)</kbd><span>Clear open panels</span>
          <kbd>WASD</kbd><span>Pan camera (Tray closed)</span>
          <kbd>RMB / MMB</kbd><span>Orders / Orbit camera</span>
          <kbd>B / L</kbd><span>Spawn Drone / Linger</span>
          <kbd>M / R / U</kbd><span>Morph / Revert / Root</span>
          <kbd>V / G / X</kbd><span>Absorb / Deposit / Evacuate</span>
          <kbd>?</kbd><span>Read active tip in Wiki</span>
          <kbd>Esc</kbd><span>Close top layer</span>
        </div>
      `;
      return;
    }

    if (state.activePanel === 'settings') {
      traySubpanel.innerHTML = '';
      const head = document.createElement('div');
      head.className = 'gh-sub-head';
      head.innerHTML = '<span>Settings</span><kbd>S</kbd>';

      const anchorRow = document.createElement('div');
      anchorRow.className = 'gh-setting-row';
      const label = document.createElement('span');
      label.textContent = 'Menu edge';
      const seg = document.createElement('div');
      seg.className = 'gh-seg';
      for (const side of ['top', 'bottom', 'left', 'right']) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = side[0].toUpperCase() + side.slice(1);
        b.classList.toggle('active', state.anchor === side);
        b.onclick = () => {
          state.anchor = side;
          savePrefs({ anchor: state.anchor, hideNub: state.hideNub });
          syncUI();
        };
        seg.appendChild(b);
      }
      anchorRow.append(label, seg);

      const hideRow = document.createElement('label');
      hideRow.className = 'gh-check-row';
      const hideChk = document.createElement('input');
      hideChk.type = 'checkbox';
      hideChk.checked = state.hideNub;
      hideChk.onchange = () => {
        state.hideNub = hideChk.checked;
        savePrefs({ anchor: state.anchor, hideNub: state.hideNub });
        syncUI();
      };
      hideRow.append(hideChk, document.createTextNode(' Hide nub (Tab only)'));

      const btnRow = document.createElement('div');
      btnRow.className = 'gh-btn-row';

      const btnResetTips = document.createElement('button');
      btnResetTips.type = 'button';
      btnResetTips.textContent = 'Replay Tips';
      btnResetTips.onclick = () => {
        engine.reset();
        persist();
        syncUI();
      };

      const btnResetSave = document.createElement('button');
      btnResetSave.type = 'button';
      btnResetSave.className = 'danger';
      btnResetSave.textContent = 'Reset Save';
      btnResetSave.onclick = () => onResetSave();

      btnRow.append(btnResetTips, btnResetSave);
      traySubpanel.append(head, anchorRow, hideRow, btnRow);
    }
  }

  function renderWiki() {
    const snap = engine.getSnapshot();
    wikiCountEl.textContent = `${snap.unlocked.length} / ${snap.total} unlocked`;

    const tags = ['all', ...engine.getUnlockedTags()];
    wikiTagsEl.innerHTML = '';
    for (const tag of tags) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `gh-tag${state.wikiTag === tag ? ' active' : ''}`;
      b.textContent = tag;
      b.onclick = () => {
        state.wikiTag = tag;
        renderWiki();
      };
      wikiTagsEl.appendChild(b);
    }

    const active = getCurrentActiveHighlight();
    const focusedStillLive = state.wikiFocusId && engine.isHighlighted(state.wikiFocusId);
    const pinId = focusedStillLive ? state.wikiFocusId : (active ? active.id : state.wikiFocusId);
    const items = engine.queryTips({ tag: state.wikiTag, search: state.wikiSearch });
    wikiListEl.innerHTML = '';
    if (items.length === 0) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = 'No matching entries yet.';
      wikiListEl.appendChild(p);
      return;
    }

    // Keep oldest-first chronological order, floating only the active/focused entry to the top.
    const sorted = pinId
      ? [...items].sort((a, b) => (a.id === pinId ? -1 : b.id === pinId ? 1 : 0))
      : items;

    for (const item of sorted) {
      const isHighlighted = item.id === pinId && (item.id === state.wikiFocusId || engine.isHighlighted(item.id));
      const card = document.createElement('article');
      card.className = `gh-wiki-card${isHighlighted ? ' focused' : ''}`;
      card.innerHTML = `
        <div class="gh-wiki-card-head">
          <strong>${item.title}</strong>
          ${item.key ? `<kbd>${item.key}</kbd>` : ''}
        </div>
        <p>${item.summary}</p>
        <div class="gh-wiki-where">${item.where}</div>
        <div class="gh-wiki-card-tags">${item.tags.map((t) => `<span>${t}</span>`).join('')}</div>
      `;
      wikiListEl.appendChild(card);
    }
  }

  function syncUI() {
    root.classList.toggle('hidden', !state.visible);
    root.dataset.anchor = state.anchor;
    // Flip Wiki to the opposite horizontal edge whenever the nub lives on the right.
    wiki.dataset.side = state.anchor === 'right' ? 'left' : 'right';

    nub.classList.toggle('is-hidden', state.hideNub);
    nub.classList.toggle('is-open', state.trayOpen);
    tray.classList.toggle('is-open', state.trayOpen);
    wiki.classList.toggle('is-open', state.wikiOpen);

    btnActions.classList.toggle('active', state.trayOpen && state.activePanel === 'actions');
    btnControls.classList.toggle('active', state.trayOpen && state.activePanel === 'controls');
    btnWiki.classList.toggle('active', state.wikiOpen);
    btnSettings.classList.toggle('active', state.trayOpen && state.activePanel === 'settings');

    renderSubpanel();
    if (state.wikiOpen) renderWiki();
  }

  nub.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleTray();
  });

  function onKeyDown(e) {
    if (!state.visible) return;
    if (e.code === 'Tab') {
      e.preventDefault();
      e.stopImmediatePropagation();
      toggleTray();
      return;
    }
    if (e.code === 'Escape') {
      if (state.wikiOpen) {
        e.stopImmediatePropagation();
        state.wikiOpen = false;
        state.wikiFocusId = null;
        syncUI();
      } else if (state.activePanel) {
        e.stopImmediatePropagation();
        state.lastPanel = state.activePanel;
        state.activePanel = null;
        syncUI();
      } else if (state.trayOpen) {
        e.stopImmediatePropagation();
        closeTray();
      }
      return;
    }
    if (isTypingTarget(e.target)) return;

    if (e.key === '?') {
      e.preventDefault();
      e.stopImmediatePropagation();
      const active = getCurrentActiveHighlight();
      if (active) openWiki(active.id);
      else toggleWiki();
      return;
    }

    if (state.trayOpen) {
      if (e.code === 'KeyA') {
        e.preventDefault();
        e.stopImmediatePropagation();
        toggleSubpanel('actions');
      } else if (e.code === 'KeyC') {
        e.preventDefault();
        e.stopImmediatePropagation();
        toggleSubpanel('controls');
      } else if (e.code === 'KeyW') {
        e.preventDefault();
        e.stopImmediatePropagation();
        toggleWiki();
      } else if (e.code === 'KeyS') {
        e.preventDefault();
        e.stopImmediatePropagation();
        toggleSubpanel('settings');
      } else if (e.code === 'KeyX') {
        e.preventDefault();
        e.stopImmediatePropagation();
        clearOpenPanels();
      }
    }
  }
  // Clicking on the world canvas closes an open Master Tray so game hotkeys never stay quietly blocked.
  function onOutsidePointerDown(e) {
    if (!state.visible || !state.trayOpen) return;
    const t = e.target;
    if (tray.contains(t) || nub.contains(t) || wiki.contains(t) || cueChip.contains(t)) return;
    closeTray();
  }
  window.addEventListener('pointerdown', onOutsidePointerDown);
  window.addEventListener('keydown', onKeyDown);

  let rafId = 0;
  let destroyed = false;

  function collectObstacles() {
    const out = [];
    const candidates = [
      state.trayOpen ? trayBar : null,
      state.trayOpen && !traySubpanel.classList.contains('hidden') ? traySubpanel : null,
      state.wikiOpen ? wiki : null,
      document.querySelector('.hud-dock'),
      document.querySelector('.res-stack'),
    ];
    for (const node of candidates) {
      if (!node) continue;
      const r = node.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) out.push(r);
    }
    return out;
  }

  function applyRingRect(rect, vw, vh) {
    const pad = 6;
    const x = Math.max(2, rect.left - pad);
    const y = Math.max(2, rect.top - pad);
    const right = Math.min(vw - 2, rect.left + rect.width + pad);
    const bottom = Math.min(vh - 2, rect.top + rect.height + pad);
    cueRing.style.transform = `translate(${x}px, ${y}px)`;
    cueRing.style.width = `${Math.max(8, right - x)}px`;
    cueRing.style.height = `${Math.max(8, bottom - y)}px`;
  }

  function tickHighlight() {
    if (destroyed) return;
    if (!state.visible) {
      cueLayer.classList.add('hidden');
      rafId = requestAnimationFrame(tickHighlight);
      return;
    }

    if (performance.now() < state.cueCooldownUntil) {
      cueLayer.classList.add('hidden');
      state.lastCueKey = '';
      rafId = requestAnimationFrame(tickHighlight);
      return;
    }

    const active = getCurrentActiveHighlight();
    if (!active) {
      cueLayer.classList.add('hidden');
      state.lastCueKey = '';
      rafId = requestAnimationFrame(tickHighlight);
      return;
    }

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let label = active.cueLabel || active.title;
    let rect = null;
    let ringOnChip = false;

    if (active.focusWiki) {
      if (state.trayOpen) {
        const r = btnWiki.getBoundingClientRect();
        if (r.width >= 2 && r.height >= 2) rect = r;
        label = `Read: ${active.title}`;
      } else {
        // Place the tip chip beside the Menu nub and highlight the chip itself so `?` is unmistakable.
        const anchorRect = !state.hideNub
          ? nub.getBoundingClientRect()
          : { left: vw * 0.5 - 40, top: 10, width: 80, height: 24, right: vw * 0.5 + 40, bottom: 34 };
        cueLayer.classList.remove('hidden');
        cueText.textContent = label;
        placeChipAvoidRects(cueChip, anchorRect, collectObstacles(), vw, vh);
        rect = cueChip.getBoundingClientRect();
        ringOnChip = true;
      }
    } else if (active.inControls) {
      if (state.trayOpen) {
        const r = btnControls.getBoundingClientRect();
        if (r.width >= 2 && r.height >= 2) rect = r;
        label = `Open Controls [C]`;
      } else if (!state.hideNub) {
        const r = nub.getBoundingClientRect();
        if (r.width >= 2 && r.height >= 2) rect = r;
        label = `Tab -> Controls: Camera & RMB`;
      }
    } else if (active.inActions) {
      if (state.trayOpen && state.activePanel === 'actions') {
        const getter = state.targets.get(active.id);
        const el = getter ? getter() : null;
        if (el && !el.classList.contains('hidden')) {
          const r = el.getBoundingClientRect();
          if (r.width >= 2 && r.height >= 2) rect = r;
        }
      } else if (state.trayOpen) {
        const r = btnActions.getBoundingClientRect();
        if (r.width >= 2 && r.height >= 2) rect = r;
        label = `Actions [A] -> ${label}`;
      } else if (!state.hideNub) {
        const r = nub.getBoundingClientRect();
        if (r.width >= 2 && r.height >= 2) rect = r;
        label = `Tab -> Actions: ${label}`;
      }
    } else {
      const getter = state.targets.get(active.id);
      const targetEl = getter ? getter() : null;
      if (targetEl && !targetEl.classList.contains('hidden')) {
        const r = targetEl.getBoundingClientRect();
        if (r.width >= 2 && r.height >= 2) rect = r;
      }
      if (!rect && !state.hideNub && !state.trayOpen) {
        const r = nub.getBoundingClientRect();
        if (r.width >= 2 && r.height >= 2) rect = r;
      }
    }

    if (!rect) {
      cueLayer.classList.add('hidden');
      rafId = requestAnimationFrame(tickHighlight);
      return;
    }

    cueLayer.classList.remove('hidden');
    applyRingRect(rect, vw, vh);
    if (!ringOnChip) {
      cueText.textContent = label;
      placeChipAvoidRects(cueChip, rect, collectObstacles(), vw, vh);
    }

    const cueKey = `${active.id}:${state.currentScene}:${state.trayOpen ? 1 : 0}:${state.activePanel || ''}:${Math.round(rect.left)}:${Math.round(rect.top)}`;
    if (cueKey !== state.lastCueKey) {
      state.lastCueKey = cueKey;
      cueRing.classList.remove('is-animating');
      void cueRing.offsetWidth;
      cueRing.classList.add('is-animating');
    }

    rafId = requestAnimationFrame(tickHighlight);
  }

  rafId = requestAnimationFrame(tickHighlight);

  return {
    setVisible(show) {
      state.visible = Boolean(show);
      syncUI();
    },
    setScene(sceneKey, targetMap = {}, actionsEl = null) {
      state.currentScene = sceneKey;
      state.actionsEl = actionsEl || null;
      // Always start a newly entered Hub or Mission with the Master Tray closed.
      state.trayOpen = false;
      state.activePanel = null;
      state.wikiOpen = false;
      state.wikiFocusId = null;
      state.targets.clear();
      for (const [id, fn] of Object.entries(targetMap)) {
        state.targets.set(id, typeof fn === 'function' ? fn : () => fn);
      }
      state.lastCueKey = '';
      syncUI();
    },
    emit(type, payload = {}) {
      const res = engine.emit(type, payload);
      if (res.dismissed.length > 0 && res.unlocked.length > 0) {
        // Brief 1s breathing room between cues prevents accidental double-click skips.
        state.cueCooldownUntil = performance.now() + 1000;
      }
      if (res.unlocked.length > 0 || res.dismissed.length > 0) {
        // Keep an already-open Wiki aligned with the newly active step instead of pinning a finished one.
        if (state.wikiFocusId && res.dismissed.includes(state.wikiFocusId)) {
          const nextActive = getCurrentActiveHighlight();
          state.wikiFocusId = nextActive ? nextActive.id : null;
        } else if (res.unlocked.length > 0 && state.wikiOpen) {
          const nextActive = getCurrentActiveHighlight();
          if (nextActive) state.wikiFocusId = nextActive.id;
        }
        persist();
        syncUI();
      }
      return res;
    },
    resetGuide() {
      engine.reset();
      state.wikiOpen = false;
      state.activePanel = null;
      state.lastPanel = null;
      state.trayOpen = false;
      state.cueCooldownUntil = 0;
      persist();
      syncUI();
    },
    exportState: () => engine.exportState(),
    isTrayOpen: () => state.trayOpen,
    destroy() {
      destroyed = true;
      cancelAnimationFrame(rafId);
      window.removeEventListener('pointerdown', onOutsidePointerDown);
      window.removeEventListener('keydown', onKeyDown);
      root.remove();
    },
  };
}
