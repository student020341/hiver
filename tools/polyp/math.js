// Normalize a 3D vector to unit length.
export function norm(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

// Compute the cross product of two 3D vectors.
export function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

// Compute the dot product of two 3D vectors.
export function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

// Subtract vector b from vector a.
export function sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

// Multiply two column-major 4x4 matrices.
export function mulMat4(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[r] * b[c * 4] +
        a[4 + r] * b[c * 4 + 1] +
        a[8 + r] * b[c * 4 + 2] +
        a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

// Invert a 4x4 column-major matrix for screen-to-world ray unprojection.
export function invertMat4(m) {
  const out = new Float32Array(16);
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det) return null;
  det = 1.0 / det;

  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
  return out;
}

// Compute camera eye position and basis vectors from spherical orbit coordinates.
export function getCameraBasis(cam) {
  const eye = [
    cam.target[0] + Math.sin(cam.yaw) * Math.cos(cam.pitch) * cam.dist,
    cam.target[1] + Math.sin(cam.pitch) * cam.dist,
    cam.target[2] + Math.cos(cam.yaw) * Math.cos(cam.pitch) * cam.dist,
  ];
  const zAxis = norm(sub(eye, cam.target));
  const xAxis = norm(cross([0, 1, 0], zAxis));
  const yAxis = cross(zAxis, xAxis);
  return { eye, xAxis, yAxis, zAxis };
}

// Build combined WebGPU clip-space view-projection matrix (depth 0..1), perspective or orthographic.
export function makeViewProj(cam, aspect, ortho = false) {
  const { eye, xAxis, yAxis, zAxis } = getCameraBasis(cam);
  const view = [
    xAxis[0], yAxis[0], zAxis[0], 0,
    xAxis[1], yAxis[1], zAxis[1], 0,
    xAxis[2], yAxis[2], zAxis[2], 0,
    -dot(xAxis, eye), -dot(yAxis, eye), -dot(zAxis, eye), 1,
  ];

  const fov = Math.PI / 4;
  if (ortho) {
    // Match apparent size at target distance so toggling Persp/Ortho feels seamless.
    const hh = Math.max(0.2, cam.dist * Math.tan(fov / 2));
    const hw = hh * aspect;
    const near = -120.0;
    const far = 250.0;
    const nf = 1 / (near - far);
    const proj = [
      1 / hw, 0, 0, 0,
      0, 1 / hh, 0, 0,
      0, 0, nf, 0,
      0, 0, near * nf, 1,
    ];
    return mulMat4(proj, view);
  }

  const f = 1.0 / Math.tan(fov / 2);
  const near = 0.05;
  const far = 250.0;
  const nf = 1 / (near - far);
  const proj = [
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, far * nf, -1,
    0, 0, near * far * nf, 0,
  ];

  return mulMat4(proj, view);
}

// Project a 3D world point to 2D canvas pixel coordinates; returns null if behind camera.
export function projectPoint(p, viewProj, width, height) {
  const x = viewProj[0] * p[0] + viewProj[4] * p[1] + viewProj[8] * p[2] + viewProj[12];
  const y = viewProj[1] * p[0] + viewProj[5] * p[1] + viewProj[9] * p[2] + viewProj[13];
  const z = viewProj[2] * p[0] + viewProj[6] * p[1] + viewProj[10] * p[2] + viewProj[14];
  const w = viewProj[3] * p[0] + viewProj[7] * p[1] + viewProj[11] * p[2] + viewProj[15];
  if (w <= 0.0001) return null;

  const ndcX = x / w;
  const ndcY = y / w;
  return {
    x: (ndcX * 0.5 + 0.5) * width,
    y: (0.5 - ndcY * 0.5) * height,
    z: z / w,
  };
}

// Build a world-space ray from canvas pixel coordinates using the inverse view-projection matrix.
export function unprojectRay(px, py, width, height, invViewProj) {
  const ndcX = (px / width) * 2 - 1;
  const ndcY = 1 - (py / height) * 2;
  const near = transformPoint(invViewProj, [ndcX, ndcY, 0]);
  const far = transformPoint(invViewProj, [ndcX, ndcY, 1]);
  return { origin: near, dir: norm(sub(far, near)) };
}

// Multiply a 4x4 matrix by a 3D point and apply perspective divide.
function transformPoint(m, p) {
  const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
  const y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
  const z = m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14];
  const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  return [x / w, y / w, z / w];
}

