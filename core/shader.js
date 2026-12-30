// Shared WGSL shader for opaque/translucent instanced models with rigid part motion operators.
export const INSTANCE_FLOATS = 12;

export const MODEL_WGSL = /* wgsl */`
  struct Uniforms {
    viewProj: mat4x4<f32>,
    time: f32,
    lightMode: f32,   // 0: unlit, 1: game-lit, 2: soft bounce
    viewportW: f32,
    viewportH: f32,
    // x: idleSway, y: lunge, z: stagger, w: flatten
    motionA: vec4<f32>,
    // x: turretAngle (rad), y: partCount, z: restPose (0|1), w: idleFreq
    motionB: vec4<f32>,
  };

  struct Instance {
    pos: vec3<f32>,
    angle: f32,
    // x: speed (0..1), y: attackTimer, z: staggerTimer, w: phaseOffset
    anim: vec4<f32>,
    // RGBA color modulation multiplier (default 1,1,1,1) for faction tints, drops, and status fades
    tint: vec4<f32>,
  };

  // Generic per-part motion operator descriptor (32 bytes/part).
  // data.x: type (0 none, 1 sway, 2 pulse, 3 swing, 4 turret, 5 recoil)
  // data.y: amp, data.z: freq, data.w: phase
  struct Part {
    pivot: vec3<f32>,
    parentSlot: f32,
    data: vec4<f32>,
  };

  @group(0) @binding(0) var<uniform> uni: Uniforms;
  @group(0) @binding(1) var<storage, read> instances: array<Instance>;
  @group(0) @binding(2) var<storage, read> parts: array<Part>;

  struct VIn {
    @location(0) pos: vec3<f32>,
    @location(1) color: vec4<f32>,
    @location(2) emissive: f32,
    @location(3) partSlot: f32,
  };

  struct VOut {
    @builtin(position) clipPos: vec4<f32>,
    @location(0) color: vec4<f32>,
    @location(1) worldPos: vec3<f32>,
    @location(2) flash: f32,
    @location(3) emissive: f32,
  };

  // Apply one generic motion operator to point p around the part's pivot.
  fn applyPartMotion(pIn: vec3<f32>, part: Part, t: f32, speed: f32, attack: f32, turretAngle: f32) -> vec3<f32> {
    let op = i32(round(part.data.x));
    let amp = part.data.y;
    let freq = part.data.z;
    let phase = part.data.w;
    var p = pIn - part.pivot;

    if (op == 1) {
      // Sway: gentle side-to-side bend weighted by height above the pivot (canopy, spires, antennae).
      let w = max(p.y, 0.0) + 0.25;
      p.x += sin(t * freq + phase + p.y * 1.4) * amp * w;
      p.z += cos(t * freq * 0.7 + phase) * amp * w * 0.35;
    } else if (op == 2) {
      // Pulse: peristaltic squash/stretch along Z while moving.
      let wave = sin(t * freq + phase - p.z * 4.2) * speed;
      p.x *= 1.0 + wave * amp;
      p.y *= 1.0 + wave * (amp * 0.78);
      p.z += cos(t * freq + phase) * (amp * 0.33) * speed;
    } else if (op == 3) {
      // Swing: sinusoidal X-axis rotation around pivot (legs, arms, jaws, flaps).
      let a = sin(t * freq + phase) * amp * max(speed, 0.0);
      let ca = cos(a);
      let sa = sin(a);
      let ny = p.y * ca - p.z * sa;
      let nz = p.y * sa + p.z * ca;
      p.y = ny;
      p.z = nz;
    } else if (op == 4) {
      // Turret: rigid Y-axis yaw around pivot (turrets, radar dishes, rotating heads).
      let a = turretAngle + phase;
      let ca = cos(a);
      let sa = sin(a);
      let nx = p.x * ca + p.z * sa;
      let nz = -p.x * sa + p.z * ca;
      p.x = nx;
      p.z = nz;
    } else if (op == 5) {
      // Recoil: kickback along local -Z during attack timer (barrels, spitters, rams).
      let kick = sin(attack * 3.14159265) * amp;
      p.z -= kick;
    }

    return p + part.pivot;
  }

  // Evaluate rigid part hierarchy (up to 4 hops: e.g. barrel -> turret -> hull),
  // then stack optional whole-body deformation layers for seamless state blending.
  @vertex
  fn vs_main(in: VIn, @builtin(instance_index) id: u32) -> VOut {
    let inst = instances[id];
    var p = in.pos;
    let t = uni.time + inst.anim.w;

    let idleSway = uni.motionA.x;
    let lungeAmp = uni.motionA.y;
    let staggerAmp = uni.motionA.z;
    let flattenAmt = uni.motionA.w;
    let turretAngle = uni.motionB.x;
    let partCount = i32(round(uni.motionB.y));
    let restPose = uni.motionB.z > 0.5;
    let idleFreq = select(2.4, uni.motionB.w, uni.motionB.w > 0.0);

    let activeStagger = select(0.0, inst.anim.z, inst.anim.z <= 1.0 && !restPose);

    if (!restPose && partCount > 0) {
      // Walk up from this vertex's part to its parent chain so children ride along cleanly.
      var curSlot = clamp(i32(round(in.partSlot)), 0, partCount - 1);
      for (var hop = 0u; hop < 4u; hop++) {
        if (curSlot < 0 || curSlot >= partCount) {
          break;
        }
        let part = parts[curSlot];
        p = applyPartMotion(p, part, t, inst.anim.x, inst.anim.y, turretAngle);
        curSlot = i32(round(part.parentSlot));
      }

      // 1. Slow idle side-to-side wiggle (set 0 for rigid machines/rocks)
      let idleWeight = 1.0 - clamp(inst.anim.x * 4.0, 0.0, 1.0);
      p.x += sin(t * idleFreq + p.z * 3.2) * idleSway * idleWeight;

      // 2. Forward rock and stretch for attack
      let lunge = sin(inst.anim.y * 3.14159265);
      p.z = p.z * (1.0 + lunge * lungeAmp) + lunge * (lungeAmp * 0.66);
      p.x *= 1.0 - lunge * (lungeAmp * 0.4);
      p.y += p.z * lunge * (lungeAmp * 0.33);

      // 3. Vertical stretch and wobble for heavy hit stagger
      let wobble = sin(activeStagger * 22.0) * activeStagger;
      p.y *= 1.0 + activeStagger * staggerAmp;
      p.z -= p.y * wobble * (staggerAmp * 0.9);

      // 4. Flatten toward ground plane for defeat preview
      p.y *= 1.0 - clamp(flattenAmt, 0.0, 0.92);
      p.x *= 1.0 + flattenAmt * 0.22;
    }

    // 5. Rotate toward facing direction and translate
    let c = cos(inst.angle);
    let s = sin(inst.angle);
    let worldPos = vec3<f32>(
      p.x * c + p.z * s + inst.pos.x,
      p.y + inst.pos.y,
      -p.x * s + p.z * c + inst.pos.z
    );

    var out: VOut;
    out.clipPos = uni.viewProj * vec4<f32>(worldPos, 1.0);
    out.color = in.color * inst.tint;
    out.worldPos = worldPos;
    out.flash = activeStagger;
    out.emissive = in.emissive;
    return out;
  }

  @fragment
  fn fs_main(in: VOut) -> @location(0) vec4<f32> {
    // Compute screen-space derivatives in uniform control flow before branching on in.emissive.
    let dx = dpdx(in.worldPos);
    let dy = dpdy(in.worldPos);
    var baseCol = in.color.rgb;

    if (uni.lightMode > 0.5 && in.emissive < 0.5) {
      // WebGPU screen-space Y points down, so cross(dy, dx) yields outward upward normals.
      let n = normalize(cross(dy, dx));
      let lightDir = normalize(vec3<f32>(0.45, 0.85, 0.35));

      if (uni.lightMode < 1.5) {
        // Mode 1: Game-Lit (matches root prototype)
        let diff = max(dot(n, lightDir), 0.5);
        baseCol = in.color.rgb * diff;
      } else {
        // Mode 2: Soft Bounce (crisp top facets with upward bounce fill for undersides)
        let key = max(dot(n, lightDir), 0.0);
        let bounce = max(-n.y, 0.0) * 0.38;
        let diff = min(1.12, 0.26 + key * 0.74 + bounce);
        baseCol = in.color.rgb * diff;
      }
    }

    let finalCol = mix(baseCol, vec3<f32>(1.0, 0.95, 0.9), in.flash * 0.55);
    return vec4<f32>(finalCol, in.color.a);
  }
`;

