// Pure headless M5b Hub & Multi-Map expedition controller.
// Maintains at most one live ECS world (activeSim), compacts inactive maps to lightweight
// JSON snapshots, ticks off-screen maps with frame-spread abstract updates, and manages
// physical Extract/Portal/Retreat transits, explicit map closeout, and compact save/load.

import { EntityFlag, isEntityAlive, spawnEntity } from '../core/ecs.js';
import {
  HEX_DIRS,
  HEX_RADIUS,
  elevationToY,
  hexDistance,
  hexKey,
  hexToWorld,
  worldToHex,
} from '../core/hex.js';
import { validateMap } from '../core/map.js';
import { createLoadoutManager } from '../core/loadouts.js';
import {
  computeCoverageRatio,
  computeFactionCombatPower,
  stepCompactMapAbstractTick,
} from '../core/compact-sim.js';
import {
  ProtoKind,
  ResourceKind,
  PROTO_ARCHETYPES,
  protoKindFromName,
} from './data/proto.js';
import {
  buildProtoProceduralMap,
  rollExpeditionBranches,
} from './data/procgen-presets.js';
import {
  createCombatSim,
  despawnEntityCleanly,
  orderMoveDrafted,
  spawnCorpse,
  spawnCrystalNode,
  spawnDeer,
  spawnLooseDrop,
  spawnPlayerBase,
  spawnUnit,
  tickCombatSim,
} from './combat-sim.js';

export const HUB_MAP_ID = 0;

export const TRANSIT_CAPACITY = Object.freeze({
  [ProtoKind.SCOUT]: 100,
  [ProtoKind.COMBATANT]: 50,
});

export const PROTO_UNIT_COSTS = Object.freeze({
  scout: PROTO_ARCHETYPES[ProtoKind.SCOUT].buildCost,
  combatant: PROTO_ARCHETYPES[ProtoKind.COMBATANT].buildCost,
});

export const PROTO_COMPACT_STATS = Object.freeze({
  scout: Object.freeze({
    maxHp: PROTO_ARCHETYPES[ProtoKind.SCOUT].maxHp,
    atkDamage: PROTO_ARCHETYPES[ProtoKind.SCOUT].dmg,
    atkCooldown: PROTO_ARCHETYPES[ProtoKind.SCOUT].atkInterval,
    isWorker: true,
    isCombat: false,
    isBuilding: false,
  }),
  combatant: Object.freeze({
    maxHp: PROTO_ARCHETYPES[ProtoKind.COMBATANT].maxHp,
    atkDamage: PROTO_ARCHETYPES[ProtoKind.COMBATANT].dmg,
    atkCooldown: PROTO_ARCHETYPES[ProtoKind.COMBATANT].atkInterval,
    isWorker: false,
    isCombat: true,
    isBuilding: false,
  }),
  base: Object.freeze({
    maxHp: PROTO_ARCHETYPES[ProtoKind.BASE].maxHp,
    atkDamage: 0,
    atkCooldown: 0,
    isWorker: false,
    isCombat: false,
    isBuilding: true,
  }),
  supply_cache: Object.freeze({
    maxHp: PROTO_ARCHETYPES[ProtoKind.SUPPLY_CACHE].maxHp,
    atkDamage: 0,
    atkCooldown: 0,
    isWorker: false,
    isCombat: false,
    isBuilding: true,
  }),
});

const DEFAULT_HUB_PRESETS = Object.freeze([
  { name: 'Balanced', counts: { scout: 2, combatant: 1 } },
  { name: 'Gather Crew', counts: { scout: 3 } },
  { name: 'Strike Team', counts: { scout: 1, combatant: 3 } },
]);

const TRANSIT_ARRIVE_DIST = 1.2;

// Return true if the tile at (q, r) can host ground units.
function isWalkableTile(tile) {
  if (!tile) return false;
  const elev = tile.elevation ?? 1;
  return elev > 0 && tile.terrain !== 'water' && tile.terrain !== 'lava' && tile.terrain !== 'rock';
}

// Collect walkable neighbor hexes expanding outward from (cq, cr) while respecting |dElev| <= 1 on ring 1.
function collectSpawnSlots(tileMap, cq, cr, needed, excludeKeys = new Set()) {
  const center = tileMap.get(hexKey(cq, cr));
  const cElev = center ? (center.elevation ?? 1) : 1;
  const out = [];
  const seen = new Set(excludeKeys);
  const queue = [[cq, cr, cElev]];
  let head = 0;

  while (head < queue.length && out.length < needed) {
    const [q, r, elev] = queue[head++];
    for (let i = 0; i < 6 && out.length < needed; i++) {
      const nq = q + HEX_DIRS[i][0];
      const nr = r + HEX_DIRS[i][1];
      const nk = hexKey(nq, nr);
      const tile = tileMap.get(nk);
      if (!isWalkableTile(tile)) continue;
      const nElev = tile.elevation ?? 1;
      if (Math.abs(nElev - elev) > 1) continue;
      if (!seen.has(nk)) {
        seen.add(nk);
        out.push([nq, nr]);
        queue.push([nq, nr, nElev]);
      }
    }
  }
  while (out.length < needed) out.push([cq, cr]);
  return out;
}

