// Lean WebGPU instanced world renderer for hex terrain, polyp asset meshes, and ground line overlays.
// Shares core/shader.js with polyp while skipping editor gizmos, wireframes, and reference overlays.

import { MODEL_WGSL, LINE_WGSL, INSTANCE_FLOATS } from './shader.js';
import { MAX_PARTS, buildRenderGeometry, buildPartBufferData } from './model.js';
import { HEX_RADIUS, hexToWorld } from './hex.js';

const UNIFORM_FLOATS = 28;
const FLOATS_PER_INSTANCE = INSTANCE_FLOATS;

const TERRAIN_COLORS = Object.freeze({
  ground: [0.24, 0.34, 0.21, 1.0],
  groundAlt: [0.28, 0.37, 0.22, 1.0],
  groundPatch: [0.33, 0.27, 0.19, 1.0],
  pad: [0.34, 0.37, 0.42, 1.0],
  water: [0.14, 0.31, 0.48, 1.0],
  lava: [0.76, 0.24, 0.08, 1.0],
  rock: [0.32, 0.32, 0.34, 1.0],
  metal: [0.36, 0.40, 0.46, 1.0],
});

// Pick a deterministic subtle terrain color variation per hex tile so grassy fields look patchy.
function terrainColor(tile) {
  if (tile.terrain !== 'ground') {
    return TERRAIN_COLORS[tile.terrain] || TERRAIN_COLORS.ground;
  }
  const hash = Math.abs((tile.q * 73856093) ^ (tile.r * 19349663)) % 11;
  if (hash <= 1) return TERRAIN_COLORS.groundPatch;
  if (hash % 2 === 0) return TERRAIN_COLORS.groundAlt;
  return TERRAIN_COLORS.ground;
}

// Return the 6 pointy-top corner points of a hex centered at (cx, cz) in clockwise order from +Y.
export function hexCornersXZ(cx, cz, radius = HEX_RADIUS * 0.96) {
  const pts = [];
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3 + Math.PI / 6;
    pts.push([cx + Math.cos(a) * radius, cz + Math.sin(a) * radius]);
  }
  return pts;
}

// Build flat-shaded hex slab vertex data matching MODEL_WGSL (9 floats/vertex).
export function buildHexTerrainGeometry(tileMap, hexFill = 0.965) {
  const verts = [];
  const pushVert = (x, y, z, col) => {
    verts.push(x, y, z, col[0], col[1], col[2], col[3], 0.0, 0.0);
  };
  const slabDepth = 0.26;

  for (const tile of tileMap.values()) {
    const [cx, cz] = hexToWorld(tile.q, tile.r, HEX_RADIUS);
    const col = terrainColor(tile);
    const sideCol = [col[0] * 0.62, col[1] * 0.62, col[2] * 0.62, 1.0];
    const corners = hexCornersXZ(cx, cz, HEX_RADIUS * hexFill);
    const topY = tile.terrain === 'pad' ? 0.03 : 0.0;

    for (let i = 0; i < 6; i++) {
      const a = corners[i];
      const b = corners[(i + 1) % 6];
      // CCW upward-facing top triangle: center -> b -> a.
      pushVert(cx, topY, cz, col);
      pushVert(b[0], topY, b[1], col);
      pushVert(a[0], topY, a[1], col);

      // Outward-facing side quad: (aTop, bTop, aBot) + (bTop, bBot, aBot).
      pushVert(a[0], topY, a[1], sideCol);
      pushVert(b[0], topY, b[1], sideCol);
      pushVert(a[0], -slabDepth, a[1], sideCol);

      pushVert(b[0], topY, b[1], sideCol);
      pushVert(b[0], -slabDepth, b[1], sideCol);
      pushVert(a[0], -slabDepth, a[1], sideCol);
    }
  }
  return new Float32Array(verts);
}

// Append a flat ring loop on the XZ plane into a 7-float-per-vertex line buffer array.
export function appendCircleLines(out, cx, y, cz, radius, color, segments = 32) {
  for (let i = 0; i < segments; i++) {
    const a0 = (i / segments) * Math.PI * 2;
    const a1 = ((i + 1) / segments) * Math.PI * 2;
    out.push(
      cx + Math.cos(a0) * radius, y, cz + Math.sin(a0) * radius, color[0], color[1], color[2], color[3],
      cx + Math.cos(a1) * radius, y, cz + Math.sin(a1) * radius, color[0], color[1], color[2], color[3],
    );
  }
}

