// Pure DOM-free keyframe timeline for hangar Slice 2.
// Linearly interpolates numeric properties; steps non-numeric values (e.g. booleans) at the next keyframe.

const KEY_EPS = 0.02;

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

// Create a timeline with duration, playhead, loop flag, and per-track sorted keyframe arrays.
export function createTimeline(duration = 6) {
  return {
    duration: Math.max(1, duration),
    time: 0,
    playing: false,
    loop: true,
    tracks: new Map(), // trackKey (number|string) -> [{ t, values }]
  };
}

// Ensure a track exists and return its sorted keyframe array.
export function ensureTrack(tl, trackKey) {
  let keys = tl.tracks.get(trackKey);
  if (!keys) {
    keys = [];
    tl.tracks.set(trackKey, keys);
  }
  return keys;
}

// Insert or update a keyframe at time t (merges cleanly within KEY_EPS).
export function setKeyframe(tl, trackKey, t, values) {
  const ct = round3(Math.max(0, Math.min(tl.duration, t)));
  const keys = ensureTrack(tl, trackKey);
  const existing = keys.find((k) => Math.abs(k.t - ct) <= KEY_EPS);
  if (existing) {
    existing.values = { ...existing.values, ...values };
    return existing;
  }
  const kf = { t: ct, values: { ...values } };
  keys.push(kf);
  keys.sort((a, b) => a.t - b.t);
  return kf;
}

// Delete the keyframe nearest to time t within KEY_EPS. Returns true if removed.
export function removeKeyframe(tl, trackKey, t) {
  const keys = tl.tracks.get(trackKey);
  if (!keys) return false;
  const idx = keys.findIndex((k) => Math.abs(k.t - t) <= KEY_EPS);
  if (idx < 0) return false;
  keys.splice(idx, 1);
  return true;
}

// Remove an entire track (e.g. when deleting an instance from the scene).
export function deleteTrack(tl, trackKey) {
  tl.tracks.delete(trackKey);
}

// Return true if trackKey has a keyframe within KEY_EPS of time t.
export function hasKeyframeAt(tl, trackKey, t) {
  const keys = tl.tracks.get(trackKey);
  return Boolean(keys && keys.some((k) => Math.abs(k.t - t) <= KEY_EPS));
}

// Sample a track at time t: linear lerp for finite numbers, step-at-end for non-numbers.
export function sampleTrack(tl, trackKey, t) {
  const keys = tl.tracks.get(trackKey);
  if (!keys || keys.length === 0) return null;
  if (keys.length === 1 || t <= keys[0].t) return { ...keys[0].values };
  const last = keys[keys.length - 1];
  if (t >= last.t) return { ...last.values };

  let a = keys[0];
  let b = keys[1];
  for (let i = 0; i < keys.length - 1; i++) {
    if (t >= keys[i].t && t <= keys[i + 1].t) {
      a = keys[i];
      b = keys[i + 1];
      break;
    }
  }

  const span = Math.max(1e-6, b.t - a.t);
  const u = (t - a.t) / span;
  const out = {};
  const allProps = new Set([...Object.keys(a.values), ...Object.keys(b.values)]);
  for (const prop of allProps) {
    const va = a.values[prop];
    const vb = b.values[prop];
    if (typeof va === 'number' && typeof vb === 'number' && Number.isFinite(va) && Number.isFinite(vb)) {
      out[prop] = va + (vb - va) * u;
    } else {
      // Non-numeric properties (booleans/enums) hold value A until the end keyframe timestamp B.
      out[prop] = u >= 1 ? vb : va;
    }
  }
  return out;
}

// Snapshot an instance's animatable properties into a plain keyframe values object.
export function snapshotInstance(it) {
  return {
    x: it.x,
    y: it.y,
    z: it.z,
    angle: it.angle,
    scale: it.scale,
    animate: it.motion.animate,
    crawl: it.motion.crawl,
    attack: it.motion.attack,
    staggerAmt: it.motion.staggerAmt,
    flatten: it.motion.flatten,
    phase: it.motion.phase,
    turretAngle: it.motion.turretAngle,
    idleSway: it.motion.idleSway,
    idleFreq: it.motion.idleFreq,
  };
}

// Apply a sampled keyframe snapshot back onto an instance in-place.
export function applyInstanceSnapshot(it, snap) {
  if (!snap) return;
  if (Number.isFinite(snap.x)) it.x = snap.x;
  if (Number.isFinite(snap.y)) it.y = snap.y;
  if (Number.isFinite(snap.z)) it.z = snap.z;
  if (Number.isFinite(snap.angle)) it.angle = snap.angle;
  if (Number.isFinite(snap.scale)) it.scale = snap.scale;
  if (typeof snap.animate === 'boolean') it.motion.animate = snap.animate;
  if (Number.isFinite(snap.crawl)) it.motion.crawl = snap.crawl;
  if (Number.isFinite(snap.attack)) it.motion.attack = snap.attack;
  if (Number.isFinite(snap.staggerAmt)) it.motion.staggerAmt = snap.staggerAmt;
  if (Number.isFinite(snap.flatten)) it.motion.flatten = snap.flatten;
  if (Number.isFinite(snap.phase)) it.motion.phase = snap.phase;
  if (Number.isFinite(snap.turretAngle)) it.motion.turretAngle = snap.turretAngle;
  if (Number.isFinite(snap.idleSway)) it.motion.idleSway = snap.idleSway;
  if (Number.isFinite(snap.idleFreq)) it.motion.idleFreq = snap.idleFreq;
}

// Snapshot camera orbit/target state into a plain keyframe values object.
export function snapshotCamera(cam) {
  return {
    targetX: cam.target[0],
    targetY: cam.target[1],
    targetZ: cam.target[2],
    yaw: cam.yaw,
    pitch: cam.pitch,
    dist: cam.dist,
  };
}

// Apply a sampled camera snapshot back onto cam in-place.
export function applyCameraSnapshot(cam, snap) {
  if (!snap) return;
  if (Number.isFinite(snap.targetX)) cam.target[0] = snap.targetX;
  if (Number.isFinite(snap.targetY)) cam.target[1] = snap.targetY;
  if (Number.isFinite(snap.targetZ)) cam.target[2] = snap.targetZ;
  if (Number.isFinite(snap.yaw)) cam.yaw = snap.yaw;
  if (Number.isFinite(snap.pitch)) cam.pitch = snap.pitch;
  if (Number.isFinite(snap.dist)) cam.dist = snap.dist;
}
