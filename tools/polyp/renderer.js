import { MODEL_WGSL, LINE_WGSL, MARKER_WGSL, INSTANCE_FLOATS } from '../../core/shader.js';
import { MAX_PARTS, buildRenderGeometry, buildPartBufferData, buildReferenceGeometry } from '../../core/model.js';

const MAX_INSTANCES = 4000;
const FLOATS_PER_INSTANCE = INSTANCE_FLOATS;
const UNIFORM_FLOATS = 28; // mat4(16) + vec4(4) + motionA(4) + motionB(4)

// Manage WebGPU device, pipelines, GPU buffers, and multi-pass frame drawing.
export async function createRenderer(canvas, onGpuError = null) {
  if (!navigator.gpu) {
    throw new Error('WebGPU is not supported in this browser.');
  }
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) {
    throw new Error('No WebGPU adapter found on this device. On Linux Chromium/Brave, enable Vulkan + Unsafe WebGPU flags.');
  }

  const device = await adapter.requestDevice();
  device.addEventListener('uncapturederror', (e) => {
    const msg = e.error ? e.error.message : String(e);
    console.error('[polyp WebGPU]', msg);
    if (onGpuError) onGpuError(msg);
  });
  const context = canvas.getContext('webgpu');
  const format = navigator.gpu.getPreferredCanvasFormat();

  const modelShader = device.createShaderModule({ code: MODEL_WGSL });
  const lineShader = device.createShaderModule({ code: LINE_WGSL });
  const markerShader = device.createShaderModule({ code: MARKER_WGSL });

  // Explicit layout shared by both opaque and translucent passes so one bind group is valid for both.
  const modelBindGroupLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  });
  const modelPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [modelBindGroupLayout],
  });

  // Shared vertex layout for opaque and translucent model passes: pos(3), color(4), emissive(1), partSlot(1).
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

  // Translucent pass disables depth writes and culling so thin glowing blobs/fire read cleanly.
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

  // Explicit layout shared by depth-tested lines and always-on-top gizmo/pivot overlays.
  const lineBindGroupLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
    ],
  });
  const linePipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [lineBindGroupLayout],
  });

  const linePipeline = device.createRenderPipeline({
    layout: linePipelineLayout,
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

  // Always-on-top line pipeline so gizmo arrows, rotation rings, and pivot crosshairs stay grabbable inside meshes.
  const overlayLinePipeline = device.createRenderPipeline({
    layout: linePipelineLayout,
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

  // Vertex markers ignore depth test so occluded vertices remain visible and clickable while modeling.
  const markerPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: markerShader, entryPoint: 'vs_main' },
    fragment: {
      module: markerShader,
      entryPoint: 'fs_main',
      targets: [{
        format,
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
      }],
    },
    primitive: { topology: 'triangle-list' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'always' },
  });

  const uniformBuffer = device.createBuffer({
    size: UNIFORM_FLOATS * 4,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const uniformData = new Float32Array(UNIFORM_FLOATS);

  const instanceData = new Float32Array(MAX_INSTANCES * FLOATS_PER_INSTANCE);
  for (let i = 0; i < MAX_INSTANCES; i++) {
    const base = i * FLOATS_PER_INSTANCE;
    instanceData[base + 8] = 1;
    instanceData[base + 9] = 1;
    instanceData[base + 10] = 1;
    instanceData[base + 11] = 1;
  }
  const instanceBuffer = device.createBuffer({
    size: instanceData.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });

  const partBuffer = device.createBuffer({
    size: MAX_PARTS * 8 * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });

  const modelBindGroup = device.createBindGroup({
    layout: modelBindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer } },
      { binding: 1, resource: { buffer: instanceBuffer } },
      { binding: 2, resource: { buffer: partBuffer } },
    ],
  });
  const lineBindGroup = device.createBindGroup({
    layout: lineBindGroupLayout,
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  });

  let gridData = buildGridLines(4, 0.5);
  let gridBuffer = createVertexBuffer(device, gridData);
  let gridCount = gridData.length / 7;

  let pivotBuffer = null;
  let pivotCount = 0;
  let gizmoBuffer = null;
  let gizmoCount = 0;
  let previewBuffer = null;
  let previewCount = 0;
  let refBuffer = null;
  let refCount = 0;

  let partCount = 1;
  let opaqueBuffer = null;
  let opaqueCount = 0;
  let translucentBuffer = null;
  let translucentCount = 0;
  let wireBuffer = null;
  let wireCount = 0;
  let markerBuffer = null;
  let markerBindGroup = null;
  let markerCount = 0;
  let depthTexture = null;
  let width = 1;
  let height = 1;

  // Rebuild floor grid geometry when extent or step changes.
  function setGrid(halfExtent = 4, step = 0.5) {
    if (gridBuffer) gridBuffer.destroy();
    gridData = buildGridLines(halfExtent, step);
    gridBuffer = createVertexBuffer(device, gridData);
    gridCount = gridData.length / 7;
  }

  // Update the crosshair indicator marking the active part's pivot point.
  function uploadPivotMarker(pivot, size = 0.16) {
    if (!pivot) {
      pivotCount = 0;
      return;
    }
    const [x, y, z] = pivot;
    const data = new Float32Array([
      x - size, y, z, 1.0, 0.35, 0.35, 1.0,   x + size, y, z, 1.0, 0.35, 0.35, 1.0,
      x, y - size, z, 0.35, 1.0, 0.45, 1.0,   x, y + size, z, 0.35, 1.0, 0.45, 1.0,
      x, y, z - size, 0.35, 0.75, 1.0, 1.0,   x, y, z + size, 0.35, 0.75, 1.0, 1.0,
    ]);
    if (!pivotBuffer) {
      pivotBuffer = createVertexBuffer(device, data);
    } else {
      device.queue.writeBuffer(pivotBuffer, 0, data);
    }
    pivotCount = 6;
  }

  // Upload faint side-by-side or overlay reference model buffer (null clears it).
  function uploadReference(refModel, offsetX = 0) {
    if (refBuffer) {
      refBuffer.destroy();
      refBuffer = null;
    }
    const geo = buildReferenceGeometry(refModel, offsetX);
    refCount = geo.count;
    if (refCount > 0) {
      refBuffer = createVertexBuffer(device, geo.data);
    }
  }

  // Upload line-list geometry for hover outlines, poke split previews, and vertex-snap tethers.
  function uploadPreview(lineData) {
    if (!lineData || lineData.length === 0) {
      previewCount = 0;
      return;
    }
    previewCount = lineData.length / 7;
    if (!previewBuffer || previewBuffer.size < lineData.byteLength) {
      if (previewBuffer) previewBuffer.destroy();
      previewBuffer = createVertexBuffer(device, lineData);
    } else {
      device.queue.writeBuffer(previewBuffer, 0, lineData);
    }
  }

  // Upload line-list geometry for the active 3D Move/Rotate gizmo overlay.
  function uploadGizmo(lineData) {
    if (!lineData || lineData.length === 0) {
      gizmoCount = 0;
      return;
    }
    gizmoCount = lineData.length / 7;
    if (!gizmoBuffer || gizmoBuffer.size < lineData.byteLength) {
      if (gizmoBuffer) gizmoBuffer.destroy();
      gizmoBuffer = createVertexBuffer(device, lineData);
    } else {
      device.queue.writeBuffer(gizmoBuffer, 0, lineData);
    }
  }

  // Rebuild GPU vertex, part, and wireframe buffers after any model edit.
  function uploadModel(model, options = {}) {
    const geo = buildRenderGeometry(model, options);
    const partData = buildPartBufferData(model);
    partCount = Math.max(1, Math.min(MAX_PARTS, model.parts.length));
    device.queue.writeBuffer(partBuffer, 0, partData);

    if (opaqueBuffer) opaqueBuffer.destroy();
    opaqueCount = geo.opaqueCount;
    opaqueBuffer = opaqueCount > 0 ? createVertexBuffer(device, geo.opaque) : null;

    if (translucentBuffer) translucentBuffer.destroy();
    translucentCount = geo.translucentCount;
    translucentBuffer = translucentCount > 0 ? createVertexBuffer(device, geo.translucent) : null;

    // Wireframe buffer is pre-colored per active/inactive part by buildRenderGeometry.
    if (wireBuffer) wireBuffer.destroy();
    wireCount = geo.wireCount;
    wireBuffer = wireCount > 0 ? createVertexBuffer(device, geo.wire) : null;
  }

  // Rebuild screen-space marker buffer highlighting selected group, mirror, hovered, and stitch vertices.
  // When visibleVerts is provided (e.g., isolated/ghosted part), non-member dots are hidden.
  function uploadMarkers(model, selectedVerts, mirrorVertex, hoveredVertex, stitchVerts = [], visibleVerts = null) {
    const indices = [];
    for (let i = 0; i < model.vertices.length; i++) {
      if (!visibleVerts || visibleVerts.has(i)) indices.push(i);
    }
    markerCount = indices.length;
    if (markerCount === 0) return;

    const selectedSet = selectedVerts instanceof Set
      ? selectedVerts
      : new Set(selectedVerts >= 0 ? [selectedVerts] : []);
    const stitchSet = new Set(stitchVerts);
    const data = new Float32Array(markerCount * 8);
    for (let k = 0; k < markerCount; k++) {
      const i = indices[k];
      const v = model.vertices[i];
      const o = k * 8;
      let size = 4.0;
      let r = 0.85, g = 0.92, b = 1.0, a = 0.82;

      if (stitchSet.has(i)) {
        size = 8.0;
        r = 1.0; g = 0.35; b = 0.85; a = 1.0;
      } else if (selectedSet.has(i)) {
        size = 7.0;
        r = 1.0; g = 0.82; b = 0.18; a = 1.0;
      } else if (i === mirrorVertex) {
        size = 6.0;
        r = 0.25; g = 0.85; b = 1.0; a = 0.95;
      } else if (i === hoveredVertex) {
        size = 5.5;
        r = 0.4; g = 1.0; b = 0.65; a = 0.95;
      }

      data[o + 0] = v[0];
      data[o + 1] = v[1];
      data[o + 2] = v[2];
      data[o + 3] = size;
      data[o + 4] = r;
      data[o + 5] = g;
      data[o + 6] = b;
      data[o + 7] = a;
    }

    // Recreate buffer only when vertex count grows past current capacity.
    if (!markerBuffer || markerBuffer.size < data.byteLength) {
      if (markerBuffer) markerBuffer.destroy();
      markerBuffer = device.createBuffer({
        size: Math.max(data.byteLength, 256),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      markerBindGroup = device.createBindGroup({
        layout: markerPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uniformBuffer } },
          { binding: 1, resource: { buffer: markerBuffer } },
        ],
      });
    }
    device.queue.writeBuffer(markerBuffer, 0, data);
  }

  // Resize canvas swapchain and depth attachment when viewport dimensions change.
  function ensureSize() {
    const w = Math.max(1, Math.floor(canvas.clientWidth * devicePixelRatio));
    const h = Math.max(1, Math.floor(canvas.clientHeight * devicePixelRatio));
    if (w !== width || h !== height || !depthTexture) {
      width = w;
      height = h;
      canvas.width = w;
      canvas.height = h;
      context.configure({
        device,
        format,
        alphaMode: 'premultiplied',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      if (depthTexture) depthTexture.destroy();
      depthTexture = device.createTexture({
        size: [w, h],
        format: 'depth24plus',
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
    }
    return { width, height };
  }

  // Render one complete frame: grid, opaque model, translucent model, wireframe, pivot, and dots.
  function render({
    viewProj,
    time,
    lightMode,
    motion,
    turretAngle = 0,
    restPose = false,
    activeCount,
    showGrid,
    showWire,
    showVertices,
    showPivot = false,
    showGizmo = false,
  }) {
    const size = ensureSize();

    uniformData.set(viewProj, 0);
    uniformData[16] = time;
    uniformData[17] = lightMode;
    uniformData[18] = size.width;
    uniformData[19] = size.height;
    uniformData[20] = motion.idleSway;
    uniformData[21] = motion.lunge;
    uniformData[22] = motion.stagger;
    uniformData[23] = motion.flatten;
    uniformData[24] = turretAngle;
    uniformData[25] = partCount;
    uniformData[26] = restPose ? 1.0 : 0.0;
    uniformData[27] = motion.idleFreq ?? 2.4;

    device.queue.writeBuffer(uniformBuffer, 0, uniformData);
    device.queue.writeBuffer(instanceBuffer, 0, instanceData, 0, activeCount * FLOATS_PER_INSTANCE);

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: context.getCurrentTexture().createView(),
        clearValue: { r: 0.055, g: 0.065, b: 0.085, a: 1.0 },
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

    if (showGrid && gridBuffer) {
      pass.setPipeline(linePipeline);
      pass.setBindGroup(0, lineBindGroup);
      pass.setVertexBuffer(0, gridBuffer);
      pass.draw(gridCount);
    }

    if (opaqueBuffer && opaqueCount > 0) {
      pass.setPipeline(opaquePipeline);
      pass.setBindGroup(0, modelBindGroup);
      pass.setVertexBuffer(0, opaqueBuffer);
      pass.draw(opaqueCount, activeCount);
    }

    if (translucentBuffer && translucentCount > 0) {
      pass.setPipeline(translucentPipeline);
      pass.setBindGroup(0, modelBindGroup);
      pass.setVertexBuffer(0, translucentBuffer);
      pass.draw(translucentCount, activeCount);
    }

    // Draw reference ghost/scale model in single-model edit rest pose so it never inherits active part motion.
    if (activeCount === 1 && restPose && refBuffer && refCount > 0) {
      pass.setPipeline(translucentPipeline);
      pass.setBindGroup(0, modelBindGroup);
      pass.setVertexBuffer(0, refBuffer);
      pass.draw(refCount, 1);
    }

    // Wireframe, pivot crosshair, and vertex markers only overlay single-model view.
    if (activeCount === 1) {
      if (showWire && wireBuffer && wireCount > 0) {
        pass.setPipeline(linePipeline);
        pass.setBindGroup(0, lineBindGroup);
        pass.setVertexBuffer(0, wireBuffer);
        pass.draw(wireCount);
      }
      if (showPivot && pivotBuffer && pivotCount > 0) {
        pass.setPipeline(overlayLinePipeline);
        pass.setBindGroup(0, lineBindGroup);
        pass.setVertexBuffer(0, pivotBuffer);
        pass.draw(pivotCount);
      }
      if (previewBuffer && previewCount > 0) {
        pass.setPipeline(overlayLinePipeline);
        pass.setBindGroup(0, lineBindGroup);
        pass.setVertexBuffer(0, previewBuffer);
        pass.draw(previewCount);
      }
      if (showGizmo && gizmoBuffer && gizmoCount > 0) {
        pass.setPipeline(overlayLinePipeline);
        pass.setBindGroup(0, lineBindGroup);
        pass.setVertexBuffer(0, gizmoBuffer);
        pass.draw(gizmoCount);
      }
      if (showVertices && markerBindGroup && markerCount > 0) {
        pass.setPipeline(markerPipeline);
        pass.setBindGroup(0, markerBindGroup);
        pass.draw(6, markerCount);
      }
    }

    pass.end();
    device.queue.submit([encoder.finish()]);
  }

  return {
    MAX_INSTANCES,
    instanceData,
    setGrid,
    uploadPivotMarker,
    uploadGizmo,
    uploadPreview,
    uploadReference,
    uploadModel,
    uploadMarkers,
    ensureSize,
    render,
  };
}

// Allocate a GPU vertex buffer and upload a Float32Array immediately.
function createVertexBuffer(device, data) {
  const buf = device.createBuffer({
    size: Math.max(data.byteLength, 32),
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(buf, 0, data);
  return buf;
}

// Generate XZ floor grid lines with highlighted X and Z mirror axes.
function buildGridLines(halfExtent = 4, step = 0.5) {
  const lines = [];
  const pushLine = (a, b, col) => {
    lines.push(a[0], a[1], a[2], col[0], col[1], col[2], col[3]);
    lines.push(b[0], b[1], b[2], col[0], col[1], col[2], col[3]);
  };

  for (let i = -halfExtent; i <= halfExtent + 1e-6; i += step) {
    const isMajor = Math.abs(i - Math.round(i)) < 1e-4;
    const isCenter = Math.abs(i) < 1e-4;
    if (isCenter) continue;

    const col = isMajor ? [0.28, 0.34, 0.44, 0.55] : [0.18, 0.22, 0.28, 0.38];
    pushLine([i, 0, -halfExtent], [i, 0, halfExtent], col);
    pushLine([-halfExtent, 0, i], [halfExtent, 0, i], col);
  }

  // Z-axis (X=0) acts as the symmetry plane indicator; X-axis shows left/right span.
  pushLine([0, 0, -halfExtent], [0, 0, halfExtent], [0.25, 0.85, 1.0, 0.72]);
  pushLine([-halfExtent, 0, 0], [halfExtent, 0, 0], [0.95, 0.42, 0.42, 0.58]);
  return new Float32Array(lines);
}
