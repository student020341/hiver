export const PART_MOTION_TYPES = ['none', 'sway', 'pulse', 'swing', 'turret', 'recoil'];
export const MAX_PARTS = 16;

// Create a default part definition with a generic reusable motion operator.
export function makePart(id, name, pivot = [0, 0, 0], parent = -1, motion = null) {
  return {
    id,
    name,
    pivot: [pivot[0], pivot[1], pivot[2]],
    parent,
    motion: motion
      ? {
          type: PART_MOTION_TYPES.includes(motion.type) ? motion.type : 'none',
          amp: finiteOr(motion.amp, 0.2),
          freq: finiteOr(motion.freq, 4.0),
          phase: finiteOr(motion.phase, 0.0),
        }
      : { type: 'none', amp: 0.2, freq: 4.0, phase: 0.0 },
  };
}

// Blank starter model for building new assets from scratch.
export function createEmptyModel(name = 'untitled') {
  return {
    version: 2,
    name,
    palette: [
      [0.22, 0.78, 0.35, 1.0],
      [0.12, 0.48, 0.22, 1.0],
      [0.98, 0.45, 0.12, 1.0],
      [0.62, 0.66, 0.72, 1.0],
    ],
    parts: [
      makePart(0, 'body', [0, 0, 0], -1, { type: 'none', amp: 0.2, freq: 4.0, phase: 0.0 }),
    ],
    vertices: [],
    triangles: [],
    motion: {
      idleSway: 0.0,
      lunge: 0.0,
      stagger: 0.0,
      flatten: 0.0,
    },
  };
}

// Return the next unused integer part id.
export function nextPartId(model) {
  let maxId = -1;
  for (const p of model.parts) {
    if (p.id > maxId) maxId = p.id;
  }
  return maxId + 1;
}

// Add a new named part to the model (capped at MAX_PARTS for compact GPU buffers).
export function addPart(model, name, pivot = [0, 0, 0], parent = -1, motion = null) {
  if (model.parts.length >= MAX_PARTS) return null;
  const id = nextPartId(model);
  const part = makePart(id, name || `part_${id}`, pivot, parent, motion);
  model.parts.push(part);
  return part;
}

// Return all vertex indices belonging to a given partId.
export function getPartVertexIndices(model, partId) {
  const set = new Set();
  for (const t of model.triangles) {
    if (t[4] === partId) {
      set.add(t[0]);
      set.add(t[1]);
      set.add(t[2]);
    }
  }
  return Array.from(set);
}

// Compute the centroid of a set of vertex indices (used as default pivot for new primitives).
export function computeCentroid(model, vertIndices) {
  if (vertIndices.length === 0) return [0, 0, 0];
  let x = 0, y = 0, z = 0;
  for (const i of vertIndices) {
    const v = model.vertices[i];
    x += v[0]; y += v[1]; z += v[2];
  }
  const n = vertIndices.length;
  return [roundNum(x / n), roundNum(y / n), roundNum(z / n)];
}

// Translate a part's vertices and/or pivot depending on target mode ('part' | 'mesh' | 'pivot').
export function movePart(model, partId, delta, target = 'part') {
  const verts = target === 'pivot' ? [] : getPartVertexIndices(model, partId);
  for (const i of verts) {
    const v = model.vertices[i];
    v[0] = roundNum(v[0] + delta[0]);
    v[1] = roundNum(v[1] + delta[1]);
    v[2] = roundNum(v[2] + delta[2]);
  }
  const part = model.parts.find((p) => p.id === partId);
  if (part && (target === 'part' || target === 'pivot')) {
    part.pivot[0] = roundNum(part.pivot[0] + delta[0]);
    part.pivot[1] = roundNum(part.pivot[1] + delta[1]);
    part.pivot[2] = roundNum(part.pivot[2] + delta[2]);
  }
  return verts.length;
}

