// Interactive step-by-step tutorials for polyp-v2.
// Each step can be read and done manually, executed via "Do Step", undone via "Prev", or auto-played.

import {
  createEmptyModel,
  addPart,
  appendPrimitive,
  getPartVertexIndices,
  computeCentroid,
  movePart,
  rotatePartAxis,
  scalePartAxis,
} from '../../core/model.js';
import { makeBox, makeCylinder, makeSphere, makeSpire, makeDiamond } from './primitives.js';
import { disturbPart, twistSpiralPart, roundPart } from './mutate.js';

// Helper to ensure a palette entry exists at colorIdx and returns it.
function setPaletteColor(model, idx, rgba) {
  while (model.palette.length <= idx) model.palette.push([0.5, 0.5, 0.5, 1]);
  model.palette[idx] = [...rgba];
  return idx;
}

// Helper to add a primitive as a fresh named part and return the created part.
function createPrimPart(model, name, prim, colorIdx, { parent = -1, motion = null, emissive = 0 } = {}) {
  const part = addPart(model, name, [0, 0, 0], parent, motion);
  if (!part) return null;
  const startTri = model.triangles.length;
  appendPrimitive(model, prim, colorIdx, part.id);
  if (emissive) {
    for (let i = startTri; i < model.triangles.length; i++) model.triangles[i][5] = 1;
  }
  const verts = getPartVertexIndices(model, part.id);
  if (verts.length > 0) part.pivot = computeCentroid(model, verts);
  return part;
}

function findPartByName(model, name) {
  return model.parts.find((p) => p.name === name) || null;
}

