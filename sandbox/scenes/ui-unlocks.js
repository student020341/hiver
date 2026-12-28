// Clear-glass sandbox scene for tuning sparse-first UI, persistent edge nub,
// neutral closing-ring unlock cues, mixed mouse/keybind parity, and slide-in System Wiki.

import { EntityKind } from '../../core/ecs.js';
import { HEX_RADIUS } from '../../core/hex.js';
import { expandMapTiles } from '../../core/map.js';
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
import { createWorldRenderer, appendCircleLines } from '../../core/renderer.js';
import { createUnlockEngine } from '../../core/unlocks.js';

const UNLOCK_ENTRIES = [
  {
    id: 'master_tray',
    title: 'Master Tray',
    group: 'ui',
    tags: ['ui', 'controls'],
    key: 'Tab',
    summary: 'The single doorway to every control. Press Tab, hover, or click the edge nub to slide it out.',
    where: 'Edge nub (Bottom / Top / Left — configurable in Settings).',
    unlockOn: { type: 'initial' },
    dismissOn: { type: 'event', event: 'tray_opened' },
    cueLabel: 'Click or Tab',
  },
  {
    id: 'controls',
    title: 'Camera & Controls',
    group: 'controls',
    tags: ['controls'],
    key: 'C',
    summary: 'Pan with WASD, drag with middle/right mouse to orbit, and scroll to zoom. Press C or click Controls for the quick sheet.',
    where: 'Master Tray -> Controls [C]',
    unlockOn: { type: 'event', event: 'tray_opened' },
    dismissOn: { type: 'event', event: 'controls_used' },
    cueLabel: 'C or move camera',
  },
  {
    id: 'inspect_hive',
    title: 'Hive Peek',
    group: 'world',
    tags: ['world', 'controls'],
    key: 'I',
    summary: 'No permanent tooltip clutter — click the Hive (or press I) to peek its status right beside it. Click again or press Esc to close.',
    where: 'Click Hive in world or Master Tray -> Inspect [I]',
    unlockOn: { type: 'event', event: 'controls_used' },
    dismissOn: { type: 'event', event: 'hive_inspected' },
    cueLabel: 'Click Hive or I',
  },
  {
    id: 'wiki',
    title: 'System Wiki',
    group: 'ui',
    tags: ['ui', 'reference'],
    key: 'W',
    summary: 'Every unlocked tip archives here. Filter by tag or search anytime without crowding the live screen. Press ? on any active highlight to jump straight to its entry.',
    where: 'Master Tray -> Wiki [W], or ? during any unlock cue',
    unlockOn: { type: 'event', event: 'hive_inspected' },
    dismissOn: { type: 'event', event: 'wiki_opened' },
    cueLabel: 'W or ?',
  },
  {
    id: 'settings',
    title: 'Layout & Lab Settings',
    group: 'ui',
    tags: ['ui', 'settings'],
    key: 'S',
    summary: 'Move the nub between Bottom, Top, or Left, hide it entirely for pure Tab-only glass, replay unlock rings, or reset the intro sequence.',
    where: 'Master Tray -> Settings [S]',
    unlockOn: { type: 'event', event: 'wiki_opened' },
    dismissOn: { type: 'event', event: 'settings_opened' },
    cueLabel: 'S',
  },
];

// Detect text inputs so single-letter shortcuts never hijack search typing.
function isTypingTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

