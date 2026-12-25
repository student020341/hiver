// Reusable browser tab video recorder with native Region Capture crop, turntable support,
// and real-time playback trimming. Uses native MediaRecorder with zero external dependencies.

const MP4_MIMES = [
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4;codecs=avc1',
  'video/mp4',
];

const WEBM_MIMES = [
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
];

// Choose the best supported MediaRecorder MIME type and file extension for the requested format.
export function pickMimeType(pref = 'auto') {
  const supported = (mime) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime);
  const candidates = pref === 'mp4'
    ? MP4_MIMES
    : pref === 'webm'
      ? WEBM_MIMES
      // Prefer WebM VP9/VP8 in auto mode because Linux Chromium MP4 recording can produce unseekable headers.
      : [...WEBM_MIMES, ...MP4_MIMES];

  for (const mime of candidates) {
    if (supported(mime)) {
      return { mimeType: mime, ext: mime.startsWith('video/mp4') ? 'mp4' : 'webm' };
    }
  }
  return { mimeType: '', ext: 'webm' };
}

// Draggable, corner-resizable crop rectangle overlay.
// During recording, switching to capturing mode hides border/handles while preserving DOM bounds
// so Chromium Region Capture (CropTarget) can crop directly on the compositor.
export class CropOverlay {
  constructor() {
    this.visible = false;
    this.rect = { x: 160, y: 100, w: 640, h: 400 };
    this._buildDom();
  }

  // Create overlay DOM and drag/resize pointer handlers once.
  _buildDom() {
    this.el = document.createElement('div');
    this.el.className = 'crop-overlay hidden';

    this.label = document.createElement('div');
    this.label.className = 'crop-label';
    this.el.appendChild(this.label);

    for (const corner of ['nw', 'ne', 'sw', 'se']) {
      const handle = document.createElement('div');
      handle.className = `crop-handle crop-${corner}`;
      handle.dataset.corner = corner;
      this.el.appendChild(handle);
    }
    document.body.appendChild(this.el);

    this.el.addEventListener('pointerdown', (e) => {
      if (this.el.classList.contains('capturing')) return;
      e.preventDefault();
      e.stopPropagation();
      const corner = e.target.dataset ? e.target.dataset.corner : '';
      const startX = e.clientX;
      const startY = e.clientY;
      const orig = { ...this.rect };

      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const minS = 64;

        if (!corner) {
          this.rect.x = clamp(orig.x + dx, 0, Math.max(0, vw - orig.w));
          this.rect.y = clamp(orig.y + dy, 0, Math.max(0, vh - orig.h));
        } else {
          let x = orig.x;
          let y = orig.y;
          let w = orig.w;
          let h = orig.h;
          if (corner.includes('e')) w = clamp(orig.w + dx, minS, vw - x);
          if (corner.includes('s')) h = clamp(orig.h + dy, minS, vh - y);
          if (corner.includes('w')) {
            const nx = clamp(orig.x + dx, 0, orig.x + orig.w - minS);
            w = orig.x + orig.w - nx;
            x = nx;
          }
          if (corner.includes('n')) {
            const ny = clamp(orig.y + dy, 0, orig.y + orig.h - minS);
            h = orig.y + orig.h - ny;
            y = ny;
          }
          this.rect = { x, y, w, h };
        }
        this._syncDom();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  // Show or hide the interactive crop box.
  setVisible(show) {
    this.visible = Boolean(show);
    if (this.visible) {
      this.el.classList.remove('capturing');
      this._clampToViewport();
      this._syncDom();
    }
    this.el.classList.toggle('hidden', !this.visible);
  }

  // Keep element bounds active while hiding visual chrome during Region Capture.
  setCapturing(capturing) {
    if (capturing) {
      this._clampToViewport();
      this._syncDom();
      this.el.classList.remove('hidden');
      this.el.classList.add('capturing');
    } else {
      this.el.classList.remove('capturing');
      this.el.classList.toggle('hidden', !this.visible);
    }
  }

  // Reset crop rectangle to a centered 60% viewport frame.
  resetCentered() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = Math.round(vw * 0.6);
    const h = Math.round(vh * 0.65);
    this.rect = { x: Math.round((vw - w) * 0.5), y: Math.round((vh - h) * 0.5), w, h };
    this._syncDom();
  }

  // Keep crop rectangle inside the current viewport bounds.
  _clampToViewport() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    this.rect.w = Math.max(64, Math.min(vw, this.rect.w));
    this.rect.h = Math.max(64, Math.min(vh, this.rect.h));
    this.rect.x = clamp(this.rect.x, 0, Math.max(0, vw - this.rect.w));
    this.rect.y = clamp(this.rect.y, 0, Math.max(0, vh - this.rect.h));
  }

  // Apply rectangle geometry and pixel readout label to the DOM element.
  _syncDom() {
    const r = this.rect;
    this.el.style.left = `${Math.round(r.x)}px`;
    this.el.style.top = `${Math.round(r.y)}px`;
    this.el.style.width = `${Math.round(r.w)}px`;
    this.el.style.height = `${Math.round(r.h)}px`;
    this.label.textContent = `${Math.round(r.w)} × ${Math.round(r.h)}`;
  }
}

// Resolve MediaRecorder WebM blobs that initially report Infinity duration in Chromium.
export function ensureFiniteDuration(videoEl) {
  return new Promise((resolve) => {
    if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
      resolve(videoEl.duration);
      return;
    }
    const timer = setTimeout(() => {
      resolve(Number.isFinite(videoEl.duration) ? videoEl.duration : 0);
    }, 500);
    const onTimeUpdate = () => {
      clearTimeout(timer);
      videoEl.removeEventListener('timeupdate', onTimeUpdate);
      videoEl.currentTime = 0;
      resolve(Number.isFinite(videoEl.duration) ? videoEl.duration : 0);
    };
    videoEl.addEventListener('timeupdate', onTimeUpdate);
    videoEl.currentTime = 1e7;
  });
}

