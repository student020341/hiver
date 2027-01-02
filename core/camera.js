// Reusable, DOM-free RTS orbit/pan camera built on core/math.js spherical basis helpers.

import { getCameraBasis, makeViewProj, invertMat4, unprojectRay } from './math.js';
import { HEX_RADIUS, hexToWorld } from './hex.js';

// Compute an axis-aligned XZ camera pan bounding box covering every tile in tileMap plus pad.
export function computeTileMapBounds(tileMap, pad = 2.5) {
  if (!tileMap || tileMap.size === 0) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const tile of tileMap.values()) {
    const [wx, wz] = hexToWorld(tile.q, tile.r, HEX_RADIUS);
    if (wx < minX) minX = wx;
    if (wx > maxX) maxX = wx;
    if (wz < minZ) minZ = wz;
    if (wz > maxZ) maxZ = wz;
  }
  if (!Number.isFinite(minX)) return null;
  return {
    minX: minX - pad,
    maxX: maxX + pad,
    minZ: minZ - pad,
    maxZ: maxZ + pad,
  };
}

// Create a tilted RTS camera centered on target with bounded zoom and pitch.
export function createRtsCamera(opts = {}) {
  return {
    target: opts.target ? [...opts.target] : [0, 0, 0],
    yaw: opts.yaw ?? 0.55,
    pitch: opts.pitch ?? 0.88,
    dist: opts.dist ?? 15,
    minDist: opts.minDist ?? 5,
    maxDist: opts.maxDist ?? 32,
    minPitch: opts.minPitch ?? 0.35,
    maxPitch: opts.maxPitch ?? 1.42,
    panSpeed: opts.panSpeed ?? 1.0,
    yawSpeed: opts.yawSpeed ?? 1.6,
    boundsRadius: opts.boundsRadius ?? 12,
    bounds: opts.bounds ?? null,
  };
}

// Advance camera pan, yaw, and clamped zoom from abstract movement input axes.
export function updateRtsCamera(cam, input, dt) {
  const { xAxis, zAxis } = getCameraBasis(cam);
  // Flatten camera forward onto XZ so W/S pan consistently at any pitch angle.
  const fx = -zAxis[0];
  const fz = -zAxis[2];
  const fLen = Math.hypot(fx, fz) || 1;
  const fwdX = fx / fLen;
  const fwdZ = fz / fLen;

  const moveRight = input.moveX || 0;
  const moveFwd = input.moveZ || 0;
  if (moveRight !== 0 || moveFwd !== 0) {
    const speed = cam.dist * cam.panSpeed * dt;
    let dx = xAxis[0] * moveRight + fwdX * moveFwd;
    let dz = xAxis[2] * moveRight + fwdZ * moveFwd;
    const len = Math.hypot(dx, dz) || 1;
    dx = (dx / len) * speed;
    dz = (dz / len) * speed;
    cam.target[0] += dx;
    cam.target[2] += dz;
  }

  if (input.yaw) {
    cam.yaw += input.yaw * cam.yawSpeed * dt;
  }

  if (cam.bounds) {
    cam.target[0] = Math.max(cam.bounds.minX, Math.min(cam.bounds.maxX, cam.target[0]));
    cam.target[2] = Math.max(cam.bounds.minZ, Math.min(cam.bounds.maxZ, cam.target[2]));
  } else {
    const maxR = cam.boundsRadius;
    const r = Math.hypot(cam.target[0], cam.target[2]);
    if (r > maxR && maxR > 0) {
      const s = maxR / r;
      cam.target[0] *= s;
      cam.target[2] *= s;
    }
  }
}

// Apply a wheel zoom delta scaled proportionally to current camera distance.
export function zoomRtsCamera(cam, delta) {
  const factor = Math.exp(delta * 0.0012);
  cam.dist = Math.max(cam.minDist, Math.min(cam.maxDist, cam.dist * factor));
}

// Apply pixel drag deltas to orbit yaw and pitch (used by middle-drag).
export function orbitRtsCamera(cam, dx, dy) {
  cam.yaw -= dx * 0.007;
  cam.pitch = Math.max(cam.minPitch, Math.min(cam.maxPitch, cam.pitch + dy * 0.006));
}

// Compute both viewProj and its inverse for rendering and screen picking.
export function getCameraMatrices(cam, aspect, ortho = false) {
  const viewProj = makeViewProj(cam, aspect, ortho);
  const invViewProj = invertMat4(viewProj);
  return { viewProj, invViewProj };
}

// Intersect a screen pixel ray against the horizontal ground plane y = planeY.
export function screenToGround(px, py, width, height, invViewProj, planeY = 0) {
  if (!invViewProj) return null;
  const ray = unprojectRay(px, py, width, height, invViewProj);
  if (Math.abs(ray.dir[1]) < 1e-5) return null;
  const t = (planeY - ray.origin[1]) / ray.dir[1];
  if (t < 0) return null;
  return [ray.origin[0] + ray.dir[0] * t, planeY, ray.origin[2] + ray.dir[2] * t];
}
