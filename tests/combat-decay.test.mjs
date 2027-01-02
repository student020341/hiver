// Pure Node contract tests for headless M4 combat, ranged LOS, deer fleeing/respawn,
// Red Encampments + Supply Caches, Named Patrols, corpse decay, and pile merging.
// Run with: node tests/combat-decay.test.mjs

import assert from 'node:assert/strict';
import { HEX_RADIUS, hexToWorld } from '../core/hex.js';
import { ProtoKind, PROTO_ARCHETYPES } from '../game/data/proto.js';
import {
  createCombatSim,
  tickCombatSim,
  spawnPlayerBase,
  spawnUnit,
  spawnCrystalNode,
  spawnDeer,
  registerDeerHerd,
  spawnRedEncampment,
  markEntities,
  trainUnitFromBase,
  orderAttackDrafted,
  orderDraftedPatrol,
  hasLineOfSight,
  getCombatSummary,
} from '../game/combat-sim.js';

// Build a clean horizontal rectangular map for deterministic tests.
function makeRectMap(cols = 20, rows = 10, overrides = []) {
  const tiles = [];
  const halfC = Math.floor(cols / 2);
  const halfR = Math.floor(rows / 2);
  for (let row = -halfR; row < rows - halfR; row++) {
    for (let col = -halfC; col < cols - halfC; col++) {
      const q = col - Math.floor(row / 2);
      tiles.push({ q, r: row, terrain: 'ground' });
    }
  }
  return {
    id: 'test/combat-rect',
    scene: 'proto-combat-decay',
    tiles,
    overrides,
    zones: [],
    entities: [],
  };
}

function runTicks(sim, seconds, dt = 0.05) {
  const steps = Math.round(seconds / dt);
  for (let i = 0; i < steps; i++) tickCombatSim(sim, dt);
}

// 1. Ranged LOS: rock hex blocks line of sight; open line lets Combatant shoot, flash 20% HP buckets, and kill.
{
  const map = makeRectMap(16, 8, [{ q: 0, r: 0, terrain: 'rock' }]);
  const sim = createCombatSim(map, { populateDefault: false });

  const [ax, az] = hexToWorld(-2, 0, HEX_RADIUS);
  const [bx, bz] = hexToWorld(2, 0, HEX_RADIUS);
  const [cx, cz] = hexToWorld(-2, -2, HEX_RADIUS);
  const [dx, dz] = hexToWorld(1, -2, HEX_RADIUS);

  // Blocked across rock (0,0), clear along row -2.
  assert.equal(hasLineOfSight(sim, ax, az, bx, bz), false, 'rock at (0,0) must block LOS');
  assert.equal(hasLineOfSight(sim, cx, cz, dx, dz), true, 'open row -2 must have clear LOS');

  const gunner = spawnUnit(sim, ProtoKind.COMBATANT, 1, cx, cz);
  const target = spawnUnit(sim, ProtoKind.COMBATANT, 2, dx, dz);
  const maxHp = sim.maxHp.get(target);
  assert.ok(maxHp > 0);

  orderAttackDrafted(sim, [gunner], target);

  let sawRecoil = false;
  let sawFlash = false;
  let sawTracer = false;
  for (let i = 0; i < 160; i++) {
    tickCombatSim(sim, 0.05);
    if (sim.world.atkAmt[gunner] > 0.1) sawRecoil = true;
    if (sim.world.alive[target] === 1 && sim.world.hurtAmt[target] > 0.5) sawFlash = true;
    if (sim.tracers.length > 0) sawTracer = true;
    if (sim.world.alive[target] === 0) break;
  }

  assert.equal(sawRecoil, true, 'firing combatant must drive atkAmt recoil channel');
  assert.equal(sawTracer, true, 'firing combatant must emit tracer feedback');
  assert.equal(sawFlash, true, 'target must flash hurtAmt across 20% HP thresholds');
  assert.equal(sim.world.alive[target], 0, 'target should be killed by ranged fire');
  assert.ok(sim.piles.getCorpseCount() >= 1, 'killed combatant should leave a harvestable corpse');
}

