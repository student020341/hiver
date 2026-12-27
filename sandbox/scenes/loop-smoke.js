// Stateless in-memory Hub <-> Crystal Drop / Hunting Ground loop harness.
// Reloading the page resets the entire loop cleanly (no IndexedDB writes).

import { validateMap } from '../../core/map.js';
import { settleExtractedHives, DRONE_COST, LINGER_COST } from '../../core/sim.js';
import { mountHubScene } from '../../game/scenes/hub.js';
import { mountMissionScene } from '../../game/scenes/mission.js';

// Mount the connected Hub -> Mission -> Hub loop inside container.
export async function mountLoopSmokeScene({ container, maps, assets, ports = {} }) {
  const onStatus = ports.onStatus || (() => {});
  const onEvent = ports.onEvent || (() => {});
  const txLog = ports.txLog || null;

  const hubMap = validateMap(maps.hub).map;
  const missionMaps = {
    'missions/mission-0': validateMap(maps.mission).map,
    'missions/combat-intro': validateMap(maps.combat).map,
  };

  const session = {
    minerals: 0,
    meat: 0,
    lastReturnedSquad: null,
    runs: 0,
  };

  let active = null;
  let destroyed = false;

  function clearActive() {
    if (active && active.destroy) {
      active.destroy();
      active = null;
    }
  }

  async function showHub(returnCutscene = null) {
    if (destroyed) return;
    clearActive();
    active = await mountHubScene({
      container,
      map: hubMap,
      assets,
      missions: [
        { id: 'missions/mission-0', label: 'Crystal Drop' },
        { id: 'missions/combat-intro', label: 'Hunting Ground' },
      ],
      initialState: {
        minerals: session.minerals,
        meat: session.meat,
        lastReturnedSquad: session.lastReturnedSquad,
        returnCutscene,
      },
      econ: session,
      ports: {
        txLog,
        onStatus,
        onLaunch: (payload) => {
          session.minerals = payload.hubMinerals;
          session.meat = payload.hubMeat || 0;
          session.runs++;
          onEvent({ phase: 'launch', run: session.runs, ...payload });
          showMission(payload.target, {
            drones: payload.drones,
            freeDrones: payload.freeDrones,
            lingers: payload.lingers,
          });
        },
      },
    });
  }

  async function showMission(missionId, squad) {
    if (destroyed) return;
    clearActive();
    const map = missionMaps[missionId] || missionMaps['missions/mission-0'];
    active = await mountMissionScene({
      container,
      map,
      assets,
      initialSquad: squad,
      econ: session,
      ports: {
        txLog,
        onStatus,
        onExtract: (payload) => {
          const hiveSettle = settleExtractedHives(payload.extracted.hives, session, txLog, payload.extracted.paidHives);
          const totalDronesBack = payload.extracted.drones + hiveSettle.standbyDrones;
          const paidDronesBack = Math.max(0, totalDronesBack - (payload.extracted.freeDrones || 0));
          const lingersBack = payload.extracted.lingers || 0;
          const gainC = payload.extracted.minerals + hiveSettle.mineralRefund + paidDronesBack * DRONE_COST + lingersBack * LINGER_COST;
          const gainM = payload.extracted.meat || 0;
          session.minerals += gainC;
          session.meat += gainM;
          session.lastReturnedSquad = { drones: totalDronesBack, lingers: lingersBack };
          onEvent({ phase: 'extract', run: session.runs, ...payload, hiveSettlement: hiveSettle, bankedMinerals: session.minerals, bankedMeat: session.meat });
          showHub({
            drones: payload.extracted.drones,
            lingers: lingersBack,
            hives: payload.extracted.hives,
            minerals: gainC,
            meat: gainM,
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