// Spawn a non-player entity from a procedural map blueprint without overwriting team 1 starts.
function spawnNonPlayerEntities(sim, entities) {
  if (!Array.isArray(entities)) return;
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    if (!e || typeof e.kind !== 'string' || e.team === 1) continue;
    const team = e.team ?? 0;
    const [wx, wz] = hexToWorld(e.q, e.r, HEX_RADIUS);
    const tile = sim.tileMap.get(hexKey(e.q, e.r));
    const y = elevationToY(tile ? (tile.elevation ?? 1) : 1);

    if (e.kind === 'base') {
      spawnPlayerBase(sim, e.q, e.r, { team: team || 2 });
    } else if (e.kind === 'scout') {
      spawnUnit(sim, ProtoKind.SCOUT, team || 2, wx, wz);
    } else if (e.kind === 'combatant') {
      spawnUnit(sim, ProtoKind.COMBATANT, team || 2, wx, wz);
    } else if (e.kind === 'crystal') {
      spawnCrystalNode(sim, e.q, e.r, e.amount || 300);
    } else if (e.kind === 'loose') {
      spawnLooseDrop(sim, wx, wz, e.resource || ResourceKind.CRYSTAL, e.amount || 10);
    } else if (e.kind === 'deer') {
      spawnDeer(sim, wx, wz);
    } else if (e.kind === 'corpse') {
      spawnCorpse(sim, wx, wz, { salvage: { crystal: 0, meat: e.amount || 30 } });
    } else if (e.kind === 'supply_cache') {
      const cacheArch = PROTO_ARCHETYPES[ProtoKind.SUPPLY_CACHE];
      const cacheId = spawnEntity(sim.world, {
        kind: ProtoKind.SUPPLY_CACHE,
        team: team || 2,
        flags: cacheArch.flags,
        x: wx,
        y,
        z: wz,
      });
      sim.steer.radii.set(cacheId, cacheArch.steerRadius);
      sim.steer.masses.set(cacheId, cacheArch.mass);
      sim.steer.navGrid.addObstacle(cacheId, wx, wz, cacheArch.steerRadius);
      sim.hp.set(cacheId, cacheArch.maxHp);
      sim.maxHp.set(cacheId, cacheArch.maxHp);
      sim.tints.set(cacheId, [1.0, 0.56, 0.28, 1.0]);
    }
  }
}

// Spawn 1 free starter Base adjacent to startCell plus exact loadout counts or incoming arrivals.
function spawnPlayerStartForce(sim, meta, loadoutCounts, arrivals = null) {
  const [sq, sr] = meta.startCell;
  const reserved = new Set([hexKey(sq, sr)]);
  for (const p of meta.portalAnchors || []) reserved.add(hexKey(p.q, p.r));
  for (const [rq, rr] of meta.startResourceAnchors || []) reserved.add(hexKey(rq, rr));
  for (const [rq, rr] of meta.resourceAnchors || []) reserved.add(hexKey(rq, rr));

  const unitQueue = [];
  if (Array.isArray(arrivals) && arrivals.length > 0) {
    for (const a of arrivals) unitQueue.push(a);
  } else if (loadoutCounts) {
    const scoutCount = loadoutCounts.scout || 0;
    const combatCount = loadoutCounts.combatant || 0;
    for (let i = 0; i < scoutCount; i++) unitQueue.push({ kind: ProtoKind.SCOUT });
    for (let i = 0; i < combatCount; i++) unitQueue.push({ kind: ProtoKind.COMBATANT });
  }

  const slots = collectSpawnSlots(sim.tileMap, sq, sr, unitQueue.length + 1, reserved);
  const [baseQ, baseR] = slots[0] || [sq, sr];
  spawnPlayerBase(sim, baseQ, baseR, { team: 1 });

  for (let i = 0; i < unitQueue.length; i++) {
    const spec = unitQueue[i];
    const [uq, ur] = slots[1 + i] || [sq, sr];
    const [wx, wz] = hexToWorld(uq, ur, HEX_RADIUS);
    const kindId = typeof spec.kind === 'number' ? spec.kind : protoKindFromName(spec.kind);
    if (kindId !== ProtoKind.SCOUT && kindId !== ProtoKind.COMBATANT) continue;
    const id = spawnUnit(sim, kindId, 1, wx, wz, spec.maxHp ? { maxHp: spec.maxHp } : {});
    if (spec.hp > 0) sim.hp.set(id, Math.min(spec.hp, sim.maxHp.get(id) ?? spec.hp));
    if (spec.transitCrystal > 0) sim.bank.crystal += spec.transitCrystal;
  }
}

// Map generated perimeter portals onto rolled persistent branch definitions.
function buildPortalLinks(portals, branches) {
  const links = {};
  if (!Array.isArray(portals) || !Array.isArray(branches) || branches.length === 0) return links;
  for (let i = 0; i < portals.length; i++) {
    const portal = portals[i];
    const b = branches[i % branches.length];
    links[portal.id] = {
      difficulty: b.difficulty,
      size: b.size,
      seed: b.seed,
      depth: b.depth,
      targetMapId: null,
    };
  }
  return links;
}

// Count surviving mobile units and crystal total in an arrival queue.
function summarizeArrivals(arrivals) {
  let count = 0;
  let crystal = 0;
  if (Array.isArray(arrivals)) {
    count = arrivals.length;
    for (let i = 0; i < arrivals.length; i++) crystal += arrivals[i].transitCrystal || 0;
  }
  return { count, crystal };
}