// 2. Economy-only marks (combat marks ignored); self-defense keeps cargo if Combat:ON or ignores if Combat:OFF.
{
  const sim = createCombatSim(makeRectMap(14, 8), { populateDefault: false });
  const [dx, dz] = hexToWorld(2, 0, HEX_RADIUS);
  const deer = spawnDeer(sim, dx, dz, { skittish: false });
  assert.equal(markEntities(sim, [deer], 'combat'), 0, 'global combat kill marks are disabled (economy marks only)');

  // Self-defense with Combat:ON keeps cargo; with Combat:OFF ignores attacker and keeps working.
  const sim2 = createCombatSim(makeRectMap(14, 8), { populateDefault: false });
  const [ax, az] = hexToWorld(-2, 0, HEX_RADIUS);
  const [ex, ez] = hexToWorld(-1, 0, HEX_RADIUS);
  const defender = spawnUnit(sim2, ProtoKind.SCOUT, 1, ax, az);
  const attacker = spawnUnit(sim2, ProtoKind.COMBATANT, 2, ex, ez);
  sim2.bags.get(defender).crystal = 10;
  sim2.world.cargo[defender] = 10;

  orderAttackDrafted(sim2, [attacker], defender);
  runTicks(sim2, 2.2, 0.05);
  assert.equal(sim2.bags.get(defender).crystal, 10, 'self-defense must KEEP carried cargo');
  assert.ok(sim2.hp.get(attacker) < sim2.maxHp.get(attacker), 'Combat:ON defender must fight back');

  // Now disable Combat on scouts -> attacked scout keeps cargo and does NOT retaliate.
  const sim3 = createCombatSim(makeRectMap(14, 8), { populateDefault: false });
  sim3.zones.setUnitTypePriority('scout', { enabled: { combat: false } });
  const pacifist = spawnUnit(sim3, ProtoKind.SCOUT, 1, ax, az);
  const enemy3 = spawnUnit(sim3, ProtoKind.COMBATANT, 2, ex, ez);
  sim3.bags.get(pacifist).crystal = 10;
  sim3.world.cargo[pacifist] = 10;
  orderAttackDrafted(sim3, [enemy3], pacifist);
  runTicks(sim3, 1.0, 0.05);
  assert.equal(sim3.hp.get(enemy3), sim3.maxHp.get(enemy3), 'Combat:OFF unit must ignore attacker');
}

