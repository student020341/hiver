// Playable static-hostable hiver demo entry point.
// Floats a minimal Title/Play overlay over the live Hub canvas and persists Hub progress to IndexedDB.

import { StorageDB } from '../core/db.js';
import { validateMap } from '../core/map.js';
import { settleExtractedHives, DRONE_COST, LINGER_COST } from '../core/sim.js';
import { mountHubScene } from './scenes/hub.js';
import { mountMissionScene } from './scenes/mission.js';
import { createGuideHud } from './ui/guide-hud.js';

const SAVE_KEY = 'default';
const DEFAULT_SAVE = Object.freeze({
  minerals: 0,
  meat: 0,
  lastReturnedSquad: null,
  inFlightSquad: null,
  runs: 0,
  unlockedCombat: false,
  guide: null,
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
let guide = null;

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

async function resetAllSave() {
  if (!confirm('Reset saved progress back to a fresh Hub?')) return;
  save = { ...DEFAULT_SAVE };
  if (guide) guide.resetGuide();
  save.guide = guide ? guide.exportState() : null;
  await persistSave();
  await showHub(null);
}

async function showHub(returnCutscene = null) {
  clearActive();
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
      isInputBlocked: () => Boolean(guide && guide.isTrayOpen()),
      onGuideEvent: (type, payload) => { if (guide) guide.emit(type, payload); },
      registerGuideTargets: (targets, actionsEl) => { if (guide) guide.setScene('hub', targets, actionsEl); },
      onLaunch: async (payload) => {
        // Persist pre-launch Hub stash plus inFlightSquad so reloading mid-mission refunds deployed value.
        const paidDrones = Math.max(0, payload.drones - (payload.freeDrones || 0));
        const crystalCost = paidDrones * DRONE_COST + (payload.lingers || 0) * LINGER_COST;
        save.minerals = payload.hubMinerals;
        save.meat = payload.hubMeat;
        save.standbyDrones = 0;
        save.standbyFreeDrones = 0;
        save.standbyLingers = 0;
        save.inFlightSquad = {
          drones: payload.drones,
          freeDrones: payload.freeDrones || 0,
          lingers: payload.lingers || 0,
          crystalCost,
        };
        save.runs = (save.runs || 0) + 1;
        if (guide) {
          guide.emit('launch_mission', { id: payload.target });
          save.guide = guide.exportState();
        }
        await persistSave();
        await showMission(payload.target, {
          drones: payload.drones,
          freeDrones: payload.freeDrones,
          lingers: payload.lingers,
        });
      },
    },
  });
  if (returnCutscene && returnCutscene.unlockedCombatNow && guide) {
    guide.emit('combat_unlocked');
  }
  if (returnCutscene && returnCutscene.demoFinished && guide) {
    guide.emit('demo_finished');
  }
}

async function showMission(missionId, squad) {
  clearActive();
  const missionMap = maps[missionId] || maps['crystal-drop'];
  activeScene = await mountMissionScene({
    container: el.host,
    map: missionMap,
    assets,
    initialSquad: squad,
    unlockedCombat: Boolean(save.unlockedCombat),
    ports: {
      isInputBlocked: () => Boolean(guide && guide.isTrayOpen()),
      onGuideEvent: (type, payload) => { if (guide) guide.emit(type, payload); },
      registerGuideTargets: (targets, actionsEl) => { if (guide) guide.setScene(missionId, targets, actionsEl); },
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
        save.inFlightSquad = null;
        const justUnlocked = !save.unlockedCombat;
        if (justUnlocked) save.unlockedCombat = true;
        if (guide) {
          guide.emit('extract', { id: missionId });
          save.guide = guide.exportState();
        }
        await persistSave();
        await showHub({
          drones: payload.extracted.drones,
          lingers: lingersBack,
          hives: payload.extracted.hives,
          minerals: gainCrystal,
          meat: gainMeat,
          unlockedCombatNow: justUnlocked,
          demoFinished: missionId === 'hunting-ground',
        });
      },
    },
  });
  if (guide) guide.emit('entered_mission', { id: missionId });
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
    // Refund any squad that was mid-mission when the tab reloaded before map persistence exists.
    if (hasSave && save.inFlightSquad) {
      const sq = save.inFlightSquad;
      const paidDrones = Math.max(0, (sq.drones || 0) - (sq.freeDrones || 0));
      const refund = Number.isFinite(sq.crystalCost)
        ? sq.crystalCost
        : paidDrones * DRONE_COST + (sq.lingers || 0) * LINGER_COST;
      save.minerals += refund;
      save.inFlightSquad = null;
      await persistSave();
    }
    if (hasSave && (save.runs > 0 || save.minerals > 0 || save.meat > 0)) {
      el.btnPlay.textContent = 'Continue';
      el.btnNewGame.classList.remove('hidden');
    }

    guide = createGuideHud({
      initialState: save.guide,
      onPersist: (nextGuide) => {
        save.guide = nextGuide;
        persistSave();
      },
      onResetSave: resetAllSave,
    });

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
  el.btnResetSave.classList.add('hidden');
  if (guide) guide.setVisible(true);
};

el.btnNewGame.onclick = async () => {
  if (!confirm('Start a fresh save? Current Hub progress will be wiped.')) return;
  save = { ...DEFAULT_SAVE };
  if (guide) guide.resetGuide();
  save.guide = guide ? guide.exportState() : null;
  await persistSave();
  started = true;
  el.overlay.classList.add('hidden');
  el.btnResetSave.classList.add('hidden');
  if (guide) guide.setVisible(true);
  await showHub(null);
};

el.btnResetSave.onclick = resetAllSave;

window.addEventListener('beforeunload', () => {
  clearActive();
  if (guide) guide.destroy();
});
boot();
