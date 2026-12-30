// Expanded low-poly primitive generators for polyp-v2.
// Every primitive returns { vertices: [x,y,z][], triangles: [a,b,c][] } with outward CCW winding.

function round4(n) {
  const r = Math.round(n * 10000) / 10000;
  return r === 0 ? 0 : r;
}

// Flat diamond / octahedron hull suited to scouts, shards, and crystals.
export function makeDiamond(rx = 0.5, ry = 0.28, rz = 0.85, baseY = 0.02) {
  const cy = baseY + ry;
  return {
    vertices: [
      [0, cy, rz], [0, cy, -rz],
      [0, cy + ry, 0], [0, baseY, 0],
      [-rx, cy, 0], [rx, cy, 0],
    ],
    triangles: [
      [0, 5, 2], [5, 1, 2], [1, 4, 2], [4, 0, 2],
      [0, 3, 5], [5, 3, 1], [1, 3, 4], [4, 3, 0],
    ],
  };
}

// Rectangular box with optional vertical segments for bending, twisting, or rounding.
export function makeBox(w = 0.7, h = 0.6, d = 0.7, baseY = 0.0, segY = 1) {
  const hx = w * 0.5;
  const hz = d * 0.5;
  const sy = Math.max(1, Math.floor(segY));
  if (sy === 1) {
    const y0 = baseY;
    const y1 = baseY + h;
    return {
      vertices: [
        [-hx, y0, hz], [hx, y0, hz], [hx, y1, hz], [-hx, y1, hz],
        [-hx, y0, -hz], [hx, y0, -hz], [hx, y1, -hz], [-hx, y1, -hz],
      ],
      triangles: [
        [0, 1, 2], [0, 2, 3],
        [5, 4, 7], [5, 7, 6],
        [1, 5, 6], [1, 6, 2],
        [4, 0, 3], [4, 3, 7],
        [3, 2, 6], [3, 6, 7],
        [4, 5, 1], [4, 1, 0],
      ],
    };
  }
  // Match clockwise XZ order used by buildLoft so side and cap faces keep outward CCW winding.
  const ring = [[-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz]];
  return buildLoft(ring, h, baseY, sy, () => 1);
}

// Build a capped segmented ring loft (shared by Cylinder, Cone, Spire, and segmented Box).
function buildLoft(baseRing, height, baseY, segY, radiusScaleFn) {
  const n = baseRing.length;
  const sy = Math.max(1, Math.floor(segY));
  const vertices = [];
  const triangles = [];

  for (let row = 0; row <= sy; row++) {
    const t = row / sy;
    const y = round4(baseY + t * height);
    const s = radiusScaleFn(t);
    for (let i = 0; i < n; i++) {
      vertices.push([round4(baseRing[i][0] * s), y, round4(baseRing[i][1] * s)]);
    }
  }
  const botCenter = vertices.length;
  vertices.push([0, round4(baseY), 0]);
  const topCenter = vertices.length;
  vertices.push([0, round4(baseY + height), 0]);

  for (let row = 0; row < sy; row++) {
    const r0 = row * n;
    const r1 = (row + 1) * n;
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const b0 = r0 + i;
      const b1 = r0 + next;
      const t0 = r1 + i;
      const t1 = r1 + next;
      triangles.push([b0, t0, t1], [b0, t1, b1]);
    }
  }
  const topRow = sy * n;
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    triangles.push([botCenter, i, next]);
    triangles.push([topCenter, topRow + next, topRow + i]);
  }
  return { vertices, triangles };
}

// Segmented tapered spire suited to horns, tendrils, vines, and organic trunks.
export function makeSpire(sides = 8, rBottom = 0.36, rTop = 0.08, height = 1.0, segY = 4, baseY = 0.0) {
  const n = Math.max(3, Math.floor(sides));
  const ring = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    ring.push([Math.cos(a), Math.sin(a)]);
  }
  return buildLoft(ring, height, baseY, segY, (t) => rBottom + (rTop - rBottom) * t);
}

