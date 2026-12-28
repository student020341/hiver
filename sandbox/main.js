// Sandbox launcher and scenario runner routed by ?scenario=<group>/<name> for static-host compatibility.

import { validateMap } from '../core/map.js';
import { createTxLog, clearTxLog, formatTxLog, recordTx } from '../core/txlog.js';
import { mountHubScene } from '../game/scenes/hub.js';
import { mountMissionScene } from '../game/scenes/mission.js';
import { mountScaleCheckScene } from './scenes/scale-check.js';
import { mountSteeringScene } from './scenes/steering-test.js';
import { mountLoopSmokeScene } from './scenes/loop-smoke.js';
import { mountCombatIntroScene } from './scenes/combat-intro.js';
import { mountUiUnlocksScene } from './scenes/ui-unlocks.js';

const REGISTRY_URL = './scenarios/index.json';
const SCENARIO_ID_RE = /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/i;

const el = {
  runnerNav: document.getElementById('runner-nav'),
  scenarioStatus: document.getElementById('scenario-status'),
  scenarioId: document.getElementById('scenario-id'),
  btnReload: document.getElementById('btn-reload'),
  btnLog: document.getElementById('btn-log'),
  txDrawer: document.getElementById('tx-drawer'),
  txDrawerBody: document.getElementById('tx-drawer-body'),
  btnLogCopy: document.getElementById('btn-log-copy'),
  btnLogClear: document.getElementById('btn-log-clear'),
  btnLogClose: document.getElementById('btn-log-close'),
  launcherView: document.getElementById('launcher-view'),
  sceneHost: document.getElementById('scene-host'),
  scenarioGroups: document.getElementById('scenario-groups'),
  launcherError: document.getElementById('launcher-error'),
  chkShowDev: document.getElementById('chk-show-dev'),
  runnerView: document.getElementById('runner-view'),
  scenarioTitle: document.getElementById('scenario-title'),
  scenarioDesc: document.getElementById('scenario-desc'),
  scenarioBadge: document.getElementById('scenario-badge'),
  runnerError: document.getElementById('runner-error'),
  scenarioJson: document.getElementById('scenario-json'),
  portLog: document.getElementById('port-log'),
};

let activeScene = null;
const txLog = createTxLog(300);
let logRefreshTimer = 0;

// Keep the open transaction log drawer synced with new entries.
function refreshTxDrawer() {
  if (el.txDrawer.classList.contains('hidden')) return;
  el.txDrawerBody.textContent = formatTxLog(txLog);
  el.txDrawerBody.scrollTop = el.txDrawerBody.scrollHeight;
}

el.btnLog.onclick = () => {
  const show = el.txDrawer.classList.contains('hidden');
  el.txDrawer.classList.toggle('hidden', !show);
  if (show) {
    refreshTxDrawer();
    logRefreshTimer = setInterval(refreshTxDrawer, 350);
  } else {
    clearInterval(logRefreshTimer);
  }
};
el.btnLogClose.onclick = () => {
  el.txDrawer.classList.add('hidden');
  clearInterval(logRefreshTimer);
};
el.btnLogClear.onclick = () => {
  clearTxLog(txLog);
  refreshTxDrawer();
};
el.btnLogCopy.onclick = async () => {
  const text = formatTxLog(txLog);
  try { await navigator.clipboard.writeText(text); } catch {}
  el.scenarioStatus.textContent = 'Copied transaction log.';
};

// Display an error message inside the specified banner element.
function showError(target, msg) {
  target.textContent = msg;
  target.classList.remove('hidden');
}