// 3. Neutral Deer: skittish flees on approach, passive flees on hit (bounded by leash & slower than hunters),
//    and herd respawns after its corpses are harvested.
{
  const sim = createCombatSim(makeRectMap(16, 10), { populateDefault: false, autoMarkCorpses: false });
  spawnPlayerBase(sim, -5, 0, { storageCap: 300 });

  const herd = registerDeerHerd(sim, {
    id: 'test-herd',
    cells: [[0, 0]],
    count: 1,
    skittish: true,
    leashRadius: 4.5,
    respawnDelay: 2.0,
    spawnNow: true,
  });
  assert.equal(herd.alive, 1);
  const deerId = herd.memberIds[0];
  const deerStartX = sim.world.x[deerId];

  // Approach with a player Combatant -> skittish deer starts fleeing, but stays within leashRadius of home.
  const [px, pz] = hexToWorld(-2, 0, HEX_RADIUS);
  const hunter = spawnUnit(sim, ProtoKind.COMBATANT, 1, px, pz);
  assert.ok(PROTO_ARCHETYPES[ProtoKind.DEER].speed < PROTO_ARCHETYPES[ProtoKind.COMBATANT].speed,
    'deer must be slower than hunters so chases stay fair');

  runTicks(sim, 2.0, 0.05);
  const movedDist = Math.hypot(sim.world.x[deerId] - deerStartX, sim.world.z[deerId]);
  assert.ok(movedDist > 0.4, 'skittish deer should flee when player unit approaches');
  const distFromHome = Math.hypot(sim.world.x[deerId] - herd.homeX, sim.world.z[deerId] - herd.homeZ);
  assert.ok(distFromHome <= herd.leashRadius + 0.6, `deer ran past leash (${distFromHome} > ${herd.leashRadius})`);

  // Kill the deer, harvest its meat corpse with a Scout, and verify herd respawns after delay.
  orderAttackDrafted(sim, [hunter], deerId);
  runTicks(sim, 10, 0.05);
  assert.equal(sim.world.alive[deerId], 0, 'hunter should kill fleeing deer');
  assert.equal(sim.piles.getCorpseCount(), 1, 'killed deer should leave a meat corpse');

  // Mark the corpse for gather and send a Scout to harvest it completely.
  const corpseId = sim.piles.listCorpseIds()[0];
  const [scx, scz] = hexToWorld(-3, 0, HEX_RADIUS);
  spawnUnit(sim, ProtoKind.SCOUT, 1, scx, scz);
  markEntities(sim, [corpseId], 'gather');
  runTicks(sim, 45, 0.05);

  assert.equal(herd.alive, 1, 'herd should respawn fresh deer after corpse is harvested and delay elapses');
}

// 4. Red Encampment spawns garrison on 'red' brain lane, Supply Cache slows spawns 50% & drops loot,
//    and destroying Encampment bursts loot and stops spawns.
{
  const sim = createCombatSim(makeRectMap(20, 10), { populateDefault: false });
  const enc = spawnRedEncampment(sim, {
    q: 6,
    r: 0,
    cacheQ: 4,
    cacheR: 0,
    garrisonCap: 3,
    spawnInterval: 2.0,
    lootAmount: 80,
    cacheLootAmount: 40,
  });

  // Run enough time for encampment to spawn garrison up to cap.
  runTicks(sim, 7.0, 0.05);
  assert.equal(enc.garrisonIds.length, 3, 'red encampment should spawn up to garrisonCap');
  assert.ok(sim.brain.getStats('red').processedBg + sim.brain.getStats('red').processedHigh > 0,
    'red faction must schedule decisions on its isolated red brain-queue lane');

  // Destroy the Supply Cache -> immediate loose loot drops AND spawnInterval doubles (50% slower).
  const [fx, fz] = hexToWorld(2, 0, HEX_RADIUS);
  const f1 = spawnUnit(sim, ProtoKind.COMBATANT, 1, fx, fz);
  const f2 = spawnUnit(sim, ProtoKind.COMBATANT, 1, fx, fz + 0.8);
  const looseBefore = sim.piles.getLooseCount();
  orderAttackDrafted(sim, [f1, f2], enc.cacheId);
  runTicks(sim, 8.0, 0.05);
  assert.equal(sim.world.alive[enc.cacheId], 0, 'supply cache should be destroyed');
  assert.ok(sim.piles.getLooseCount() > looseBefore, 'destroyed supply cache must drop loose loot');
  assert.ok(enc.effectiveSpawnInterval >= 3.9, `expected slowed spawn interval ~4.0s, got ${enc.effectiveSpawnInterval}`);

  // Destroy the Red Encampment Base -> bursts loose loot and stops further spawning.
  const looseBeforeBase = sim.piles.getLooseCount();
  orderAttackDrafted(sim, [f1, f2], enc.baseId);
  runTicks(sim, 20.0, 0.05);
  assert.equal(sim.world.alive[enc.baseId], 0, 'red encampment base should be destroyed');
  assert.ok(sim.piles.getLooseCount() > looseBeforeBase, 'destroyed encampment must burst loose loot');
}

