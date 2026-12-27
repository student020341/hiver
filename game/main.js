// Playable static-hostable hiver demo entry point.
// Floats a minimal Title/Play overlay over the live Hub canvas and persists Hub progress to IndexedDB.

import { StorageDB } from '../core/db.js';
import { validateMap } from '../core/map.js';
import { settleExtractedHives, DRONE_COST, LINGER_COST } from '../core/sim.js';
import { mountHubScene } from './scenes/hub.js';
import { mountMissionScene } from './scenes/mission.js';

const SAVE_KEY = 'default';
const DEFAULT_SAVE = Object.freeze({
  minerals: 0,
  meat: 0,
  lastReturnedSquad: null,
  runs: 0,
  unlockedCombat: false,
});

const MISSIONS = [
  { id: 'crystal-drop', label: 'Crystal Drop', path: './maps/crystal-drop.json' },
  { id: 'hunting-ground', label: 'Hunting Ground', path: './maps/hunting-ground.json' },
];

const el = {
  host: document.getElementById('scene-host'),
  overlay: document.getElementById('title-overlay'),
  btnPlay: document.getElementById('btn-play'),
  btnNewGame: document.getElementById('btn-new-game'),
  btnResetSave: document.getElementById('btn-reset-save'),
  titleError: document.getElementById('title-error'),
};

const db = new StorageDB('hiver_db', 'saves');
let save = { ...DEFAULT_SAVE };
let assets = null;
let maps = {};
let activeScene = null;
let started = false;

async function fetchJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url}`);
  return res.json();
}

async function loadSave() {
  try {
    const existing = await db.get(SAVE_KEY);
    if (existing && typeof existing === 'object') {
      save = { ...DEFAULT_SAVE, ...existing };
      return true;
    }
  } catch {}
  save = { ...DEFAULT_SAVE };
  return false;
}

async function persistSave() {
  try {
    await db.set(SAVE_KEY, { ...save });
  } catch {}
}

function clearActive() {
  if (activeScene && activeScene.destroy) {
    activeScene.destroy();
    activeScene = null;
  }
}

async function showHub(returnCutscene = null) {
  clearActive();
  if (started) el.btnResetSave.classList.remove('hidden');
  const availableMissions = save.unlockedCombat
    ? MISSIONS.map((m) => ({ id: m.id, label: m.label }))
    : [{ id: 'crystal-drop', label: 'Crystal Drop' }];
  activeScene = await mountHubScene({
    container: el.host,
    map: maps.hub,
    assets,
    unlockedCombat: Boolean(save.unlockedCombat),
    missions: availableMissions,
    initialState: {
      minerals: save.minerals,
      meat: save.meat,
      lastReturnedSquad: save.lastReturnedSquad,
      returnCutscene,
    },
    ports: {
      onLaunch: async (payload) => {
        // Persist pre-launch Hub stash (launched squad is risked inside the mission).
        save.minerals = payload.hubMinerals;
        save.meat = payload.hubMeat;
        save.standbyDrones = 0;
        save.standbyFreeDrones = 0;
        save.standbyLingers = 0;
        save.runs = (save.runs || 0) + 1;
        await persistSave();
        await showMission(payload.target, {
          drones: payload.drones,
          freeDrones: payload.freeDrones,
          lingers: payload.lingers,
        });
      },
    },
  });
}

async function showMission(missionId, squad) {
  clearActive();
  el.btnResetSave.classList.add('hidden');
  const missionMap = maps[missionId] || maps['crystal-drop'];
  activeScene = await mountMissionScene({
    container: el.host,
    map: missionMap,
    assets,
    initialSquad: squad,
    unlockedCombat: Boolean(save.unlockedCombat),
    ports: {
      onExtract: async (payload) => {
        // Assimilate all returned units & cargo into pure Hub Crystal/Meat so totals are immediately clear.
        // Save squad counts into lastReturnedSquad for the deliberate Redeploy button.
        const hiveSettle = settleExtractedHives(payload.extracted.hives, null, null, payload.extracted.paidHives);
        const totalDronesBack = payload.extracted.drones + hiveSettle.standbyDrones;
        const paidDronesBack = Math.max(0, totalDronesBack - (payload.extracted.freeDrones || 0));
        const lingersBack = payload.extracted.lingers || 0;
        const gainCrystal = payload.extracted.minerals + hiveSettle.mineralRefund + paidDronesBack * DRONE_COST + lingersBack * LINGER_COST;
        const gainMeat = payload.extracted.meat || 0;
        save.minerals += gainCrystal;
        save.meat += gainMeat;
        save.lastReturnedSquad = { drones: totalDronesBack, lingers: lingersBack };
        const justUnlocked = !save.unlockedCombat;
        if (justUnlocked) save.unlockedCombat = true;
        await persistSave();
        await showHub({
          drones: payload.extracted.drones,
          lingers: lingersBack,
          hives: payload.extracted.hives,
          minerals: gainCrystal,
          meat: gainMeat,
          unlockedCombatNow: justUnlocked,
        });
      },
    },
  });
}

async function boot() {
  try {
    const [drone, hive, mineral, linger, deer, hubRaw, crystalRaw, huntRaw] = await Promise.all([
      fetchJson('../assets/drone.json'),
      fetchJson('../assets/hive.json'),
      fetchJson('../assets/mineral.json'),
      fetchJson('../assets/linger.json'),
      fetchJson('../assets/deer.json'),
      fetchJson('./maps/hub.json'),
      fetchJson('./maps/crystal-drop.json'),
      fetchJson('./maps/hunting-ground.json'),
    ]);
    assets = { drone, hive, mineral, linger, deer };
    maps = {
      hub: validateMap(hubRaw).map,
      'crystal-drop': validateMap(crystalRaw).map,
      'hunting-ground': validateMap(huntRaw).map,
    };

    const hasSave = await loadSave();
    if (hasSave && (save.runs > 0 || save.minerals > 0 || save.meat > 0)) {
      el.btnPlay.textContent = 'Continue';
      el.btnNewGame.classList.remove('hidden');
    }

    await showHub(null);
  } catch (err) {
    el.titleError.textContent = `Could not start WebGPU demo: ${err.message}`;
    el.titleError.classList.remove('hidden');
    el.btnPlay.disabled = true;
  }
}

el.btnPlay.onclick = () => {
  started = true;
  el.overlay.classList.add('hidden');
  el.btnResetSave.classList.remove('hidden');
};

el.btnNewGame.onclick = async () => {
  if (!confirm('Start a fresh save? Current Hub progress will be wiped.')) return;
  save = { ...DEFAULT_SAVE };
  await persistSave();
  started = true;
  el.overlay.classList.add('hidden');
  await showHub(null);
};

el.btnResetSave.onclick = async () => {
  if (!confirm('Reset saved progress back to a fresh Hub?')) return;
  save = { ...DEFAULT_SAVE };
  await persistSave();
  await showHub(null);
};

window.addEventListener('beforeunload', clearActive);
boot();