// Trigger a browser file download for a recorded video Blob.
export function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// Manage browser tab recording, Region Capture cropping, turntable loops, preview, and trimming.
export class CaptureController {
  constructor({ onAfterRecord, onTurntableStart, onTurntableStep, onTurntableEnd, onStatus }) {
    this.onAfterRecord = onAfterRecord;
    this.onTurntableStart = onTurntableStart;
    this.onTurntableStep = onTurntableStep;
    this.onTurntableEnd = onTurntableEnd;
    this.onStatus = onStatus || (() => {});

    this.crop = new CropOverlay();
    this.isRecording = false;
    this.isTrimming = false;
    this.recordedBlob = null;
    this.recordedUrl = null;
    this.recordedExt = 'webm';
    this.recordedMime = '';

    this._recorder = null;
    this._chunks = [];
    this._rafId = 0;
    this._rawStream = null;
    this._pumpVideo = null;
    this._cropCanvas = null;
    this._recStartMs = 0;
    this._recTimer = null;
    this._turntableDurMs = 0;
    this._cropModeUsed = '';
    this._stateListeners = [];
  }

  // Subscribe to recording/clip state updates so UI controls stay synced.
  onChange(fn) {
    this._stateListeners.push(fn);
  }

  _emit() {
    for (const fn of this._stateListeners) fn(this);
  }

