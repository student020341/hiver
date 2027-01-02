// Pure, DOM-free world picking and screen-space box selection helpers built on core/math.js.

import { EntityFlag } from './ecs.js';
import { HEX_RADIUS, hexKey, worldToHex, elevationToY } from './hex.js';
import { projectPoint, unprojectRay } from './math.js';

// Intersect a screen-space pixel ray against elevated hex tile tops (0..4) using a bounded ray march.
// Falls back to the flat y = 0 plane when tileMap is absent or the ray misses all tiles.
export function pickElevatedGround(px, py, width, height, invViewProj, tileMap, getTileY = elevationToY) {
  if (!invViewProj || width <= 0 || height <= 0) return null;
  const ray = unprojectRay(px, py, width, height, invViewProj);
  if (Math.abs(ray.dir[1]) < 1e-5) return null;

  const fallbackZeroPlane = () => {
    const t = -ray.origin[1] / ray.dir[1];
    if (t < 0) return null;
    return [ray.origin[0] + ray.dir[0] * t, 0, ray.origin[2] + ray.dir[2] * t];
  };

  if (!tileMap || tileMap.size === 0) return fallbackZeroPlane();

  const yMax = getTileY(4) + 0.1;
  const yMin = getTileY(0) - 0.5;
  const tA = (yMax - ray.origin[1]) / ray.dir[1];
  const tB = (yMin - ray.origin[1]) / ray.dir[1];
  const tStart = Math.max(0, Math.min(tA, tB));
  const tEnd = Math.max(tA, tB);
  if (tEnd < 0) return null;

  const span = Math.max(0, tEnd - tStart);
  const dt = Math.min(0.08, Math.max(0.01, span / 180));
  const steps = Math.min(320, Math.max(1, Math.ceil(span / dt)));
  const stepDt = span / steps;

  for (let i = 0; i <= steps; i++) {
    const t = tStart + i * stepDt;
    const x = ray.origin[0] + ray.dir[0] * t;
    const y = ray.origin[1] + ray.dir[1] * t;
    const z = ray.origin[2] + ray.dir[2] * t;
    const [q, r] = worldToHex(x, z, HEX_RADIUS);
    const tile = tileMap.get(hexKey(q, r));
    if (!tile) continue;

    const tileY = getTileY(tile.elevation ?? 1);
    if (y <= tileY + 1e-4) {
      const tExact = (tileY - ray.origin[1]) / ray.dir[1];
      if (tExact >= tStart) {
        const ex = ray.origin[0] + ray.dir[0] * tExact;
        const ez = ray.origin[2] + ray.dir[2] * tExact;
        const [eq, er] = worldToHex(ex, ez, HEX_RADIUS);
        if (eq === q && er === r) return [ex, tileY, ez];
      }
      return [x, tileY, z];
    }
  }

  return fallbackZeroPlane();
}

// Return the nearest alive entity passing filterFn whose getRadius(id) contains (wx, wz), or -1.
export function pickEntityAtWorld(world, wx, wz, getRadius, filterFn = null) {
  let bestId = -1;
  let bestDist = Infinity;
  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 0) continue;
    if (filterFn && !filterFn(i)) continue;
    const pickR = typeof getRadius === 'function' ? getRadius(i) : (Number.isFinite(getRadius) ? getRadius : 0.6);
    const d = Math.hypot(world.x[i] - wx, world.z[i] - wz);
    if (d <= pickR && d < bestDist) {
      bestDist = d;
      bestId = i;
    }
  }
  return bestId;
}

// Select alive entities whose projected [x, y + 0.3, z] falls inside box { x0, y0, x1, y1 }.
// Prefers MOBILE entities over BUILDING entities unless includeBuildings is true.
export function selectEntitiesInScreenBox(
  world,
  box,
  viewProj,
  width,
  height,
  { includeBuildings = false, filter = null } = {},
) {
  const minX = Math.min(box.x0, box.x1);
  const maxX = Math.max(box.x0, box.x1);
  const minY = Math.min(box.y0, box.y1);
  const maxY = Math.max(box.y0, box.y1);
  const mobiles = [];
  const buildings = [];

  for (let i = 0; i < world.highWater; i++) {
    if (world.alive[i] === 0) continue;
    if (filter && !filter(i)) continue;
    const isMobile = (world.flags[i] & EntityFlag.MOBILE) !== 0;
    const isBuilding = (world.flags[i] & EntityFlag.BUILDING) !== 0;
    if (!isMobile && !isBuilding) continue;

    const pt = projectPoint([world.x[i], world.y[i] + 0.3, world.z[i]], viewProj, width, height);
    if (!pt || pt.x < minX || pt.x > maxX || pt.y < minY || pt.y > maxY) continue;

    if (isMobile) mobiles.push(i);
    else buildings.push(i);
  }

  if (includeBuildings) return [...mobiles, ...buildings];
  return mobiles.length > 0 ? mobiles : buildings;
}