// Fetch a JSON asset relative to the sandbox folder with no-cache headers.
async function fetchJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url}`);
  return res.json();
}

// Group registry entries by their leading folder segment (or "general" if ungrouped).
function groupScenarios(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const slash = entry.id.indexOf('/');
    const group = slash >= 0 ? entry.id.slice(0, slash) : 'general';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(entry);
  }
  return groups;
}

// Render the categorized scenario cards on the launcher page.
async function renderLauncher() {
  el.launcherView.classList.remove('hidden');
  el.sceneHost.classList.add('hidden');
  el.runnerView.classList.add('hidden');
  el.runnerNav.classList.add('hidden');

  let registry;
  try {
    registry = await fetchJson(REGISTRY_URL);
  } catch (err) {
    showError(el.launcherError, `Failed to load scenario registry (${err.message}).`);
    return;
  }

  const allEntries = Array.isArray(registry.scenarios) ? registry.scenarios : [];
  if (allEntries.length === 0) {
    showError(el.launcherError, 'No scenarios listed in scenarios/index.json.');
    return;
  }

  // Restore saved dev-toggle preference (default true while actively building).
  const prefKey = 'hiver:sandbox:showDev';
  try {
    const saved = localStorage.getItem(prefKey);
    if (saved !== null) el.chkShowDev.checked = saved === '1';
  } catch {}

  const drawGroups = () => {
    const showDev = el.chkShowDev.checked;
    const entries = showDev ? allEntries : allEntries.filter((e) => e.tier === 'showcase');
    const groups = groupScenarios(entries);
    el.scenarioGroups.innerHTML = '';

    for (const [groupName, items] of groups) {
      const section = document.createElement('section');
      const heading = document.createElement('h2');
      heading.className = 'group-title';
      heading.textContent = groupName;
      section.appendChild(heading);

      const grid = document.createElement('div');
      grid.className = 'card-grid';

      for (const item of items) {
        const card = document.createElement('a');
        card.className = 'scenario-card';
        card.href = `?scenario=${encodeURIComponent(item.id)}`;

        const top = document.createElement('div');
        top.className = 'card-top';

        const title = document.createElement('span');
        title.className = 'card-title';
        title.textContent = item.title || item.id;
        top.appendChild(title);

        if (item.status) {
          const badge = document.createElement('span');
          badge.className = 'badge';
          badge.textContent = item.status;
          top.appendChild(badge);
        }

        const desc = document.createElement('span');
        desc.className = 'card-desc';
        desc.textContent = item.description || '';

        const idLabel = document.createElement('span');
        idLabel.className = 'mono muted';
        idLabel.textContent = item.id;

        card.append(top, desc, idLabel);
        grid.appendChild(card);
      }

      section.appendChild(grid);
      el.scenarioGroups.appendChild(section);
    }
  };

  el.chkShowDev.onchange = () => {
    try { localStorage.setItem(prefKey, el.chkShowDev.checked ? '1' : '0'); } catch {}
    drawGroups();
  };
  drawGroups();
}

// Show JSON fixture preview fallback for scenarios whose scene runner isn't wired yet.
function showFallbackPreview(data, errMsg = '') {
  el.sceneHost.classList.add('hidden');
  el.runnerView.classList.remove('hidden');
  el.scenarioTitle.textContent = data ? (data.title || data.id) : 'Scenario Error';
  el.scenarioDesc.textContent = data ? (data.description || 'Fixture ready; scene runner not yet mounted.') : '';
  el.scenarioBadge.textContent = data ? (data.status || 'stub') : 'error';
  el.scenarioJson.textContent = data ? JSON.stringify(data, null, 2) : '';
  if (errMsg) showError(el.runnerError, errMsg);
}

// Load a scenario fixture and mount its live WebGPU scene when available.
async function renderRunner(rawId) {
  el.launcherView.classList.add('hidden');
  el.runnerNav.classList.remove('hidden');
  el.scenarioId.textContent = rawId;
  el.btnReload.onclick = () => window.location.reload();

  if (!SCENARIO_ID_RE.test(rawId)) {
    showFallbackPreview(null, `Expected <group>/<name> path segments, got "${rawId}".`);
    return;
  }

  let raw;
  try {
    raw = await fetchJson(`./scenarios/${rawId}.json`);
  } catch (err) {
    showFallbackPreview(null, `Could not load ./scenarios/${rawId}.json (${err.message}).`);
    return;
  }

  document.title = `hiver — ${raw.title || rawId}`;
  const validated = validateMap(raw);
  if (!validated.ok) {
    showFallbackPreview(raw, `Map validation failed: ${validated.errors.join(' ')}`);
    return;
  }

  if (validated.map.scene === 'hub') {
    el.runnerView.classList.add('hidden');
    el.sceneHost.classList.remove('hidden');
    try {
      const [drone, hive] = await Promise.all([
        fetchJson('../assets/drone.json'),
        fetchJson('../assets/hive.json'),
      ]);
      activeScene = await mountHubScene({
        container: el.sceneHost,
        map: validated.map,
        assets: { drone, hive },
        ports: {
          txLog,
          onStatus: (msg) => { el.scenarioStatus.textContent = msg; },
          onLaunch: (payload) => {
            recordTx(txLog, 'LAUNCH', `target=${payload.target} drones=${payload.totalUnits} hubMinerals=${payload.hubMinerals}`);
            el.portLog.textContent = `onLaunch (sandbox stub)\n${JSON.stringify(payload, null, 2)}`;
            el.portLog.classList.remove('hidden');
            console.log('[sandbox onLaunch]', payload);
          },
        },
      });
    } catch (err) {
      showFallbackPreview(raw, `Failed to start Hub scene: ${err.message}`);
    }
    return;
  }

  if (validated.map.scene === 'mission') {
    el.runnerView.classList.add('hidden');
    el.sceneHost.classList.remove('hidden');
    try {
      const [drone, hive, mineral] = await Promise.all([
        fetchJson('../assets/drone.json'),
        fetchJson('../assets/hive.json'),
        fetchJson('../assets/mineral.json'),
      ]);
      activeScene = await mountMissionScene({
        container: el.sceneHost,
        map: validated.map,
        assets: { drone, hive, mineral },
        ports: {
          txLog,
          onStatus: (msg) => { el.scenarioStatus.textContent = msg; },
          onExtract: (payload) => {
            recordTx(txLog, 'EXTRACT', `out=${payload.extracted.drones}D/${payload.extracted.hives}H min=${payload.extracted.minerals} left=${payload.leftBehind.drones}D/${payload.leftBehind.hives}H`);
            el.portLog.textContent = `onExtract (sandbox stub)\n${JSON.stringify(payload, null, 2)}`;
            el.portLog.classList.remove('hidden');
            console.log('[sandbox onExtract]', payload);
          },
        },
      });
    } catch (err) {
      showFallbackPreview(raw, `Failed to start Mission scene: ${err.message}`);
    }
    return;
  }

  if (validated.map.scene === 'scale-check') {
    el.runnerView.classList.add('hidden');
    el.sceneHost.classList.remove('hidden');
    try {
      const [drone, hive, mineral, linger, deer] = await Promise.all([
        fetchJson('../assets/drone.json'),
        fetchJson('../assets/hive.json'),
        fetchJson('../assets/mineral.json'),
        fetchJson('../assets/linger.json'),
        fetchJson('../assets/deer.json'),
      ]);
      activeScene = await mountScaleCheckScene({
        container: el.sceneHost,
        map: validated.map,
        assets: { drone, hive, mineral, linger, deer },
        ports: {
          onStatus: (msg) => { el.scenarioStatus.textContent = msg; },
          onCopy: (metrics) => {
            el.portLog.textContent = `scale-check metrics\n${JSON.stringify(metrics, null, 2)}`;
            el.portLog.classList.remove('hidden');
          },
        },
      });
    } catch (err) {
      showFallbackPreview(raw, `Failed to start Scale Check scene: ${err.message}`);
    }
    return;
  }

  if (validated.map.scene === 'steering') {
    el.runnerView.classList.add('hidden');
    el.sceneHost.classList.remove('hidden');
    try {
      const [drone, hive] = await Promise.all([
        fetchJson('../assets/drone.json'),
        fetchJson('../assets/hive.json'),
      ]);
      activeScene = await mountSteeringScene({
        container: el.sceneHost,
        map: validated.map,
        assets: { drone, hive },
        ports: {
          onStatus: (msg) => { el.scenarioStatus.textContent = msg; },
        },
      });
    } catch (err) {
      showFallbackPreview(raw, `Failed to start Steering scene: ${err.message}`);
    }
    return;
  }

  if (validated.map.scene === 'loop') {
    el.runnerView.classList.add('hidden');
    el.sceneHost.classList.remove('hidden');
    try {
      const [hub, mission, combat, drone, hive, mineral, linger, deer] = await Promise.all([
        fetchJson('./scenarios/hub/mvp.json'),
        fetchJson('./scenarios/missions/mission-0.json'),
        fetchJson('./scenarios/missions/combat-intro.json'),
        fetchJson('../assets/drone.json'),
        fetchJson('../assets/hive.json'),
        fetchJson('../assets/mineral.json'),
        fetchJson('../assets/linger.json'),
        fetchJson('../assets/deer.json'),
      ]);
      activeScene = await mountLoopSmokeScene({
        container: el.sceneHost,
        maps: { hub, mission, combat },
        assets: { drone, hive, mineral, linger, deer },
        ports: {
          txLog,
          onStatus: (msg) => { el.scenarioStatus.textContent = msg; },
          onEvent: (ev) => {
            recordTx(txLog, ev.phase.toUpperCase(), `run=${ev.run} min=${ev.bankedMinerals ?? ev.hubMinerals ?? 0}`);
            el.portLog.textContent = `${ev.phase} (run #${ev.run})\n${JSON.stringify(ev, null, 2)}`;
            el.portLog.classList.remove('hidden');
          },
        },
      });
    } catch (err) {
      showFallbackPreview(raw, `Failed to start Loop Smoke scene: ${err.message}`);
    }
    return;
  }

  if (validated.map.scene === 'combat-intro') {
    el.runnerView.classList.add('hidden');
    el.sceneHost.classList.remove('hidden');
    try {
      const [drone, hive, linger, deer] = await Promise.all([
        fetchJson('../assets/drone.json'),
        fetchJson('../assets/hive.json'),
        fetchJson('../assets/linger.json'),
        fetchJson('../assets/deer.json'),
      ]);
      activeScene = await mountCombatIntroScene({
        container: el.sceneHost,
        map: validated.map,
        assets: { drone, hive, linger, deer },
        ports: {
          txLog,
          onStatus: (msg) => { el.scenarioStatus.textContent = msg; },
          onExtract: (payload) => {
            recordTx(txLog, 'EXTRACT', `out=${payload.extracted.drones}D/${payload.extracted.lingers}L/${payload.extracted.hives}H meat=${payload.extracted.meat} crys=${payload.extracted.minerals}`);
            el.portLog.textContent = `onExtract (combat-intro)\n${JSON.stringify(payload, null, 2)}`;
            el.portLog.classList.remove('hidden');
          },
        },
      });
    } catch (err) {
      showFallbackPreview(raw, `Failed to start Combat Intro scene: ${err.message}`);
    }
    return;
  }

  if (validated.map.scene === 'ui-unlocks') {
    el.runnerView.classList.add('hidden');
    el.sceneHost.classList.remove('hidden');
    try {
      const hive = await fetchJson('../assets/hive.json');
      activeScene = await mountUiUnlocksScene({
        container: el.sceneHost,
        map: validated.map,
        assets: { hive },
        ports: {
          onStatus: (msg) => { el.scenarioStatus.textContent = msg; },
        },
      });
    } catch (err) {
      showFallbackPreview(raw, `Failed to start UI Unlocks scene: ${err.message}`);
    }
    return;
  }

  showFallbackPreview(raw);
}

window.addEventListener('beforeunload', () => {
  if (activeScene && activeScene.destroy) activeScene.destroy();
});

// Dispatch between launcher view and scenario runner based on the ?scenario query param.
const params = new URLSearchParams(window.location.search);
const scenarioId = (params.get('scenario') || '').trim();
if (scenarioId) {
  renderRunner(scenarioId);
} else {
  renderLauncher();
}
