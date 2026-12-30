# Polyp v2 — Simplified Mutation Modeler

Redesign notes aimed at authoring **Terrophage** (organic plant/bug), **Humans** (boxy/modular), and **Monolith** (liquid metal/mimic) assets dramatically faster than manual vertex pushing.

## Core Shift
Keep what already works (part hierarchy, pivots, procedural animation/motion operators, JSON schema compatibility) and **massively simplify the editing workflow** around basic primitives + parametric mutations.

## Goals
1. **More basic primitives:** Expand beyond `Diamond`, `Box`, `Spire`, `Blob` with `Cylinder`, `Cone`, and subdivided `Sphere` (icosphere) so hard-surface and organic starters begin close to final shape.
2. **Parametric mutation / modifier ops** (the signature, fun-to-use tool layer):
   - **Subdivide** (low-poly 1→4 face split) for shaping detail before mutating.
   - **Math Surface Disturb:** raise/lower vertices along normals using artistic math functions (noise/roughness, urchin spikes, ripple/wave, pinch/bulge) with live amplitude/frequency/seed sliders.
   - **Cube → Cylinder / roundness** morph.
   - **Spiral / twist modifier:** frequency + amplitude parameters driving radial scaling, twist, and wave along a part axis.
   - **Sphere Soft-Grab Brush:** translucent 3D radius ball showing grab range, highlighting all overlapping vertices live, dragging/scaling them together with smooth falloff.
   - **Decimate / Simplify:** collapse/merge geometry back down to lean low-poly counts after heavy subdivision or mutation passes.
3. **Faction-aligned asset speed:**
   - *Humans:* fast boxy/modular hard-surface combos.
   - *Terrophage:* squishy, tapered, twisted, flower/root/bug shapes.
   - *Monolith:* smooth liquid-metal chrome material/look, sleek mimicry puddles & morphing forms.
4. **Unified Blender-style Transform + boring gizmos:**
   - Single **Move (`G`)**, **Rotate (`R`)**, and **Scale (`S`)** actions operating on the active **Selection Context** (`Model` | `Part` | `Vertex` | `Brush`) instead of duplicated per-mode control banks.
   - Standard, predictable 3-axis gizmo handles for everyday transforms.
5. **One-button radial context menu** + **Floor `+Z` nose arrow** so orientation is always unmistakable.
6. **Future — Guided Relative Placement Wizard** (for modular mechanical/vehicle builds):
   - Sequenced 4-step flow: pick **Part A** → pick **Part B** → choose **Pivot / Centroid** anchor → pick **Axis / Side** direction to seat Part A flush outside Part B (with optional gap/inset clearance so joints don't z-fight).

## Open Questions
- Store mutation stacks **destructively** (bake directly into `vertices`/`triangles` on apply — simplest, zero runtime change!) vs. **non-destructively** (save modifier params on the part so they can be tweaked later)?
  - *Lean leaning:* Store optional `modifiers` in editor-only metadata / library drafts while continuing to export flat baked `vertices`/`triangles` JSON for `core/renderer.js` and `game/`.
- How should Monolith's **liquid chrome/mirror look** render cleanly in our zero-dep flat-shaded WebGPU shader (e.g., a lightweight material/metalness flag or view-reflection tint band)?