// Scale a list of vertices around their shared centroid along 'all', 'x', 'y', or 'z'.
export function scaleVertices(model, vertIndices, factor, axis = 'all') {
  if (!vertIndices || vertIndices.length === 0 || !Number.isFinite(factor) || factor <= 0) return 0;
  const center = computeCentroid(model, vertIndices);
  for (const i of vertIndices) {
    const v = model.vertices[i];
    if (!v) continue;
    if (axis === 'all' || axis === 'x') v[0] = roundNum(center[0] + (v[0] - center[0]) * factor);
    if (axis === 'all' || axis === 'y') v[1] = roundNum(center[1] + (v[1] - center[1]) * factor);
    if (axis === 'all' || axis === 'z') v[2] = roundNum(center[2] + (v[2] - center[2]) * factor);
  }
  return vertIndices.length;
}

// Scale a part's vertices around its pivot along 'all', 'x', 'y', or 'z'.
export function scalePartAxis(model, partId, factor, axis = 'all') {
  const part = model.parts.find((p) => p.id === partId);
  if (!part || !Number.isFinite(factor) || factor <= 0) return 0;
  const pv = part.pivot;
  const verts = getPartVertexIndices(model, partId);
  for (const i of verts) {
    const v = model.vertices[i];
    if (axis === 'all' || axis === 'x') v[0] = roundNum(pv[0] + (v[0] - pv[0]) * factor);
    if (axis === 'all' || axis === 'y') v[1] = roundNum(pv[1] + (v[1] - pv[1]) * factor);
    if (axis === 'all' || axis === 'z') v[2] = roundNum(pv[2] + (v[2] - pv[2]) * factor);
  }
  return verts.length;
}

// Uniformly scale all vertices of a part around its pivot point.
export function scalePart(model, partId, factor) {
  return scalePartAxis(model, partId, factor, 'all');
}

// Assign a single triangle to a different partId.
export function assignTriangleToPart(model, triIdx, partId) {
  const t = model.triangles[triIdx];
  if (!t) return false;
  t[4] = partId;
  return true;
}

// Clone a part mirrored across X=0 (negating X, flipping winding, offsetting swing phase by PI).
export function mirrorDuplicatePart(model, partId) {
  if (model.parts.length >= MAX_PARTS) return null;
  const src = model.parts.find((p) => p.id === partId);
  if (!src) return null;

  const newName = src.name.endsWith('_l')
    ? `${src.name.slice(0, -2)}_r`
    : src.name.endsWith('_r')
      ? `${src.name.slice(0, -2)}_l`
      : `${src.name}_mir`;

  const motion = { ...src.motion };
  if (motion.type === 'swing') {
    let p = (motion.phase || 0) + Math.PI;
    if (p > Math.PI) p -= Math.PI * 2;
    motion.phase = roundNum(p);
  }

  const cloned = addPart(
    model,
    newName,
    [-src.pivot[0], src.pivot[1], src.pivot[2]],
    src.parent,
    motion
  );
  if (!cloned) return null;

  const remap = new Map();
  const srcTris = model.triangles.filter((t) => t[4] === partId);
  for (const t of srcTris) {
    const [a, b, c, colorIdx, , emissive] = t;
    for (const vi of [a, b, c]) {
      if (!remap.has(vi)) {
        const v = model.vertices[vi];
        remap.set(vi, model.vertices.length);
        model.vertices.push([roundNum(-v[0]), v[1], v[2]]);
      }
    }
    // Flip triangle winding (a, c, b) so mirrored faces keep outward CCW normals.
    model.triangles.push([remap.get(a), remap.get(c), remap.get(b), colorIdx, cloned.id, emissive]);
  }

  return cloned;
}

