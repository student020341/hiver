// Reusable inline HSV color picker using pure CSS gradients (immune to 2D canvas quirks and OS dialogs).

// Convert RGB [0..1] to HSV [h: 0..360, s: 0..1, v: 0..1].
export function rgbToHsv(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

// Convert HSV [h: 0..360, s: 0..1, v: 0..1] to RGB [0..1].
export function hsvToRgb(h, s, v) {
  const hh = ((h % 360) + 360) % 360;
  const c = v * s;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = v - c;
  let r = 0, g = 0, b = 0;
  if (hh < 60) { r = c; g = x; }
  else if (hh < 120) { r = x; g = c; }
  else if (hh < 180) { g = c; b = x; }
  else if (hh < 240) { g = x; b = c; }
  else if (hh < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return [r + m, g + m, b + m];
}

// Format [r, g, b] in 0..1 into lowercase #rrggbb.
function toHex(rgb) {
  const ch = (v) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0');
  return `#${ch(rgb[0])}${ch(rgb[1])}${ch(rgb[2])}`;
}

// Parse #rrggbb or rrggbb into [r, g, b] in 0..1, or null if invalid.
function parseHex(str) {
  const s = String(str || '').trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(s)) return null;
  return [
    parseInt(s.slice(0, 2), 16) / 255,
    parseInt(s.slice(2, 4), 16) / 255,
    parseInt(s.slice(4, 6), 16) / 255,
  ];
}

// Mount an inline collapsible HSV color picker inside container.
export function createInlineColorPicker({ container, onStart, onChange }) {
  let h = 135;
  let s = 0.7;
  let v = 0.78;
  let disabled = false;

  const root = document.createElement('div');
  root.className = 'hsv-picker';

  const svWrap = document.createElement('div');
  svWrap.className = 'hsv-sv-wrap';
  const svSurface = document.createElement('div');
  svSurface.className = 'hsv-sv';
  const svKnob = document.createElement('div');
  svKnob.className = 'hsv-knob';
  svWrap.append(svSurface, svKnob);

  const hueWrap = document.createElement('div');
  hueWrap.className = 'hsv-hue-wrap';
  const hueBar = document.createElement('div');
  hueBar.className = 'hsv-hue';
  const hueKnob = document.createElement('div');
  hueKnob.className = 'hsv-hue-knob';
  hueWrap.append(hueBar, hueKnob);

  const hexRow = document.createElement('div');
  hexRow.className = 'hsv-hex-row';
  const hexLabel = document.createElement('span');
  hexLabel.className = 'muted';
  hexLabel.textContent = 'Hex';
  const hexInput = document.createElement('input');
  hexInput.type = 'text';
  hexInput.className = 'hsv-hex-input';
  hexInput.maxLength = 7;
  hexInput.spellcheck = false;
  hexRow.append(hexLabel, hexInput);

  root.append(svWrap, hueWrap, hexRow);
  container.appendChild(root);

  // Sync pure CSS hue background, knob positions, and hex readout.
  function render(skipHex = false) {
    svSurface.style.backgroundColor = toHex(hsvToRgb(h, 1, 1));
    svKnob.style.left = `${(s * 100).toFixed(2)}%`;
    svKnob.style.top = `${((1 - v) * 100).toFixed(2)}%`;
    hueKnob.style.left = `${((h / 360) * 100).toFixed(2)}%`;

    if (!skipHex && document.activeElement !== hexInput) {
      hexInput.value = toHex(hsvToRgb(h, s, v));
    }
  }

  function emit() {
    if (onChange) onChange(hsvToRgb(h, s, v));
  }

  // Bind drag scrubbing on either the SV square or the Hue strip.
  function bindDrag(el, applyPointer) {
    el.addEventListener('pointerdown', (e) => {
      if (disabled) return;
      e.preventDefault();
      if (onStart) onStart();
      el.setPointerCapture(e.pointerId);
      applyPointer(e);
      const onMove = (ev) => applyPointer(ev);
      const onUp = () => {
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onUp);
      };
      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
    });
  }

  bindDrag(svWrap, (e) => {
    const rect = svSurface.getBoundingClientRect();
    s = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    v = Math.max(0, Math.min(1, 1 - (e.clientY - rect.top) / rect.height));
    render();
    emit();
  });

  bindDrag(hueWrap, (e) => {
    const rect = hueBar.getBoundingClientRect();
    h = Math.max(0, Math.min(359.9, ((e.clientX - rect.left) / rect.width) * 360));
    render();
    emit();
  });

  hexInput.addEventListener('focus', () => {
    if (!disabled && onStart) onStart();
  });
  hexInput.addEventListener('input', () => {
    if (disabled) return;
    const rgb = parseHex(hexInput.value);
    if (!rgb) return;
    const next = rgbToHsv(rgb[0], rgb[1], rgb[2]);
    h = next.h;
    s = next.s;
    v = next.v;
    render(true);
    emit();
  });

  render();

  return {
    // Update the picker from an external [r, g, b] color without emitting onChange.
    setRgb(rgb) {
      const next = rgbToHsv(rgb[0], rgb[1], rgb[2]);
      if (next.s > 1e-4) h = next.h;
      s = next.s;
      v = next.v;
      render();
    },

    // Enable or disable interaction (e.g., read-only reference tab).
    setDisabled(flag) {
      disabled = Boolean(flag);
      root.classList.toggle('disabled', disabled);
      hexInput.disabled = disabled;
    },
  };
}