// Append a ground-plane health ring: dim full track plus a green->amber->red arc matching hpRatio (0..1).
export function appendHealthRingLines(out, cx, y, cz, radius, hpRatio, segments = 24) {
  const ratio = Math.max(0, Math.min(1, hpRatio));
  const litSegs = Math.round(ratio * segments);
  // Shift color smoothly: green (>0.6), amber (0.3..0.6), red (<0.3).
  const activeCol = ratio > 0.6
    ? [0.29, 0.87, 0.5, 0.95]
    : ratio > 0.3
      ? [0.98, 0.76, 0.22, 0.95]
      : [0.98, 0.32, 0.28, 0.98];
  const dimCol = [0.18, 0.22, 0.26, 0.45];

  for (let i = 0; i < segments; i++) {
    const a0 = (i / segments) * Math.PI * 2 - Math.PI * 0.5;
    const a1 = ((i + 1) / segments) * Math.PI * 2 - Math.PI * 0.5;
    const c = i < litSegs ? activeCol : dimCol;
    out.push(
      cx + Math.cos(a0) * radius, y, cz + Math.sin(a0) * radius, c[0], c[1], c[2], c[3],
      cx + Math.cos(a1) * radius, y, cz + Math.sin(a1) * radius, c[0], c[1], c[2], c[3],
    );
  }
}

// Append hex outline edges for a list of axial cells into a line buffer array.
export function appendZoneOutlineLines(out, cells, y, color) {
  for (const [q, r] of cells) {
    const [cx, cz] = hexToWorld(q, r, HEX_RADIUS);
    const corners = hexCornersXZ(cx, cz, HEX_RADIUS * 0.92);
    for (let i = 0; i < 6; i++) {
      const a = corners[i];
      const b = corners[(i + 1) % 6];
      out.push(
        a[0], y, a[1], color[0], color[1], color[2], color[3],
        b[0], y, b[1], color[0], color[1], color[2], color[3],
      );
    }
  }
}

// Bake uniform scale, optional Z-roll (sideways flop), vertical squash, shared ground lift, and brightness.
export function buildScaledModelGeometry(model, { scale = 1.0, brightness = 1.0, rollZ = 0, flattenY = 0 } = {}) {
  const geom = buildRenderGeometry(model, { isolateMode: 'all' });
  const opaque = new Float32Array(geom.opaque);
  const translucent = new Float32Array(geom.translucent);
  const cr = Math.cos(rollZ);
  const sr = Math.sin(rollZ);
  const ySquash = 1.0 - Math.max(0, Math.min(0.92, flattenY));

  let minY = Infinity;
  for (const arr of [opaque, translucent]) {
    for (let i = 0; i < arr.length; i += 9) {
      let x = arr[i] * scale;
      let y = arr[i + 1] * scale * ySquash;
      const z = arr[i + 2] * scale;
      if (rollZ !== 0) {
        const rx = x * cr - y * sr;
        const ry = x * sr + y * cr;
        x = rx;
        y = ry;
      }
      arr[i] = x;
      arr[i + 1] = y;
      arr[i + 2] = z;
      if (y < minY) minY = y;
      arr[i + 3] = Math.min(1.0, arr[i + 3] * brightness);
      arr[i + 4] = Math.min(1.0, arr[i + 4] * brightness);
      arr[i + 5] = Math.min(1.0, arr[i + 5] * brightness);
    }
  }
  const groundLift = Number.isFinite(minY) && minY < 0 ? -minY : 0;
  for (const arr of [opaque, translucent]) {
    for (let i = 0; i < arr.length; i += 9) {
      arr[i + 1] += groundLift;
    }
  }
  return { opaque, translucent, groundLift };
}

