// Reusable browser input helper for RTS camera movement, drag orbit, wheel zoom, and clean clicks.
// Separates raw DOM events from scene rules and cleans up completely via destroy().

const DRAG_THRESHOLD_PX = 6;

// Ignore gameplay hotkeys while focus is inside an editable text field.
function isTypingTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return true;
  if (tag === 'INPUT') {
    const type = (target.type || 'text').toLowerCase();
    return !['range', 'checkbox', 'radio', 'color', 'button', 'submit', 'reset'].includes(type);
  }
  return false;
}

// Bind keyboard and canvas pointer events and expose normalized axes plus click/drag callbacks.
export function createInputController(canvas, handlers = {}) {
  const keys = new Set();
  let midDragging = false;
  let midLastX = 0;
  let midLastY = 0;
  let downInfo = null;

  const toLocal = (e) => {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const onKeyDown = (e) => {
    if (isTypingTarget(e.target)) return;
    if (handlers.onRawKey && !e.repeat) {
      handlers.onRawKey(e.code, e);
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      if (!handlers.isWorldActive || handlers.isWorldActive()) {
        keys.add(e.code);
      }
      if (handlers.onKey && !e.repeat) handlers.onKey(e.code, e);
    }
  };

  const onKeyUp = (e) => {
    keys.delete(e.code);
  };

  const onBlur = () => {
    keys.clear();
    midDragging = false;
    downInfo = null;
  };

  const onPointerDown = (e) => {
    const pos = toLocal(e);
    if (e.button === 1) {
      e.preventDefault();
      midDragging = true;
      midLastX = pos.x;
      midLastY = pos.y;
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    if (e.button === 0) {
      downInfo = { button: e.button, startX: pos.x, startY: pos.y, moved: false };
      return;
    }
    if (e.button === 2) {
      if (handlers.rightClickOnDown && handlers.onClick) {
        handlers.onClick(pos.x, pos.y, 2, e);
      } else {
        downInfo = { button: e.button, startX: pos.x, startY: pos.y, moved: false };
      }
    }
  };

  const onPointerMove = (e) => {
    const pos = toLocal(e);
    if (midDragging) {
      const dx = pos.x - midLastX;
      const dy = pos.y - midLastY;
      midLastX = pos.x;
      midLastY = pos.y;
      if (handlers.onOrbit) handlers.onOrbit(dx, dy);
      return;
    }
    if (downInfo) {
      if (!downInfo.moved && Math.hypot(pos.x - downInfo.startX, pos.y - downInfo.startY) >= DRAG_THRESHOLD_PX) {
        downInfo.moved = true;
      }
      if (downInfo.moved && downInfo.button === 0 && handlers.onBoxDrag) {
        handlers.onBoxDrag({
          x0: downInfo.startX,
          y0: downInfo.startY,
          x1: pos.x,
          y1: pos.y,
        }, e);
      }
    }
    if (handlers.onMove) handlers.onMove(pos.x, pos.y, e);
  };

  const onPointerUp = (e) => {
    if (e.button === 1 && midDragging) {
      midDragging = false;
      try { canvas.releasePointerCapture(e.pointerId); } catch {}
      return;
    }
    if (downInfo && e.button === downInfo.button) {
      const pos = toLocal(e);
      if (!downInfo.moved && handlers.onClick) {
        handlers.onClick(pos.x, pos.y, e.button, e);
      } else if (downInfo.moved && downInfo.button === 0 && handlers.onBoxEnd) {
        handlers.onBoxEnd({
          x0: downInfo.startX,
          y0: downInfo.startY,
          x1: pos.x,
          y1: pos.y,
        }, e);
      }
      downInfo = null;
    }
  };

  const onWheel = (e) => {
    e.preventDefault();
    if (handlers.onZoom) handlers.onZoom(e.deltaY);
  };

  const onContextMenu = (e) => {
    e.preventDefault();
  };

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);
  canvas.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('contextmenu', onContextMenu);

  return {
    // Return current movement/yaw axes derived from held WASD, Arrow, and Q/E keys.
    getAxes() {
      if (handlers.isWorldActive && !handlers.isWorldActive()) {
        return { moveX: 0, moveZ: 0, yaw: 0 };
      }
      const moveX = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0)
        - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);
      const moveZ = (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0)
        - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0);
      const yaw = (keys.has('KeyE') ? 1 : 0) - (keys.has('KeyQ') ? 1 : 0);
      return { moveX, moveZ, yaw };
    },

    // Remove all registered DOM listeners when unmounting a scene.
    destroy() {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      canvas.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', onContextMenu);
    },
  };
}