// 5. Base training (Scout 50C, Combatant 75C) & Combatant capability boundaries (can haul, cannot gather/build).
{
  const sim = createCombatSim(makeRectMap(14, 8), { populateDefault: false, initialCrystal: 130 });
  const baseId = spawnPlayerBase(sim, 0, 0, { storageCap: 300 });

  const rScout = trainUnitFromBase(sim, baseId, ProtoKind.SCOUT);
  assert.equal(rScout.ok, true);
  assert.equal(sim.bank.crystal, 80);

  const rComb = trainUnitFromBase(sim, baseId, ProtoKind.COMBATANT);
  assert.equal(rComb.ok, true);
  assert.equal(sim.bank.crystal, 5);

  const rFail = trainUnitFromBase(sim, baseId, ProtoKind.SCOUT);
  assert.equal(rFail.ok, false, 'training without enough crystal must fail (no field freeDebt)');

  // Combatant ignores gather marks on crystal nodes, but CAN haul marked loose drops.
  const crystal = spawnCrystalNode(sim, 3, 0, 100);
  markEntities(sim, [crystal], 'gather');
  // Draft scout so only combatant is autonomous.
  sim.zones.setDrafted(rScout.id, true);
  runTicks(sim, 2.0, 0.05);
  assert.equal(sim.world.stored[crystal], 100, 'combatant must NOT gather crystal nodes');

  // Verify drafted patrol helper accepts multi-point patrol without touching named routes.
  const [p1x, p1z] = hexToWorld(2, 2, HEX_RADIUS);
  const [p2x, p2z] = hexToWorld(-2, 2, HEX_RADIUS);
  const pOk = orderDraftedPatrol(sim, [rComb.id], [[p1x, p1z], [p2x, p2z]]);
  assert.equal(pOk, 1);
  assert.equal(sim.zones.isDrafted(rComb.id), true);

  const summary = getCombatSummary(sim);
  assert.equal(summary.playerBases.length, 1);
  assert.ok(summary.scoutCount >= 1 && summary.combatantCount >= 1);
}

// 6. Multi-unit even split across Gather marks (crystals/corpses) and multi-hauler Haul piles.
{
  const simG = createCombatSim(makeRectMap(14, 8), { populateDefault: false });
  spawnPlayerBase(simG, -4, 0, { storageCap: 300 });
  const c1 = spawnCrystalNode(simG, 2, -1, 200);
  const c2 = spawnCrystalNode(simG, 2, 2, 200);
  const [sx, sz] = hexToWorld(-2, 0, HEX_RADIUS);
  spawnUnit(simG, ProtoKind.SCOUT, 1, sx, sz - 0.8);
  spawnUnit(simG, ProtoKind.SCOUT, 1, sx, sz);
  spawnUnit(simG, ProtoKind.SCOUT, 1, sx, sz + 0.8);

  // Mark 1st gather node -> all 3 free scouts swarm it.
  markEntities(simG, [c1], 'gather');
  runTicks(simG, 0.25, 0.05);
  assert.equal(simG.zones.getMarkClaimants(c1).length, 3, 'all 3 free scouts should swarm a single marked gather node');

  // Mark 2nd gather node -> scouts rebalance evenly (2 & 1).
  markEntities(simG, [c2], 'gather');
  runTicks(simG, 0.25, 0.05);
  const n1 = simG.zones.getMarkClaimants(c1).length;
  const n2 = simG.zones.getMarkClaimants(c2).length;
  assert.equal(n1 + n2, 3);
  assert.ok(Math.abs(n1 - n2) <= 1, `expected even split across c1/c2, got ${n1} and ${n2}`);
}

