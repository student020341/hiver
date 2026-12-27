// Stateless in-memory Hub <-> Mission 0 transition harness with return-to-Hub creep absorption cutscene.
// Reloading the page resets the entire loop cleanly (no IndexedDB writes).

import { validateMap } from '../../core/map.js';
import { settleExtractedHives } from '../../core/sim.js';
import { mountHubScene } from '../../game/scenes/hub.js';
import { mountMissionScene } from '../../game/scenes/mission.js';

// Mount the connected Hub -> Mission 0 -> Hub loop inside container.
export async function mountLoopSmokeScene({ container, maps, assets, ports = {} }) {
  const onStatus = ports.onStatus || (() => {});
  const onEvent = ports.onEvent || (() => {});
  const txLog = ports.txLog || null;

  const hubMap = validateMap(maps.hub).map;
  const missionMap = validateMap(maps.mission).map;

  const session = {
    minerals: 0,
    standbyDrones: 0,
    standbyFreeDrones: 0,
    runs: 0,
    lastExtract: null,
  };

  let active = null;
  let destroyed = false;

  // Tear down the current scene cleanly before mounting the next one.
  function clearActive() {
    if (active && active.destroy) {
      active.destroy();
      active = null;
    }
  }

  // Mount the Hub scene (optionally playing the creep-absorption arrival cutscene).
  async function showHub(returnCutscene = null) {
    if (destroyed) return;
    clearActive();
    active = await mountHubScene({
      container,
      map: hubMap,
      assets: { drone: assets.drone, hive: assets.hive },
      initialState: {
        minerals: session.minerals,
        standbyDrones: session.standbyDrones,
        standbyFreeDrones: session.standbyFreeDrones,
        returnCutscene,
      },
      econ: session,
      ports: {
        txLog,
        onStatus,
        onLaunch: (payload) => {
          session.minerals = payload.hubMinerals;
          const drones = payload.totalUnits;
          const freeDrones = payload.freeDrones || 0;
          onEvent({ phase: 'launch', run: session.runs + 1, drones, freeDrones, hubMinerals: session.minerals });
          showMission(drones, freeDrones);
        },
      },
    });
  }

  // Mount Mission 0 with the exact Drone count and freebie count launched from the Hub.
  async function showMission(launchedDrones, freeDrones = 0) {
    if (destroyed) return;
    clearActive();
    session.runs++;
    active = await mountMissionScene({
      container,
      map: missionMap,
      assets,
      initialSquad: { drones: launchedDrones, freeDrones },
      econ: session,
      ports: {
        txLog,
        onStatus,
        onExtract: (payload) => {
          // Keep returning Hives visually as Hives in the cutscene, and refund only paid Hive morphs.
          const hiveSettlement = settleExtractedHives(payload.extracted.hives, session, txLog, payload.extracted.paidHives);
          session.minerals += payload.extracted.minerals + hiveSettlement.mineralRefund;
          session.standbyDrones = payload.extracted.drones + hiveSettlement.standbyDrones;
          session.standbyFreeDrones = payload.extracted.freeDrones || 0;
          session.lastExtract = payload;
          onEvent({
            phase: 'extract',
            run: session.runs,
            ...payload,
            hiveSettlement,
            bankedMinerals: session.minerals,
          });
          showHub({
            drones: payload.extracted.drones,
            hives: payload.extracted.hives,
            minerals: payload.extracted.minerals + hiveSettlement.mineralRefund,
          });
        },
      },
    });
  }

  await showHub(null);

  return {
    destroy() {
      destroyed = true;
      clearActive();
    },
  };
}