// Rotate all vertices of a part around X, Y, or Z through its pivot point.
export function rotatePartAxis(model, partId, axis, angleRad) {
  const part = model.parts.find((p) => p.id === partId);
  if (!part) return 0;
  const pv = part.pivot;
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const verts = getPartVertexIndices(model, partId);
  for (const i of verts) {
    const v = model.vertices[i];
    const x = v[0] - pv[0];
    const y = v[1] - pv[1];
    const z = v[2] - pv[2];
    if (axis === 'x') {
      v[1] = roundNum(pv[1] + y * c - z * s);
      v[2] = roundNum(pv[2] + y * s + z * c);
    } else if (axis === 'y') {
      v[0] = roundNum(pv[0] + x * c + z * s);
      v[2] = roundNum(pv[2] - x * s + z * c);
    } else if (axis === 'z') {
      v[0] = roundNum(pv[0] + x * c - y * s);
      v[1] = roundNum(pv[1] + x * s + y * c);
    }
  }
  return verts.length;
}

// Rotate all vertices of a part around the Y axis through its pivot point.
export function rotatePartY(model, partId, angleRad) {
  return rotatePartAxis(model, partId, 'y', angleRad);
}

// Remove a part along with its triangles and any vertices no longer referenced by other parts.
export function deletePart(model, partId) {
  const partIdx = model.parts.findIndex((p) => p.id === partId);
  if (partIdx < 0) return false;

  model.parts.splice(partIdx, 1);
  // Reparent any children of the deleted part to root so hierarchy stays valid.
  for (const p of model.parts) {
    if (p.parent === partId) p.parent = -1;
  }

  model.triangles = model.triangles.filter((t) => t[4] !== partId);

  // Drop orphaned vertices and remap remaining triangle indices.
  const used = new Set();
  for (const t of model.triangles) {
    used.add(t[0]); used.add(t[1]); used.add(t[2]);
  }
  const remap = new Array(model.vertices.length).fill(-1);
  const nextVerts = [];
  for (let i = 0; i < model.vertices.length; i++) {
    if (!used.has(i)) continue;
    remap[i] = nextVerts.length;
    nextVerts.push(model.vertices[i]);
  }
  model.vertices = nextVerts;
  model.triangles = model.triangles.map((t) => [remap[t[0]], remap[t[1]], remap[t[2]], t[3], t[4], t[5]]);

  if (model.parts.length === 0) {
    model.parts.push(makePart(0, 'body', [0, 0, 0], -1));
  }
  return true;
}

// Guard against parent cycles when reparenting parts in the hierarchy.
export function wouldCreateCycle(model, partId, candidateParentId) {
  let cur = candidateParentId;
  let hops = 0;
  while (cur >= 0 && hops <= MAX_PARTS) {
    if (cur === partId) return true;
    const p = model.parts.find((item) => item.id === cur);
    cur = p ? p.parent : -1;
    hops++;
  }
  return false;
}

// Append a generated primitive's vertices and triangles onto the model using the active color/part.
export function appendPrimitive(model, prim, colorIdx = 0, partId = 0) {
  const offset = model.vertices.length;
  for (const v of prim.vertices) {
    model.vertices.push([v[0], v[1], v[2]]);
  }
  for (const [a, b, c] of prim.triangles) {
    model.triangles.push([a + offset, b + offset, c + offset, colorIdx, partId, 0]);
  }
  return offset;
}

// Add a single vertex (and optionally its X-mirror twin) and return the new vertex index.
export function addVertex(model, pos, mirror = false, eps = 0.005) {
  const idx = model.vertices.length;
  model.vertices.push([pos[0], pos[1], pos[2]]);
  if (mirror && Math.abs(pos[0]) > eps) {
    model.vertices.push([-pos[0], pos[1], pos[2]]);
  }
  return idx;
}

// Duplicate an existing vertex slightly offset so new geometry can be pulled out quickly.
export function duplicateVertex(model, index, delta = [0.2, 0.0, 0.0], mirror = false) {
  const v = model.vertices[index];
  if (!v) return -1;
  return addVertex(model, [v[0] + delta[0], v[1] + delta[1], v[2] + delta[2]], mirror);
}