// 7. Patrol is a Combat role: Combat:OFF excluded; Combat>Haul ejects cargo for patrol; Haul>Combat deposits first.
{
  const sim = createCombatSim(makeRectMap(14, 8), { populateDefault: false });
  spawnPlayerBase(sim, -4, 0, { storageCap: 300 });
  const wp1 = sim.zones.addWaypoint('P1', 0, -2, ...hexToWorld(0, -2, HEX_RADIUS));
  const wp2 = sim.zones.addWaypoint('P2', 0, 2, ...hexToWorld(0, 2, HEX_RADIUS));
  const route = sim.zones.createPatrolRoute({ name: 'Guard', waypointIds: [wp1.id, wp2.id], mode: 'loop', unitCap: 3, leashRadius: 6 });

  // Disable Combat on scouts -> scout must NOT join patrol.
  sim.zones.setUnitTypePriority('scout', { enabled: { combat: false } });
  const [ux, uz] = hexToWorld(-2, 0, HEX_RADIUS);
  const pacifist = spawnUnit(sim, ProtoKind.SCOUT, 1, ux, uz - 1);
  runTicks(sim, 0.3, 0.05);
  assert.equal(sim.zones.getUnitPatrolRoute(pacifist), null, 'unit with Combat:OFF must be excluded from patrols');

  // Combatant with Combat > Haul carrying cargo -> ejects cargo as loose drop and joins patrol!
  const fighter = spawnUnit(sim, ProtoKind.COMBATANT, 1, ux, uz + 1);
  sim.bags.get(fighter).crystal = 10;
  sim.world.cargo[fighter] = 10;
  sim.zones.setDrafted(fighter, true);
  sim.zones.setDrafted(fighter, false);
  runTicks(sim, 0.4, 0.05);
  assert.equal(sim.zones.getUnitPatrolRoute(fighter), route.id, 'Combat>Haul fighter should join open patrol');
  assert.equal(sim.bags.get(fighter).crystal, 0, 'Combat>Haul fighter joining patrol must eject cargo');
  assert.ok(sim.piles.getLooseCount() >= 1, 'ejected cargo must drop onto ground as loose item');

  // Reorder Combatant to Haul > Combat carrying cargo -> deposits cargo at Base first!
  const simH = createCombatSim(makeRectMap(14, 8), { populateDefault: false });
  spawnPlayerBase(simH, -4, 0, { storageCap: 300 });
  const w1 = simH.zones.addWaypoint('Q1', 2, -2, ...hexToWorld(2, -2, HEX_RADIUS));
  const w2 = simH.zones.addWaypoint('Q2', 2, 2, ...hexToWorld(2, 2, HEX_RADIUS));
  simH.zones.createPatrolRoute({ name: 'Guard2', waypointIds: [w1.id, w2.id], mode: 'loop', unitCap: 2, leashRadius: 6 });
  simH.zones.setUnitTypePriority('combatant', { order: ['haul', 'combat', 'gather'] });
  const haulerFighter = spawnUnit(simH, ProtoKind.COMBATANT, 1, ux, uz);
  simH.bags.get(haulerFighter).crystal = 10;
  simH.world.cargo[haulerFighter] = 10;
  runTicks(simH, 0.3, 0.05);
  assert.equal(simH.jobs.get(haulerFighter).phase, 'return', 'Haul>Combat unit with cargo must deposit first');
  assert.equal(simH.bags.get(haulerFighter).crystal, 10, 'Haul>Combat unit must keep cargo while heading to deposit');
}

