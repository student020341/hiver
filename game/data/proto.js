// Game-specific archetype and resource tables for the proto faction.
// Kept strictly outside core/ so engine modules stay game-agnostic.

import { ENTITY_KIND_NONE, EntityFlag } from '../../core/ecs.js';

export const ProtoKind = Object.freeze({
  SCOUT: 1,
  BASE: 2,
  CRYSTAL: 3,
  LOOSE: 4,
  COMBATANT: 5,
  DEER: 6,
  CORPSE: 7,
  SUPPLY_CACHE: 8,
});

export const ResourceKind = Object.freeze({
  CRYSTAL: 'crystal',
  MEAT: 'meat',
});

export const RESOURCE_TINTS = Object.freeze({
  crystal: [0.35, 0.78, 1.0, 1.0],
  meat: [0.92, 0.48, 0.24, 1.0],
});

export const TEAM_TINTS = Object.freeze({
  0: [1, 1, 1, 1],
  1: [1, 1, 1, 1],
  2: [1.0, 0.45, 0.45, 1.0],
});

export const PROTO_ARCHETYPES = Object.freeze({
  [ProtoKind.SCOUT]: Object.freeze({
    id: ProtoKind.SCOUT,
    name: 'scout',
    label: 'Scout',
    scale: 0.46,
    radius: 0.34,
    steerRadius: 0.30,
    mass: 1.0,
    speed: 2.5,
    turnRate: 11.5,
    cargoCap: 20,
    harvestChunk: 10,
    harvestInterval: 1.0,
    storageCap: 0,
    buildCost: 50,
    buildTime: 3.0,
    maxHp: 30,
    dmg: 3,
    atkInterval: 1.2,
    atkRange: 1.15,
    attackRange: 1.15,
    aggroRange: 4.5,
    ranged: false,
    canGather: true,
    canHaul: true,
    canBuild: true,
    salvageCrystal: 25,
    salvageMeat: 0,
    brightness: 1.05,
    flags: EntityFlag.MOBILE,
    mesh: 'assets/proto/scout.json',
  }),
  [ProtoKind.BASE]: Object.freeze({
    id: ProtoKind.BASE,
    name: 'base',
    label: 'Base',
    scale: 0.65,
    radius: 0.95,
    steerRadius: 0.95,
    mass: 3.0,
    speed: 0,
    turnRate: 3.5,
    cargoCap: 0,
    harvestChunk: 0,
    harvestInterval: 0,
    storageCap: 500,
    buildCost: 100,
    buildTime: 8.0,
    maxHp: 200,
    brightness: 1.0,
    flags: EntityFlag.BUILDING,
    mesh: 'assets/proto/base.json',
  }),
  [ProtoKind.CRYSTAL]: Object.freeze({
    id: ProtoKind.CRYSTAL,
    name: 'crystal',
    label: 'Crystal Deposit',
    scale: 0.42,
    radius: 0.55,
    steerRadius: 0.50,
    mass: 4.0,
    speed: 0,
    turnRate: 0,
    cargoCap: 0,
    harvestChunk: 0,
    harvestInterval: 0,
    storageCap: 0,
    buildCost: 0,
    buildTime: 0,
    brightness: 1.05,
    flags: EntityFlag.HARVESTABLE,
    mesh: 'assets/world/mineral.json',
  }),
  [ProtoKind.LOOSE]: Object.freeze({
    id: ProtoKind.LOOSE,
    name: 'loose',
    label: 'Loose Resource',
    scale: 0.1,
    radius: 0.22,
    steerRadius: 0.18,
    mass: 0.25,
    speed: 0,
    turnRate: 0,
    cargoCap: 0,
    harvestChunk: 0,
    harvestInterval: 0,
    storageCap: 0,
    buildCost: 0,
    buildTime: 0,
    brightness: 1.0,
    flags: EntityFlag.LOOSE | EntityFlag.HARVESTABLE,
    mesh: 'assets/world/loose.json',
  }),
  [ProtoKind.COMBATANT]: Object.freeze({
    id: ProtoKind.COMBATANT,
    name: 'combatant',
    label: 'Combatant',
    scale: 0.45,
    radius: 0.42,
    steerRadius: 0.36,
    mass: 1.4,
    speed: 2.8,
    turnRate: 11.0,
    cargoCap: 15,
    harvestChunk: 0,
    harvestInterval: 0,
    storageCap: 0,
    buildCost: 75,
    buildTime: 4.0,
    maxHp: 55,
    dmg: 9,
    atkInterval: 0.75,
    atkRange: 5.5,
    attackRange: 5.5,
    aggroRange: 6.5,
    ranged: true,
    canGather: false,
    canHaul: true,
    canBuild: false,
    salvageCrystal: 40,
    salvageMeat: 0,
    brightness: 1.05,
    flags: EntityFlag.MOBILE,
    mesh: 'assets/proto/combatant.json',
  }),
  [ProtoKind.DEER]: Object.freeze({
    id: ProtoKind.DEER,
    name: 'deer',
    label: 'Deer',
    scale: 0.52,
    radius: 0.44,
    steerRadius: 0.38,
    mass: 1.1,
    speed: 2.0,
    turnRate: 9.0,
    cargoCap: 0,
    harvestChunk: 0,
    harvestInterval: 0,
    storageCap: 0,
    buildCost: 0,
    buildTime: 0,
    maxHp: 45,
    dmg: 0,
    atkInterval: 0,
    atkRange: 0,
    aggroRange: 0,
    ranged: false,
    canGather: false,
    canHaul: false,
    canBuild: false,
    salvageCrystal: 0,
    salvageMeat: 60,
    brightness: 1.0,
    flags: EntityFlag.MOBILE,
    mesh: 'assets/world/deer.json',
  }),
  [ProtoKind.CORPSE]: Object.freeze({
    id: ProtoKind.CORPSE,
    name: 'corpse',
    label: 'Corpse',
    scale: 0.24,
    radius: 0.36,
    steerRadius: 0.0,
    mass: 0,
    speed: 0,
    turnRate: 0,
    cargoCap: 0,
    harvestChunk: 0,
    harvestInterval: 0,
    storageCap: 0,
    buildCost: 0,
    buildTime: 0,
    brightness: 0.85,
    flags: EntityFlag.HARVESTABLE,
    mesh: 'assets/world/loose.json',
  }),
  [ProtoKind.SUPPLY_CACHE]: Object.freeze({
    id: ProtoKind.SUPPLY_CACHE,
    name: 'supply_cache',
    label: 'Supply Cache',
    scale: 0.36,
    radius: 0.62,
    steerRadius: 0.60,
    mass: 3.0,
    speed: 0,
    turnRate: 0,
    cargoCap: 0,
    harvestChunk: 0,
    harvestInterval: 0,
    storageCap: 0,
    buildCost: 0,
    buildTime: 0,
    maxHp: 90,
    brightness: 1.0,
    flags: EntityFlag.BUILDING,
    mesh: 'assets/proto/base.json',
  }),
});