// Pick the closest triangle hit by a ray using the Moller-Trumbore intersection test.
// Returns the triangle index (or -1) along with hit distance t.
export function pickTriangle(model, ray, onlyPartId = -1) {
  let bestIdx = -1;
  let bestT = Infinity;
  const eps = 1e-6;

  for (let i = 0; i < model.triangles.length; i++) {
    const tri = model.triangles[i];
    if (onlyPartId >= 0 && tri[4] !== onlyPartId) continue;
    const [ia, ib, ic] = tri;
    const v0 = model.vertices[ia];
    const v1 = model.vertices[ib];
    const v2 = model.vertices[ic];

    const e1 = sub(v1, v0);
    const e2 = sub(v2, v0);
    const h = cross(ray.dir, e2);
    const a = dot(e1, h);
    if (a > -eps && a < eps) continue;

    const f = 1.0 / a;
    const s = sub(ray.origin, v0);
    const u = f * dot(s, h);
    if (u < 0.0 || u > 1.0) continue;

    const q = cross(s, e1);
    const v = f * dot(ray.dir, q);
    if (v < 0.0 || u + v > 1.0) continue;

    const t = f * dot(e2, q);
    if (t > eps && t < bestT) {
      bestT = t;
      bestIdx = i;
    }
  }

  return bestIdx;
}

// Pick the closest vertex within a screen-space pixel radius, breaking ties by depth.
export function pickVertexScreen(model, px, py, viewProj, width, height, radiusPx = 14) {
  let bestIdx = -1;
  let bestScore = Infinity;

  for (let i = 0; i < model.vertices.length; i++) {
    const sp = projectPoint(model.vertices[i], viewProj, width, height);
    if (!sp) continue;
    const d = Math.hypot(sp.x - px, sp.y - py);
    if (d <= radiusPx) {
      // Favor nearer cursor distance, using depth slightly to resolve stacked vertices.
      const score = d + sp.z * 2.0;
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
  }

  return bestIdx;
}

// Pick the closest mesh edge within a screen-space pixel threshold (optionally restricted to one part).
export function pickEdgeScreen(model, px, py, viewProj, width, height, onlyPartId = -1, thresholdPx = 14) {
  const seen = new Set();
  let best = null;
  let bestDist = thresholdPx;

  for (let i = 0; i < model.triangles.length; i++) {
    const tri = model.triangles[i];
    if (onlyPartId >= 0 && tri[4] !== onlyPartId) continue;
    const [a, b, c] = tri;
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const key = u < v ? `${u}:${v}` : `${v}:${u}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const pa = projectPoint(model.vertices[u], viewProj, width, height);
      const pb = projectPoint(model.vertices[v], viewProj, width, height);
      if (!pa || !pb) continue;

      const vx = pb.x - pa.x;
      const vy = pb.y - pa.y;
      const lenSq = vx * vx + vy * vy;
      const t = lenSq > 1e-6 ? Math.max(0, Math.min(1, ((px - pa.x) * vx + (py - pa.y) * vy) / lenSq)) : 0;
      const d = Math.hypot(px - (pa.x + vx * t), py - (pa.y + vy * t));
      if (d < bestDist) {
        bestDist = d;
        best = { u, v };
      }
    }
  }
  return best;
}

// Snap a coordinate value to the nearest grid step when snap > 0.
export function snapValue(val, step) {
  if (!step || step <= 0) return Math.round(val * 10000) / 10000;
  return Math.round(Math.round(val / step) * step * 10000) / 10000;
}