// Create a WebGPU world renderer supporting hex terrain, auto-growing instanced assets, and line overlays.
export async function createWorldRenderer(canvas, onGpuError = null) {
  if (!navigator.gpu) {
    throw new Error('WebGPU is not supported in this browser.');
  }
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) {
    throw new Error('No WebGPU adapter found on this device.');
  }

  const device = await adapter.requestDevice();
  device.addEventListener('uncapturederror', (e) => {
    const msg = e.error ? e.error.message : String(e);
    console.error('[hiver WebGPU]', msg);
    if (onGpuError) onGpuError(msg);
  });

  const context = canvas.getContext('webgpu');
  const format = navigator.gpu.getPreferredCanvasFormat();

  const modelShader = device.createShaderModule({ code: MODEL_WGSL });
  const lineShader = device.createShaderModule({ code: LINE_WGSL });

  const modelBindGroupLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  });
  const modelPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [modelBindGroupLayout] });

  const modelVertexBuffers = [{
    arrayStride: 36,
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x4' },
      { shaderLocation: 2, offset: 28, format: 'float32' },
      { shaderLocation: 3, offset: 32, format: 'float32' },
    ],
  }];

  const opaquePipeline = device.createRenderPipeline({
    layout: modelPipelineLayout,
    vertex: { module: modelShader, entryPoint: 'vs_main', buffers: modelVertexBuffers },
    fragment: { module: modelShader, entryPoint: 'fs_main', targets: [{ format }] },
    primitive: { topology: 'triangle-list', cullMode: 'back' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
  });

  const translucentPipeline = device.createRenderPipeline({
    layout: modelPipelineLayout,
    vertex: { module: modelShader, entryPoint: 'vs_main', buffers: modelVertexBuffers },
    fragment: {
      module: modelShader,
      entryPoint: 'fs_main',
      targets: [{
        format,
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
      }],
    },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' },
  });

  const lineBindGroupLayout = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } }],
  });
  const linePipeline = device.createRenderPipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [lineBindGroupLayout] }),
    vertex: {
      module: lineShader,
      entryPoint: 'vs_main',
      buffers: [{
        arrayStride: 28,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 1, offset: 12, format: 'float32x4' },
        ],
      }],
    },
    fragment: {
      module: lineShader,
      entryPoint: 'fs_main',
      targets: [{
        format,
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
      }],
    },
    primitive: { topology: 'line-list' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less-equal' },
  });

  // Static identity instance + zeroed part buffer used for the terrain mesh draw call.
  const terrainUniformBuf = device.createBuffer({ size: UNIFORM_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const terrainInstBuf = device.createBuffer({ size: FLOATS_PER_INSTANCE * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const terrainPartBuf = device.createBuffer({ size: MAX_PARTS * 8 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(terrainInstBuf, 0, new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1]));
  device.queue.writeBuffer(terrainPartBuf, 0, new Float32Array(MAX_PARTS * 8));

  const terrainBindGroup = device.createBindGroup({
    layout: modelBindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: terrainUniformBuf } },
      { binding: 1, resource: { buffer: terrainInstBuf } },
      { binding: 2, resource: { buffer: terrainPartBuf } },
    ],
  });

  const lineUniformBuf = device.createBuffer({ size: UNIFORM_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const lineBindGroup = device.createBindGroup({
    layout: lineBindGroupLayout,
    entries: [{ binding: 0, resource: { buffer: lineUniformBuf } }],
  });

  let terrainVbo = null;
  let terrainVertCount = 0;
  let lineVbo = null;
  let lineByteCap = 0;
  let depthTexture = null;
  let canvasW = 0;
  let canvasH = 0;

  const meshBatches = new Map();
  const uniformScratch = new Float32Array(UNIFORM_FLOATS);

  // Resize swapchain and depth attachment to match device-pixel canvas dimensions.
  function ensureSize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(canvas.clientWidth * dpr));
    const h = Math.max(1, Math.floor(canvas.clientHeight * dpr));
    if (w === canvasW && h === canvasH) return { w, h, dpr };

    canvasW = w;
    canvasH = h;
    canvas.width = w;
    canvas.height = h;
    context.configure({ device, format, alphaMode: 'opaque' });
    if (depthTexture) depthTexture.destroy();
    depthTexture = device.createTexture({
      size: [w, h],
      format: 'depth24plus',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    return { w, h, dpr };
  }

  // Write the shared Uniforms struct fields into uniformScratch and upload to a GPU buffer.
  function writeUniforms(buf, viewProj, time, lightMode, motion, partCount, w, h) {
    uniformScratch.set(viewProj, 0);
    uniformScratch[16] = time;
    uniformScratch[17] = lightMode;
    uniformScratch[18] = w;
    uniformScratch[19] = h;
    uniformScratch[20] = motion.idleSway ?? 0;
    uniformScratch[21] = motion.lunge ?? 0;
    uniformScratch[22] = motion.stagger ?? 0;
    uniformScratch[23] = motion.flatten ?? 0;
    uniformScratch[24] = 0;
    uniformScratch[25] = partCount;
    uniformScratch[26] = 0;
    uniformScratch[27] = motion.idleFreq ?? 2.4;
    device.queue.writeBuffer(buf, 0, uniformScratch);
  }

  return {
    // Upload static hex terrain slab geometry for the active map.
    setTerrain(tileMap, hexFill = 0.965) {
      if (terrainVbo) terrainVbo.destroy();
      const floats = buildHexTerrainGeometry(tileMap, hexFill);
      terrainVertCount = floats.length / 9;
      terrainVbo = device.createBuffer({
        size: Math.max(36, floats.byteLength),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      if (floats.length > 0) device.queue.writeBuffer(terrainVbo, 0, floats);
    },

    // Register (or replace) a normalized polyp model under a numeric kind ID with baked scale and brightness.
    registerMesh(kind, model, opts = {}) {
      const prev = meshBatches.get(kind);
      if (prev) {
        prev.opaqueVbo.destroy();
        prev.transVbo.destroy();
        prev.uniformBuf.destroy();
        prev.partBuf.destroy();
        prev.instBuf.destroy();
      }
      const scale = opts.scale ?? 1.0;
      const brightness = opts.brightness ?? 1.0;
      const rollZ = opts.rollZ ?? 0;
      const flattenY = opts.flattenY ?? 0;
      const { opaque, translucent: trans, groundLift } = buildScaledModelGeometry(model, { scale, brightness, rollZ, flattenY });
      if (opaque.length === 0 && trans.length === 0) {
        throw new Error(`Model "${model.name || kind}" produced zero triangles.`);
      }

      const opaqueVbo = device.createBuffer({
        size: Math.max(36, opaque.byteLength),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      if (opaque.length > 0) device.queue.writeBuffer(opaqueVbo, 0, opaque);

      const transVbo = device.createBuffer({
        size: Math.max(36, trans.byteLength),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      if (trans.length > 0) device.queue.writeBuffer(transVbo, 0, trans);

      const uniformBuf = device.createBuffer({ size: UNIFORM_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const partData = buildPartBufferData(model);
      const partBuf = device.createBuffer({ size: partData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      // Scale and lift part pivots so rigid motions stay aligned with baked vertex positions.
      const scaledParts = new Float32Array(partData);
      for (let i = 0; i < MAX_PARTS; i++) {
        const base = i * 8;
        scaledParts[base] *= scale;
        scaledParts[base + 1] = scaledParts[base + 1] * scale + groundLift;
        scaledParts[base + 2] *= scale;
      }
      device.queue.writeBuffer(partBuf, 0, scaledParts);

      const instCap = 128;
      const instBuf = device.createBuffer({
        size: instCap * FLOATS_PER_INSTANCE * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });

      const bindGroup = device.createBindGroup({
        layout: modelBindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: { buffer: instBuf } },
          { binding: 2, resource: { buffer: partBuf } },
        ],
      });

      meshBatches.set(kind, {
        opaqueVbo,
        opaqueCount: opaque.length / 9,
        transVbo,
        transCount: trans.length / 9,
        uniformBuf,
        partBuf,
        instBuf,
        instCap,
        bindGroup,
        motion: opts.staticPose
          ? { idleSway: 0, idleFreq: 2.4, lunge: 0, stagger: 0, flatten: 0 }
          : (model.motion || { idleSway: 0.06, idleFreq: 2.4, lunge: 0.4, stagger: 0.5, flatten: 0.7 }),
        partCount: opts.staticPose ? 0 : model.parts.length,
        instScratch: new Float32Array(instCap * FLOATS_PER_INSTANCE),
      });
    },

    // Render terrain, every active entity batch, and world-space line overlays in one frame.
    render({ viewProj, time, batches, lineFloats, lightMode = 2 }) {
      const { w, h } = ensureSize();
      if (!depthTexture) return;

      writeUniforms(terrainUniformBuf, viewProj, time, lightMode, { idleSway: 0, lunge: 0, stagger: 0, flatten: 0 }, 0, w, h);
      writeUniforms(lineUniformBuf, viewProj, time, 0, { idleSway: 0, lunge: 0, stagger: 0, flatten: 0 }, 0, w, h);

      // Upload dynamic instance buffers and double capacity transparently when a batch outgrows it.
      const drawList = [];
      for (const req of batches) {
        const batch = meshBatches.get(req.kind);
        if (!batch || req.count <= 0) continue;
        if (req.count > batch.instCap) {
          let nextCap = batch.instCap;
          while (nextCap < req.count) nextCap *= 2;
          batch.instBuf.destroy();
          batch.instBuf = device.createBuffer({
            size: nextCap * FLOATS_PER_INSTANCE * 4,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          });
          batch.instCap = nextCap;
          batch.instScratch = new Float32Array(nextCap * FLOATS_PER_INSTANCE);
          batch.bindGroup = device.createBindGroup({
            layout: modelBindGroupLayout,
            entries: [
              { binding: 0, resource: { buffer: batch.uniformBuf } },
              { binding: 1, resource: { buffer: batch.instBuf } },
              { binding: 2, resource: { buffer: batch.partBuf } },
            ],
          });
        }
        writeUniforms(batch.uniformBuf, viewProj, time, lightMode, batch.motion, batch.partCount, w, h);
        const sliceLen = req.count * FLOATS_PER_INSTANCE;
        device.queue.writeBuffer(batch.instBuf, 0, req.data, 0, sliceLen);
        drawList.push({ batch, count: req.count });
      }

      let lineVertCount = 0;
      if (lineFloats && lineFloats.length >= 14) {
        lineVertCount = Math.floor(lineFloats.length / 7);
        const bytes = lineFloats.byteLength;
        if (bytes > lineByteCap) {
          if (lineVbo) lineVbo.destroy();
          lineByteCap = Math.max(4096, bytes * 2);
          lineVbo = device.createBuffer({
            size: lineByteCap,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
          });
        }
        device.queue.writeBuffer(lineVbo, 0, lineFloats);
      }

      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: context.getCurrentTexture().createView(),
          clearValue: { r: 0.055, g: 0.067, b: 0.086, a: 1.0 },
          loadOp: 'clear',
          storeOp: 'store',
        }],
        depthStencilAttachment: {
          view: depthTexture.createView(),
          depthClearValue: 1.0,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      });

      pass.setPipeline(opaquePipeline);
      if (terrainVbo && terrainVertCount > 0) {
        pass.setBindGroup(0, terrainBindGroup);
        pass.setVertexBuffer(0, terrainVbo);
        pass.draw(terrainVertCount, 1);
      }
      for (const { batch, count } of drawList) {
        if (batch.opaqueCount > 0) {
          pass.setBindGroup(0, batch.bindGroup);
          pass.setVertexBuffer(0, batch.opaqueVbo);
          pass.draw(batch.opaqueCount, count);
        }
      }

      pass.setPipeline(translucentPipeline);
      for (const { batch, count } of drawList) {
        if (batch.transCount > 0) {
          pass.setBindGroup(0, batch.bindGroup);
          pass.setVertexBuffer(0, batch.transVbo);
          pass.draw(batch.transCount, count);
        }
      }

      if (lineVbo && lineVertCount > 0) {
        pass.setPipeline(linePipeline);
        pass.setBindGroup(0, lineBindGroup);
        pass.setVertexBuffer(0, lineVbo);
        pass.draw(lineVertCount, 1);
      }

      pass.end();
      device.queue.submit([encoder.finish()]);
    },

    // Release GPU resources when unmounting the scene.
    destroy() {
      if (terrainVbo) terrainVbo.destroy();
      if (lineVbo) lineVbo.destroy();
      if (depthTexture) depthTexture.destroy();
      terrainUniformBuf.destroy();
      terrainInstBuf.destroy();
      terrainPartBuf.destroy();
      lineUniformBuf.destroy();
      for (const batch of meshBatches.values()) {
        batch.opaqueVbo.destroy();
        batch.transVbo.destroy();
        batch.uniformBuf.destroy();
        batch.partBuf.destroy();
        batch.instBuf.destroy();
      }
      meshBatches.clear();
      device.destroy();
    },
  };
}
