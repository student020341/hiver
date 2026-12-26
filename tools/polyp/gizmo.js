import { dot, sub, cross, norm, projectPoint } from '../../core/math.js';

export const AXIS_VECS = {
  x: [1, 0, 0],
  y: [0, 1, 0],
  z: [0, 0, 1],
};

const AXIS_COLORS = {
  x: [1.0, 0.32, 0.32, 1.0],
  y: [0.32, 0.96, 0.45, 1.0],
  z: [0.34, 0.68, 1.0, 1.0],
};

const HOVER_COLOR = [1.0, 0.94, 0.32, 1.0];

// Compute world-space gizmo size proportional to camera distance so handles stay comfortable to grab.
export function getGizmoSize(camDist) {
  return Math.max(0.35, Math.min(6.0, camDist * 0.2));
}

// Compute 2D Euclidean distance from point p to segment ab.
function pointToSegmentDist2D(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-6) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / lenSq));
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}

// Return the two unit tangent vectors spanning the plane perpendicular to axis (u x v = +axis).
function getRingTangents(axis) {
  if (axis === 'x') return [[0, 1, 0], [0, 0, 1]];
  if (axis === 'y') return [[0, 0, 1], [1, 0, 0]];
  return [[1, 0, 0], [0, 1, 0]];
}

// Build line-list vertex data (pos3 + color4) for either the Move arrows or Rotate rings gizmo.
export function buildGizmoLines(mode, origin, size, activeAxis = null) {
  if (!origin || (mode !== 'move' && mode !== 'rotate')) {
    return new Float32Array(0);
  }

  const out = [];
  const pushLine = (a, b, col) => {
    out.push(a[0], a[1], a[2], col[0], col[1], col[2], col[3]);
    out.push(b[0], b[1], b[2], col[0], col[1], col[2], col[3]);
  };

  if (mode === 'move') {
    for (const axis of ['x', 'y', 'z']) {
      const dir = AXIS_VECS[axis];
      const col = axis === activeAxis ? HOVER_COLOR : AXIS_COLORS[axis];
      const tip = [
        origin[0] + dir[0] * size,
        origin[1] + dir[1] * size,
        origin[2] + dir[2] * size,
      ];
      pushLine(origin, tip, col);

      // Small two-bar arrowhead oriented perpendicular to the axis so direction reads clearly.
      const [u, v] = getRingTangents(axis);
      const headBack = size * 0.18;
      const headWide = size * 0.08;
      for (const side of [u, v]) {
        for (const s of [-1, 1]) {
          const wing = [
            tip[0] - dir[0] * headBack + side[0] * headWide * s,
            tip[1] - dir[1] * headBack + side[1] * headWide * s,
            tip[2] - dir[2] * headBack + side[2] * headWide * s,
          ];
          pushLine(tip, wing, col);
        }
      }
    }
    return new Float32Array(out);
  }

  // Rotate mode: draw three color-coded rings around the active origin.
  const segs = 36;
  for (const axis of ['x', 'y', 'z']) {
    const col = axis === activeAxis ? HOVER_COLOR : AXIS_COLORS[axis];
    const [u, v] = getRingTangents(axis);
    let prev = null;
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const ca = Math.cos(a) * size;
      const sa = Math.sin(a) * size;
      const p = [
        origin[0] + u[0] * ca + v[0] * sa,
        origin[1] + u[1] * ca + v[1] * sa,
        origin[2] + u[2] * ca + v[2] * sa,
      ];
      if (prev) pushLine(prev, p, col);
      prev = p;
    }
  }
  return new Float32Array(out);
}

// Pick the closest gizmo axis handle ('x' | 'y' | 'z' | null) in screen pixel space.
export function pickGizmoAxis(mode, origin, size, px, py, viewProj, width, height, thresholdPx = 12) {
  if (!origin || (mode !== 'move' && mode !== 'rotate')) return null;

  let bestAxis = null;
  let bestDist = thresholdPx;

  if (mode === 'move') {
    const p0 = projectPoint(origin, viewProj, width, height);
    if (!p0) return null;
    for (const axis of ['x', 'y', 'z']) {
      const dir = AXIS_VECS[axis];
      const tip = [
        origin[0] + dir[0] * size,
        origin[1] + dir[1] * size,
        origin[2] + dir[2] * size,
      ];
      const p1 = projectPoint(tip, viewProj, width, height);
      if (!p1) continue;
      const d = pointToSegmentDist2D(px, py, p0.x, p0.y, p1.x, p1.y);
      if (d < bestDist) {
        bestDist = d;
        bestAxis = axis;
      }
    }
    return bestAxis;
  }

  // Rotate mode: test projected circle segments for each axis ring.
  const segs = 36;
  for (const axis of ['x', 'y', 'z']) {
    const [u, v] = getRingTangents(axis);
    let prev = null;
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const ca = Math.cos(a) * size;
      const sa = Math.sin(a) * size;
      const pt = projectPoint([
        origin[0] + u[0] * ca + v[0] * sa,
        origin[1] + u[1] * ca + v[1] * sa,
        origin[2] + u[2] * ca + v[2] * sa,
      ], viewProj, width, height);
      if (prev && pt) {
        const d = pointToSegmentDist2D(px, py, prev.x, prev.y, pt.x, pt.y);
        if (d < bestDist) {
          bestDist = d;
          bestAxis = axis;
        }
      }
      prev = pt;
    }
  }
  return bestAxis;
}

// Project a mouse ray onto a world axis by intersecting a camera-aligned plane containing that axis.
// Returns the scalar coordinate along the axis relative to origin, or null if grazing.
export function projectRayToAxis(ray, origin, axis, camForward) {
  const dir = AXIS_VECS[axis];
  const side = cross(camForward, dir);
  const sideLen = Math.hypot(side[0], side[1], side[2]);
  if (sideLen < 1e-4) return null;
  const planeNormal = norm(cross(dir, side));
  const denom = dot(planeNormal, ray.dir);
  if (Math.abs(denom) < 1e-5) return null;
  const t = dot(sub(origin, ray.origin), planeNormal) / denom;
  if (t <= 0) return null;
  const hit = [
    ray.origin[0] + ray.dir[0] * t,
    ray.origin[1] + ray.dir[1] * t,
    ray.origin[2] + ray.dir[2] * t,
  ];
  return dot(sub(hit, origin), dir);
}

// Intersect a mouse ray with the rotation ring plane and return the signed angle around the axis.
export function projectRayToRingAngle(ray, origin, axis) {
  const normal = AXIS_VECS[axis];
  const denom = dot(normal, ray.dir);
  if (Math.abs(denom) < 1e-5) return null;
  const t = dot(sub(origin, ray.origin), normal) / denom;
  if (t <= 0) return null;
  const rel = [
    ray.origin[0] + ray.dir[0] * t - origin[0],
    ray.origin[1] + ray.dir[1] * t - origin[1],
    ray.origin[2] + ray.dir[2] * t - origin[2],
  ];
  const [u, v] = getRingTangents(axis);
  return Math.atan2(dot(rel, v), dot(rel, u));
}

// Wrap an angle delta into [-PI, PI] so crossing the atan2 seam never jumps a full turn.
export function wrapAngleDelta(delta) {
  let d = delta;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}
