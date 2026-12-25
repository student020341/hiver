// Reusable floating precision numeric editor summoned by clicking a property label or value readout.
export class PrecisionPopover {
  constructor() {
    this.isOpen = false;
    this.spec = null;
    this.initialValue = 0;
    this.currentValue = 0;
    this.undoPushed = false;
    this.step = 0.01;

    this._buildDom();
  }

  // Construct the floating precision popover DOM once and attach drag/input listeners.
  _buildDom() {
    this.el = document.createElement('section');
    this.el.className = 'prec-win hidden';

    const header = document.createElement('header');
    header.className = 'prec-header';
    this.titleEl = document.createElement('span');
    this.titleEl.className = 'prec-title';
    const btnClose = document.createElement('button');
    btnClose.type = 'button';
    btnClose.className = 'win-btn';
    btnClose.textContent = '×';
    btnClose.onclick = () => this.close();
    header.append(this.titleEl, btnClose);

    const body = document.createElement('div');
    body.className = 'prec-body';

    this.slider = document.createElement('input');
    this.slider.type = 'range';
    this.slider.className = 'prec-slider';

    const valRow = document.createElement('div');
    valRow.className = 'prec-val-row';
    this.numInput = document.createElement('input');
    this.numInput.type = 'number';
    this.numInput.step = 'any';
    this.btnRevert = document.createElement('button');
    this.btnRevert.type = 'button';
    this.btnRevert.className = 'mini';
    this.btnRevert.textContent = 'Revert';
    valRow.append(this.numInput, this.btnRevert);

    const nudgeRow = document.createElement('div');
    nudgeRow.className = 'prec-nudge-row';
    this.btnMinus = document.createElement('button');
    this.btnMinus.type = 'button';
    this.btnMinus.className = 'mini';
    this.btnMinus.textContent = '−';
    this.stepSelect = document.createElement('select');
    this.stepSelect.className = 'prec-step';
    for (const s of ['0.1', '0.01', '0.001']) {
      const opt = document.createElement('option');
      opt.value = s;
      opt.textContent = `step ${s}`;
      if (s === '0.01') opt.selected = true;
      this.stepSelect.appendChild(opt);
    }
    this.btnPlus = document.createElement('button');
    this.btnPlus.type = 'button';
    this.btnPlus.className = 'mini';
    this.btnPlus.textContent = '+';
    nudgeRow.append(this.btnMinus, this.stepSelect, this.btnPlus);

    body.append(this.slider, valRow, nudgeRow);
    this.el.append(header, body);
    document.body.appendChild(this.el);

    // Drag popover by its header bar.
    header.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      e.preventDefault();
      const startX = e.clientX;
      const startY = e.clientY;
      const origLeft = parseInt(this.el.style.left, 10) || 100;
      const origTop = parseInt(this.el.style.top, 10) || 100;
      const onMove = (ev) => this._place(origLeft + (ev.clientX - startX), origTop + (ev.clientY - startY));
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    this.slider.addEventListener('input', () => {
      this._apply(Number(this.slider.value), false);
    });

    this.numInput.addEventListener('input', () => {
      const parsed = Number(this.numInput.value);
      if (!Number.isFinite(parsed)) return;
      this._apply(parsed, true);
    });

    this.stepSelect.addEventListener('change', () => {
      this.step = Number(this.stepSelect.value) || 0.01;
      this.slider.step = String(this.step / 2);
      this._syncSliderRange(this.currentValue);
    });

    this.btnMinus.addEventListener('click', () => {
      this._apply(round6(this.currentValue - this.step), true);
    });
    this.btnPlus.addEventListener('click', () => {
      this._apply(round6(this.currentValue + this.step), true);
    });
    this.btnRevert.addEventListener('click', () => {
      this._apply(this.initialValue, true);
    });
  }