// Straight cylinder suited to turrets, torsos, pipes, and industrial human props.
export function makeCylinder(sides = 10, radius = 0.36, height = 0.8, segY = 3, baseY = 0.0) {
  return makeSpire(sides, radius, radius, height, segY, baseY);
}

// Crisp cone suited to roofs, claws, noses, and spikes.
export function makeCone(sides = 8, radius = 0.42, height = 0.9, segY = 3, baseY = 0.0) {
  return makeSpire(sides, radius, 0.02, height, segY, baseY);
}

// Subdivided icosphere suited to sea urchins, fungal pods, heads, and noise sculpting.
export function makeSphere(radius = 0.48, subdivisions = 1, baseY = 0.02) {
  const phi = (1 + Math.sqrt(5)) * 0.5;
  let vertices = [
    [-1, phi, 0], [1, phi, 0], [-1, -phi, 0], [1, -phi, 0],
    [0, -1, phi], [0, 1, phi], [0, -1, -phi], [0, 1, -phi],
    [phi, 0, -1], [phi, 0, 1], [-phi, 0, -1], [-phi, 0, 1],
  ].map((v) => {
    const l = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / l, v[1] / l, v[2] / l];
  });

  let triangles = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];

  const steps = Math.max(0, Math.min(2, Math.floor(subdivisions)));
  for (let s = 0; s < steps; s++) {
    const midCache = new Map();
    const getMid = (a, b) => {
      const k = a < b ? `${a}:${b}` : `${b}:${a}`;
      if (midCache.has(k)) return midCache.get(k);
      const va = vertices[a];
      const vb = vertices[b];
      const mx = (va[0] + vb[0]) * 0.5;
      const my = (va[1] + vb[1]) * 0.5;
      const mz = (va[2] + vb[2]) * 0.5;
      const l = Math.hypot(mx, my, mz) || 1;
      const idx = vertices.length;
      vertices.push([mx / l, my / l, mz / l]);
      midCache.set(k, idx);
      return idx;
    };
    const nextTris = [];
    for (const [a, b, c] of triangles) {
      const ab = getMid(a, b);
      const bc = getMid(b, c);
      const ca = getMid(c, a);
      nextTris.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    triangles = nextTris;
  }

  return {
    vertices: vertices.map((v) => [
      round4(v[0] * radius),
      round4(v[1] * radius + radius + baseY),
      round4(v[2] * radius),
    ]),
    triangles,
  };
}

// Flat organic mercury puddle starter suited to Monolith scout units.
export function makePuddle(sides = 14, radius = 0.58, height = 0.14, baseY = 0.0) {
  const n = Math.max(6, Math.floor(sides));
  const ring = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const wobble = 1 + Math.sin(a * 3 + 0.5) * 0.14 + Math.cos(a * 2 - 0.8) * 0.08;
    ring.push([Math.cos(a) * radius * wobble, Math.sin(a) * radius * wobble]);
  }
  return buildLoft(ring, height, baseY, 2, (t) => (t < 0.5 ? 1.0 : 0.72));
}

export const PRIMITIVE_SPECS = [
  { id: 'box', label: 'Box', create: () => makeBox(0.7, 0.6, 0.7, 0.0, 1) },
  { id: 'cylinder', label: 'Cylinder', create: () => makeCylinder(10, 0.36, 0.8, 3, 0.0) },
  { id: 'cone', label: 'Cone', create: () => makeCone(10, 0.44, 0.9, 3, 0.0) },
  { id: 'sphere', label: 'Sphere', create: () => makeSphere(0.46, 1, 0.02) },
  { id: 'spire', label: 'Spire', create: () => makeSpire(8, 0.34, 0.08, 1.0, 4, 0.0) },
  { id: 'diamond', label: 'Diamond', create: () => makeDiamond(0.48, 0.28, 0.78, 0.02) },
  { id: 'puddle', label: 'Puddle', create: () => makePuddle(14, 0.58, 0.14, 0.0) },
];