const NAME_TO_PROTO_KIND = Object.freeze({
  scout: ProtoKind.SCOUT,
  base: ProtoKind.BASE,
  crystal: ProtoKind.CRYSTAL,
  loose: ProtoKind.LOOSE,
  combatant: ProtoKind.COMBATANT,
  deer: ProtoKind.DEER,
  corpse: ProtoKind.CORPSE,
  supply_cache: ProtoKind.SUPPLY_CACHE,
});

// Return the frozen archetype descriptor for a ProtoKind ID, or null if unknown.
export function getProtoArchetype(kind) {
  return PROTO_ARCHETYPES[kind] ?? null;
}

// Convert a map JSON entity kind string into a ProtoKind ID (or ENTITY_KIND_NONE).
export function protoKindFromName(name) {
  return NAME_TO_PROTO_KIND[name] ?? ENTITY_KIND_NONE;
}

// Return the world-space pick radius for an entity in world.
export function getProtoRadius(world, id) {
  const arch = PROTO_ARCHETYPES[world.kind[id]];
  return arch ? arch.radius : 0.6;
}

// Return the steering separation mass for an entity in world.
export function getProtoMass(world, id) {
  const arch = PROTO_ARCHETYPES[world.kind[id]];
  return arch ? arch.mass : 1.0;
}