// Build the authored Hub hex disk map validated against core/map.js.
export function createHubMap() {
  const overrides = [
    { q: 0, r: 0, terrain: 'pad', elevation: 1 },
    { q: -1, r: 0, terrain: 'pad', elevation: 1 },
    { q: 1, r: 0, terrain: 'pad', elevation: 1 },
    { q: -2, r: 0, terrain: 'pad', elevation: 1 },
    { q: 2, r: 0, terrain: 'pad', elevation: 1 },
    { q: 0, r: -1, terrain: 'pad', elevation: 1 },
    { q: 0, r: 1, terrain: 'pad', elevation: 1 },
  ];
  const raw = {
    id: 'proto/hub',
    scene: 'proto-hub-loop',
    title: 'Proto Hub',
    status: 'authored',
    description: 'Central staging hub for loadout deployment, vault banking, and extraction.',
    biome: 'grassy',
    disk: { radius: 6, terrain: 'ground' },
    overrides,
    zones: [
      { id: 'staging', kind: 'staging', cells: [[-2, 0], [-1, 0], [0, 0], [1, 0], [2, 0]] },
      { id: 'extract', kind: 'extract', cells: [[0, 0]] },
    ],
    entities: [],
  };
  const validated = validateMap(raw);
  return validated.ok ? validated.map : raw;
}

// Create a fresh headless multi-map expedition controller starting at Hub (mapId 0).
export function createExpedition({
  vaultCrystal = 250,
  freeDebt = 0,
  startingSeed = 2027,
  txLog = null,
} = {}) {
  return {
    startingSeed,
    txLog,
    hub: {
      mapId: HUB_MAP_ID,
      vaultCrystal,
      freeDebt,
      loadouts: createLoadoutManager({
        defaultSlots: DEFAULT_HUB_PRESETS,
        unitCosts: PROTO_UNIT_COSTS,
        freeFallbackKind: 'scout',
      }),
    },
    maps: new Map(),
    activeMapId: HUB_MAP_ID,
    activeSim: null,
    nextMapId: 1,
    expeditionSize: 'medium',
    earlyEasyCount: 0,
    earlyMediumCount: 0,
    bgCursor: 0,
    returnedThisRun: { scout: 0, combatant: 0 },
  };
}

// Deploy a loadout from Hub onto root Map 1, granting 1 free starter Base and enforcing freeDebt floor.
export function deployFromHub(exp, {
  loadoutCounts,
  seed,
  size = 'medium',
  difficulty = 'peaceful',
} = {}) {
  const evalRes = exp.hub.loadouts.evaluateLoadout(loadoutCounts, exp.hub.vaultCrystal, exp.hub.freeDebt);
  if (!evalRes.canAfford && !evalRes.usesFreeFloor) {
    return { ok: false, reason: 'Insufficient Vault Crystal', eval: evalRes };
  }

  exp.hub.vaultCrystal -= evalRes.effectiveCost;
  exp.hub.freeDebt += evalRes.addedDebt;
  exp.hub.loadouts.recordLastDeployed(evalRes.grantedCounts);

  exp.returnedThisRun = { scout: 0, combatant: 0 };
  exp.expeditionSize = size;
  exp.earlyEasyCount = 0;
  exp.earlyMediumCount = 0;
  exp.nextMapId = 2;
  exp.maps.clear();

  const mapSeed = seed ?? exp.startingSeed;
  const branches = rollExpeditionBranches({
    seed: mapSeed,
    depth: 1,
    expeditionSize: size,
    earlyEasyCount: 0,
    earlyMediumCount: 0,
  });
  const proc = buildProtoProceduralMap({
    seed: mapSeed,
    size,
    difficulty,
    exitCount: branches.length,
  });
  const sim = createCombatSim(proc.map, {
    populateDefault: false,
    spawnMapEntities: false,
    initialCrystal: 0,
    initialMeat: 0,
  });
  spawnNonPlayerEntities(sim, proc.map.entities);
  spawnPlayerStartForce(sim, proc.meta, evalRes.grantedCounts);

  const entry = {
    mapId: 1,
    parentMapId: HUB_MAP_ID,
    seed: mapSeed,
    size: proc.size,
    difficulty: proc.difficulty,
    depth: 1,
    exitCount: branches.length,
    prevExitCount: null,
    startCell: [...proc.meta.startCell],
    returnPortalCell: [...proc.meta.startCell],
    initialized: true,
    compact: null,
    incomingArrivals: [],
    pendingTransits: new Map(),
    portalLinks: buildPortalLinks(sim.portals, branches),
  };

  exp.maps.set(1, entry);
  exp.activeMapId = 1;
  exp.activeSim = sim;

  return {
    ok: true,
    mapId: 1,
    usedFreeFloor: evalRes.usesFreeFloor,
    grantedCounts: { ...evalRes.grantedCounts },
  };
}

// Open a discovered dormant portal on mapId, allocating a persistent child MapEntry once.
export function activateDiscoveredPortal(exp, mapId, portalId) {
  const entry = exp.maps.get(mapId);
  if (!entry) return { ok: false, reason: 'Map not found' };
  const link = entry.portalLinks[portalId];
  if (!link) return { ok: false, reason: 'Portal not found' };

  let discovered = false;
  if (exp.activeMapId === mapId && exp.activeSim) {
    const portal = exp.activeSim.portals.find((p) => p.id === portalId);
    discovered = Boolean(portal?.discovered);
  } else if (entry.compact && Array.isArray(entry.compact.discoveredPortals)) {
    discovered = entry.compact.discoveredPortals.includes(portalId);
  }
  if (!discovered) return { ok: false, reason: 'Portal not yet discovered' };

  if (link.targetMapId !== null) {
    return { ok: true, targetMapId: link.targetMapId, alreadyOpen: true };
  }

  const childId = exp.nextMapId++;
  if (link.depth <= 2) {
    if (link.difficulty === 'peaceful') exp.earlyEasyCount++;
    if (link.difficulty === 'skirmish') exp.earlyMediumCount++;
  }
  link.targetMapId = childId;

  exp.maps.set(childId, {
    mapId: childId,
    parentMapId: mapId,
    seed: link.seed,
    size: link.size,
    difficulty: link.difficulty,
    depth: link.depth,
    exitCount: null,
    prevExitCount: Object.keys(entry.portalLinks).length,
    startCell: null,
    returnPortalCell: null,
    initialized: false,
    compact: null,
    incomingArrivals: [],
    pendingTransits: new Map(),
    portalLinks: {},
  });

  return { ok: true, targetMapId: childId, alreadyOpen: false };
}