  // Start capturing the current browser tab, cropping via native Region Capture when supported.
  async start({ format = 'auto', fps = 60, mode = 'live', durationSec = 4, useCrop = false }) {
    if (this.isRecording || this.isTrimming) return false;
    if (typeof MediaRecorder === 'undefined') {
      this.onStatus('MediaRecorder is not supported in this browser.');
      return false;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      this.onStatus('Tab capture is unavailable in this browser.');
      return false;
    }

    const picked = pickMimeType(format);
    this.recordedExt = picked.ext;
    this.recordedMime = picked.mimeType;

    let rawStream;
    try {
      rawStream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: 'browser', frameRate: fps },
        audio: false,
        preferCurrentTab: true,
      });
    } catch (err) {
      this.onStatus(err && err.name === 'NotAllowedError' ? 'Recording canceled.' : `Capture failed: ${err.message}`);
      return false;
    }

    this._rawStream = rawStream;
    this._chunks = [];
    this._cropModeUsed = 'full';

    let outputStream = rawStream;
    const track = rawStream.getVideoTracks()[0];

    if (useCrop) {
      // Prefer Chromium native Region Capture so cropping happens inside the GPU compositor.
      let croppedNatively = false;
      if (track && typeof CropTarget !== 'undefined' && typeof track.cropTo === 'function') {
        try {
          this.crop.setCapturing(true);
          // Let layout paint the transparent bounds element before creating the CropTarget.
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const target = await CropTarget.fromElement(this.crop.el);
          await track.cropTo(target);
          croppedNatively = true;
          this._cropModeUsed = 'region';
        } catch (err) {
          console.warn('[polyp capture] Region Capture unavailable, falling back to 2D crop:', err);
        }
      }

      if (!croppedNatively) {
        this.crop.setVisible(false);
        outputStream = await this._startCropPump(rawStream);
        this._cropModeUsed = 'canvas';
      }
    } else {
      this.crop.setVisible(false);
    }

    const opts = picked.mimeType
      ? { mimeType: picked.mimeType, videoBitsPerSecond: 6_000_000 }
      : { videoBitsPerSecond: 6_000_000 };
    const recorder = new MediaRecorder(outputStream, opts);
    this._recorder = recorder;

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this._chunks.push(e.data);
    };
    recorder.onerror = (e) => {
      this.onStatus(`Recorder error: ${e.error ? e.error.message : 'encoding failed'}`);
    };
    recorder.onstop = () => this._finalizeRecording();

    if (track) track.addEventListener('ended', () => { if (this.isRecording) this.stop(); });

    this.isRecording = true;
    this._recStartMs = performance.now();
    this._turntableDurMs = mode === 'turntable' ? Math.max(1, durationSec) * 1000 : 0;
    if (this._turntableDurMs > 0 && this.onTurntableStart) this.onTurntableStart();

    // No timeslice so Chromium writes clean finalized container headers on stop().
    recorder.start();
    this._recTimer = setInterval(() => {
      const elapsed = performance.now() - this._recStartMs;
      if (this._turntableDurMs > 0) {
        const p = Math.min(1, elapsed / this._turntableDurMs);
        if (this.onTurntableStep) this.onTurntableStep(p);
        if (p >= 1) this.stop();
      }
      this._emit();
    }, 33);

    this.onStatus(`Recording (${picked.ext.toUpperCase()}, ${this._cropModeUsed})…`);
    this._emit();
    return true;
  }

  // Fallback crop path when native Region Capture isn't supported: mounted off-screen <video>
  // blitting into an even-sized 2D canvas with explicit requestFrame().
  async _startCropPump(rawStream) {
    const video = document.createElement('video');
    video.srcObject = rawStream;
    video.muted = true;
    video.playsInline = true;
    video.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
    document.body.appendChild(video);

    await new Promise((res) => {
      if (video.readyState >= 1) { res(); return; }
      video.onloadedmetadata = res;
    });
    await video.play();

    const vw = video.videoWidth || window.innerWidth;
    const vh = video.videoHeight || window.innerHeight;
    const sx = Math.round((this.crop.rect.x / window.innerWidth) * vw);
    const sy = Math.round((this.crop.rect.y / window.innerHeight) * vh);
    const sw = Math.max(2, Math.floor(((this.crop.rect.w / window.innerWidth) * vw) / 2) * 2);
    const sh = Math.max(2, Math.floor(((this.crop.rect.h / window.innerHeight) * vh) / 2) * 2);

    const outCanvas = document.createElement('canvas');
    outCanvas.width = sw;
    outCanvas.height = sh;
    const ctx = outCanvas.getContext('2d');
    const stream = outCanvas.captureStream(0);
    const outTrack = stream.getVideoTracks()[0] || null;

    this._pumpVideo = video;
    this._cropCanvas = outCanvas;

    const drawLoop = () => {
      if (!this._pumpVideo) return;
      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);
      if (outTrack && typeof outTrack.requestFrame === 'function') outTrack.requestFrame();
      this._rafId = requestAnimationFrame(drawLoop);
    };
    drawLoop();

    return stream;
  }

  // Stop the active recording cleanly.
  stop() {
    if (!this.isRecording) return;
    this.isRecording = false;
    clearInterval(this._recTimer);
    this._recTimer = null;

    if (this._turntableDurMs > 0 && this.onTurntableEnd) this.onTurntableEnd();
    this._turntableDurMs = 0;

    if (this._recorder && this._recorder.state !== 'inactive') {
      this._recorder.stop();
    } else {
      this._finalizeRecording();
    }
  }

  // Elapsed recording duration in seconds.
  get elapsedSec() {
    if (!this.isRecording) return 0;
    return (performance.now() - this._recStartMs) / 1000;
  }

  // Tear down streams, restore crop chrome, and store the finished clip Blob for preview/trim.
  _finalizeRecording() {
    cancelAnimationFrame(this._rafId);
    if (this._pumpVideo) {
      this._pumpVideo.pause();
      this._pumpVideo.srcObject = null;
      this._pumpVideo.remove();
      this._pumpVideo = null;
    }
    this._cropCanvas = null;

    if (this._rawStream) {
      for (const track of this._rawStream.getTracks()) track.stop();
      this._rawStream = null;
    }
    this._recorder = null;

    // Restore crop overlay border/handles if crop mode was enabled.
    this.crop.setCapturing(false);

    if (this.onAfterRecord) this.onAfterRecord();

    if (this._chunks.length > 0) {
      const mime = this.recordedMime || (this.recordedExt === 'mp4' ? 'video/mp4' : 'video/webm');
      this.recordedBlob = new Blob(this._chunks, { type: mime });
      if (this.recordedUrl) URL.revokeObjectURL(this.recordedUrl);
      this.recordedUrl = URL.createObjectURL(this.recordedBlob);
      const kb = (this.recordedBlob.size / 1024).toFixed(0);
      this.onStatus(`Recorded (${this._cropModeUsed}) · ${kb} KB ${this.recordedExt.toUpperCase()}`);
    } else {
      this.onStatus('Recorder produced 0 bytes.');
    }
    this._chunks = [];
    this._emit();
  }

  // Save the full untrimmed clip straight to disk.
  saveFull(nameStem = 'clip') {
    if (!this.recordedBlob) return;
    downloadBlob(this.recordedBlob, `${safeSlug(nameStem)}.${this.recordedExt}`);
    this.onStatus(`Downloaded ${safeSlug(nameStem)}.${this.recordedExt}`);
  }

  // Re-record [inTime, outTime] directly from the <video> stream (with canvas fallback).
  async exportTrim(inTime, outTime, nameStem = 'clip', fps = 30) {
    if (!this.recordedBlob || this.isTrimming || this.isRecording) return;
    const start = Math.max(0, Math.min(inTime, outTime));
    const end = Math.max(start + 0.1, outTime);

    this.isTrimming = true;
    this._emit();
    this.onStatus(`Trimming ${(end - start).toFixed(1)}s clip…`);

    const src = document.createElement('video');
    src.src = this.recordedUrl;
    src.muted = true;
    src.playsInline = true;
    src.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
    document.body.appendChild(src);

    await new Promise((res) => {
      if (src.readyState >= 1) { res(); return; }
      src.onloadedmetadata = res;
    });
    await ensureFiniteDuration(src);

    if (Math.abs(src.currentTime - start) > 0.03) {
      await new Promise((res) => {
        const timer = setTimeout(res, 500);
        src.addEventListener('seeked', () => { clearTimeout(timer); res(); }, { once: true });
        src.currentTime = start;
      });
    }

    let stream = null;
    let raf = 0;
    let cleanupCanvas = null;
    if (typeof src.captureStream === 'function') {
      stream = src.captureStream(fps);
    } else if (typeof src.mozCaptureStream === 'function') {
      stream = src.mozCaptureStream(fps);
    } else {
      const w = Math.max(2, Math.floor((src.videoWidth || 640) / 2) * 2);
      const h = Math.max(2, Math.floor((src.videoHeight || 360) / 2) * 2);
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      ctx.drawImage(src, 0, 0, w, h);
      stream = c.captureStream(0);
      const outTrack = stream.getVideoTracks()[0];
      cleanupCanvas = () => { c.width = 0; c.height = 0; };
      const pump = () => {
        ctx.drawImage(src, 0, 0, w, h);
        if (outTrack && outTrack.requestFrame) outTrack.requestFrame();
      };
      src.addEventListener('timeupdate', pump);
    }

    const picked = pickMimeType(this.recordedExt);
    const opts = picked.mimeType
      ? { mimeType: picked.mimeType, videoBitsPerSecond: 6_000_000 }
      : { videoBitsPerSecond: 6_000_000 };
    const chunks = [];
    const rec = new MediaRecorder(stream, opts);
    rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
    rec.onerror = (e) => {
      this.onStatus(`Trim error: ${e.error ? e.error.message : 'encoding failed'}`);
    };

    const donePromise = new Promise((res) => { rec.onstop = res; });
    rec.start();
    try {
      await src.play();
    } catch (err) {
      rec.stop();
      src.remove();
      this.isTrimming = false;
      this.onStatus(`Trim playback failed: ${err.message}`);
      this._emit();
      return;
    }

    const stopWatch = () => {
      if (src.currentTime >= end || src.ended) {
        src.pause();
        cancelAnimationFrame(raf);
        if (rec.state !== 'inactive') rec.stop();
        return;
      }
      raf = requestAnimationFrame(stopWatch);
    };
    stopWatch();

    await donePromise;
    cancelAnimationFrame(raf);
    src.pause();
    src.src = '';
    src.remove();
    if (cleanupCanvas) cleanupCanvas();

    if (chunks.length > 0) {
      const blob = new Blob(chunks, { type: picked.mimeType || 'video/webm' });
      downloadBlob(blob, `${safeSlug(nameStem)}-trim.${picked.ext}`);
      this.onStatus(`Exported trimmed clip (${(blob.size / 1024).toFixed(0)} KB ${picked.ext.toUpperCase()}).`);
    } else {
      this.onStatus('Trim produced 0 bytes.');
    }

    this.isTrimming = false;
    this._emit();
  }
}

// Clamp n into [lo, hi].
function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

// Sanitize a model name into a safe download filename stem.
function safeSlug(name) {
  return (name || 'clip').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'clip';
}