// Check if a triangle with the same three vertex indices already exists (any winding).
function hasTriangle(model, a, b, c) {
  const sorted = [a, b, c].sort((x, y) => x - y).join(':');
  return model.triangles.some((t) => [t[0], t[1], t[2]].sort((x, y) => x - y).join(':') === sorted);
}

// Stitch a triangle from 3 vertex indices; optionally add its X-mirrored counterpart with flipped winding.
export function addTriangle(model, a, b, c, colorIdx = 0, partId = 0, emissive = 0, mirror = false) {
  if (a === b || b === c || a === c) return { added: 0, lastIdx: -1 };
  let added = 0;
  let lastIdx = -1;

  if (!hasTriangle(model, a, b, c)) {
    model.triangles.push([a, b, c, colorIdx, partId, emissive ? 1 : 0]);
    lastIdx = model.triangles.length - 1;
    added++;
  }

  if (mirror) {
    const ma = Math.abs(model.vertices[a][0]) <= 0.005 ? a : findMirrorVertex(model, a);
    const mb = Math.abs(model.vertices[b][0]) <= 0.005 ? b : findMirrorVertex(model, b);
    const mc = Math.abs(model.vertices[c][0]) <= 0.005 ? c : findMirrorVertex(model, c);
    // Flip winding (a, c, b) across the X plane so outward normals stay consistent.
    if (ma >= 0 && mb >= 0 && mc >= 0 && !hasTriangle(model, ma, mc, mb)) {
      model.triangles.push([ma, mc, mb, colorIdx, partId, emissive ? 1 : 0]);
      added++;
    }
  }

  return { added, lastIdx };
}

// Flip a triangle's winding order so its front/back normal reverses.
export function flipTriangle(model, triIdx) {
  const t = model.triangles[triIdx];
  if (!t) return false;
  const tmp = t[1];
  t[1] = t[2];
  t[2] = tmp;
  return true;
}

// Remove one triangle by index.
export function deleteTriangle(model, triIdx) {
  if (triIdx < 0 || triIdx >= model.triangles.length) return false;
  model.triangles.splice(triIdx, 1);
  return true;
}

// Remove a vertex (and optionally its X-mirror twin), deleting incident triangles and remapping indices.
export function deleteVertices(model, indices) {
  const removeSet = new Set(indices.filter((i) => i >= 0 && i < model.vertices.length));
  if (removeSet.size === 0) return false;

  const remap = new Array(model.vertices.length).fill(-1);
  const nextVerts = [];
  for (let i = 0; i < model.vertices.length; i++) {
    if (removeSet.has(i)) continue;
    remap[i] = nextVerts.length;
    nextVerts.push(model.vertices[i]);
  }

  const nextTris = [];
  for (const t of model.triangles) {
    if (removeSet.has(t[0]) || removeSet.has(t[1]) || removeSet.has(t[2])) continue;
    nextTris.push([remap[t[0]], remap[t[1]], remap[t[2]], t[3], t[4], t[5]]);
  }

  model.vertices = nextVerts;
  model.triangles = nextTris;
  return true;
}