// Order alive player mobile units to march to the Evac pad and extract to Hub (mapId 0).
export function orderUnitsExtractToHub(exp, unitIds) {
  const entry = exp.maps.get(exp.activeMapId);
  const sim = exp.activeSim;
  if (!entry || !sim || !entry.startCell) {
    return { ok: false, reason: 'No active field map', count: 0, targetMapId: HUB_MAP_ID };
  }

  const [eq, er] = entry.startCell;
  const [ex, ez] = hexToWorld(eq, er, HEX_RADIUS);
  const valid = [];
  for (let i = 0; i < unitIds.length; i++) {
    const id = unitIds[i];
    if (!isEntityAlive(sim.world, id) || sim.world.team[id] !== 1) continue;
    if ((sim.world.flags[id] & EntityFlag.MOBILE) === 0) continue;
    valid.push(id);
  }
  const count = orderMoveDrafted(sim, valid, ex, ez);
  for (let i = 0; i < valid.length; i++) {
    entry.pendingTransits.set(valid[i], {
      mode: 'extract',
      targetMapId: HUB_MAP_ID,
      q: eq,
      r: er,
    });
  }
  return { ok: true, count, targetMapId: HUB_MAP_ID };
}

// Order alive player mobile units to march to an activated portal and cross to its linked map.
export function orderUnitsCrossPortal(exp, unitIds, portalId) {
  const entry = exp.maps.get(exp.activeMapId);
  const sim = exp.activeSim;
  if (!entry || !sim) return { ok: false, reason: 'No active field map', count: 0 };

  const link = entry.portalLinks[portalId];
  if (!link || link.targetMapId === null) {
    return { ok: false, reason: 'Portal not activated', count: 0 };
  }
  const portal = sim.portals.find((p) => p.id === portalId);
  if (!portal) return { ok: false, reason: 'Portal coordinates missing', count: 0 };

  const [px, pz] = hexToWorld(portal.q, portal.r, HEX_RADIUS);
  const valid = [];
  for (let i = 0; i < unitIds.length; i++) {
    const id = unitIds[i];
    if (!isEntityAlive(sim.world, id) || sim.world.team[id] !== 1) continue;
    if ((sim.world.flags[id] & EntityFlag.MOBILE) === 0) continue;
    valid.push(id);
  }
  const count = orderMoveDrafted(sim, valid, px, pz);
  for (let i = 0; i < valid.length; i++) {
    entry.pendingTransits.set(valid[i], {
      mode: 'portal',
      portalId,
      targetMapId: link.targetMapId,
      q: portal.q,
      r: portal.r,
    });
  }
  return { ok: true, count, targetMapId: link.targetMapId };
}

// Retreat units to the lowest connected mapId strictly below the active mapId (Hub 0 from Map 1).
export function orderUnitsRetreat(exp, unitIds) {
  const entry = exp.maps.get(exp.activeMapId);
  const sim = exp.activeSim;
  if (!entry || !sim) return { ok: false, reason: 'No active field map', count: 0 };

  let minTarget = entry.parentMapId;
  for (const link of Object.values(entry.portalLinks)) {
    if (link.targetMapId !== null && link.targetMapId < exp.activeMapId && link.targetMapId < minTarget) {
      minTarget = link.targetMapId;
    }
  }

  if (minTarget === HUB_MAP_ID) {
    return orderUnitsExtractToHub(exp, unitIds);
  }

  const pad = entry.returnPortalCell || entry.startCell;
  const [rq, rr] = pad;
  const [rx, rz] = hexToWorld(rq, rr, HEX_RADIUS);
  const valid = [];
  for (let i = 0; i < unitIds.length; i++) {
    const id = unitIds[i];
    if (!isEntityAlive(sim.world, id) || sim.world.team[id] !== 1) continue;
    if ((sim.world.flags[id] & EntityFlag.MOBILE) === 0) continue;
    valid.push(id);
  }
  const count = orderMoveDrafted(sim, valid, rx, rz);
  for (let i = 0; i < valid.length; i++) {
    entry.pendingTransits.set(valid[i], {
      mode: 'retreat',
      targetMapId: minTarget,
      q: rq,
      r: rr,
    });
  }
  return { ok: true, count, targetMapId: minTarget };
}

