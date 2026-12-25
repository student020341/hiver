// Primitive low-poly mesh generators with outward-facing CCW triangle winding.
// Each returns { vertices: [x,y,z][], triangles: [a,b,c][] } centered above Y=0.

// Generate a flat diamond / octahedron hull suited to drones, crystals, and shards.
export function makeDiamond(rx = 0.5, ry = 0.28, rz = 0.85, baseY = 0.02) {
  const cy = baseY + ry;
  const vertices = [
    [ 0.0, cy,  rz],        // 0: nose (+Z)
    [ 0.0, cy, -rz],        // 1: tail (-Z)
    [ 0.0, cy + ry, 0.0],   // 2: top
    [ 0.0, baseY,   0.0],   // 3: bottom
    [-rx,  cy,  0.0],       // 4: left (-X)
    [ rx,  cy,  0.0],       // 5: right (+X)
  ];
  const triangles = [
    // Upper cap
    [0, 5, 2], [5, 1, 2], [1, 4, 2], [4, 0, 2],
    // Lower cap
    [0, 3, 5], [5, 3, 1], [1, 3, 4], [4, 3, 0],
  ];
  return { vertices, triangles };
}

// Generate a hard-edged rectangular box suited to tanks, crates, and soldier blocks.
export function makeBox(w = 0.6, h = 0.45, d = 0.8, baseY = 0.0) {
  const hx = w * 0.5;
  const hz = d * 0.5;
  const y0 = baseY;
  const y1 = baseY + h;
  const vertices = [
    [-hx, y0,  hz], [ hx, y0,  hz], [ hx, y1,  hz], [-hx, y1,  hz], // 0..3 front (+Z)
    [-hx, y0, -hz], [ hx, y0, -hz], [ hx, y1, -hz], [-hx, y1, -hz], // 4..7 back (-Z)
  ];
  const triangles = [
    [0, 1, 2], [0, 2, 3], // front (+Z)
    [5, 4, 7], [5, 7, 6], // back (-Z)
    [1, 5, 6], [1, 6, 2], // right (+X)
    [4, 0, 3], [4, 3, 7], // left (-X)
    [3, 2, 6], [3, 6, 7], // top (+Y)
    [4, 5, 1], [4, 1, 0], // bottom (-Y)
  ];
  return { vertices, triangles };
}

// Generate a tapered polygonal prism suited to hive spires, horns, tree trunks, and barrels.
export function makeSpire(sides = 6, rBottom = 0.35, rTop = 0.12, height = 0.9, baseY = 0.0) {
  const n = Math.max(3, Math.floor(sides));
  const vertices = [];
  const triangles = [];

  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    vertices.push([Math.cos(a) * rBottom, baseY, Math.sin(a) * rBottom]);
  }
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    vertices.push([Math.cos(a) * rTop, baseY + height, Math.sin(a) * rTop]);
  }
  const botCenter = vertices.length;
  vertices.push([0, baseY, 0]);
  const topCenter = vertices.length;
  vertices.push([0, baseY + height, 0]);

  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    const b0 = i;
    const b1 = next;
    const t0 = n + i;
    const t1 = n + next;
    // Note: advancing angle in XZ (cos, sin) rotates clockwise viewed from +Y,
    // so CCW outward side faces wind b0 -> t0 -> t1 and b0 -> t1 -> b1.
    triangles.push([b0, t0, t1], [b0, t1, b1]);
    triangles.push([botCenter, b0, b1]);
    triangles.push([topCenter, t1, t0]);
  }
  return { vertices, triangles };
}

// Generate a lumpy low-poly icosahedron suited to rocks, foliage crowns, and nugget bodies.
export function makeBlob(radius = 0.42, jitter = 0.08, seed = 1, baseY = 0.02) {
  const phi = (1 + Math.sqrt(5)) * 0.5;
  const raw = [
    [-1,  phi, 0], [ 1,  phi, 0], [-1, -phi, 0], [ 1, -phi, 0],
    [ 0, -1,  phi], [ 0,  1,  phi], [ 0, -1, -phi], [ 0,  1, -phi],
    [ phi, 0, -1], [ phi, 0,  1], [-phi, 0, -1], [-phi, 0,  1],
  ];

  // Deterministic pseudo-random radial offset per vertex (mirrored cleanly on X).
  const vertices = raw.map((v, i) => {
    const len = Math.hypot(v[0], v[1], v[2]);
    const h = Math.sin((i + 1) * 12.9898 + seed * 78.233) * 43758.5453;
    const rOffset = ((h - Math.floor(h)) * 2 - 1) * jitter;
    const r = radius + rOffset;
    return [
      round4((v[0] / len) * r),
      round4((v[1] / len) * r + radius + baseY),
      round4((v[2] / len) * r),
    ];
  });

  const triangles = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  return { vertices, triangles };
}

// Round primitive coordinates cleanly for readable JSON output.
function round4(n) {
  return Math.round(n * 10000) / 10000;
}