// Mount the clear-glass UI & unlock sandbox scene.
export async function mountUiUnlocksScene({ container, map, assets, ports = {} }) {
  const onStatus = ports.onStatus || (() => {});

  // Hide the outer sandbox bar while this scene owns the viewport.
  document.body.classList.add('ux-fullscreen');

  const engine = createUnlockEngine(UNLOCK_ENTRIES);
  const state = {
    trayOpen: false,
    trayPinned: false,
    activePanel: null, // 'controls' | 'settings' | null
    wikiOpen: false,
    wikiTag: 'all',
    wikiSearch: '',
    wikiFocusId: null,
    hivePeekOpen: false,
    nubAnchor: 'bottom', // 'bottom' | 'top' | 'left' | 'right'
    hideNub: false,
    cueAnimSeq: 0,
    lastCueKey: '',
  };

  const root = document.createElement('div');
  root.className = 'scene-root ux-root';
  root.dataset.anchor = state.nubAnchor;

  const canvas = document.createElement('canvas');
  canvas.className = 'scene-canvas';
  root.appendChild(canvas);

  // Subtle single persistent edge nub (hideable in Settings for pure Tab-only play).
  const nub = document.createElement('button');
  nub.type = 'button';
  nub.className = 'ux-nub';
  nub.setAttribute('aria-label', 'Open Master Tray (Tab)');
  nub.innerHTML = '<span class="ux-nub-dot"></span><span class="ux-nub-label">Menu</span><kbd>Tab</kbd>';

  // Slide-out Master Tray anchored to the same edge as the nub.
  const tray = document.createElement('aside');
  tray.className = 'ux-tray';
  tray.setAttribute('aria-label', 'Master Tray');

  const trayBar = document.createElement('div');
  trayBar.className = 'ux-tray-bar';

  const trayActions = document.createElement('div');
  trayActions.className = 'ux-tray-actions';

  const traySubpanel = document.createElement('div');
  traySubpanel.className = 'ux-tray-subpanel hidden';

  const trayButtons = new Map();
  function makeTrayButton(id, label, key, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ux-tray-btn hidden';
    btn.innerHTML = `<span>${label}</span><kbd>${key}</kbd>`;
    btn.onclick = onClick;
    trayButtons.set(id, btn);
    trayActions.appendChild(btn);
    return btn;
  }

  makeTrayButton('controls', 'Controls', 'C', () => toggleSubpanel('controls'));
  makeTrayButton('inspect_hive', 'Inspect Hive', 'I', () => toggleHivePeek());
  makeTrayButton('wiki', 'Wiki', 'W', () => toggleWiki());
  makeTrayButton('settings', 'Settings', 'S', () => toggleSubpanel('settings'));

  const btnTrayClose = document.createElement('button');
  btnTrayClose.type = 'button';
  btnTrayClose.className = 'ux-tray-close';
  btnTrayClose.title = 'Close tray (Tab / Esc)';
  btnTrayClose.textContent = '×';
  btnTrayClose.onclick = () => closeTray();

  trayBar.append(trayActions, btnTrayClose);
  tray.append(traySubpanel, trayBar);

  // Brief context peek card anchored to the Hive when inspected.
  const hivePeek = document.createElement('div');
  hivePeek.className = 'ux-peek hidden';
  hivePeek.innerHTML = `
    <div class="ux-peek-head">
      <strong>Hub Hive</strong>
      <button type="button" class="ux-icon-btn" data-role="close" aria-label="Close peek">×</button>
    </div>
    <p class="ux-peek-body">Living colony core. Serves as the spatial anchor for this clear-glass sandbox.</p>
    <div class="ux-peek-meta"><span>State: Rooted</span><span>Key: I</span></div>
  `;
  hivePeek.querySelector('[data-role="close"]').onclick = () => {
    state.hivePeekOpen = false;
    syncUI();
  };

  // Slide-in System Wiki drawer (off-screen right edge).
  const wiki = document.createElement('aside');
  wiki.className = 'ux-wiki';
  wiki.setAttribute('aria-label', 'System Wiki');
  wiki.innerHTML = `
    <div class="ux-wiki-head">
      <div>
        <h2>System Wiki</h2>
        <span class="ux-wiki-count muted">0 unlocked</span>
      </div>
      <button type="button" class="ux-icon-btn" data-role="close" aria-label="Close wiki">×</button>
    </div>
    <input type="search" class="ux-wiki-search" placeholder="Search unlocked tips…" aria-label="Search wiki" />
    <div class="ux-wiki-tags"></div>
    <div class="ux-wiki-list"></div>
    <div class="ux-wiki-foot muted">Esc or W closes · ? jumps from active highlight</div>
  `;
  const wikiCountEl = wiki.querySelector('.ux-wiki-count');
  const wikiSearchEl = wiki.querySelector('.ux-wiki-search');
  const wikiTagsEl = wiki.querySelector('.ux-wiki-tags');
  const wikiListEl = wiki.querySelector('.ux-wiki-list');
  wiki.querySelector('[data-role="close"]').onclick = () => {
    state.wikiOpen = false;
    state.wikiFocusId = null;
    syncUI();
  };
  wikiSearchEl.oninput = () => {
    state.wikiSearch = wikiSearchEl.value;
    renderWiki();
  };

  // Dedicated neutral closing-ring highlight layer glued to the active target rect.
  const cueLayer = document.createElement('div');
  cueLayer.className = 'ux-cue-layer hidden';

  const cueRing = document.createElement('div');
  cueRing.className = 'ux-cue-ring';

  const cueChip = document.createElement('div');
  cueChip.className = 'ux-cue-chip';
  const cueText = document.createElement('span');
  const cuePeekBtn = document.createElement('button');
  cuePeekBtn.type = 'button';
  cuePeekBtn.className = 'ux-cue-peek';
  cuePeekBtn.title = 'Open Wiki entry (?)';
  cuePeekBtn.textContent = '?';
  cuePeekBtn.onclick = (e) => {
    e.stopPropagation();
    const active = engine.getActiveHighlight();
    if (active) openWiki(active.id);
  };
  cueChip.append(cueText, cuePeekBtn);
  cueLayer.append(cueRing, cueChip);

  // Brief passive toast for non-blocking feedback (e.g. reset / unlock all).
  const toast = document.createElement('div');
  toast.className = 'ux-toast hidden';
  let toastTimer = 0;
  function showToast(msg) {
    toast.textContent = msg;
    toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add('hidden'), 1800);
  }

  root.append(nub, tray, hivePeek, wiki, cueLayer, toast);
  container.appendChild(root);

  // Set up WebGPU renderer showing just the quiet hex patch and breathing Hive.
  const renderer = await createWorldRenderer(canvas, (msg) => onStatus(`GPU error: ${msg}`));
  const tileMap = expandMapTiles(map);
  const hiveModel = normalizeModel(assets.hive);
  renderer.setTerrain(tileMap, 0.965);
  renderer.registerMesh(EntityKind.HIVE, hiveModel, { scale: 1.15, brightness: 0.92 });

  const hiveBuf = new Float32Array(8);
  hiveBuf[0] = 0;
  hiveBuf[1] = 0;
  hiveBuf[2] = 0;
  hiveBuf[3] = 0.25;
  hiveBuf[4] = 0;
  hiveBuf[5] = 0;
  hiveBuf[6] = 0;
  hiveBuf[7] = 0;

  const camera = createRtsCamera({
    target: [0, 0, 0],
    yaw: 0.45,
    pitch: 0.9,
    dist: 8.6,
    minDist: 4.5,
    maxDist: 18,
    boundsRadius: 5.5,
  });

  function isCameraEnabled() {
    return engine.isUnlocked('controls');
  }

  function noteCameraActivity() {
    if (!isCameraEnabled()) return;
    handleEmit('controls_used');
  }

  function openTray() {
    state.trayOpen = true;
    state.trayPinned = true;
    handleEmit('tray_opened');
    syncUI();
  }

  function closeTray() {
    state.trayOpen = false;
    state.trayPinned = false;
    state.activePanel = null;
    syncUI();
  }

  function toggleTray() {
    if (state.trayOpen) {
      closeTray();
    } else {
      openTray();
    }
  }

  function toggleSubpanel(panelId) {
    if (!engine.isUnlocked(panelId)) return;
    if (!state.trayOpen) openTray();
    state.activePanel = state.activePanel === panelId ? null : panelId;
    if (panelId === 'controls' && state.activePanel === 'controls') {
      handleEmit('controls_used');
    }
    if (panelId === 'settings' && state.activePanel === 'settings') {
      handleEmit('settings_opened');
    }
    syncUI();
  }

  function toggleHivePeek() {
    if (!engine.isUnlocked('inspect_hive')) return;
    state.hivePeekOpen = !state.hivePeekOpen;
    if (state.hivePeekOpen) handleEmit('hive_inspected');
    syncUI();
  }

  function openWiki(focusId = null) {
    // Allow `?` quick peek even before `wiki` itself has unlocked.
    if (!focusId && !engine.isUnlocked('wiki')) return;
    state.wikiOpen = true;
    state.wikiFocusId = focusId;
    if (engine.isUnlocked('wiki')) handleEmit('wiki_opened');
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

  function handleEmit(type, payload = {}) {
    const res = engine.emit(type, payload);
    if (res.unlocked.length > 0 || res.dismissed.length > 0) {
      syncUI();
    }
  }

  function replayIntro() {
    engine.reset();
    state.trayOpen = false;
    state.trayPinned = false;
    state.activePanel = null;
    state.wikiOpen = false;
    state.wikiFocusId = null;
    state.wikiTag = 'all';
    state.wikiSearch = '';
    wikiSearchEl.value = '';
    state.hivePeekOpen = false;
    camera.target = [0, 0, 0];
    camera.yaw = 0.45;
    camera.pitch = 0.9;
    camera.dist = 8.6;
    state.lastCueKey = '';
    syncUI();
    showToast('Intro reset — start with Tab or click the nub.');
  }

  function renderSubpanel() {
    if (!state.activePanel || !state.trayOpen) {
      traySubpanel.classList.add('hidden');
      traySubpanel.innerHTML = '';
      return;
    }
    traySubpanel.classList.remove('hidden');

    if (state.activePanel === 'controls') {
      traySubpanel.innerHTML = `
        <div class="ux-sub-head"><span>Controls</span><kbd>C</kbd></div>
        <div class="ux-key-grid">
          <kbd>Tab</kbd><span>Toggle Tray context</span>
          <kbd>WASD</kbd><span>Pan camera (Tray closed)</span>
          <kbd>RMB / MMB</kbd><span>Orbit camera</span>
          <kbd>Wheel</kbd><span>Zoom</span>
          <kbd>Click Hive / I</kbd><span>Peek Hive</span>
          <kbd>W (Tray) / K</kbd><span>System Wiki</span>
          <kbd>S (Tray)</kbd><span>Settings</span>
          <kbd>?</kbd><span>Peek active highlight</span>
          <kbd>Esc</kbd><span>Close top layer</span>
          <kbd>Shift+R</kbd><span>Replay intro</span>
        </div>
      `;
      return;
    }

    if (state.activePanel === 'settings') {
      traySubpanel.innerHTML = '';
      const head = document.createElement('div');
      head.className = 'ux-sub-head';
      head.innerHTML = '<span>Settings &amp; Lab</span><kbd>S</kbd>';

      const anchorRow = document.createElement('div');
      anchorRow.className = 'ux-setting-row';
      const anchorLabel = document.createElement('span');
      anchorLabel.textContent = 'Nub edge';
      const seg = document.createElement('div');
      seg.className = 'ux-seg';
      for (const side of ['bottom', 'top', 'left', 'right']) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = side[0].toUpperCase() + side.slice(1);
        b.classList.toggle('active', state.nubAnchor === side);
        b.onclick = () => {
          state.nubAnchor = side;
          root.dataset.anchor = side;
          syncUI();
        };
        seg.appendChild(b);
      }
      anchorRow.append(anchorLabel, seg);

      const hideRow = document.createElement('label');
      hideRow.className = 'ux-check-row';
      const hideChk = document.createElement('input');
      hideChk.type = 'checkbox';
      hideChk.checked = state.hideNub;
      hideChk.onchange = () => {
        state.hideNub = hideChk.checked;
        syncUI();
        if (state.hideNub) showToast('Nub hidden — press Tab anytime to summon Tray.');
      };
      hideRow.append(hideChk, document.createTextNode(' Hide nub (Tab only)'));

      const actionsRow = document.createElement('div');
      actionsRow.className = 'ux-btn-row';

      const btnReplayCue = document.createElement('button');
      btnReplayCue.type = 'button';
      btnReplayCue.textContent = 'Replay ring';
      btnReplayCue.onclick = () => {
        const targetId = engine.isUnlocked('settings') ? 'settings' : 'master_tray';
        engine.replayCue(targetId);
        state.lastCueKey = '';
        syncUI();
      };

      const btnUnlockAll = document.createElement('button');
      btnUnlockAll.type = 'button';
      btnUnlockAll.textContent = 'Unlock all';
      btnUnlockAll.onclick = () => {
        engine.unlockAll();
        syncUI();
        showToast('All entries unlocked.');
      };

      const btnResetIntro = document.createElement('button');
      btnResetIntro.type = 'button';
      btnResetIntro.textContent = 'Replay intro';
      btnResetIntro.onclick = () => replayIntro();

      const linkLauncher = document.createElement('a');
      linkLauncher.className = 'btn-link';
      linkLauncher.href = './';
      linkLauncher.textContent = 'Launcher';

      actionsRow.append(btnReplayCue, btnUnlockAll, btnResetIntro, linkLauncher);
      traySubpanel.append(head, anchorRow, hideRow, actionsRow);
    }
  }

  function renderWiki() {
    const unlockedCount = engine.getSnapshot().unlocked.length;
    const totalCount = engine.getSnapshot().total;
    wikiCountEl.textContent = `${unlockedCount} / ${totalCount} unlocked`;

    const tags = ['all', ...engine.getUnlockedTags()];
    wikiTagsEl.innerHTML = '';
    for (const tag of tags) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `ux-tag${state.wikiTag === tag ? ' active' : ''}`;
      b.textContent = tag;
      b.onclick = () => {
        state.wikiTag = tag;
        renderWiki();
      };
      wikiTagsEl.appendChild(b);
    }

    const items = engine.queryTips({ tag: state.wikiTag, search: state.wikiSearch });
    wikiListEl.innerHTML = '';
    if (items.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = 'No matching unlocked entries.';
      wikiListEl.appendChild(empty);
      return;
    }

    for (const item of items) {
      const card = document.createElement('article');
      card.className = `ux-wiki-card${state.wikiFocusId === item.id ? ' focused' : ''}`;
      card.innerHTML = `
        <div class="ux-wiki-card-head">
          <strong>${item.title}</strong>
          ${item.key ? `<kbd>${item.key}</kbd>` : ''}
        </div>
        <p>${item.summary}</p>
        <div class="ux-wiki-where">${item.where}</div>
        <div class="ux-wiki-card-tags">${item.tags.map((t) => `<span>${t}</span>`).join('')}</div>
      `;
      wikiListEl.appendChild(card);
    }
  }

  function syncUI() {
    root.dataset.anchor = state.nubAnchor;
    nub.classList.toggle('is-hidden', state.hideNub);
    nub.classList.toggle('is-open', state.trayOpen);
    tray.classList.toggle('is-open', state.trayOpen);
    wiki.classList.toggle('is-open', state.wikiOpen);
    hivePeek.classList.toggle('hidden', !state.hivePeekOpen);

    for (const [id, btn] of trayButtons.entries()) {
      const unlocked = engine.isUnlocked(id);
      btn.classList.toggle('hidden', !unlocked);
      const isActive =
        (id === 'controls' && state.activePanel === 'controls') ||
        (id === 'settings' && state.activePanel === 'settings') ||
        (id === 'inspect_hive' && state.hivePeekOpen) ||
        (id === 'wiki' && state.wikiOpen);
      btn.classList.toggle('active', isActive);
    }

    renderSubpanel();
    if (state.wikiOpen) renderWiki();

    const active = engine.getActiveHighlight();
    const snap = engine.getSnapshot();
    if (active) {
      onStatus(`Unlocked: ${active.title} (${snap.unlocked.length}/${snap.total})`);
    } else {
      onStatus(`Clear glass (${snap.unlocked.length}/${snap.total} unlocked)`);
    }
  }

  // Click-to-toggle so mouse and Tab control the Master Tray identically.
  nub.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleTray();
  });

  // Project a world point to viewport pixel coordinates for the Hive peek & ring tracking.
  function projectWorldToScreen(worldPos, width, height, viewProj) {
    const [x, y, z] = worldPos;
    const cx = viewProj[0] * x + viewProj[4] * y + viewProj[8] * z + viewProj[12];
    const cy = viewProj[1] * x + viewProj[5] * y + viewProj[9] * z + viewProj[13];
    const cw = viewProj[3] * x + viewProj[7] * y + viewProj[11] * z + viewProj[15];
    if (cw <= 1e-4) return null;
    return {
      x: ((cx / cw) * 0.5 + 0.5) * width,
      y: (0.5 - (cy / cw) * 0.5) * height,
    };
  }

  // Resolve the current highlight target rect (DOM element or projected Hive screen box).
  function getHighlightTarget(active, width, height, viewProj) {
    if (!active) return null;
    if (active.id === 'master_tray') {
      if (state.hideNub) return null;
      const r = nub.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height, label: active.cueLabel };
    }
    if (active.id === 'inspect_hive') {
      const pt = projectWorldToScreen([0, 0.55, 0], width, height, viewProj);
      if (pt && (!state.trayOpen || !trayButtons.get('inspect_hive'))) {
        const size = Math.max(76, Math.min(130, 920 / camera.dist));
        return { left: pt.x - size / 2, top: pt.y - size / 2, width: size, height: size, label: active.cueLabel };
      }
      if (state.trayOpen) {
        const r = trayButtons.get('inspect_hive').getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height, label: active.cueLabel };
      }
      if (pt) {
        const size = Math.max(76, Math.min(130, 920 / camera.dist));
        return { left: pt.x - size / 2, top: pt.y - size / 2, width: size, height: size, label: active.cueLabel };
      }
      return null;
    }

    const btn = trayButtons.get(active.id);
    if (btn && !btn.classList.contains('hidden')) {
      if (state.trayOpen) {
        const r = btn.getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height, label: active.cueLabel };
      }
      if (!state.hideNub) {
        const r = nub.getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height, label: `Tab · ${active.title}` };
      }
    }
    return null;
  }

  // Keep the closing-ring reticle glued to the live DOM/world target each frame.
  function updateCueOverlay(width, height, viewProj) {
    const active = engine.getActiveHighlight();
    const target = getHighlightTarget(active, width, height, viewProj);
    if (!target || target.width < 2 || target.height < 2) {
      cueLayer.classList.add('hidden');
      return;
    }

    cueLayer.classList.remove('hidden');
    const pad = 6;
    // Clamp the highlight outline inside the viewport so edge nubs never clip their border.
    const x = Math.max(2, target.left - pad);
    const y = Math.max(2, target.top - pad);
    const right = Math.min(width - 2, target.left + target.width + pad);
    const bottom = Math.min(height - 2, target.top + target.height + pad);
    const w = Math.max(8, right - x);
    const h = Math.max(8, bottom - y);

    cueRing.style.transform = `translate(${x}px, ${y}px)`;
    cueRing.style.width = `${w}px`;
    cueRing.style.height = `${h}px`;

    // Position the micro-label cleanly clear of edges and open tray subpanels.
    cueText.textContent = target.label || '';
    const nearTop = y < 56;
    const nearBottom = y + h > height - 56;
    const nearLeft = x < 90;
    const nearRight = x + w > width - 90;
    let chipX = x + w / 2;
    let chipY = nearTop ? y + h + 10 : y - 10;
    let chipTransform = nearTop ? 'translate(-50%, 0)' : 'translate(-50%, -100%)';
    if (nearLeft) {
      chipX = x + w + 12;
      chipY = y + h / 2;
      chipTransform = 'translate(0, -50%)';
    } else if (nearRight) {
      chipX = x - 12;
      chipY = y + h / 2;
      chipTransform = 'translate(-100%, -50%)';
    } else if (nearBottom && !nearTop) {
      chipY = y - 12;
      chipTransform = 'translate(-50%, -100%)';
    }
    // Nudge chip below the Hive ring when the tray subpanel occupies the bottom center.
    if (active.id === 'inspect_hive' && state.trayOpen && state.activePanel && state.nubAnchor === 'bottom') {
      chipX = x + w / 2;
      chipY = y + h + 10;
      chipTransform = 'translate(-50%, 0)';
    }
    cueChip.style.left = `${chipX}px`;
    cueChip.style.top = `${chipY}px`;
    cueChip.style.transform = chipTransform;

    const cueKey = `${active.id}:${engine.getSnapshot().unlocked.length}:${state.trayOpen ? 1 : 0}:${state.nubAnchor}`;
    if (cueKey !== state.lastCueKey) {
      state.lastCueKey = cueKey;
      cueRing.classList.remove('is-animating');
      void cueRing.offsetWidth;
      cueRing.classList.add('is-animating');
    }
  }

  // Keep the Hive peek anchored just beside the Hive in screen space.
  function updateHivePeekPosition(width, height, viewProj) {
    if (!state.hivePeekOpen) return;
    const pt = projectWorldToScreen([0, 0.85, 0], width, height, viewProj);
    if (!pt) return;
    const px = Math.min(width - 250, Math.max(16, pt.x + 56));
    const py = Math.min(height - 150, Math.max(16, pt.y - 44));
    hivePeek.style.left = `${px}px`;
    hivePeek.style.top = `${py}px`;
  }

  // Direct world click to inspect the Hive (respects clear-first lock before step 2).
  const input = createInputController(canvas, {
    onZoom: (delta) => {
      if (!isCameraEnabled()) return;
      zoomRtsCamera(camera, delta);
      noteCameraActivity();
    },
    onOrbit: (dx, dy) => {
      if (!isCameraEnabled()) return;
      orbitRtsCamera(camera, dx, dy);
      noteCameraActivity();
    },
    onClick: (px, py) => {
      if (!engine.isUnlocked('inspect_hive')) return;
      const rect = canvas.getBoundingClientRect();
      const aspect = Math.max(1, rect.width) / Math.max(1, rect.height);
      const { invViewProj } = getCameraMatrices(camera, aspect, false);
      const hit = screenToGround(px, py, rect.width, rect.height, invViewProj, 0);
      if (hit && Math.hypot(hit[0], hit[2]) <= 1.25) {
        toggleHivePeek();
      } else if (state.hivePeekOpen) {
        state.hivePeekOpen = false;
        syncUI();
      }
    },
  });

  // Keyboard shortcuts paired 1:1 with mouse actions for mix-and-match navigation.
  function onKeyDown(e) {
    if (e.code === 'Tab') {
      e.preventDefault();
      toggleTray();
      return;
    }
    if (e.code === 'Escape') {
      if (state.wikiOpen) {
        state.wikiOpen = false;
        state.wikiFocusId = null;
        syncUI();
      } else if (state.hivePeekOpen) {
        state.hivePeekOpen = false;
        syncUI();
      } else if (state.activePanel) {
        state.activePanel = null;
        syncUI();
      } else if (state.trayOpen) {
        closeTray();
      }
      return;
    }
    if (e.shiftKey && e.code === 'KeyR' && !isTypingTarget(e.target)) {
      e.preventDefault();
      replayIntro();
      return;
    }
    if (isTypingTarget(e.target)) return;

    if (e.key === '?') {
      e.preventDefault();
      const active = engine.getActiveHighlight();
      if (active) {
        openWiki(active.id);
      } else if (engine.isUnlocked('wiki')) {
        toggleWiki();
      }
      return;
    }
    if (e.code === 'KeyC' && engine.isUnlocked('controls')) {
      e.preventDefault();
      toggleSubpanel('controls');
      return;
    }
    if (e.code === 'KeyI' && engine.isUnlocked('inspect_hive')) {
      e.preventDefault();
      toggleHivePeek();
      return;
    }

    // Tray context: single-letter keys operate the open Master Tray directly.
    if (state.trayOpen) {
      if (e.code === 'KeyW' && engine.isUnlocked('wiki')) {
        e.preventDefault();
        toggleWiki();
        return;
      }
      if (e.code === 'KeyS' && engine.isUnlocked('settings')) {
        e.preventDefault();
        toggleSubpanel('settings');
        return;
      }
    }

    // World context fallbacks (keep WASD free for camera pan when tray is closed).
    if (e.code === 'KeyK' && engine.isUnlocked('wiki')) {
      e.preventDefault();
      toggleWiki();
      return;
    }
    if (e.shiftKey && e.code === 'KeyW' && engine.isUnlocked('wiki')) {
      e.preventDefault();
      toggleWiki();
      return;
    }
    if (e.shiftKey && e.code === 'KeyS' && engine.isUnlocked('settings')) {
      e.preventDefault();
      toggleSubpanel('settings');
    }
  }
  window.addEventListener('keydown', onKeyDown);

  syncUI();

  let rafId = 0;
  let lastMs = performance.now();
  const startMs = lastMs;
  let destroyed = false;

  function frame(nowMs) {
    if (destroyed) return;
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
    lastMs = nowMs;
    const elapsed = (nowMs - startMs) / 1000;

    // Pause camera WASD pan while the Master Tray owns key context (e.g. W = Wiki, S = Settings).
    if (isCameraEnabled() && !state.trayOpen) {
      const axes = input.getAxes();
      if (axes.moveX !== 0 || axes.moveZ !== 0 || axes.yaw !== 0) {
        updateRtsCamera(camera, axes, dt);
        noteCameraActivity();
      }
    }

    const width = Math.max(1, canvas.clientWidth);
    const height = Math.max(1, canvas.clientHeight);
    const { viewProj } = getCameraMatrices(camera, width / height, false);

    const lines = [];
    if (engine.isUnlocked('inspect_hive')) {
      const ringAlpha = state.hivePeekOpen ? 0.9 : (engine.isHighlighted('inspect_hive') ? 0.55 + Math.sin(elapsed * 5) * 0.25 : 0.22);
      appendCircleLines(lines, 0, 0.05, 0, 1.05, [0.29, 0.87, 0.5, ringAlpha], 32);
    }

    renderer.render({
      viewProj,
      time: elapsed,
      batches: [{ kind: EntityKind.HIVE, data: hiveBuf, count: 1 }],
      lineFloats: new Float32Array(lines),
      lightMode: 2,
    });

    updateCueOverlay(width, height, viewProj);
    updateHivePeekPosition(width, height, viewProj);

    rafId = requestAnimationFrame(frame);
  }

  rafId = requestAnimationFrame(frame);

  return {
    destroy() {
      destroyed = true;
      cancelAnimationFrame(rafId);
      clearTimeout(toastTimer);
      window.removeEventListener('keydown', onKeyDown);
      document.body.classList.remove('ux-fullscreen');
      input.destroy();
      renderer.destroy();
      root.remove();
    },
  };
}