// Compact a live combat sim into a lightweight JSON snapshot with zero tile arrays.
export function compactCombatSim(sim, entry) {
  let totalWalkableCells = 0;
  for (const tile of sim.tileMap.values()) {
    if (isWalkableTile(tile)) totalWalkableCells++;
  }

  const playerCounts = { scout: 0, combatant: 0 };
  const enemyCounts = { scout: 0, combatant: 0, base: 0, supply_cache: 0 };
  const playerPositions = [];
  const enemyPositions = [];
  const nodes = [];
  const entities = [];
  let playerBases = 0;
  let remainingResources = 0;

  const [sq, sr] = entry.startCell || [0, 0];

  for (let id = 0; id < sim.world.highWater; id++) {
    if (sim.world.alive[id] === 0) continue;
    const kind = sim.world.kind[id];
    const team = sim.world.team[id];
    const arch = PROTO_ARCHETYPES[kind];
    if (!arch) continue;
    const [q, r] = worldToHex(sim.world.x[id], sim.world.z[id], HEX_RADIUS);

    if (kind === ProtoKind.CRYSTAL) {
      const amount = sim.world.stored[id] || 0;
      if (amount > 0) {
        remainingResources += amount;
        nodes.push({ q, r, amount });
      }
      continue;
    }

    if (kind === ProtoKind.BASE && team === 1) playerBases++;
    if (team === 1 && (kind === ProtoKind.SCOUT || kind === ProtoKind.COMBATANT)) {
      playerCounts[arch.name] = (playerCounts[arch.name] || 0) + 1;
      playerPositions.push([q, r]);
    }
    if (team === 2) {
      enemyCounts[arch.name] = (enemyCounts[arch.name] || 0) + 1;
      enemyPositions.push([q, r]);
    }

    const bag = sim.bags.get(id);
    entities.push({
      kind: arch.name,
      team,
      q,
      r,
      hp: sim.hp.get(id) ?? (arch.maxHp ?? 0),
      maxHp: sim.maxHp.get(id) ?? (arch.maxHp ?? 0),
      bagCrystal: bag?.crystal || 0,
      bagMeat: bag?.meat || 0,
      stored: sim.world.stored[id] || 0,
      resource: sim.resourceKinds.get(id) || null,
      _dist: hexDistance(q, r, sq, sr),
    });
  }

  // Sort closest-first so abstract casualty removal scanning from the end trims outer units first.
  entities.sort((a, b) => a._dist - b._dist);
  for (let i = 0; i < entities.length; i++) delete entities[i]._dist;

  const discoveredPortals = sim.portals.filter((p) => p.discovered).map((p) => p.id);
  const playerCoverage = computeCoverageRatio(playerPositions, totalWalkableCells, 2.5);
  const enemyCoverage = computeCoverageRatio(enemyPositions, totalWalkableCells, 2.5);

  return {
    mapId: entry.mapId,
    bank: sim.bank.crystal,
    meat: sim.bank.meat,
    graceRemaining: 1.0,
    gatherAccum: 0,
    playerBases,
    remainingResources,
    playerCounts,
    enemyCounts,
    playerCoverage,
    enemyCoverage,
    playerCombatPower: computeFactionCombatPower(playerCounts, PROTO_COMPACT_STATS),
    enemyCombatPower: computeFactionCombatPower(enemyCounts, PROTO_COMPACT_STATS),
    encounterAccum: 0,
    underAttack: false,
    discoveredPortals,
    nodes,
    entities,
  };
}

