// Contract-first M5b simulation tests for core/loadouts.js, core/compact-sim.js, and game/expedition.js.
// Verifies 8-slot Loadout Manager + freeDebt floor/repayment, Hub physical deploy + free starter Base,
// dormant portal activation + branching map tree, Extract/Evac vs Retreat/Fallback with physical carry,
// compact-on-leave (<= 1 live ECS world), 1.0s grace + distribution-based abstract ticks (combatPower vs coverage),
// explicit Map Closeout + Abandon Warning summary, and compact save/load serialization roundtrip.

import assert from 'node:assert/strict';
import { HEX_RADIUS, hexToWorld } from '../core/hex.js';
import {
  MAX_PRESET_SLOTS,
  SLOT_LAST_DEPLOYED,
  SLOT_LAST_RETURNED,
  createLoadoutManager,
} from '../core/loadouts.js';
import {
  computeFactionCombatPower,
  stepCompactMapAbstractTick,
} from '../core/compact-sim.js';
import {
  HUB_MAP_ID,
  TRANSIT_CAPACITY,
  createHubMap,
  createExpedition,
  deployFromHub,
  activateDiscoveredPortal,
  switchActiveMap,
  orderUnitsExtractToHub,
  orderUnitsRetreat,
  orderUnitsCrossPortal,
  tickExpedition,
  previewCloseMap,
  closeFieldMap,
  exportExpeditionState,
  importExpeditionState,
} from '../game/expedition.js';
import { ProtoKind, PROTO_ARCHETYPES } from '../game/data/proto.js';
import { validateMap } from '../core/map.js';
import { orderMoveDrafted } from '../game/combat-sim.js';