export const POLYP_V2_TUTORIALS = [
  {
    id: 'phage_flower',
    title: 'Terrophage: Swaying Flower',
    summary: 'An organic plant-bug specimen with a pulsing base pod, swaying stem, mirrored leaves, glowing core, and petal ring.',
    steps: [
      {
        title: 'Reset & Add Base Pot',
        where: 'Menu -> + Primitive -> Cylinder',
        text: 'Start fresh with a sturdy Cylinder base (earthy brown) that anchors the flower firmly on Y = 0.',
        apply(model) {
          const next = createEmptyModel('phage-flower');
          next.parts = [];
          next.vertices = [];
          next.triangles = [];
          next.motion = { idleSway: 0.0, idleFreq: 2.0, lunge: 0.1, stagger: 0.2, flatten: 0.5 };
          setPaletteColor(next, 0, [0.42, 0.30, 0.20, 1]);
          setPaletteColor(next, 1, [0.18, 0.38, 0.24, 1]);
          setPaletteColor(next, 2, [0.25, 0.66, 0.32, 1]);
          setPaletteColor(next, 3, [0.76, 0.30, 0.88, 1]);
          setPaletteColor(next, 4, [0.98, 0.78, 0.24, 1]);
          const pot = createPrimPart(next, 'pot', makeCylinder(8, 0.44, 0.46, 2, 0), 0);
          disturbPart(next, pot.id, { fn: 'noise', amp: 0.035, freq: 5.0, seed: 3 });
          return { model: next, activePartId: pot.id };
        },
      },
      {
        title: 'Add Pulsing Base Blob',
        where: 'Menu -> + Primitive -> Sphere · Motion -> pulse',
        text: 'Nestle a flattened organic blob inside the pot rim and set its Motion operator to "pulse" so the base breathes gently.',
        apply(model) {
          const blob = createPrimPart(model, 'base_blob', makeSphere(0.38, 1, 0.26), 1, {
            motion: { type: 'pulse', amp: 0.12, freq: 2.6, phase: 0 },
          });
          scalePartAxis(model, blob.id, 0.42, 'y');
          movePart(model, blob.id, [0, 0.04, 0], 'part');
          disturbPart(model, blob.id, { fn: 'noise', amp: 0.04, freq: 6.0, seed: 7 });
          return { activePartId: blob.id };
        },
      },
      {
        title: 'Raise the Swaying Stem',
        where: 'Menu -> + Primitive -> Spire · Motion -> sway',
        text: 'Add a tapered Spire growing up from the pot. Set its pivot near the base and give it a gentle "sway" operator.',
        apply(model) {
          const stem = createPrimPart(model, 'stem', makeSpire(7, 0.10, 0.055, 1.05, 5, 0.42), 2, {
            motion: { type: 'sway', amp: 0.14, freq: 1.9, phase: 0 },
          });
          stem.pivot = [0, 0.42, 0];
          return { activePartId: stem.id };
        },
      },
      {
        title: 'Twist the Stem Slightly',
        where: 'Menu -> Mutate -> Spiral',
        text: 'Use Twist/Spiral to give the stem a subtle organic curve instead of looking like a stiff rod.',
        apply(model) {
          const stem = findPartByName(model, 'stem');
          if (stem) twistSpiralPart(model, stem.id, { twistDeg: 110, amp: 0.08, freq: 1.2, taper: -0.1, axis: 'y' });
          return { activePartId: stem ? stem.id : 0 };
        },
      },
      {
        title: 'Add Two Leaves',
        where: 'Menu -> + Primitive -> Diamond · Parts -> Mirror X',
        text: 'Flatten a Diamond into a leaf on the right side of the stem, then Mirror X so it gains a twin on the left.',
        apply(model) {
          const stem = findPartByName(model, 'stem');
          const parent = stem ? stem.id : -1;
          const leafR = createPrimPart(model, 'leaf_r', makeDiamond(0.22, 0.045, 0.12, 0.85), 2, {
            parent,
            motion: { type: 'sway', amp: 0.12, freq: 2.4, phase: 0.5 },
          });
          movePart(model, leafR.id, [0.24, 0.02, 0], 'part');
          rotatePartAxis(model, leafR.id, 'z', 0.35);

          const leafL = createPrimPart(model, 'leaf_l', makeDiamond(0.22, 0.045, 0.12, 0.85), 2, {
            parent,
            motion: { type: 'sway', amp: 0.12, freq: 2.4, phase: 2.1 },
          });
          movePart(model, leafL.id, [-0.24, 0.02, 0], 'part');
          rotatePartAxis(model, leafL.id, 'z', -0.35);
          return { activePartId: leafR.id };
        },
      },
      {
        title: 'Add Glowing Flower Core',
        where: 'Menu -> + Primitive -> Sphere · Paint -> Emissive',
        text: 'Crown the top of the stem with a small glowing amber core (emissive) so the silhouette reads from far away.',
        apply(model) {
          const stem = findPartByName(model, 'stem');
          const core = createPrimPart(model, 'core', makeSphere(0.18, 1, 1.32), 4, {
            parent: stem ? stem.id : -1,
            emissive: 1,
            motion: { type: 'pulse', amp: 0.09, freq: 3.1, phase: 0.4 },
          });
          scalePartAxis(model, core.id, 0.72, 'z');
          return { activePartId: core.id };
        },
      },
      {
        title: 'Ring of Petals',
        where: 'Menu -> + Primitive -> Diamond · Rotate & Dup',
        text: 'Arrange 6 flat petals radially around the core so the Terrophage flower blooms clearly in Idle and Crawl preview.',
        apply(model) {
          const stem = findPartByName(model, 'stem');
          const parent = stem ? stem.id : -1;
          const petals = 6;
          let lastId = parent;
          for (let i = 0; i < petals; i++) {
            const a = (i / petals) * Math.PI * 2;
            const p = createPrimPart(model, `petal_${i}`, makeDiamond(0.14, 0.04, 0.24, 1.44), 3, {
              parent,
              motion: { type: 'sway', amp: 0.07, freq: 2.2, phase: a },
            });
            rotatePartAxis(model, p.id, 'x', -0.25);
            rotatePartAxis(model, p.id, 'y', a);
            movePart(model, p.id, [Math.sin(a) * 0.22, -0.02, Math.cos(a) * 0.22], 'part');
            lastId = p.id;
          }
          return { activePartId: lastId };
        },
      },
    ],
  },
  {
    id: 'human_bot',
    title: 'Humans: Turret Bot',
    summary: 'A boxy, WALL-E-inspired utility bot whose upper chassis, head, and visor freely aim using the turret operator.',
    steps: [
      {
        title: 'Reset & Add Tread Pair',
        where: 'Menu -> + Primitive -> Box · Parts -> Mirror X',
        text: 'Build left and right tapered tread boxes on Y = 0 so the bot sits squarely on the ground facing +Z.',
        apply(model) {
          const next = createEmptyModel('human-turret-bot');
          next.parts = [];
          next.vertices = [];
          next.triangles = [];
          next.motion = { idleSway: 0.0, idleFreq: 3.0, lunge: 0.18, stagger: 0.22, flatten: 0.5 };
          setPaletteColor(next, 0, [0.24, 0.27, 0.32, 1]);
          setPaletteColor(next, 1, [0.38, 0.43, 0.50, 1]);
          setPaletteColor(next, 2, [0.88, 0.64, 0.18, 1]);
          setPaletteColor(next, 3, [0.22, 0.90, 1.0, 1]);

          const buildTread = (name, xOff) => {
            const tr = createPrimPart(next, name, makeBox(0.24, 0.32, 0.78, 0, 2), 0);
            // Taper the upper half slightly inward for a chunky tracked-vehicle profile.
            twistSpiralPart(next, tr.id, { twistDeg: 0, amp: 0, freq: 1, taper: -0.32, axis: 'y' });
            movePart(next, tr.id, [xOff, 0, 0], 'part');
            return tr;
          };
          const trR = buildTread('tread_r', 0.34);
          buildTread('tread_l', -0.34);
          return { model: next, activePartId: trR.id };
        },
      },
      {
        title: 'Add Lower Chassis Base',
        where: 'Menu -> + Primitive -> Box',
        text: 'Bridge the two treads with a low flat chassis plate. The upper turret body rotates independently above this deck.',
        apply(model) {
          const base = createPrimPart(model, 'chassis', makeBox(0.56, 0.14, 0.54, 0.14, 1), 1);
          return { activePartId: base.id };
        },
      },
      {
        title: 'Add Rotating Turret Body',
        where: 'Menu -> + Primitive -> Box · Motion -> turret',
        text: 'Add the boxy yellow-amber torso above the chassis and assign Motion = "turret" so it spins freely toward targets.',
        apply(model) {
          const body = createPrimPart(model, 'torso', makeBox(0.58, 0.50, 0.52, 0.28, 2), 2, {
            motion: { type: 'turret', amp: 1.0, freq: 1.0, phase: 0 },
          });
          roundPart(model, body.id, { amount: 0.22, mode: 'cylinder' });
          body.pivot = [0, 0.28, 0];
          return { activePartId: body.id };
        },
      },
      {
        title: 'Add Box Head & Pulled Visor',
        where: 'Menu -> + Primitive -> Box · Vert (3) + Move (G)',
        text: 'Parent a blocky head to the turret torso, then pull the front-top vertices slightly forward along +Z to form an overhanging visor.',
        apply(model) {
          const torso = findPartByName(model, 'torso');
          const head = createPrimPart(model, 'head', makeBox(0.46, 0.28, 0.38, 0.80, 1), 1, {
            parent: torso ? torso.id : -1,
          });
          // Pull front-top vertices (+Z, high Y) forward to create the classic goggle overhang.
          for (const vi of getPartVertexIndices(model, head.id)) {
            const v = model.vertices[vi];
            if (v[2] > 0.05 && v[1] > 0.94) v[2] += 0.16;
          }
          return { activePartId: head.id };
        },
      },
      {
        title: 'Add Glowing Goggle Eyes',
        where: 'Menu -> + Primitive -> Box · Paint -> Emissive',
        text: 'Drop two small emissive cyan eye lenses under the visor overhang, parented to the torso turret so they follow aim.',
        apply(model) {
          const torso = findPartByName(model, 'torso');
          const parent = torso ? torso.id : -1;
          const eyeR = createPrimPart(model, 'eye_r', makeBox(0.11, 0.08, 0.06, 0.90, 1), 3, { parent, emissive: 1 });
          movePart(model, eyeR.id, [0.11, 0, 0.24], 'part');
          const eyeL = createPrimPart(model, 'eye_l', makeBox(0.11, 0.08, 0.06, 0.90, 1), 3, { parent, emissive: 1 });
          movePart(model, eyeL.id, [-0.11, 0, 0.24], 'part');
          return { activePartId: eyeR.id };
        },
      },
      {
        title: 'Test Turret Aim',
        where: 'Menu -> Motion -> Turret Aim slider',
        text: 'Open the Motion drawer and scrub Turret Aim — the upper torso, head, visor, and glowing eyes rotate smoothly above the treads!',
        apply(model) {
          const torso = findPartByName(model, 'torso');
          return { activePartId: torso ? torso.id : 0, openMotion: true, turretAngle: 0.75 };
        },
      },
    ],
  },
];