// Reconstruct a live combat sim deterministically from a compacted entry snapshot and flush arrivals.
export function decompressCombatSim(entry) {
  const c = entry.compact;
  const proc = buildProtoProceduralMap({
    seed: entry.seed,
    size: entry.size,
    difficulty: entry.difficulty,
    exitCount: entry.exitCount,
  });
  entry.startCell = [...proc.meta.startCell];
  if (!entry.returnPortalCell) entry.returnPortalCell = [...proc.meta.startCell];

  const sim = createCombatSim(proc.map, {
    populateDefault: false,
    spawnMapEntities: false,
    initialCrystal: c?.bank || 0,
    initialMeat: c?.meat || 0,
  });

  if (Array.isArray(c?.nodes)) {
    for (let i = 0; i < c.nodes.length; i++) {
      const n = c.nodes[i];
      if (n && n.amount > 0) spawnCrystalNode(sim, n.q, n.r, n.amount);
    }
  }

  if (Array.isArray(c?.entities)) {
    for (let i = 0; i < c.entities.length; i++) {
      const e = c.entities[i];
      if (!e) continue;
      const kindId = protoKindFromName(e.kind);
      const [wx, wz] = hexToWorld(e.q, e.r, HEX_RADIUS);
      const tile = sim.tileMap.get(hexKey(e.q, e.r));
      const y = elevationToY(tile ? (tile.elevation ?? 1) : 1);

      if (kindId === ProtoKind.BASE) {
        const id = spawnPlayerBase(sim, e.q, e.r, { team: e.team, maxHp: e.maxHp || undefined });
        if (e.hp > 0) sim.hp.set(id, Math.min(e.hp, sim.maxHp.get(id) ?? e.hp));
      } else if (kindId === ProtoKind.SCOUT || kindId === ProtoKind.COMBATANT) {
        const id = spawnUnit(sim, kindId, e.team, wx, wz, e.maxHp ? { maxHp: e.maxHp } : {});
        if (e.hp > 0) sim.hp.set(id, Math.min(e.hp, sim.maxHp.get(id) ?? e.hp));
        const bag = sim.bags.get(id);
        if (bag) {
          bag.crystal = e.bagCrystal || 0;
          bag.meat = e.bagMeat || 0;
          sim.world.cargo[id] = bag.crystal + bag.meat;
        }
      } else if (kindId === ProtoKind.DEER) {
        const id = spawnDeer(sim, wx, wz, e.maxHp ? { maxHp: e.maxHp } : {});
        if (e.hp > 0) sim.hp.set(id, Math.min(e.hp, sim.maxHp.get(id) ?? e.hp));
      } else if (kindId === ProtoKind.SUPPLY_CACHE) {
        const cacheArch = PROTO_ARCHETYPES[ProtoKind.SUPPLY_CACHE];
        const cacheId = spawnEntity(sim.world, {
          kind: ProtoKind.SUPPLY_CACHE,
          team: e.team || 2,
          flags: cacheArch.flags,
          x: wx,
          y,
          z: wz,
        });
        sim.steer.radii.set(cacheId, cacheArch.steerRadius);
        sim.steer.masses.set(cacheId, cacheArch.mass);
        sim.steer.navGrid.addObstacle(cacheId, wx, wz, cacheArch.steerRadius);
        sim.hp.set(cacheId, e.hp > 0 ? e.hp : cacheArch.maxHp);
        sim.maxHp.set(cacheId, e.maxHp > 0 ? e.maxHp : cacheArch.maxHp);
        sim.tints.set(cacheId, [1.0, 0.56, 0.28, 1.0]);
      } else if (kindId === ProtoKind.LOOSE) {
        spawnLooseDrop(sim, wx, wz, e.resource || ResourceKind.CRYSTAL, e.stored || 10);
      } else if (kindId === ProtoKind.CORPSE) {
        spawnCorpse(sim, wx, wz, { salvage: { crystal: 0, meat: e.stored || 30 } });
      }
    }
  }

  if (Array.isArray(c?.discoveredPortals)) {
    const discSet = new Set(c.discoveredPortals);
    for (let i = 0; i < sim.portals.length; i++) {
      if (discSet.has(sim.portals[i].id)) sim.portals[i].discovered = true;
    }
  }

  if (entry.incomingArrivals.length > 0) {
    const pad = entry.returnPortalCell || entry.startCell;
    const slots = collectSpawnSlots(sim.tileMap, pad[0], pad[1], entry.incomingArrivals.length, new Set([hexKey(pad[0], pad[1])]));
    for (let i = 0; i < entry.incomingArrivals.length; i++) {
      const spec = entry.incomingArrivals[i];
      const [uq, ur] = slots[i] || pad;
      const [wx, wz] = hexToWorld(uq, ur, HEX_RADIUS);
      const kindId = typeof spec.kind === 'number' ? spec.kind : protoKindFromName(spec.kind);
      if (kindId !== ProtoKind.SCOUT && kindId !== ProtoKind.COMBATANT) continue;
      const id = spawnUnit(sim, kindId, 1, wx, wz, spec.maxHp ? { maxHp: spec.maxHp } : {});
      if (spec.hp > 0) sim.hp.set(id, Math.min(spec.hp, sim.maxHp.get(id) ?? spec.hp));
      if (spec.transitCrystal > 0) sim.bank.crystal += spec.transitCrystal;
    }
    entry.incomingArrivals.length = 0;
  }

  return sim;
}

// Switch active viewport map while guaranteeing <= 1 live ECS world via compact-on-leave.
export function switchActiveMap(exp, targetMapId) {
  if (targetMapId === exp.activeMapId) return { ok: true, mapId: targetMapId };

  if (exp.activeMapId >= 1 && exp.activeSim) {
    const prevEntry = exp.maps.get(exp.activeMapId);
    if (prevEntry) prevEntry.compact = compactCombatSim(exp.activeSim, prevEntry);
    exp.activeSim = null;
  }

  if (targetMapId === HUB_MAP_ID) {
    exp.activeMapId = HUB_MAP_ID;
    return { ok: true, mapId: HUB_MAP_ID };
  }

  const targetEntry = exp.maps.get(targetMapId);
  if (!targetEntry) return { ok: false, reason: 'Target map not found' };

  let sim;
  if (!targetEntry.initialized) {
    const branches = rollExpeditionBranches({
      seed: targetEntry.seed,
      depth: targetEntry.depth,
      expeditionSize: targetEntry.size,
      prevExitCount: targetEntry.prevExitCount,
      earlyEasyCount: exp.earlyEasyCount,
      earlyMediumCount: exp.earlyMediumCount,
    });
    targetEntry.exitCount = branches.length;
    const proc = buildProtoProceduralMap({
      seed: targetEntry.seed,
      size: targetEntry.size,
      difficulty: targetEntry.difficulty,
      exitCount: branches.length,
    });
    targetEntry.startCell = [...proc.meta.startCell];
    targetEntry.returnPortalCell = [...proc.meta.startCell];

    sim = createCombatSim(proc.map, {
      populateDefault: false,
      spawnMapEntities: false,
      initialCrystal: 0,
      initialMeat: 0,
    });
    spawnNonPlayerEntities(sim, proc.map.entities);
    spawnPlayerStartForce(sim, proc.meta, null, targetEntry.incomingArrivals);
    targetEntry.incomingArrivals.length = 0;
    targetEntry.portalLinks = buildPortalLinks(sim.portals, branches);
    targetEntry.initialized = true;
    targetEntry.compact = null;
  } else {
    sim = decompressCombatSim(targetEntry);
    targetEntry.compact = null;
  }

  exp.activeMapId = targetMapId;
  exp.activeSim = sim;
  return { ok: true, mapId: targetMapId };
}

