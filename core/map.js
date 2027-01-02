// Declarative JSON map schema validator and expander shared by Hub, Missions, Procgen, and Sandbox.
// Maps remain strictly data-only (no executable scripts) so future shared scenarios stay safe.

import { hexDisk, hexKey } from './hex.js';

export const TERRAIN_TYPES = Object.freeze(['ground', 'stone', 'pad', 'water', 'lava', 'rock', 'metal']);
export const ZONE_KINDS = Object.freeze(['staging', 'extract', 'harvest', 'haul', 'combat', 'spawn', 'loose', 'portal']);

const TERRAIN_SET = new Set(TERRAIN_TYPES);
const ZONE_KIND_SET = new Set(ZONE_KINDS);
const ENTITY_KIND_RE = /^[a-z0-9_-]+$/i;

// Check that v is a finite integer axial coordinate pair [q, r].
function isCellPair(v) {
  return Array.isArray(v) && v.length === 2 && Number.isInteger(v[0]) && Number.isInteger(v[1]);
}

// Validate a raw map JSON document and return { ok, errors, map }.
export function validateMap(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object') {
    return { ok: false, errors: ['Map must be a JSON object.'], map: null };
  }

  if (typeof raw.id !== 'string' || raw.id.trim() === '') errors.push('Missing string "id".');
  if (typeof raw.scene !== 'string' || raw.scene.trim() === '') errors.push('Missing string "scene".');

  const hasDisk = raw.disk && typeof raw.disk === 'object';
  const hasTiles = Array.isArray(raw.tiles);
  if (!hasDisk && !hasTiles) {
    errors.push('Map must define either "disk" or "tiles".');
  }

  if (hasDisk) {
    if (!Number.isInteger(raw.disk.radius) || raw.disk.radius < 0) {
      errors.push('"disk.radius" must be a non-negative integer.');
    }
    const baseTerrain = raw.disk.terrain ?? 'ground';
    if (!TERRAIN_SET.has(baseTerrain)) {
      errors.push(`Unknown "disk.terrain": "${baseTerrain}".`);
    }
  }

  if (hasTiles) {
    for (let i = 0; i < raw.tiles.length; i++) {
      const t = raw.tiles[i];
      if (!t || !Number.isInteger(t.q) || !Number.isInteger(t.r)) {
        errors.push(`tiles[${i}] must have integer q and r.`);
      } else if (!TERRAIN_SET.has(t.terrain ?? 'ground')) {
        errors.push(`tiles[${i}] has unknown terrain "${t.terrain}".`);
      }
      if (t && t.elevation !== undefined && (!Number.isInteger(t.elevation) || t.elevation < 0 || t.elevation > 4)) {
        errors.push(`tiles[${i}].elevation must be an integer in 0..4.`);
      }
    }
  }

  const overrides = Array.isArray(raw.overrides) ? raw.overrides : [];
  for (let i = 0; i < overrides.length; i++) {
    const o = overrides[i];
    if (!o || !Number.isInteger(o.q) || !Number.isInteger(o.r)) {
      errors.push(`overrides[${i}] must have integer q and r.`);
    } else if (!TERRAIN_SET.has(o.terrain ?? 'ground')) {
      errors.push(`overrides[${i}] has unknown terrain "${o.terrain}".`);
    }
    if (o && o.elevation !== undefined && (!Number.isInteger(o.elevation) || o.elevation < 0 || o.elevation > 4)) {
      errors.push(`overrides[${i}].elevation must be an integer in 0..4.`);
    }
  }

  const zones = Array.isArray(raw.zones) ? raw.zones : [];
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    if (!z || typeof z.id !== 'string' || !ZONE_KIND_SET.has(z.kind)) {
      errors.push(`zones[${i}] needs string id and valid kind (${ZONE_KINDS.join(', ')}).`);
      continue;
    }
    if (!Array.isArray(z.cells) || !z.cells.every(isCellPair)) {
      errors.push(`zones[${i}].cells must be an array of [q, r] integer pairs.`);
    }
  }

  const entities = Array.isArray(raw.entities) ? raw.entities : [];
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    if (!e || typeof e.kind !== 'string' || !ENTITY_KIND_RE.test(e.kind)) {
      errors.push(`entities[${i}] must have a valid kind string matching /^[a-z0-9_-]+$/i.`);
      continue;
    }
    if (!Number.isInteger(e.q) || !Number.isInteger(e.r)) {
      errors.push(`entities[${i}] must have integer q and r.`);
    }
    if (e.team !== undefined && (!Number.isInteger(e.team) || e.team < 0)) {
      errors.push(`entities[${i}].team must be a non-negative integer.`);
    }
    if (e.resource !== undefined && e.resource !== null && (typeof e.resource !== 'string' || e.resource.trim() === '')) {
      errors.push(`entities[${i}].resource must be a non-empty string or null.`);
    }
    if (e.stored !== undefined && (!Number.isInteger(e.stored) || e.stored < 0)) {
      errors.push(`entities[${i}].stored must be a non-negative integer.`);
    }
    if (e.amount !== undefined && (!Number.isInteger(e.amount) || e.amount < 0)) {
      errors.push(`entities[${i}].amount must be a non-negative integer.`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, map: null };
  }

  const map = {
    id: raw.id,
    scene: raw.scene,
    title: typeof raw.title === 'string' ? raw.title : raw.id,
    status: typeof raw.status === 'string' ? raw.status : 'draft',
    description: typeof raw.description === 'string' ? raw.description : '',
    biome: typeof raw.biome === 'string' ? raw.biome : 'grassy',
    disk: hasDisk ? { radius: raw.disk.radius, terrain: raw.disk.terrain ?? 'ground' } : null,
    tiles: hasTiles ? raw.tiles.map((t) => ({
      q: t.q,
      r: t.r,
      terrain: t.terrain ?? 'ground',
      elevation: Number.isInteger(t.elevation) ? t.elevation : 1,
    })) : [],
    overrides: overrides.map((o) => ({
      q: o.q,
      r: o.r,
      terrain: o.terrain ?? 'ground',
      elevation: Number.isInteger(o.elevation) ? o.elevation : 1,
    })),
    zones: zones.map((z) => ({ id: z.id, kind: z.kind, cells: z.cells.map(([q, r]) => [q, r]) })),
    entities: entities.map((e) => ({
      kind: e.kind,
      q: e.q,
      r: e.r,
      team: Number.isInteger(e.team) && e.team >= 0 ? e.team : 0,
      resource: typeof e.resource === 'string' && e.resource.trim() !== '' ? e.resource : null,
      stored: Number.isInteger(e.stored) && e.stored >= 0 ? e.stored : 0,
      amount: Number.isInteger(e.amount) && e.amount >= 0 ? e.amount : 0,
    })),
    triggers: Array.isArray(raw.triggers) ? raw.triggers : [],
    economy: raw.economy && typeof raw.economy === 'object' ? { ...raw.economy } : {},
  };

  return { ok: true, errors: [], map };
}

