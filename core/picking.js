// Pure, DOM-free world picking and screen-space box selection helpers built on core/math.js.

import { EntityFlag } from './ecs.js';
import { projectPoint } from './math.js';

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