// Flat colored line shader for grid, mirror axis, and wireframe overlays.
export const LINE_WGSL = /* wgsl */`
  struct Uniforms {
    viewProj: mat4x4<f32>,
    time: f32,
    lightMode: f32,
    viewportW: f32,
    viewportH: f32,
    motionA: vec4<f32>,
    motionB: vec4<f32>,
  };

  @group(0) @binding(0) var<uniform> uni: Uniforms;

  struct VIn {
    @location(0) pos: vec3<f32>,
    @location(1) color: vec4<f32>,
  };

  struct VOut {
    @builtin(position) clipPos: vec4<f32>,
    @location(0) color: vec4<f32>,
  };

  @vertex
  fn vs_main(in: VIn) -> VOut {
    var out: VOut;
    out.clipPos = uni.viewProj * vec4<f32>(in.pos, 1.0);
    // Tiny depth bias keeps wireframe lines clean over coplanar triangles.
    out.clipPos.z -= 0.00025 * out.clipPos.w;
    out.color = in.color;
    return out;
  }

  @fragment
  fn fs_main(in: VOut) -> @location(0) vec4<f32> {
    return in.color;
  }
`;

// Screen-space quad marker shader so vertex dots stay crisp and constant size at any zoom.
export const MARKER_WGSL = /* wgsl */`
  struct Uniforms {
    viewProj: mat4x4<f32>,
    time: f32,
    lightMode: f32,
    viewportW: f32,
    viewportH: f32,
    motionA: vec4<f32>,
    motionB: vec4<f32>,
  };

  struct Marker {
    pos: vec3<f32>,
    sizePx: f32,
    color: vec4<f32>,
  };

  @group(0) @binding(0) var<uniform> uni: Uniforms;
  @group(0) @binding(1) var<storage, read> markers: array<Marker>;

  struct VOut {
    @builtin(position) clipPos: vec4<f32>,
    @location(0) color: vec4<f32>,
    @location(1) uv: vec2<f32>,
  };

  @vertex
  fn vs_main(@builtin(vertex_index) vid: u32, @builtin(instance_index) id: u32) -> VOut {
    var corners = array<vec2<f32>, 6>(
      vec2<f32>(-1.0, -1.0), vec2<f32>( 1.0, -1.0), vec2<f32>( 1.0,  1.0),
      vec2<f32>(-1.0, -1.0), vec2<f32>( 1.0,  1.0), vec2<f32>(-1.0,  1.0)
    );
    let m = markers[id];
    let corner = corners[vid];
    var clip = uni.viewProj * vec4<f32>(m.pos, 1.0);
    let offsetNdc = corner * vec2<f32>(
      (m.sizePx * 2.0) / max(uni.viewportW, 1.0),
      (m.sizePx * 2.0) / max(uni.viewportH, 1.0)
    );
    clip.x += offsetNdc.x * clip.w;
    clip.y += offsetNdc.y * clip.w;
    clip.z -= 0.0005 * clip.w;

    var out: VOut;
    out.clipPos = clip;
    out.color = m.color;
    out.uv = corner;
    return out;
  }

  @fragment
  fn fs_main(in: VOut) -> @location(0) vec4<f32> {
    if (dot(in.uv, in.uv) > 1.0) {
      discard;
    }
    return in.color;
  }
`;