  // Open the popover anchored near screen point { x, y } for the given property spec.
  // spec: { label, get(), set(val), min?, max?, coarseStep?, onBeforeEdit? }
  open(spec, atPos = null) {
    if (!spec) return;
    const val = Number(spec.get());
    if (!Number.isFinite(val)) return;

    this.spec = spec;
    this.initialValue = val;
    this.currentValue = val;
    this.undoPushed = false;
    this.titleEl.textContent = spec.label || 'Value';

    // Default fine step to roughly 1/5th of coarse step (clamped to clean preset values).
    const baseStep = Number(spec.coarseStep) || 0.05;
    this.step = baseStep >= 1 ? 0.1 : baseStep >= 0.05 ? 0.01 : 0.001;
    this.stepSelect.value = String(this.step);
    this.slider.step = String(this.step / 2);

    this._syncSliderRange(val);
    this.slider.value = String(val);
    this.numInput.value = formatVal(val);

    this.isOpen = true;
    this.el.classList.remove('hidden');

    const px = atPos ? atPos.x - 120 : window.innerWidth * 0.5 - 120;
    const py = atPos ? atPos.y - 14 : window.innerHeight * 0.3;
    this._place(px, py);
    requestAnimationFrame(() => this.numInput.select());
  }

  // Close the popover cleanly.
  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.spec = null;
    this.el.classList.add('hidden');
  }

  // Center the fine slider window around val, respecting optional min/max bounds.
  _syncSliderRange(val) {
    const span = this.step >= 0.1 ? 10 : this.step >= 0.01 ? 1.0 : 0.15;
    let lo = val - span;
    let hi = val + span;
    if (typeof this.spec?.min === 'number') lo = Math.max(this.spec.min, lo);
    if (typeof this.spec?.max === 'number') hi = Math.min(this.spec.max, hi);
    if (hi <= lo) {
      lo = val - span * 0.5;
      hi = val + span * 0.5;
    }
    this.slider.min = String(round6(lo));
    this.slider.max = String(round6(hi));
  }

  // Apply a value update, pushing undo once per popover editing session.
  _apply(rawVal, recenter) {
    if (!this.spec || !Number.isFinite(rawVal)) return;
    let next = rawVal;
    if (typeof this.spec.min === 'number') next = Math.max(this.spec.min, next);
    if (typeof this.spec.max === 'number') next = Math.min(this.spec.max, next);
    next = round6(next);

    if (!this.undoPushed && this.spec.onBeforeEdit) {
      this.spec.onBeforeEdit();
      this.undoPushed = true;
    }

    this.currentValue = next;
    this.spec.set(next);

    const lo = Number(this.slider.min);
    const hi = Number(this.slider.max);
    if (recenter && (next < lo || next > hi)) {
      this._syncSliderRange(next);
    }
    this.slider.value = String(next);
    if (document.activeElement !== this.numInput) {
      this.numInput.value = formatVal(next);
    }
  }

  // Position the popover while keeping it visible inside the viewport.
  _place(x, y) {
    const w = this.el.offsetWidth || 240;
    const h = this.el.offsetHeight || 132;
    const cx = Math.max(8, Math.min(window.innerWidth - w - 8, Math.round(x)));
    const cy = Math.max(8, Math.min(window.innerHeight - h - 8, Math.round(y)));
    this.el.style.left = `${cx}px`;
    this.el.style.top = `${cy}px`;
  }
}

// Mark an element as a precision popover trigger and wire click-to-open.
export function bindPrecisionTrigger(el, popover, getSpec) {
  if (!el) return;
  el.classList.add('prec-trigger');
  el.title = (el.title ? `${el.title} • ` : '') + 'Click for precision editor';
  el.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const spec = getSpec();
    if (!spec) return;
    popover.open(spec, { x: e.clientX, y: e.clientY });
  });
}

// Round float noise to 6 decimal places.
function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

// Format a numeric value cleanly without trailing float noise.
function formatVal(n) {
  return String(Math.round(n * 10000) / 10000);
}