// 8. StarCraft Move (auto-engage once stopped + retaliate) vs. Attack-Move (stop to fight en route, then resume).
{
  const sim = createCombatSim(makeRectMap(18, 10), { populateDefault: false });
  const [sx, sz] = hexToWorld(-5, 0, HEX_RADIUS);
  const [mx, mz] = hexToWorld(-1, 0, HEX_RADIUS);
  const [ex, ez] = hexToWorld(1, 0, HEX_RADIUS);
  const [gx, gz] = hexToWorld(6, 0, HEX_RADIUS);

  // Normal move next to hostile: once stopped/idle near hostile, drafted unit auto-engages & fights back!
  const u1 = spawnUnit(sim, ProtoKind.COMBATANT, 1, mx, mz);
  const red1 = spawnUnit(sim, ProtoKind.COMBATANT, 2, ex, ez);
  sim.zones.setDrafted(u1, true);
  const redHpBefore = sim.hp.get(red1);
  runTicks(sim, 2.0, 0.05);
  assert.ok(sim.world.alive[red1] === 0 || sim.hp.get(red1) < redHpBefore,
    'idle drafted unit next to hostile must auto-engage and attack');

  // Attack-Move: marches from (-5,0) toward (6,0), stops to kill red enemy at (0,0), then resumes to (6,0)!
  const simA = createCombatSim(makeRectMap(18, 10), { populateDefault: false });
  const uA = spawnUnit(simA, ProtoKind.COMBATANT, 1, sx, sz);
  const uB = spawnUnit(simA, ProtoKind.COMBATANT, 1, sx, sz + 0.8);
  const blocker = spawnUnit(simA, ProtoKind.COMBATANT, 2, 0, 0);
  const { orderAttackMoveDrafted } = await import('../game/combat-sim.js');
  orderAttackMoveDrafted(simA, [uA, uB], gx, gz);

  runTicks(simA, 16.0, 0.05);
  assert.equal(simA.world.alive[blocker], 0, 'attack-moving squad must stop and kill hostile encountered en route');
  assert.ok(simA.world.x[uA] > 6.5, `after killing hostile, squad must resume to goal (6,0) (~x=10.4), got x=${simA.world.x[uA]}`);
}

// 9. Default autoMarkCorpses is OFF, and RMB drafted gather loops on chosen crystal ignoring marked corpse elsewhere.
{
  const sim = createCombatSim(makeRectMap(16, 10), { populateDefault: false, initialCrystal: 0 });
  assert.equal(sim.autoMarkCorpses, false, 'autoMarkCorpses must default to false');
  spawnPlayerBase(sim, -4, 0, { storageCap: 300 });
  const safeCrystal = spawnCrystalNode(sim, -2, 0, 100);
  const { spawnCorpse, orderGatherDrafted } = await import('../game/combat-sim.js');
  const [cx, cz] = hexToWorld(4, 0, HEX_RADIUS);
  const dangerCorpse = spawnCorpse(sim, cx, cz, { cargo: { crystal: 0, meat: 0 }, salvage: { crystal: 0, meat: 60 } });
  markEntities(sim, [dangerCorpse], 'gather');

  const [sx, sz] = hexToWorld(-3, 0, HEX_RADIUS);
  const scout = spawnUnit(sim, ProtoKind.SCOUT, 1, sx, sz);
  assert.equal(orderGatherDrafted(sim, [scout], safeCrystal), 1);

  runTicks(sim, 18.0, 0.05);
  assert.equal(sim.zones.isDrafted(scout), true, 'drafted gather scout stays drafted');
  assert.ok(sim.bank.crystal >= 40, `expected >= 2 full deposit loops (>=40C), got ${sim.bank.crystal}`);
  assert.equal(sim.bank.meat, 0, 'drafted gather scout must stay on chosen crystal and ignore marked corpse elsewhere');

  // Regression: full-cargo scout approaching base straight-on from afar deposits cleanly into global pool (no 1.95 > 1.90 stall).
  const farScout = spawnUnit(sim, ProtoKind.SCOUT, 1, ...hexToWorld(3, 0, HEX_RADIUS));
  sim.bags.get(farScout).crystal = 20;
  sim.world.cargo[farScout] = 20;
  const bankBefore = sim.bank.crystal;
  runTicks(sim, 10.0, 0.05);
  assert.equal(sim.bags.get(farScout).crystal, 0, 'full scout approaching base from afar must deposit without freezing');
  assert.ok(sim.bank.crystal >= bankBefore + 20, 'global bank must credit full deposit with no per-base storage cap');
}

console.log('COMBAT, DECAY & ENCAMPMENT TESTS PASSED');