// Collect alive entity IDs matching team and optional kind on a live combat-sim.
function listUnits(sim, team = 1, kind = null) {
  const out = [];
  for (let i = 0; i < sim.world.highWater; i++) {
    if (!sim.world.alive[i]) continue;
    if (sim.world.team[i] !== team) continue;
    if (kind !== null && sim.world.kind[i] !== kind) continue;
    out.push(i);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Test 1: 8-slot Loadout Manager, shortfall check, and freeDebt soft-lock floor
// ---------------------------------------------------------------------------
{
  const lm = createLoadoutManager({
    unitCosts: { scout: 50, combatant: 75 },
    freeFallbackKind: 'scout',
  });
  assert.equal(lm.listSlots().length, 8, 'Loadout manager must expose 8 slots (6 presets + Last Deployed + Last Returned)');
  assert.equal(MAX_PRESET_SLOTS, 6);
  assert.equal(SLOT_LAST_DEPLOYED, 6);
  assert.equal(SLOT_LAST_RETURNED, 7);

  lm.savePreset(0, 'Fast Raid', { scout: 2, combatant: 2 });
  const evalRich = lm.evaluateLoadout({ scout: 2, combatant: 2 }, 300, 0);
  assert.equal(evalRich.totalCost, 250);
  assert.equal(evalRich.shortfall, 0);
  assert.equal(evalRich.canAfford, true);
  assert.equal(evalRich.usesFreeFloor, false);

  const evalShort = lm.evaluateLoadout({ scout: 2, combatant: 2 }, 120, 0);
  assert.equal(evalShort.canAfford, false);
  assert.equal(evalShort.shortfall, 130);

  // Soft-lock floor: 0 vault balance cannot afford even 1 scout -> grants 1 free scout and accrues 50 freeDebt.
  const evalBroke = lm.evaluateLoadout({ scout: 1 }, 0, 0);
  assert.equal(evalBroke.usesFreeFloor, true, 'Broke player must qualify for 1 free scout soft-lock floor');
  assert.equal(evalBroke.grantedCounts.scout, 1);
  assert.equal(evalBroke.addedDebt, 50);

  // Debt repayment: depositing 120 crystal with 50 freeDebt repays 50 debt first and credits 70 to vault.
  const dep = lm.applyVaultDeposit(0, 50, 120);
  assert.equal(dep.debtPaid, 50);
  assert.equal(dep.freeDebt, 0);
  assert.equal(dep.netCredited, 70);
  assert.equal(dep.vaultBalance, 70);

  lm.recordLastDeployed({ scout: 3, combatant: 1 });
  lm.recordLastReturned({ scout: 2, combatant: 1 });
  assert.deepEqual(lm.listSlots()[SLOT_LAST_DEPLOYED].counts, { scout: 3, combatant: 1 });
  assert.deepEqual(lm.listSlots()[SLOT_LAST_RETURNED].counts, { scout: 2, combatant: 1 });
  console.log('PASS Test 1: 8-slot Loadout Manager, shortfall, and freeDebt repayment');
}

// ---------------------------------------------------------------------------
// Test 2: Compact abstract tick (1.0s grace, kind->count power, coverage encounter rate vs outcome)
// ---------------------------------------------------------------------------
{
  const stats = {
    scout: { maxHp: 45, atkDamage: 4, atkCooldown: 1.4, isWorker: true, isCombat: false },
    combatant: { maxHp: 85, atkDamage: 14, atkCooldown: 0.9, isWorker: false, isCombat: true },
  };
  const scoutPower = computeFactionCombatPower({ scout: 10 }, stats);
  const combatPower = computeFactionCombatPower({ combatant: 10 }, stats);
  assert.ok(combatPower > scoutPower * 2,
    `10 Combatants (${combatPower.toFixed(1)}) should vastly outweigh 10 Scouts (${scoutPower.toFixed(1)})`);

  // Build an unfavorable compact map: 60% player coverage (mostly peaceful scouts + 1 combatant) vs 20% enemy combatants.
  const compact = {
    mapId: 2,
    bank: 0,
    graceRemaining: 1.0,
    playerBases: 1,
    remainingResources: 1000,
    playerCounts: { scout: 12, combatant: 1 },
    enemyCounts: { combatant: 8, scout: 2 },
    playerCoverage: 0.60,
    enemyCoverage: 0.25,
    playerCombatPower: computeFactionCombatPower({ scout: 12, combatant: 1 }, stats),
    enemyCombatPower: computeFactionCombatPower({ combatant: 8, scout: 2 }, stats),
    encounterAccum: 0,
    underAttack: false,
    entities: [],
  };

  // Within 1.0s grace window: zero abstract gathering or combat ticks may run.
  const duringGrace = stepCompactMapAbstractTick(compact, 0.5, { statsByKind: stats });
  assert.equal(duringGrace.ran, false, 'Abstract tick must wait until 1.0s grace expires');
  assert.equal(compact.bank, 0);
  assert.equal(compact.underAttack, false);

  // Advance past grace + 45 simulated seconds: scouts gather crystal AND unfavorable raids cause casualties + underAttack.
  for (let i = 0; i < 46; i++) {
    stepCompactMapAbstractTick(compact, 1.0, { statsByKind: stats });
  }
  assert.ok(compact.bank > 0, `Off-screen scouts with a Base should gather crystal (bank=${compact.bank})`);
  assert.ok(compact.remainingResources < 1000, 'Off-screen gathering should deplete remaining crystal');
  assert.equal(compact.underAttack, true, 'High player coverage vs active enemy presence should trigger underAttack');
  const survivingPlayer = (compact.playerCounts.scout || 0) + (compact.playerCounts.combatant || 0);
  assert.ok(survivingPlayer < 13, `Unfavorable combat power ratio should cause player attrition (surviving=${survivingPlayer})`);

  // Cleared map (0 enemies): 0 encounters, peaceful full mining!
  const safeCompact = {
    ...compact,
    graceRemaining: 0,
    bank: 0,
    remainingResources: 500,
    playerCounts: { scout: 6, combatant: 0 },
    enemyCounts: { combatant: 0, scout: 0 },
    playerCombatPower: computeFactionCombatPower({ scout: 6 }, stats),
    enemyCombatPower: 0,
    enemyCoverage: 0,
    encounterAccum: 0,
    underAttack: false,
  };
  for (let i = 0; i < 20; i++) stepCompactMapAbstractTick(safeCompact, 1.0, { statsByKind: stats });
  assert.equal(safeCompact.underAttack, false, 'Cleared map with 0 enemies must never trigger attacks');
  assert.equal(safeCompact.playerCounts.scout, 6, 'Cleared map must suffer 0 casualties');
  assert.ok(safeCompact.bank > 0, 'Cleared map must gather peacefully');
  console.log('PASS Test 2: Compact abstract ticks obey 1.0s grace, coverage encounter rate, and combatPower outcomes');
}

// ---------------------------------------------------------------------------
// Test 3: Hub map validity, Deploy with free starter Base, and Extract/Evac to Hub
// ---------------------------------------------------------------------------
{
  const hubMap = createHubMap();
  assert.equal(validateMap(hubMap).ok, true, 'Authored Hub map must pass validateMap');

  const exp = createExpedition({ vaultCrystal: 300, startingSeed: 2027 });
  assert.equal(exp.activeMapId, HUB_MAP_ID);
  assert.equal(exp.activeSim, null);

  const dep = deployFromHub(exp, {
    loadoutCounts: { scout: 2, combatant: 1 }, // cost 2*50 + 75 = 175
    seed: 2027,
    size: 'small',
    difficulty: 'peaceful',
  });
  assert.equal(dep.ok, true, `Deploy should succeed: ${dep.reason || ''}`);
  assert.equal(dep.mapId, 1);
  assert.equal(exp.activeMapId, 1);
  assert.equal(exp.hub.vaultCrystal, 125, 'Vault should deduct 175C from 300C -> 125C');
  assert.ok(exp.activeSim, 'Map 1 must be live in activeSim');

  // Verify free starter Base + exact loadout units spawned on Map 1.
  const bases = listUnits(exp.activeSim, 1, ProtoKind.BASE);
  const scouts = listUnits(exp.activeSim, 1, ProtoKind.SCOUT);
  const combatants = listUnits(exp.activeSim, 1, ProtoKind.COMBATANT);
  assert.equal(bases.length, 1, 'Proto field deployment must include 1 free starter Base');
  assert.equal(scouts.length, 2, 'Map 1 must spawn 2 deployed Scouts');
  assert.equal(combatants.length, 1, 'Map 1 must spawn 1 deployed Combatant');

  // Credit 180C to Map 1 local bank, then Extract 1 Scout -> should pack 100C from local bank to Hub Vault!
  exp.activeSim.bank.crystal = 180;
  const evacScout = scouts[0];
  orderUnitsExtractToHub(exp, [evacScout]);
  for (let i = 0; i < 240; i++) tickExpedition(exp, 1 / 30);

  assert.equal(listUnits(exp.activeSim, 1, ProtoKind.SCOUT).length, 1, 'Extracted scout must leave Map 1');
  assert.equal(exp.activeSim.bank.crystal, 80, `Map 1 local bank should drop by Scout transit cap (${TRANSIT_CAPACITY[ProtoKind.SCOUT]}C)`);
  assert.equal(exp.hub.vaultCrystal, 225, 'Hub Vault should receive 100C (125 -> 225)');
  assert.equal(exp.hub.loadouts.listSlots()[SLOT_LAST_RETURNED].counts.scout, 1, 'Last Returned slot should track extracted Scout');
  console.log('PASS Test 3: Hub deploy, free starter Base, and physical Extract/Evac transit to Hub Vault');
}

// ---------------------------------------------------------------------------
// Test 4: Portal discovery, Map 1 -> Map 2 crossing, Compact-on-Leave, and Retreat/Fallback
// ---------------------------------------------------------------------------
{
  const exp = createExpedition({ vaultCrystal: 400, startingSeed: 303 });
  deployFromHub(exp, {
    loadoutCounts: { scout: 3, combatant: 2 },
    seed: 303,
    size: 'small',
    difficulty: 'peaceful',
  });

  // Walk a scout within 3 tiles of Map 1's first portal to discover it.
  const p0 = exp.activeSim.portals[0];
  assert.ok(p0, 'Map 1 must have at least 1 natural perimeter portal');
  const scouts1 = listUnits(exp.activeSim, 1, ProtoKind.SCOUT);
  const [px, pz] = hexToWorld(p0.q, p0.r, HEX_RADIUS);
  orderMoveDrafted(exp.activeSim, [scouts1[0]], px, pz);
  for (let i = 0; i < 600 && !p0.discovered; i++) tickExpedition(exp, 1 / 30);
  assert.equal(p0.discovered, true, 'Scout reaching within 3 tiles must activate dormant portal');

  // Open the discovered portal -> allocates Map 2 (depth 2, parentMapId 1).
  const opened = activateDiscoveredPortal(exp, 1, p0.id);
  assert.equal(opened.ok, true, `Portal activation must succeed: ${opened.reason || ''}`);
  assert.equal(opened.targetMapId, 2);

  // Give Map 1 150C local bank and send 1 Scout + 1 Combatant across the portal to Map 2 (carries 100 + 50 = 150C!).
  exp.activeSim.bank.crystal = 150;
  const comb1 = listUnits(exp.activeSim, 1, ProtoKind.COMBATANT)[0];
  orderUnitsCrossPortal(exp, [scouts1[0], comb1], p0.id);
  for (let i = 0; i < 600; i++) {
    tickExpedition(exp, 1 / 30);
    const map2Entry = exp.maps.get(2);
    if (map2Entry && map2Entry.incomingArrivals.length >= 2) break;
  }
  assert.equal(exp.maps.get(2).incomingArrivals.length, 2, 'Both units must cross portal into Map 2 arrival queue');
  assert.equal(exp.activeSim.bank.crystal, 0, 'Map 1 local bank should transfer 150C with crossing units');

  // Switch active view from Map 1 -> Map 2: Map 1 must compact & only Map 2 is live!
  const sw = switchActiveMap(exp, 2);
  assert.equal(sw.ok, true);
  assert.equal(exp.activeMapId, 2);
  assert.ok(exp.maps.get(1).compact, 'Leaving Map 1 must compact it into a lightweight snapshot');
  assert.equal(exp.maps.get(1).compact.graceRemaining, 1.0, 'Freshly compacted Map 1 must start with 1.0s grace');

  // Verify Map 2 received both units + 150C transit crystal + free starter Base on first entry!
  assert.equal(listUnits(exp.activeSim, 1, ProtoKind.BASE).length, 1, 'First entry to Map 2 should include starter Base');
  assert.equal(listUnits(exp.activeSim, 1, ProtoKind.SCOUT).length, 1, 'Map 2 should spawn arriving Scout');
  assert.equal(listUnits(exp.activeSim, 1, ProtoKind.COMBATANT).length, 1, 'Map 2 should spawn arriving Combatant');
  assert.equal(exp.activeSim.bank.crystal, 150, 'Map 2 local bank must receive 150C carried across portal');

  // Retreat / Fallback on Map 2 -> must route to lowest connected mapId < 2 (which is Map 1, NOT Hub 0!).
  const m2Scout = listUnits(exp.activeSim, 1, ProtoKind.SCOUT)[0];
  const ret = orderUnitsRetreat(exp, [m2Scout]);
  assert.equal(ret.ok, true);
  assert.equal(ret.targetMapId, 1, 'Retreat/Fallback from Map 2 must target Map 1 (lowest connected < 2)');
  for (let i = 0; i < 300; i++) {
    tickExpedition(exp, 1 / 30);
    if (exp.maps.get(1).incomingArrivals.length >= 1) break;
  }
  assert.equal(exp.maps.get(1).incomingArrivals.length, 1, 'Retreating scout must arrive back in Map 1 queue');
  assert.equal(exp.activeSim.bank.crystal, 50, 'Retreating scout should carry 100C back from Map 2 (150 -> 50)');

  // Verify Explicit Map Closeout + Abandon Warning when closing root Map 1 while Map 2 still has a Combatant & 50C!
  const preview = previewCloseMap(exp, 1);
  assert.equal(preview.requiresWarning, true, 'Closing root Map 1 with units/loot on Map 1 & Map 2 must warn');
  assert.ok(preview.affectedMaps.some((m) => m.mapId === 2 && m.unitsCount >= 1 && m.bank >= 50),
    'Abandon warning must summarize stranded Combatant and 50C on child Map 2');

  const refused = closeFieldMap(exp, 1, { force: false });
  assert.equal(refused.ok, false);
  assert.equal(refused.needsConfirm, true, 'closeFieldMap without force must refuse when warning applies');

  // Compact export/import roundtrip BEFORE closing:
  const saved = exportExpeditionState(exp);
  const jsonRoundtrip = JSON.parse(JSON.stringify(saved));
  assert.ok(JSON.stringify(saved).length < 50000, `Compact save should stay tiny, got ${JSON.stringify(saved).length} bytes`);
  const restored = importExpeditionState(jsonRoundtrip);
  assert.equal(restored.activeMapId, 2);
  assert.equal(restored.hub.vaultCrystal, exp.hub.vaultCrystal);
  assert.equal(restored.maps.size, 2);
  assert.equal(restored.activeSim.bank.crystal, 50);

  // Confirmed close of root Map 1 closes both Map 1 & Map 2 and returns cleanly to Hub 0.
  const closed = closeFieldMap(exp, 1, { force: true });
  assert.equal(closed.ok, true);
  assert.equal(exp.activeMapId, HUB_MAP_ID);
  assert.equal(exp.maps.size, 0, 'Closing root Map 1 must close orphaned child Map 2 as well');
  console.log('PASS Test 4: Portal crossing, compact-on-leave, Retreat/Fallback, Abandon Warning, and compact save/load');
}

console.log('ALL HUB & MULTI-MAP TESTS PASSED');