// Expand disk + explicit tiles + overrides into a Map of packed hexKey -> { q, r, terrain, elevation }.
export function expandMapTiles(map) {
  const tileMap = new Map();
  if (map.disk) {
    const baseElev = Number.isInteger(map.disk.elevation) ? map.disk.elevation : 1;
    for (const [q, r] of hexDisk(0, 0, map.disk.radius)) {
      tileMap.set(hexKey(q, r), { q, r, terrain: map.disk.terrain, elevation: baseElev });
    }
  }
  if (Array.isArray(map.tiles)) {
    for (const t of map.tiles) {
      tileMap.set(hexKey(t.q, t.r), {
        q: t.q,
        r: t.r,
        terrain: t.terrain,
        elevation: Number.isInteger(t.elevation) ? t.elevation : 1,
      });
    }
  }
  if (Array.isArray(map.overrides)) {
    for (const o of map.overrides) {
      tileMap.set(hexKey(o.q, o.r), {
        q: o.q,
        r: o.r,
        terrain: o.terrain,
        elevation: Number.isInteger(o.elevation) ? o.elevation : 1,
      });
    }
  }
  return tileMap;
}

// Index zones by packed hexKey so gameplay checks can test cell membership in O(1).
export function buildZoneLookup(map) {
  const lookup = new Map();
  for (const z of map.zones) {
    for (const [q, r] of z.cells) {
      const k = hexKey(q, r);
      if (!lookup.has(k)) lookup.set(k, []);
      lookup.get(k).push(z);
    }
  }
  return lookup;
}
