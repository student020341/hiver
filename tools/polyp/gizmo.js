import { dot, sub, cross, norm, projectPoint } from '../../core/math.js';

export const AXIS_VECS = {
  x: [1, 0, 0],
  y: [0, 1, 0],
  z: [0, 0, 1],
};

// Plane handles sit near the Move gizmo base (no omni center handle to preserve intentional edits).
const PLANE_DEFS = [
  { key: 'xy', a: 'x', b: 'y', normal: 'z', color: [0.34, 0.68, 1.0, 0.9] },
  { key: 'xz', a: 'x', b: 'z', normal: 'y', color: [0.32, 0.96, 0.45, 0.9] },
  { key: 'yz', a: 'y', b: 'z', normal: 'x', color: [1.0, 0.32, 0.32, 0.9] },
];

export function isPlaneKey(key) {
  return key === 'xy' || key === 'xz' || key === 'yz';
}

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
export function buildGizmoLines(mode, origin, size, activeAxis = null, onlyAxis = null) {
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
    // Dual-axis plane square handles (XY, XZ, YZ) near the origin.
    const p0 = size * 0.22;
    const p1 = size * 0.42;
    for (const pl of PLANE_DEFS) {
      const da = AXIS_VECS[pl.a];
      const db = AXIS_VECS[pl.b];
      const col = pl.key === activeAxis ? HOVER_COLOR : pl.color;
      const c00 = [origin[0] + da[0] * p0 + db[0] * p0, origin[1] + da[1] * p0 + db[1] * p0, origin[2] + da[2] * p0 + db[2] * p0];
      const c10 = [origin[0] + da[0] * p1 + db[0] * p0, origin[1] + da[1] * p1 + db[1] * p0, origin[2] + da[2] * p1 + db[2] * p0];
      const c11 = [origin[0] + da[0] * p1 + db[0] * p1, origin[1] + da[1] * p1 + db[1] * p1, origin[2] + da[2] * p1 + db[2] * p1];
      const c01 = [origin[0] + da[0] * p0 + db[0] * p1, origin[1] + da[1] * p0 + db[1] * p1, origin[2] + da[2] * p0 + db[2] * p1];
      pushLine(c00, c10, col);
      pushLine(c10, c11, col);
      pushLine(c11, c01, col);
      pushLine(c01, c00, col);
    }
    return new Float32Array(out);
  }

  // Rotate mode: draw three color-coded rings (or a single ring when onlyAxis is set).
  const segs = 36;
  const axes = onlyAxis ? [onlyAxis] : ['x', 'y', 'z'];
  for (const axis of axes) {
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
export function pickGizmoAxis(mode, origin, size, px, py, viewProj, width, height, thresholdPx = 12, onlyAxis = null) {
  if (!origin || (mode !== 'move' && mode !== 'rotate')) return null;

  let bestAxis = null;
  let bestDist = thresholdPx;

  if (mode === 'move') {
    // Test compact XY/XZ/YZ plane handles first so they stay easy to grab near the base.
    const pm = size * 0.32;
    let bestPlane = null;
    let bestPlaneDist = Math.max(12, thresholdPx);
    for (const pl of PLANE_DEFS) {
      const da = AXIS_VECS[pl.a];
      const db = AXIS_VECS[pl.b];
      const center = [
        origin[0] + (da[0] + db[0]) * pm,
        origin[1] + (da[1] + db[1]) * pm,
        origin[2] + (da[2] + db[2]) * pm,
      ];
      const pc = projectPoint(center, viewProj, width, height);
      if (!pc) continue;
      const d = Math.hypot(px - pc.x, py - pc.y);
      if (d < bestPlaneDist) {
        bestPlaneDist = d;
        bestPlane = pl.key;
      }
    }
    if (bestPlane) return bestPlane;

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

  // Rotate mode: test projected circle segments for each axis ring (or onlyAxis).
  const segs = 36;
  const axes = onlyAxis ? [onlyAxis] : ['x', 'y', 'z'];
  for (const axis of axes) {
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

// Intersect a mouse ray with one of the world axis planes ('xy' | 'xz' | 'yz') through origin.
// Returns the [dx, dy, dz] displacement relative to origin with the normal axis zeroed.
export function projectRayToPlane(ray, origin, planeKey) {
  const def = PLANE_DEFS.find((p) => p.key === planeKey);
  if (!def) return null;
  const normal = AXIS_VECS[def.normal];
  const denom = dot(normal, ray.dir);
  if (Math.abs(denom) < 1e-5) return null;
  const t = dot(sub(origin, ray.origin), normal) / denom;
  if (t <= 0) return null;
  const dx = ray.origin[0] + ray.dir[0] * t - origin[0];
  const dy = ray.origin[1] + ray.dir[1] * t - origin[1];
  const dz = ray.origin[2] + ray.dir[2] * t - origin[2];
  return [
    def.normal === 'x' ? 0 : dx,
    def.normal === 'y' ? 0 : dy,
    def.normal === 'z' ? 0 : dz,
  ];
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

// Build cube-tip Scale gizmo with X/Y/Z handles plus a center uniform ('all') cube.
// Set uniformOnly=true (e.g. hangar) to display only the center uniform handle.
export function buildScaleGizmoLines(origin, size, activeAxis = null, uniformOnly = false) {
  const out = [];
  const push = (a, b, col) => {
    out.push(a[0], a[1], a[2], col[0], col[1], col[2], col[3]);
    out.push(b[0], b[1], b[2], col[0], col[1], col[2], col[3]);
  };
  const drawCube = (c, r, col) => {
    const pts = [
      [c[0] - r, c[1] - r, c[2] - r], [c[0] + r, c[1] - r, c[2] - r],
      [c[0] + r, c[1] + r, c[2] - r], [c[0] - r, c[1] + r, c[2] - r],
      [c[0] - r, c[1] - r, c[2] + r], [c[0] + r, c[1] - r, c[2] + r],
      [c[0] + r, c[1] + r, c[2] + r], [c[0] - r, c[1] + r, c[2] + r],
    ];
    for (const [a, b] of [[0,1],[1,2],[2,3],[3,0],[4,5],[5,6],[6,7],[7,4],[0,4],[1,5],[2,6],[3,7]]) {
      push(pts[a], pts[b], col);
    }
  };
  if (!uniformOnly) {
    const r = size * 0.085;
    for (const axis of ['x', 'y', 'z']) {
      const dir = AXIS_VECS[axis];
      const col = axis === activeAxis ? HOVER_COLOR : AXIS_COLORS[axis];
      const tip = [origin[0] + dir[0] * size, origin[1] + dir[1] * size, origin[2] + dir[2] * size];
      push(origin, tip, col);
      drawCube(tip, r, col);
    }
  }
  const omniCol = activeAxis === 'all' ? HOVER_COLOR : [0.95, 0.96, 0.98, 0.95];
  drawCube(origin, size * (uniformOnly ? 0.14 : 0.11), omniCol);
  return new Float32Array(out);
}

// Pick center uniform ('all') cube first, then X/Y/Z axis segments for Scale gizmo.
export function pickScaleGizmoAxis(origin, size, px, py, viewProj, width, height, thresholdPx = 14, uniformOnly = false) {
  if (!origin) return null;
  const p0 = projectPoint(origin, viewProj, width, height);
  if (p0 && Math.hypot(px - p0.x, py - p0.y) <= Math.max(uniformOnly ? 20 : 12, thresholdPx)) {
    return 'all';
  }
  if (uniformOnly) return null;
  let bestAxis = null;
  let bestDist = thresholdPx;
  if (!p0) return null;
  for (const axis of ['x', 'y', 'z']) {
    const dir = AXIS_VECS[axis];
    const tip = [origin[0] + dir[0] * size, origin[1] + dir[1] * size, origin[2] + dir[2] * size];
    const p1 = projectPoint(tip, viewProj, width, height);
    if (!p1) continue;
    const d = pointToSegmentDist2D(px, py, p0.x, p0.y, p1.x, p1.y);
    if (d < bestDist) { bestDist = d; bestAxis = axis; }
  }
  return bestAxis;
}