// Default drone model matching the root prototype for side-by-side parity checks.
export function createDronePreset() {
  return {
    version: 2,
    name: 'drone',
    palette: [
      [0.22, 0.78, 0.35, 1.0],
      [0.12, 0.48, 0.22, 1.0],
      [0.98, 0.45, 0.12, 1.0],
      [1.00, 0.65, 0.20, 1.0],
    ],
    parts: [
      makePart(0, 'body', [0, 0.25, 0], -1, { type: 'pulse', amp: 0.18, freq: 9.5, phase: 0.0 }),
    ],
    vertices: [
      [ 0.00, 0.22,  0.85], // 0: nose
      [ 0.00, 0.28, -0.95], // 1: tail
      [ 0.00, 0.58,  0.05], // 2: topMid
      [ 0.00, 0.02, -0.05], // 3: botMid
      [-0.52, 0.26,  0.05], // 4: left
      [ 0.52, 0.26,  0.05], // 5: right
      [-0.32, 0.22,  0.48], // 6: fLeft
      [ 0.32, 0.22,  0.48], // 7: fRight
    ],
    triangles: [
      // Upper carapace
      [0, 7, 2, 0, 0, 0],
      [0, 2, 6, 0, 0, 0],
      [7, 5, 2, 1, 0, 0],
      [6, 2, 4, 1, 0, 0],
      [5, 1, 2, 0, 0, 0],
      [4, 2, 1, 0, 0, 0],
      // Lower mineral abdomen
      [0, 3, 7, 3, 0, 0],
      [0, 6, 3, 3, 0, 0],
      [7, 3, 5, 2, 0, 0],
      [6, 4, 3, 2, 0, 0],
      [5, 3, 1, 3, 0, 0],
      [4, 1, 3, 3, 0, 0],
    ],
    motion: {
      idleSway: 0.055,
      lunge: 0.45,
      stagger: 0.42,
      flatten: 0.0,
    },
  };
}

// Return a deep copy of the model so undo/snapshots never alias live arrays.
export function cloneModel(model) {
  return JSON.parse(JSON.stringify(model));
}

// Normalize and validate imported JSON into the current model schema.
// Older/minimal files fill in alpha, parts, emissive, and motion defaults.
export function normalizeModel(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Model JSON must be an object.');
  }
  if (!Array.isArray(raw.vertices) || !Array.isArray(raw.triangles)) {
    throw new Error('Model JSON requires "vertices" and "triangles" arrays.');
  }

  const palette = Array.isArray(raw.palette) && raw.palette.length > 0
    ? raw.palette.map((c) => {
        if (!Array.isArray(c) || c.length < 3) {
          throw new Error('Palette entries must be [r, g, b] or [r, g, b, a].');
        }
        return [
          clamp01(Number(c[0]) || 0),
          clamp01(Number(c[1]) || 0),
          clamp01(Number(c[2]) || 0),
          c.length >= 4 ? clamp01(Number(c[3])) : 1.0,
        ];
      })
    : [[0.8, 0.8, 0.8, 1.0]];

  const vertices = raw.vertices.map((v, i) => {
    if (!Array.isArray(v) || v.length < 3) {
      throw new Error(`Vertex ${i} must be [x, y, z].`);
    }
    return [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0];
  });

  const m = raw.motion || {};
  const legacyPulse = finiteOr(m.crawlPulse, 0);
  const legacyFreq = finiteOr(m.crawlFreq, 9.5);

  const parts = Array.isArray(raw.parts) && raw.parts.length > 0
    ? raw.parts.slice(0, MAX_PARTS).map((p, i) => {
        const id = Number.isInteger(p.id) ? p.id : i;
        const name = typeof p.name === 'string' && p.name ? p.name : `part_${i}`;
        const pivot = Array.isArray(p.pivot) && p.pivot.length >= 3
          ? [Number(p.pivot[0]) || 0, Number(p.pivot[1]) || 0, Number(p.pivot[2]) || 0]
          : [0, 0, 0];
        const parent = Number.isInteger(p.parent) ? p.parent : -1;
        // Migrate legacy global crawlPulse onto the root body part when part.motion is absent.
        const motion = p.motion
          ? p.motion
          : (i === 0 && legacyPulse > 0 ? { type: 'pulse', amp: legacyPulse, freq: legacyFreq, phase: 0 } : null);
        return makePart(id, name, pivot, parent, motion);
      })
    : [makePart(0, 'body', [0, 0, 0], -1, legacyPulse > 0 ? { type: 'pulse', amp: legacyPulse, freq: legacyFreq, phase: 0 } : null)];

  const triangles = raw.triangles.map((t, i) => {
    if (!Array.isArray(t) || t.length < 3) {
      throw new Error(`Triangle ${i} must have at least 3 vertex indices.`);
    }
    const a = Number(t[0]);
    const b = Number(t[1]);
    const c = Number(t[2]);
    if (
      !Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c) ||
      a < 0 || b < 0 || c < 0 ||
      a >= vertices.length || b >= vertices.length || c >= vertices.length
    ) {
      throw new Error(`Triangle ${i} references an out-of-range vertex index.`);
    }
    const colorIdx = Math.max(0, Math.min(palette.length - 1, Number(t[3]) || 0));
    const partId = Number.isInteger(t[4]) ? t[4] : parts[0].id;
    const emissive = Number(t[5]) ? 1.0 : 0.0;
    return [a, b, c, colorIdx, partId, emissive];
  });

  return {
    version: 2,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'untitled',
    palette,
    parts,
    vertices,
    triangles,
    motion: {
      idleSway: finiteOr(m.idleSway, 0.055),
      lunge: finiteOr(m.lunge, 0.45),
      stagger: finiteOr(m.stagger, 0.42),
      flatten: finiteOr(m.flatten, 0.0),
    },
  };
}