// Advance the live active map simulation, process physical transits, and spread 1 off-screen abstract tick.
export function tickExpedition(exp, dt) {
  if (exp.activeMapId >= 1 && exp.activeSim) {
    const sim = exp.activeSim;
    const entry = exp.maps.get(exp.activeMapId);
    tickCombatSim(sim, dt);

    if (entry && entry.pendingTransits.size > 0) {
      for (const [unitId, transit] of [...entry.pendingTransits.entries()]) {
        if (!isEntityAlive(sim.world, unitId) || sim.world.team[unitId] !== 1) {
          entry.pendingTransits.delete(unitId);
          continue;
        }
        const [tx, tz] = hexToWorld(transit.q, transit.r, HEX_RADIUS);
        const dist = Math.hypot(sim.world.x[unitId] - tx, sim.world.z[unitId] - tz);
        if (dist > TRANSIT_ARRIVE_DIST) continue;

        entry.pendingTransits.delete(unitId);
        const kind = sim.world.kind[unitId];
        const arch = PROTO_ARCHETYPES[kind];
        const cap = TRANSIT_CAPACITY[kind] ?? 50;
        const bag = sim.bags.get(unitId);
        const bagCrystal = bag?.crystal || 0;
        const packFromBank = Math.min(sim.bank.crystal, Math.max(0, cap - bagCrystal));
        sim.bank.crystal -= packFromBank;
        const totalCarried = bagCrystal + packFromBank;

        if (transit.mode === 'extract') {
          const dep = exp.hub.loadouts.applyVaultDeposit(exp.hub.vaultCrystal, exp.hub.freeDebt, totalCarried);
          exp.hub.vaultCrystal = dep.vaultBalance;
          exp.hub.freeDebt = dep.freeDebt;
          if (arch) exp.returnedThisRun[arch.name] = (exp.returnedThisRun[arch.name] || 0) + 1;
          exp.hub.loadouts.recordLastReturned(exp.returnedThisRun);
          despawnEntityCleanly(sim, unitId);
        } else {
          const dest = exp.maps.get(transit.targetMapId);
          if (dest) {
            dest.incomingArrivals.push({
              kind,
              hp: sim.hp.get(unitId) ?? (arch?.maxHp ?? 0),
              maxHp: sim.maxHp.get(unitId) ?? (arch?.maxHp ?? 0),
              transitCrystal: totalCarried,
            });
            despawnEntityCleanly(sim, unitId);
          } else {
            sim.bank.crystal += packFromBank;
          }
        }
      }
    }
  }

  // Advance exactly 1 inactive compacted map per tick scaled by inactive count for wall-clock parity.
  const inactive = [];
  for (const entry of exp.maps.values()) {
    if (entry.mapId !== exp.activeMapId && entry.compact) inactive.push(entry);
  }
  if (inactive.length > 0) {
    const idx = exp.bgCursor % inactive.length;
    exp.bgCursor = (exp.bgCursor + 1) % inactive.length;
    stepCompactMapAbstractTick(inactive[idx].compact, dt * inactive.length, {
      statsByKind: PROTO_COMPACT_STATS,
    });
  }
}

// Collect mapId plus every descendant map whose ancestry passes through mapId.
function collectBranchIds(exp, rootMapId) {
  const closed = new Set([rootMapId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of exp.maps.values()) {
      if (!closed.has(entry.mapId) && closed.has(entry.parentMapId)) {
        closed.add(entry.mapId);
        changed = true;
      }
    }
  }
  return [...closed].sort((a, b) => a - b);
}

// Summarize units, bases, and local bank crystal that would be lost if mapId is closed.
export function previewCloseMap(exp, mapId) {
  const target = exp.maps.get(mapId);
  if (!target) {
    return { mapId, requiresWarning: false, totalLostUnits: 0, totalLostBank: 0, affectedMaps: [] };
  }

  const branchIds = collectBranchIds(exp, mapId);
  const affectedMaps = [];
  let totalLostUnits = 0;
  let totalLostBank = 0;

  for (let i = 0; i < branchIds.length; i++) {
    const id = branchIds[i];
    const entry = exp.maps.get(id);
    if (!entry) continue;

    let unitsCount = 0;
    let basesCount = 0;
    let bank = 0;

    if (id === exp.activeMapId && exp.activeSim) {
      const sim = exp.activeSim;
      for (let e = 0; e < sim.world.highWater; e++) {
        if (sim.world.alive[e] === 0 || sim.world.team[e] !== 1) continue;
        const k = sim.world.kind[e];
        if (k === ProtoKind.SCOUT || k === ProtoKind.COMBATANT) unitsCount++;
        else if (k === ProtoKind.BASE) basesCount++;
      }
      bank = sim.bank.crystal;
    } else if (entry.compact) {
      unitsCount = (entry.compact.playerCounts?.scout || 0) + (entry.compact.playerCounts?.combatant || 0);
      basesCount = entry.compact.playerBases || 0;
      bank = entry.compact.bank || 0;
    }

    const arr = summarizeArrivals(entry.incomingArrivals);
    unitsCount += arr.count;
    bank += arr.crystal;

    totalLostUnits += unitsCount;
    totalLostBank += bank;
    affectedMaps.push({ mapId: id, unitsCount, basesCount, bank });
  }

  return {
    mapId,
    requiresWarning: totalLostUnits > 0 || totalLostBank > 0 || branchIds.length > 1,
    totalLostUnits,
    totalLostBank,
    affectedMaps,
  };
}

