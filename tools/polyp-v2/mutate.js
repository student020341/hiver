// Pure DOM-free geometry mutation, subdivision, decimation, and soft-grab brush helpers for polyp-v2.
// Works directly on core/model.js model objects so every output stays 100% compatible with assets/*.json.

import { getPartVertexIndices, getPartBounds, computeCentroid } from '../../core/model.js';

function round4(n) {
  const r = Math.round(n * 10000) / 10000;
  return r === 0 ? 0 : r;
}

// Deterministic pseudo-random value in [-1, 1] for vertex coordinates and seed.
function hash3(x, y, z, seed = 1) {
  const n = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719 + seed * 19.31) * 43758.5453;
  return (n - Math.floor(n)) * 2 - 1;
}

// Compute smoothed unit vertex normals for all triangles belonging to partId.
export function computePartNormals(model, partId) {
  const norms = new Map();
  const add = (vi, nx, ny, nz) => {
    const cur = norms.get(vi);
    if (cur) { cur[0] += nx; cur[1] += ny; cur[2] += nz; }
    else norms.set(vi, [nx, ny, nz]);
  };
  for (const [a, b, c, , pid] of model.triangles) {
    if (pid !== partId) continue;
    const va = model.vertices[a];
    const vb = model.vertices[b];
    const vc = model.vertices[c];
    const ux = vb[0] - va[0], uy = vb[1] - va[1], uz = vb[2] - va[2];
    const vx = vc[0] - va[0], vy = vc[1] - va[1], vz = vc[2] - va[2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    add(a, nx, ny, nz);
    add(b, nx, ny, nz);
    add(c, nx, ny, nz);
  }
  for (const v of norms.values()) {
    const l = Math.hypot(v[0], v[1], v[2]) || 1;
    v[0] /= l; v[1] /= l; v[2] /= l;
  }
  return norms;
}

// Remove unreferenced vertices and remap triangle indices cleanly.
export function compactVertices(model) {
  const used = new Uint8Array(model.vertices.length);
  for (const t of model.triangles) {
    used[t[0]] = 1; used[t[1]] = 1; used[t[2]] = 1;
  }
  const remap = new Int32Array(model.vertices.length).fill(-1);
  const next = [];
  for (let i = 0; i < model.vertices.length; i++) {
    if (!used[i]) continue;
    remap[i] = next.length;
    next.push(model.vertices[i]);
  }
  model.vertices = next;
  for (const t of model.triangles) {
    t[0] = remap[t[0]];
    t[1] = remap[t[1]];
    t[2] = remap[t[2]];
  }
  return model.vertices.length;
}

// Subdivide every triangle of partId into 4 triangles with deduplicated edge midpoints.
export function subdividePart(model, partId, { smooth = 0 } = {}) {
  const midCache = new Map();
  const nextTris = [];
  let splitCount = 0;

  const getMid = (a, b) => {
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    if (midCache.has(key)) return midCache.get(key);
    const va = model.vertices[a];
    const vb = model.vertices[b];
    const idx = model.vertices.length;
    model.vertices.push([
      round4((va[0] + vb[0]) * 0.5),
      round4((va[1] + vb[1]) * 0.5),
      round4((va[2] + vb[2]) * 0.5),
    ]);
    midCache.set(key, idx);
    return idx;
  };

  for (const t of model.triangles) {
    const [a, b, c, colorIdx, pid, emissive] = t;
    if (pid !== partId) {
      nextTris.push(t);
      continue;
    }
    const ab = getMid(a, b);
    const bc = getMid(b, c);
    const ca = getMid(c, a);
    nextTris.push(
      [a, ab, ca, colorIdx, pid, emissive],
      [b, bc, ab, colorIdx, pid, emissive],
      [c, ca, bc, colorIdx, pid, emissive],
      [ab, bc, ca, colorIdx, pid, emissive],
    );
    splitCount++;
  }
  model.triangles = nextTris;

  // Optional subtle Laplacian smoothing pass to round hard edges after subdividing.
  if (smooth > 0 && splitCount > 0) {
    const adj = new Map();
    const link = (u, v) => {
      let s = adj.get(u);
      if (!s) { s = new Set(); adj.set(u, s); }
      s.add(v);
    };
    for (const [a, b, c, , pid] of model.triangles) {
      if (pid !== partId) continue;
      link(a, b); link(b, a); link(b, c); link(c, b); link(c, a); link(a, c);
    }
    const snap = model.vertices.map((v) => [v[0], v[1], v[2]]);
    const k = Math.max(0, Math.min(1, smooth));
    for (const [vi, nbrs] of adj.entries()) {
      if (nbrs.size === 0) continue;
      let sx = 0, sy = 0, sz = 0;
      for (const ni of nbrs) {
        sx += snap[ni][0]; sy += snap[ni][1]; sz += snap[ni][2];
      }
      const n = nbrs.size;
      const v = model.vertices[vi];
      v[0] = round4(v[0] + ((sx / n) - v[0]) * k);
      v[1] = round4(v[1] + ((sy / n) - v[1]) * k);
      v[2] = round4(v[2] + ((sz / n) - v[2]) * k);
    }
  }
  return splitCount;
}

// Displace part vertices along smoothed normals using math functions (noise, spikes, ripple, bulge).
export function disturbPart(model, partId, { fn = 'noise', amp = 0.12, freq = 4.0, seed = 1 } = {}) {
  const verts = getPartVertexIndices(model, partId);
  if (verts.length === 0) return 0;
  const norms = computePartNormals(model, partId);
  const center = computeCentroid(model, verts);

  for (let idx = 0; idx < verts.length; idx++) {
    const vi = verts[idx];
    const v = model.vertices[vi];
    const n = norms.get(vi) || [0, 1, 0];
    const rx = v[0] - center[0];
    const ry = v[1] - center[1];
    const rz = v[2] - center[2];
    const r = Math.hypot(rx, ry, rz);

    let d = 0;
    if (fn === 'noise') {
      const wave = Math.sin(rx * freq + seed) * Math.cos(ry * freq * 1.13 + seed * 0.7) * Math.sin(rz * freq * 0.91 - seed);
      d = (hash3(v[0], v[1], v[2], seed) * 0.65 + wave * 0.35) * amp;
    } else if (fn === 'spikes') {
      // Alternating high-amplitude spikes resemble sea urchins, thorns, and crystal nodules.
      const trig = Math.sin(rx * freq * 1.7 + seed) * Math.sin(ry * freq * 1.9 - seed) * Math.sin(rz * freq * 1.6 + seed * 0.5);
      const peak = Math.pow(Math.abs(trig), 0.75) * (hash3(vi, seed, 0, seed) > -0.2 ? 1 : -0.35);
      d = peak * amp * 1.4;
    } else if (fn === 'ripple') {
      d = Math.sin(r * freq * 2.2 - seed) * amp;
    } else if (fn === 'bulge') {
      d = Math.cos(Math.min(Math.PI, r * freq * 0.65)) * amp;
    }

    v[0] = round4(v[0] + n[0] * d);
    v[1] = round4(v[1] + n[1] * d);
    v[2] = round4(v[2] + n[2] * d);
  }
  return verts.length;
}

// Apply twist, sinusoidal radial wave (spiral), and linear taper along axis ('y' | 'x' | 'z').
export function twistSpiralPart(model, partId, { twistDeg = 0, amp = 0, freq = 2.0, taper = 0, axis = 'y' } = {}) {
  const bounds = getPartBounds(model, partId);
  if (!bounds) return 0;
  const verts = getPartVertexIndices(model, partId);
  const ai = axis === 'x' ? 0 : axis === 'z' ? 2 : 1;
  const span = Math.max(1e-4, bounds.max[ai] - bounds.min[ai]);
  const c0 = bounds.center[0];
  const c1 = bounds.center[1];
  const c2 = bounds.center[2];
  const totalRad = (twistDeg * Math.PI) / 180;

  for (const vi of verts) {
    const v = model.vertices[vi];
    const t = (v[ai] - bounds.min[ai]) / span;
    const ang = (t - 0.5) * totalRad;
    const cosA = Math.cos(ang);
    const sinA = Math.sin(ang);
    const scale = Math.max(0.1, 1 + (t - 0.5) * taper + Math.sin(t * Math.PI * 2 * freq) * amp);

    if (axis === 'y') {
      const dx = (v[0] - c0) * scale;
      const dz = (v[2] - c2) * scale;
      v[0] = round4(c0 + dx * cosA + dz * sinA);
      v[2] = round4(c2 - dx * sinA + dz * cosA);
    } else if (axis === 'x') {
      const dy = (v[1] - c1) * scale;
      const dz = (v[2] - c2) * scale;
      v[1] = round4(c1 + dy * cosA - dz * sinA);
      v[2] = round4(c2 + dy * sinA + dz * cosA);
    } else {
      const dx = (v[0] - c0) * scale;
      const dy = (v[1] - c1) * scale;
      v[0] = round4(c0 + dx * cosA - dy * sinA);
      v[1] = round4(c1 + dx * sinA + dy * cosA);
    }
  }
  return verts.length;
}

// Morph a blocky part smoothly toward a sphere/cylinder around its bounding center.
export function roundPart(model, partId, { amount = 0.5, mode = 'sphere' } = {}) {
  const bounds = getPartBounds(model, partId);
  if (!bounds) return 0;
  const verts = getPartVertexIndices(model, partId);
  const k = Math.max(0, Math.min(1, amount));
  const rx = Math.max(1e-4, bounds.size[0] * 0.5);
  const ry = Math.max(1e-4, bounds.size[1] * 0.5);
  const rz = Math.max(1e-4, bounds.size[2] * 0.5);
  const [cx, cy, cz] = bounds.center;

  for (const vi of verts) {
    const v = model.vertices[vi];
    const nx = (v[0] - cx) / rx;
    const ny = (v[1] - cy) / ry;
    const nz = (v[2] - cz) / rz;
    if (mode === 'cylinder') {
      const len = Math.hypot(nx, nz) || 1;
      const tx = cx + (nx / len) * rx;
      const tz = cz + (nz / len) * rz;
      v[0] = round4(v[0] + (tx - v[0]) * k);
      v[2] = round4(v[2] + (tz - v[2]) * k);
    } else {
      const len = Math.hypot(nx, ny, nz) || 1;
      const tx = cx + (nx / len) * rx;
      const ty = cy + (ny / len) * ry;
      const tz = cz + (nz / len) * rz;
      v[0] = round4(v[0] + (tx - v[0]) * k);
      v[1] = round4(v[1] + (ty - v[1]) * k);
      v[2] = round4(v[2] + (tz - v[2]) * k);
    }
  }
  return verts.length;
}

// Simplify partId via spatial-grid vertex clustering, dropping degenerate faces automatically.
export function decimatePart(model, partId, cellSize = 0.16) {
  const size = Math.max(0.02, Number(cellSize) || 0.16);
  const partVerts = new Set(getPartVertexIndices(model, partId));
  if (partVerts.size <= 4) return { beforeTris: model.triangles.length, afterTris: model.triangles.length };

  const beforeTris = model.triangles.filter((t) => t[4] === partId).length;
  const buckets = new Map();

  for (const vi of partVerts) {
    const v = model.vertices[vi];
    const key = `${Math.floor(v[0] / size)}:${Math.floor(v[1] / size)}:${Math.floor(v[2] / size)}`;
    let b = buckets.get(key);
    if (!b) { b = { ids: [], sx: 0, sy: 0, sz: 0 }; buckets.set(key, b); }
    b.ids.push(vi);
    b.sx += v[0]; b.sy += v[1]; b.sz += v[2];
  }

  const remap = new Map();
  for (const b of buckets.values()) {
    const rep = b.ids[0];
    const n = b.ids.length;
    model.vertices[rep] = [round4(b.sx / n), round4(b.sy / n), round4(b.sz / n)];
    for (const id of b.ids) remap.set(id, rep);
  }

  const seenFace = new Set();
  const nextTris = [];
  for (const t of model.triangles) {
    if (t[4] !== partId) {
      nextTris.push(t);
      continue;
    }
    const a = remap.get(t[0]) ?? t[0];
    const b = remap.get(t[1]) ?? t[1];
    const c = remap.get(t[2]) ?? t[2];
    if (a === b || b === c || a === c) continue;
    const fkey = [a, b, c].sort((x, y) => x - y).join(':');
    if (seenFace.has(fkey)) continue;
    seenFace.add(fkey);
    nextTris.push([a, b, c, t[3], t[4], t[5]]);
  }
  model.triangles = nextTris;
  compactVertices(model);
  const afterTris = model.triangles.filter((t) => t[4] === partId).length;
  return { beforeTris, afterTris };
}

// Compute smooth cosine falloff weights (0..1) for every vertex inside a 3D brush sphere.
export function computeSoftWeights(model, center, radius = 0.5, partId = -1) {
  const r = Math.max(0.05, radius);
  const weights = new Map();
  const allowed = partId >= 0 ? new Set(getPartVertexIndices(model, partId)) : null;

  for (let i = 0; i < model.vertices.length; i++) {
    if (allowed && !allowed.has(i)) continue;
    const v = model.vertices[i];
    const d = Math.hypot(v[0] - center[0], v[1] - center[1], v[2] - center[2]);
    if (d <= r) {
      const t = d / r;
      const w = 0.5 * (1 + Math.cos(t * Math.PI));
      if (w > 0.005) weights.set(i, w);
    }
  }
  return weights;
}

// Apply weighted translation delta across a soft-grab vertex map (snapshot-safe).
export function applySoftMove(model, baseVertices, weights, delta) {
  for (const [vi, w] of weights.entries()) {
    const b = baseVertices[vi];
    const v = model.vertices[vi];
    if (!b || !v) continue;
    v[0] = round4(b[0] + delta[0] * w);
    v[1] = round4(b[1] + delta[1] * w);
    v[2] = round4(b[2] + delta[2] * w);
  }
}

// Apply weighted radial scale around center across a soft-grab vertex map (snapshot-safe).
export function applySoftScale(model, baseVertices, weights, center, factor) {
  for (const [vi, w] of weights.entries()) {
    const b = baseVertices[vi];
    const v = model.vertices[vi];
    if (!b || !v) continue;
    const s = 1 + (factor - 1) * w;
    v[0] = round4(center[0] + (b[0] - center[0]) * s);
    v[1] = round4(center[1] + (b[1] - center[1]) * s);
    v[2] = round4(center[2] + (b[2] - center[2]) * s);
  }
}
