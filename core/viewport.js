// Reusable DOM/WebGPU RTS viewport harness composing renderer, camera, input router, selection, and control groups.
// Scenes supply feature flags and hooks so sandboxes and gameplay share one thin shell without duplicated boilerplate.

import { createWorldRenderer } from './renderer.js';
import {
  createRtsCamera,
  computeTileMapBounds,
  updateRtsCamera,
  zoomRtsCamera,
  orbitRtsCamera,
  getCameraMatrices,
  screenToGround,
} from './camera.js';
import { createInputRouter } from './input-router.js';
import { createInputController } from './input.js';
import {
  createControlGroups,
  assignControlGroup,
  recallControlGroup,
  mergeControlGroup,
  getPopulatedControlGroups,
  computeGroupCentroid,
  createDoubleTapTracker,
} from './control-groups.js';
import { pickEntityAtWorld, pickElevatedGround, selectEntitiesInScreenBox } from './picking.js';

const DEFAULT_FEATURES = Object.freeze({
  boxSelect: true,
  controlGroups: true,
  orbit: true,
  zoom: true,
  rightClickOnDown: true,
});

// Mount an interactive WebGPU world viewport inside container and return its controller handle.
export async function mountWorldViewport({
  container,
  tileMap,
  hexFill = 1.0,
  cameraOpts = {},
  features = {},
  hooks = {},
  onGpuError = null,
  onStatus = () => {},
}) {
  const opts = { ...DEFAULT_FEATURES, ...features };

  const root = document.createElement('div');
  root.className = 'scene-root';

  const canvas = document.createElement('canvas');
  canvas.className = 'scene-canvas';
  root.appendChild(canvas);

  const dragBoxEl = document.createElement('div');
  dragBoxEl.className = 'drag-select-box hidden';
  root.appendChild(dragBoxEl);

  container.appendChild(root);

  const renderer = await createWorldRenderer(canvas, onGpuError || ((msg) => onStatus(`GPU error: ${msg}`)));
  let currentTileMap = tileMap || null;
  if (currentTileMap) {
    renderer.setTerrain(currentTileMap, hexFill);
  }

  const camera = createRtsCamera(cameraOpts);
  if (tileMap && cameraOpts.bounds === undefined) {
    camera.bounds = computeTileMapBounds(tileMap, 2.5);
  }
  const router = createInputRouter('world');
  const controlGroups = createControlGroups();
  const doubleTap = createDoubleTapTracker(320);

  let latestViewProj = null;
  let latestInvViewProj = null;
  let latestWidth = 0;
  let latestHeight = 0;

  // Apply control-group recall/center side effects shared by hotkeys and bar buttons.
  function focusControlGroup(slot, { merge = false, nowMs = performance.now() } = {}) {
    if (!hooks.getWorld || !hooks.setSelection) return;
    const world = hooks.getWorld();
    if (merge) {
      const current = hooks.getSelection ? hooks.getSelection() : [];
      const merged = mergeControlGroup(controlGroups, slot, current, world);
      hooks.setSelection(merged);
      onStatus(`Added group ${slot} to selection.`);
      return;
    }
    const ids = recallControlGroup(controlGroups, slot, world);
    if (ids.length === 0) {
      onStatus(`Group ${slot} is empty (select units + Ctrl+${slot}).`);
      return;
    }
    hooks.setSelection(ids);
    if (doubleTap.register(slot, nowMs)) {
      const center = computeGroupCentroid(world, ids);
      if (center) {
        camera.target[0] = center[0];
        camera.target[2] = center[1];
      }
      onStatus(`Centered on group ${slot}.`);
    } else {
      onStatus(`Recalled group ${slot} (${ids.length}).`);
    }
  }

  router.registerMode('world', {
    onKey: (code, meta) => {
      const e = meta.event || {};
      const canUseGroups = opts.controlGroups && hooks.getWorld && hooks.getSelection && hooks.setSelection;
      if (canUseGroups && code.startsWith('Digit')) {
        const slot = Number(code.slice(5));
        if (slot >= 1 && slot <= 9) {
          if (e.ctrlKey || e.metaKey) {
            if (e.preventDefault) e.preventDefault();
            const saved = assignControlGroup(controlGroups, slot, hooks.getSelection(), hooks.getWorld());
            hooks.onControlGroupsChanged?.(slot, saved);
            onStatus(saved.length > 0 ? `Assigned ${saved.length} unit(s) to group ${slot}.` : `Cleared group ${slot}.`);
            return true;
          }
          focusControlGroup(slot, { merge: Boolean(e.shiftKey) });
          return true;
        }
      }
      if (hooks.onWorldKey) {
        return hooks.onWorldKey(code, meta) === true;
      }
      return false;
    },
    onPointer: (type, info) => {
      const { px, py, button, e } = info;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      const hitWorld = currentTileMap
        ? pickElevatedGround(px, py, width, height, latestInvViewProj, currentTileMap)
        : screenToGround(px, py, width, height, latestInvViewProj, 0);
      if (!hitWorld) return false;

      let pickedId = -1;
      if (hooks.getWorld && hooks.getPickRadius) {
        pickedId = pickEntityAtWorld(
          hooks.getWorld(),
          hitWorld[0],
          hitWorld[2],
          hooks.getPickRadius,
          hooks.pickFilter || null,
        );
      }

      if (type === 'click' && button === 0 && hooks.onLeftClick) {
        const handled = hooks.onLeftClick(hitWorld, pickedId, info);
        return handled === undefined ? true : Boolean(handled);
      }
      if (type === 'click' && button === 2 && hooks.onRightClick) {
        const handled = hooks.onRightClick(hitWorld, pickedId, info);
        return handled === undefined ? true : Boolean(handled);
      }
      return false;
    },
  });

  const input = createInputController(canvas, {
    rightClickOnDown: opts.rightClickOnDown,
    isWorldActive: () => router.isModeActive('world'),
    onZoom: (delta) => {
      if (opts.zoom && router.isModeActive('world')) zoomRtsCamera(camera, delta);
    },
    onOrbit: (dx, dy) => {
      if (opts.orbit && router.isModeActive('world')) orbitRtsCamera(camera, dx, dy);
    },
    onRawKey: (code, e) => {
      router.dispatchKey(code, { event: e });
    },
    onBoxDrag: (box, e) => {
      if (!router.isModeActive('world')) return;
      const isCustom = Boolean(hooks.isCustomBoxDrag && hooks.isCustomBoxDrag());
      if (!isCustom && !opts.boxSelect) return;

      dragBoxEl.style.left = `${Math.min(box.x0, box.x1)}px`;
      dragBoxEl.style.top = `${Math.min(box.y0, box.y1)}px`;
      dragBoxEl.style.width = `${Math.abs(box.x1 - box.x0)}px`;
      dragBoxEl.style.height = `${Math.abs(box.y1 - box.y0)}px`;
      dragBoxEl.classList.toggle('include-buildings', !isCustom && Boolean(e.altKey));
      dragBoxEl.classList.toggle('custom-box', isCustom);
      dragBoxEl.classList.remove('hidden');

      if (isCustom && hooks.onCustomBoxDrag) {
        hooks.onCustomBoxDrag(box, latestViewProj, canvas.clientWidth, canvas.clientHeight, e);
      }
    },
    onBoxEnd: (box, e) => {
      dragBoxEl.classList.add('hidden');
      if (!router.isModeActive('world') || !latestViewProj) return;

      if (hooks.isCustomBoxDrag && hooks.isCustomBoxDrag()) {
        hooks.onCustomBoxEnd?.(box, latestViewProj, canvas.clientWidth, canvas.clientHeight, e);
        return;
      }
      if (!opts.boxSelect || !hooks.getWorld || !hooks.setSelection) return;

      const world = hooks.getWorld();
      const found = selectEntitiesInScreenBox(
        world,
        box,
        latestViewProj,
        canvas.clientWidth,
        canvas.clientHeight,
        {
          includeBuildings: Boolean(e.altKey),
          filter: hooks.selectFilter || null,
        },
      );
      if (e.shiftKey && hooks.getSelection) {
        const merged = new Set(hooks.getSelection());
        for (const id of found) merged.add(id);
        hooks.setSelection([...merged]);
      } else {
        hooks.setSelection(found);
      }
    },
    onMove: (px, py, e) => {
      if (!hooks.onPointerMove || !router.isModeActive('world')) return;
      const hitWorld = currentTileMap
        ? pickElevatedGround(px, py, canvas.clientWidth, canvas.clientHeight, latestInvViewProj, currentTileMap)
        : screenToGround(px, py, canvas.clientWidth, canvas.clientHeight, latestInvViewProj, 0);
      hooks.onPointerMove(hitWorld, { px, py, e });
    },
    onClick: (px, py, button, e) => {
      dragBoxEl.classList.add('hidden');
      router.dispatchPointer('click', { px, py, button, e });
    },
  });

  // Render clickable control-group buttons inside containerEl, hiding the bar when empty.
  function renderControlGroupBar(containerEl, onChanged = null) {
    if (!containerEl) return;
    const world = hooks.getWorld ? hooks.getWorld() : null;
    const populated = getPopulatedControlGroups(controlGroups, world);
    containerEl.innerHTML = '';
    containerEl.classList.toggle('hidden', populated.length === 0);
    for (const { slot, count } of populated) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hud-btn';
      btn.style.padding = '3px 8px';
      btn.textContent = `[${slot}] ${count}`;
      btn.title = `Click to recall group ${slot} (Shift+click to add, double-click to center)`;
      btn.onclick = (ev) => {
        focusControlGroup(slot, { merge: Boolean(ev.shiftKey) });
        if (onChanged) onChanged(slot, count);
      };
      containerEl.appendChild(btn);
    }
  }

  let rafId = 0;
  let lastMs = performance.now();
  const startMs = lastMs;
  let destroyed = false;

  // Main animation loop: update camera, cache view matrices, and invoke scene frame hook.
  function frame(nowMs) {
    if (destroyed) return;
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
    lastMs = nowMs;
    const elapsed = (nowMs - startMs) / 1000;

    updateRtsCamera(camera, input.getAxes(), dt);

    const width = Math.max(1, canvas.clientWidth);
    const height = Math.max(1, canvas.clientHeight);
    const { viewProj, invViewProj } = getCameraMatrices(camera, width / height, false);
    latestViewProj = viewProj;
    latestInvViewProj = invViewProj;
    latestWidth = width;
    latestHeight = height;

    if (hooks.onFrame) {
      const out = hooks.onFrame(dt, elapsed, {
        viewProj,
        invViewProj,
        width,
        height,
        renderer,
        camera,
      });
      if (out && Array.isArray(out.batches)) {
        renderer.render({
          viewProj,
          time: elapsed,
          batches: out.batches,
          lineFloats: out.lineFloats || null,
          lightMode: out.lightMode ?? 2,
        });
      }
    }

    rafId = requestAnimationFrame(frame);
  }

  rafId = requestAnimationFrame(frame);

  return {
    root,
    canvas,
    renderer,
    camera,
    router,
    input,
    controlGroups,
    doubleTap,
    getViewMatrices: () => ({
      viewProj: latestViewProj,
      invViewProj: latestInvViewProj,
      width: latestWidth,
      height: latestHeight,
    }),
    // Swap active terrain mesh, elevated ray picking, and camera pan bounds to match the new tileMap.
    setTerrain(nextTileMap, nextHexFill = hexFill) {
      currentTileMap = nextTileMap || null;
      if (currentTileMap) {
        renderer.setTerrain(currentTileMap, nextHexFill);
        if (cameraOpts.bounds === undefined) {
          camera.bounds = computeTileMapBounds(currentTileMap, 2.5);
        }
      }
    },
    renderControlGroupBar,
    destroy() {
      destroyed = true;
      cancelAnimationFrame(rafId);
      input.destroy();
      renderer.destroy();
      root.remove();
    },
  };
}