// Explicitly close a field map (and any descendant branch maps), refusing unless force=true on loss.
export function closeFieldMap(exp, mapId, { force = false } = {}) {
  const target = exp.maps.get(mapId);
  if (!target) return { ok: false, reason: 'Map not found', closedMapIds: [], nextMapId: exp.activeMapId };

  const preview = previewCloseMap(exp, mapId);
  if (preview.requiresWarning && !force) {
    return { ok: false, needsConfirm: true, preview };
  }

  const closedMapIds = preview.affectedMaps.map((m) => m.mapId);
  const closedSet = new Set(closedMapIds);
  const fallbackParent = target.parentMapId ?? HUB_MAP_ID;

  for (let i = 0; i < closedMapIds.length; i++) {
    exp.maps.delete(closedMapIds[i]);
  }
  for (const entry of exp.maps.values()) {
    for (const link of Object.values(entry.portalLinks)) {
      if (link.targetMapId !== null && closedSet.has(link.targetMapId)) {
        link.targetMapId = null;
      }
    }
  }

  if (closedSet.has(exp.activeMapId)) {
    exp.activeSim = null;
    exp.activeMapId = HUB_MAP_ID;
    if (fallbackParent >= 1 && exp.maps.has(fallbackParent)) {
      switchActiveMap(exp, fallbackParent);
    }
  }

  return { ok: true, closedMapIds, nextMapId: exp.activeMapId };
}

// Export the entire expedition into a compact plain-JSON snapshot (no tile arrays).
export function exportExpeditionState(exp) {
  const maps = [];
  for (const entry of exp.maps.values()) {
    const isLive = entry.mapId === exp.activeMapId && exp.activeSim;
    const compact = isLive ? compactCombatSim(exp.activeSim, entry) : entry.compact;
    const portalLinks = {};
    for (const [pid, link] of Object.entries(entry.portalLinks)) {
      portalLinks[pid] = { ...link };
    }
    maps.push({
      mapId: entry.mapId,
      parentMapId: entry.parentMapId,
      seed: entry.seed,
      size: entry.size,
      difficulty: entry.difficulty,
      depth: entry.depth,
      exitCount: entry.exitCount,
      prevExitCount: entry.prevExitCount,
      startCell: entry.startCell ? [...entry.startCell] : null,
      returnPortalCell: entry.returnPortalCell ? [...entry.returnPortalCell] : null,
      initialized: entry.initialized,
      compact: compact ? JSON.parse(JSON.stringify(compact)) : null,
      incomingArrivals: entry.incomingArrivals.map((a) => ({ ...a })),
      portalLinks,
    });
  }

  return {
    version: 1,
    startingSeed: exp.startingSeed,
    activeMapId: exp.activeMapId,
    nextMapId: exp.nextMapId,
    expeditionSize: exp.expeditionSize,
    earlyEasyCount: exp.earlyEasyCount,
    earlyMediumCount: exp.earlyMediumCount,
    returnedThisRun: { ...exp.returnedThisRun },
    hub: {
      vaultCrystal: exp.hub.vaultCrystal,
      freeDebt: exp.hub.freeDebt,
      loadouts: exp.hub.loadouts.exportState(),
    },
    maps,
  };
}

// Restore a complete expedition from a compact JSON snapshot and decompress the active map.
export function importExpeditionState(saved) {
  const exp = createExpedition({
    vaultCrystal: saved?.hub?.vaultCrystal ?? 250,
    freeDebt: saved?.hub?.freeDebt ?? 0,
    startingSeed: saved?.startingSeed ?? 2027,
  });

  if (saved?.hub?.loadouts) exp.hub.loadouts.importState(saved.hub.loadouts);
  exp.nextMapId = saved?.nextMapId ?? 1;
  exp.expeditionSize = saved?.expeditionSize ?? 'medium';
  exp.earlyEasyCount = saved?.earlyEasyCount ?? 0;
  exp.earlyMediumCount = saved?.earlyMediumCount ?? 0;
  exp.returnedThisRun = { scout: 0, combatant: 0, ...(saved?.returnedThisRun || {}) };

  if (Array.isArray(saved?.maps)) {
    for (let i = 0; i < saved.maps.length; i++) {
      const m = saved.maps[i];
      if (!m || !Number.isInteger(m.mapId)) continue;
      const portalLinks = {};
      if (m.portalLinks && typeof m.portalLinks === 'object') {
        for (const [pid, link] of Object.entries(m.portalLinks)) {
          portalLinks[pid] = { ...link };
        }
      }
      exp.maps.set(m.mapId, {
        mapId: m.mapId,
        parentMapId: m.parentMapId ?? HUB_MAP_ID,
        seed: m.seed,
        size: m.size,
        difficulty: m.difficulty,
        depth: m.depth ?? 1,
        exitCount: m.exitCount ?? null,
        prevExitCount: m.prevExitCount ?? null,
        startCell: m.startCell ? [...m.startCell] : null,
        returnPortalCell: m.returnPortalCell ? [...m.returnPortalCell] : null,
        initialized: Boolean(m.initialized),
        compact: m.compact ? JSON.parse(JSON.stringify(m.compact)) : null,
        incomingArrivals: Array.isArray(m.incomingArrivals) ? m.incomingArrivals.map((a) => ({ ...a })) : [],
        pendingTransits: new Map(),
        portalLinks,
      });
    }
  }

  const targetActive = saved?.activeMapId ?? HUB_MAP_ID;
  if (targetActive >= 1 && exp.maps.has(targetActive)) {
    switchActiveMap(exp, targetActive);
  }
  return exp;
}