// Find the index of a vertex mirrored across the X=0 plane, or -1 if none matches.
export function findMirrorVertex(model, index, eps = 0.005) {
  const v = model.vertices[index];
  if (!v || Math.abs(v[0]) <= eps) return -1;

  for (let i = 0; i < model.vertices.length; i++) {
    if (i === index) continue;
    const o = model.vertices[i];
    if (
      Math.abs(o[0] + v[0]) <= eps &&
      Math.abs(o[1] - v[1]) <= eps &&
      Math.abs(o[2] - v[2]) <= eps
    ) {
      return i;
    }
  }
  return -1;
}

// Expand indexed mesh data into split opaque/translucent vertex buffers plus wireframe edges.
// Supports optional part isolation ('all' | 'ghost' | 'solo') so joints stay readable while editing.
// Each vertex packs 9 floats: pos(3), color(4), emissive(1), partSlot(1).
export function buildRenderGeometry(model, options = {}) {
  const { activePartId = -1, isolateMode = 'all' } = options;
  const opaque = [];
  const translucent = [];
  const wire = [];
  const edgeSeen = new Set();

  // Map sparse part ids to contiguous GPU buffer slots (0..parts.length-1).
  const partSlotMap = new Map();
  model.parts.forEach((p, idx) => partSlotMap.set(p.id, idx));

  for (let ti = 0; ti < model.triangles.length; ti++) {
    const [a, b, c, colorIdx, partId, emissive] = model.triangles[ti];
    const isActivePart = activePartId < 0 || partId === activePartId;
    if (isolateMode === 'solo' && !isActivePart) continue;

    const ghosted = isolateMode === 'ghost' && !isActivePart;
    const baseCol = model.palette[colorIdx] || [1, 0, 1, 1];
    const col = ghosted ? [baseCol[0] * 0.7, baseCol[1] * 0.7, baseCol[2] * 0.7, 0.22] : baseCol;
    const target = col[3] < 0.999 ? translucent : opaque;
    const em = ghosted ? 0.0 : (emissive ? 1.0 : 0.0);
    const slot = partSlotMap.has(partId) ? partSlotMap.get(partId) : 0;

    for (const vi of [a, b, c]) {
      const p = model.vertices[vi];
      target.push(p[0], p[1], p[2], col[0], col[1], col[2], col[3], em, slot);
    }

    // Only outline the active part when isolating/ghosting so edges stay uncluttered.
    if (ghosted) continue;
    const pairs = [[a, b], [b, c], [c, a]];
    for (const [u, v] of pairs) {
      const key = u < v ? `${u}:${v}` : `${v}:${u}`;
      if (edgeSeen.has(key)) continue;
      edgeSeen.add(key);
      const pu = model.vertices[u];
      const pv = model.vertices[v];
      wire.push(pu[0], pu[1], pu[2], pv[0], pv[1], pv[2]);
    }
  }

  return {
    opaque: new Float32Array(opaque),
    opaqueCount: opaque.length / 9,
    translucent: new Float32Array(translucent),
    translucentCount: translucent.length / 9,
    wire: new Float32Array(wire),
    wireCount: wire.length / 3,
  };
}

