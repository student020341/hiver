// Lean multi-instance WebGPU staging renderer for hangar.
// Shares core/shader.js with polyp and game/ so every placed instance has fully independent
// motion uniforms (play/pause, crawl, attack, stagger, death flatten, phase, turretAngle).

import { MODEL_WGSL, LINE_WGSL, INSTANCE_FLOATS } from '../../core/shader.js';
import { MAX_PARTS, buildRenderGeometry, buildPartBufferData } from '../../core/model.js';
import { buildHexTerrainGeometry } from '../../core/renderer.js';

const UNIFORM_FLOATS = 28;
const UNIFORM_BYTES = 256; // WebGPU minUniformBufferOffsetAlignment-safe per-slot stride
const INST_FLOATS = INSTANCE_FLOATS;

function makeBuffer(device, data, usage) {
  const buf = device.createBuffer({
    size: Math.max(data.byteLength, 32),
    usage: usage | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(buf, 0, data);
  return buf;
}

// Generate clean XZ floor grid lines with subtle X/Z reference axes.
function buildGridLines(half = 6, step = 0.5) {
  const out = [];
  const push = (a, b, c) => {
    out.push(a[0], a[1], a[2], c[0], c[1], c[2], c[3]);
    out.push(b[0], b[1], b[2], c[0], c[1], c[2], c[3]);
  };
  for (let i = -half; i <= half + 1e-6; i += step) {
    if (Math.abs(i) < 1e-4) continue;
    const major = Math.abs(i - Math.round(i)) < 1e-4;
    const col = major ? [0.28, 0.34, 0.44, 0.52] : [0.16, 0.20, 0.26, 0.36];
    push([i, 0, -half], [i, 0, half], col);
    push([-half, 0, i], [half, 0, i], col);
  }
  push([0, 0, -half], [0, 0, half], [0.24, 0.85, 1.0, 0.65]);
  push([-half, 0, 0], [half, 0, 0], [0.95, 0.42, 0.42, 0.52]);
  return new Float32Array(out);
}

// Create the hangar WebGPU renderer managing cached model meshes and per-instance draws.
export async function createHangarRenderer(canvas, onGpuError = null) {
  if (!navigator.gpu) throw new Error('WebGPU is not supported in this browser.');
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('No WebGPU adapter available.');

  const device = await adapter.requestDevice();
  device.addEventListener('uncapturederror', (e) => {
    const msg = e.error ? e.error.message : String(e);
    console.error('[hangar WebGPU]', msg);
    if (onGpuError) onGpuError(msg);
  });
  const context = canvas.getContext('webgpu');
  const format = navigator.gpu.getPreferredCanvasFormat();

  const modelShader = device.createShaderModule({ code: MODEL_WGSL });
  const lineShader = device.createShaderModule({ code: LINE_WGSL });

  const modelBGL = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  });
  const modelPL = device.createPipelineLayout({ bindGroupLayouts: [modelBGL] });

  const modelVB = [{
    arrayStride: 36,
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x4' },
      { shaderLocation: 2, offset: 28, format: 'float32' },
      { shaderLocation: 3, offset: 32, format: 'float32' },
    ],
  }];

  const opaquePipe = device.createRenderPipeline({
    layout: modelPL,
    vertex: { module: modelShader, entryPoint: 'vs_main', buffers: modelVB },
    fragment: { module: modelShader, entryPoint: 'fs_main', targets: [{ format }] },
    primitive: { topology: 'triangle-list', cullMode: 'back' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
  });

  const transPipe = device.createRenderPipeline({
    layout: modelPL,
    vertex: { module: modelShader, entryPoint: 'vs_main', buffers: modelVB },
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

  const lineBGL = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } }],
  });
  const linePL = device.createPipelineLayout({ bindGroupLayouts: [lineBGL] });

  const linePipe = device.createRenderPipeline({
    layout: linePL,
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

  const overlayLinePipe = device.createRenderPipeline({
    layout: linePL,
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
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'always' },
  });

  // Shared line uniform + identity part/instance buffers for static hex terrain.
  const lineUniformBuf = device.createBuffer({ size: UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const lineBG = device.createBindGroup({ layout: lineBGL, entries: [{ binding: 0, resource: { buffer: lineUniformBuf } }] });

  const hexUniformBuf = device.createBuffer({ size: UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const hexPartBuf = makeBuffer(device, new Float32Array(MAX_PARTS * 8), GPUBufferUsage.STORAGE);
  const hexInstInit = new Float32Array(INST_FLOATS);
  hexInstInit[8] = 1; hexInstInit[9] = 1; hexInstInit[10] = 1; hexInstInit[11] = 1;
  const hexInstBuf = makeBuffer(device, hexInstInit, GPUBufferUsage.STORAGE);
  const hexBG = device.createBindGroup({
    layout: modelBGL,
    entries: [
      { binding: 0, resource: { buffer: hexUniformBuf } },
      { binding: 1, resource: { buffer: hexInstBuf } },
      { binding: 2, resource: { buffer: hexPartBuf } },
    ],
  });

  // Build reusable snug hex disk pad for scale checks & staging.
  const hexTileMap = new Map();
  const radius = 3;
  for (let q = -radius; q <= radius; q++) {
    for (let r = Math.max(-radius, -q - radius); r <= Math.min(radius, -q + radius); r++) {
      hexTileMap.set(`${q}:${r}`, { q, r, terrain: (q === 0 && r === 0) ? 'pad' : 'ground' });
    }
  }
  const hexData = buildHexTerrainGeometry(hexTileMap, 1.0);
  const hexBuf = makeBuffer(device, hexData, GPUBufferUsage.VERTEX);
  const hexCount = hexData.length / 9;

  const gridData = buildGridLines(6, 0.5);
  const gridBuf = makeBuffer(device, gridData, GPUBufferUsage.VERTEX);
  const gridCount = gridData.length / 7;

  // Dynamic model cache keyed by modelKey (library ID or imported ID).
  const meshCache = new Map();
  // Pool of per-instance GPU uniform/instance slots so every object has independent animation state.
  const drawSlots = [];

  function ensureSlot(idx) {
    while (drawSlots.length <= idx) {
      const uniformBuf = device.createBuffer({ size: UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const instBuf = device.createBuffer({ size: INST_FLOATS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      drawSlots.push({ uniformBuf, instBuf, cachedKey: null, bindGroup: null });
    }
    return drawSlots[idx];
  }

  function registerMesh(key, model) {
    const prev = meshCache.get(key);
    if (prev) {
      if (prev.opaqueBuf) prev.opaqueBuf.destroy();
      if (prev.transBuf) prev.transBuf.destroy();
      prev.partBuf.destroy();
    }
    const geo = buildRenderGeometry(model, { isolateMode: 'all' });
    const partData = buildPartBufferData(model);
    const opaqueBuf = geo.opaqueCount > 0 ? makeBuffer(device, geo.opaque, GPUBufferUsage.VERTEX) : null;
    const transBuf = geo.translucentCount > 0 ? makeBuffer(device, geo.translucent, GPUBufferUsage.VERTEX) : null;
    const partBuf = makeBuffer(device, partData, GPUBufferUsage.STORAGE);
    const entry = {
      opaqueBuf,
      opaqueCount: geo.opaqueCount,
      transBuf,
      transCount: geo.translucentCount,
      partBuf,
      partCount: Math.max(1, Math.min(MAX_PARTS, model.parts.length)),
      opaqueData: geo.opaque,
      transData: geo.translucent,
      baseModel: model,
    };
    meshCache.set(key, entry);
    // Invalidate slot bind groups referencing the replaced part buffer.
    for (const s of drawSlots) {
      if (s.cachedKey === key) s.cachedKey = null;
    }
  }

  // Track buffer keys actively rendered this frame so cache eviction never destroys in-flight GPU buffers.
  const activeScaledKeys = new Set();
  const scaledCache = new Map();
  function destroyMeshLater(entry) {
    device.queue.onSubmittedWorkDone().then(() => {
      if (entry.opaqueBuf) entry.opaqueBuf.destroy();
      if (entry.transBuf) entry.transBuf.destroy();
      if (entry.partBuf) entry.partBuf.destroy();
    }).catch(() => {});
  }

  function getScaledMesh(key, scale) {
    const s = Math.max(0.05, Math.round(scale * 100) / 100);
    if (Math.abs(s - 1.0) < 0.005) return meshCache.get(key) || null;
    const sKey = `${key}@${s.toFixed(2)}`;
    activeScaledKeys.add(sKey);
    if (scaledCache.has(sKey)) {
      const hit = scaledCache.get(sKey);
      // Touch for true LRU order.
      scaledCache.delete(sKey);
      scaledCache.set(sKey, hit);
      return hit;
    }
    const base = meshCache.get(key);
    if (!base) return null;

    const scaleVerts = (src) => {
      if (!src || src.length === 0) return null;
      const out = new Float32Array(src);
      for (let i = 0; i < out.length; i += 9) {
        out[i] *= s; out[i + 1] *= s; out[i + 2] *= s;
      }
      return out;
    };
    const oScaled = scaleVerts(base.opaqueData);
    const tScaled = scaleVerts(base.transData);
    // Also scale part pivots so swing/turret/sway stay aligned with the scaled mesh.
    const scaledParts = base.baseModel.parts.map((p) => ({
      ...p,
      pivot: [p.pivot[0] * s, p.pivot[1] * s, p.pivot[2] * s],
    }));
    const partData = buildPartBufferData({ ...base.baseModel, parts: scaledParts });
    const entry = {
      opaqueBuf: oScaled ? makeBuffer(device, oScaled, GPUBufferUsage.VERTEX) : null,
      opaqueCount: base.opaqueCount,
      transBuf: tScaled ? makeBuffer(device, tScaled, GPUBufferUsage.VERTEX) : null,
      transCount: base.transCount,
      partBuf: makeBuffer(device, partData, GPUBufferUsage.STORAGE),
      partCount: base.partCount,
    };
    // Evict only unused LRU entries and defer .destroy() until submitted GPU work completes.
    if (scaledCache.size > 48) {
      for (const [k, old] of scaledCache.entries()) {
        if (scaledCache.size <= 48) break;
        if (activeScaledKeys.has(k)) continue;
        scaledCache.delete(k);
        for (const sl of drawSlots) {
          if (sl.cachedKey === k) { sl.cachedKey = null; sl.bindGroup = null; }
        }
        destroyMeshLater(old);
      }
    }
    scaledCache.set(sKey, entry);
    return entry;
  }

  let width = 0, height = 0, depthTex = null;
  function ensureSize() {
    const w = Math.max(1, Math.floor(canvas.clientWidth * devicePixelRatio));
    const h = Math.max(1, Math.floor(canvas.clientHeight * devicePixelRatio));
    if (w !== width || h !== height || !depthTex) {
      width = w; height = h;
      canvas.width = w; canvas.height = h;
      context.configure({
        device,
        format,
        alphaMode: 'premultiplied',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      if (depthTex) depthTex.destroy();
      depthTex = device.createTexture({
        size: [w, h],
        format: 'depth24plus',
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
    }
    return { width, height };
  }

  let tmpUniform = new Float32Array(UNIFORM_FLOATS);
  let tmpInst = new Float32Array(INST_FLOATS);
  let lineBuf = null;
  let overlayBuf = null;

  function render({ viewProj, time, instances, floorMode = 'grid', lightMode = 2, lines = null, overlayLines = null }) {
    const size = ensureSize();
    activeScaledKeys.clear();
    for (let i = 0; i < instances.length; i++) {
      const it = instances[i];
      const s = Math.max(0.05, Math.round(it.scale * 100) / 100);
      if (Math.abs(s - 1.0) >= 0.005) activeScaledKeys.add(`${it.modelKey}@${s.toFixed(2)}`);
    }

    // Shared line & hex uniforms
    tmpUniform.fill(0);
    tmpUniform.set(viewProj, 0);
    tmpUniform[16] = time;
    tmpUniform[17] = lightMode;
    tmpUniform[18] = size.width;
    tmpUniform[19] = size.height;
    tmpUniform[26] = 1.0; // static terrain
    device.queue.writeBuffer(lineUniformBuf, 0, tmpUniform);
    device.queue.writeBuffer(hexUniformBuf, 0, tmpUniform);

    // Upload per-instance uniforms & bind groups BEFORE opening render pass.
    const drawList = [];
    for (let i = 0; i < instances.length; i++) {
      const it = instances[i];
      const mesh = getScaledMesh(it.modelKey, it.scale);
      if (!mesh) continue;
      const slot = ensureSlot(drawList.length);
      const uKey = `${it.modelKey}@${(Math.round(it.scale * 100) / 100).toFixed(2)}`;
      if (slot.cachedKey !== uKey || !slot.bindGroup) {
        slot.cachedKey = uKey;
        slot.bindGroup = device.createBindGroup({
          layout: modelBGL,
          entries: [
            { binding: 0, resource: { buffer: slot.uniformBuf } },
            { binding: 1, resource: { buffer: slot.instBuf } },
            { binding: 2, resource: { buffer: mesh.partBuf } },
          ],
        });
      }

      const m = it.motion;
      tmpUniform.set(viewProj, 0);
      tmpUniform[16] = time;
      tmpUniform[17] = lightMode;
      tmpUniform[18] = size.width;
      tmpUniform[19] = size.height;
      tmpUniform[20] = m.idleSway;
      tmpUniform[21] = m.lunge;
      tmpUniform[22] = m.stagger;
      tmpUniform[23] = m.flatten;
      tmpUniform[24] = m.turretAngle;
      tmpUniform[25] = mesh.partCount;
      tmpUniform[26] = m.animate ? 0.0 : 1.0;
      tmpUniform[27] = m.idleFreq;
      device.queue.writeBuffer(slot.uniformBuf, 0, tmpUniform);

      tmpInst[0] = it.x;
      tmpInst[1] = it.y;
      tmpInst[2] = it.z;
      tmpInst[3] = it.angle;
      tmpInst[4] = m.animate ? m.crawl : 0;
      tmpInst[5] = m.animate ? m.attack : 0;
      tmpInst[6] = m.animate ? m.staggerAmt : 0;
      tmpInst[7] = m.phase;
      const tint = it.tint;
      tmpInst[8] = tint ? tint[0] : 1;
      tmpInst[9] = tint ? tint[1] : 1;
      tmpInst[10] = tint ? tint[2] : 1;
      tmpInst[11] = tint ? (tint[3] ?? 1) : 1;
      device.queue.writeBuffer(slot.instBuf, 0, tmpInst);

      drawList.push({ slot, mesh });
    }

    if (lineBuf) { lineBuf.destroy(); lineBuf = null; }
    let lineCount = 0;
    if (lines && lines.length > 0) {
      lineBuf = makeBuffer(device, lines, GPUBufferUsage.VERTEX);
      lineCount = lines.length / 7;
    }

    if (overlayBuf) { overlayBuf.destroy(); overlayBuf = null; }
    let overlayCount = 0;
    if (overlayLines && overlayLines.length > 0) {
      overlayBuf = makeBuffer(device, overlayLines, GPUBufferUsage.VERTEX);
      overlayCount = overlayLines.length / 7;
    }

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: context.getCurrentTexture().createView(),
        clearValue: { r: 0.055, g: 0.068, b: 0.09, a: 1.0 },
        loadOp: 'clear',
        storeOp: 'store',
      }],
      depthStencilAttachment: {
        view: depthTex.createView(),
        depthClearValue: 1.0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });

    if (floorMode === 'hex') {
      pass.setPipeline(opaquePipe);
      pass.setBindGroup(0, hexBG);
      pass.setVertexBuffer(0, hexBuf);
      pass.draw(hexCount, 1);
    } else if (floorMode === 'grid') {
      pass.setPipeline(linePipe);
      pass.setBindGroup(0, lineBG);
      pass.setVertexBuffer(0, gridBuf);
      pass.draw(gridCount);
    }

    for (const d of drawList) {
      if (d.mesh.opaqueBuf && d.mesh.opaqueCount > 0) {
        pass.setPipeline(opaquePipe);
        pass.setBindGroup(0, d.slot.bindGroup);
        pass.setVertexBuffer(0, d.mesh.opaqueBuf);
        pass.draw(d.mesh.opaqueCount, 1);
      }
    }
    for (const d of drawList) {
      if (d.mesh.transBuf && d.mesh.transCount > 0) {
        pass.setPipeline(transPipe);
        pass.setBindGroup(0, d.slot.bindGroup);
        pass.setVertexBuffer(0, d.mesh.transBuf);
        pass.draw(d.mesh.transCount, 1);
      }
    }

    if (lineBuf && lineCount > 0) {
      pass.setPipeline(linePipe);
      pass.setBindGroup(0, lineBG);
      pass.setVertexBuffer(0, lineBuf);
      pass.draw(lineCount);
    }
    if (overlayBuf && overlayCount > 0) {
      pass.setPipeline(overlayLinePipe);
      pass.setBindGroup(0, lineBG);
      pass.setVertexBuffer(0, overlayBuf);
      pass.draw(overlayCount);
    }

    pass.end();
    device.queue.submit([encoder.finish()]);
  }

  return { registerMesh, ensureSize, render };
}