// Pack model parts into a flat Float32Array for the GPU storage buffer (8 floats per part).
// Layout: pivot(3), parentSlot(1), motionType(1), amp(1), freq(1), phase(1).
export function buildPartBufferData(model) {
  const data = new Float32Array(MAX_PARTS * 8);
  const slotMap = new Map();
  model.parts.forEach((p, idx) => slotMap.set(p.id, idx));

  const count = Math.min(MAX_PARTS, model.parts.length);
  for (let i = 0; i < count; i++) {
    const p = model.parts[i];
    const o = i * 8;
    const parentSlot = p.parent >= 0 && slotMap.has(p.parent) ? slotMap.get(p.parent) : -1;
    const typeIdx = Math.max(0, PART_MOTION_TYPES.indexOf(p.motion?.type || 'none'));
    data[o + 0] = p.pivot[0];
    data[o + 1] = p.pivot[1];
    data[o + 2] = p.pivot[2];
    data[o + 3] = parentSlot;
    data[o + 4] = typeIdx;
    data[o + 5] = p.motion?.amp ?? 0.2;
    data[o + 6] = p.motion?.freq ?? 4.0;
    data[o + 7] = p.motion?.phase ?? 0.0;
  }
  return data;
}

// Build a compact JSON string formatted for readable git diffs.
export function serializeModel(model) {
  const fmtVec = (arr) => '[' + arr.map((n) => roundNum(n)).join(', ') + ']';
  const lines = [
    '{',
    `  "version": ${model.version || 1},`,
    `  "name": ${JSON.stringify(model.name)},`,
    '  "palette": [',
    ...model.palette.map((c, i) => `    ${fmtVec(c)}${i < model.palette.length - 1 ? ',' : ''}`),
    '  ],',
    '  "parts": [',
    ...model.parts.map((p, i) =>
      `    { "id": ${p.id}, "name": ${JSON.stringify(p.name)}, "pivot": ${fmtVec(p.pivot)}, "parent": ${p.parent}, "motion": ${JSON.stringify(p.motion)} }${i < model.parts.length - 1 ? ',' : ''}`
    ),
    '  ],',
    '  "vertices": [',
    ...model.vertices.map((v, i) => `    ${fmtVec(v)}${i < model.vertices.length - 1 ? ',' : ''}`),
    '  ],',
    '  "triangles": [',
    ...model.triangles.map((t, i) => `    [${t.join(', ')}]${i < model.triangles.length - 1 ? ',' : ''}`),
    '  ],',
    `  "motion": ${JSON.stringify(model.motion)}`,
    '}',
  ];
  return lines.join('\n') + '\n';
}

// Convert normalized [r,g,b] floats to a CSS hex color string.
export function rgbToHex(c) {
  const toHex = (v) => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0');
  return `#${toHex(c[0])}${toHex(c[1])}${toHex(c[2])}`;
}

// Convert a CSS hex color string into normalized [r,g,b] floats.
export function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16) / 255,
    parseInt(clean.slice(2, 4), 16) / 255,
    parseInt(clean.slice(4, 6), 16) / 255,
  ];
}

// Round float noise to 4 decimal places for clean JSON output.
function roundNum(n) {
  return Math.round(n * 10000) / 10000;
}

// Clamp a number into the [0, 1] range.
function clamp01(n) {
  return Math.max(0, Math.min(1, n));
}

// Return val if it is a finite number, otherwise fallback.
function finiteOr(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}
