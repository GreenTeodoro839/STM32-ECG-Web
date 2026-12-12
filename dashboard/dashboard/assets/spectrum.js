/**
 * Dependency-free, browser-local FFT spectrum analysis for the ECG dashboard.
 * Amplitude is expressed in raw 12-bit ADC counts, the same unit as the
 * waveform. The 0 dB reference is the strongest component in the ECG band
 * (0.5–40 Hz), falling back to the overall peak for silent or mains-only
 * signals so a flat window can never produce NaN or Infinity.
 */

const TRACE = '#217b70';
const MARKER = '#b46356';
const FONT = 'Inter, "PingFang SC", "Microsoft YaHei", sans-serif';
const DEFAULT_FFT_SIZE = 512;
export const SPECTRUM_FFT_SIZES = Object.freeze([512, 1024]);
const DB_FLOOR = -120;
const DB_MIN = -70;
const COMPUTE_INTERVAL_MS = 400;
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const number = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
};
const validSample = (value) => {
  if (value === null || value === undefined || value === '') return false;
  return Number.isFinite(Number(value));
};

/** Only radix-2 lengths are meaningful here; invalid sizes fall back to 512. */
export function normalizeSpectrumSize(value) {
  const size = Number(value);
  return Number.isInteger(size) && size >= 16 && size <= 4096
    && (size & (size - 1)) === 0 ? size : DEFAULT_FFT_SIZE;
}

/** In-place iterative radix-2 Cooley–Tukey FFT. */
function fftInPlace(real, imaginary) {
  const n = real.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const r = real[i]; real[i] = real[j]; real[j] = r;
      const m = imaginary[i]; imaginary[i] = imaginary[j]; imaginary[j] = m;
    }
  }
  for (let length = 2; length <= n; length <<= 1) {
    const half = length >> 1;
    for (let start = 0; start < n; start += length) {
      for (let offset = 0; offset < half; offset += 1) {
        const angle = -2 * Math.PI * offset / length;
        const wr = Math.cos(angle);
        const wi = Math.sin(angle);
        const a = start + offset;
        const b = a + half;
        const vr = real[b] * wr - imaginary[b] * wi;
        const vi = real[b] * wi + imaginary[b] * wr;
        real[b] = real[a] - vr;
        imaginary[b] = imaginary[a] - vi;
        real[a] += vr;
        imaginary[a] += vi;
      }
    }
  }
}

function peakIndex(amplitudes, freqs, low, high) {
  let index = -1;
  let best = -Infinity;
  for (let k = 0; k < amplitudes.length; k += 1) {
    if (freqs[k] < low || freqs[k] > high) continue;
    if (amplitudes[k] > best) { best = amplitudes[k]; index = k; }
  }
  return index;
}

/** Log-parabolic interpolation keeps a 0.488 Hz bin from rounding tones to
 *  the nearest bin center. */
function interpolatePeak(amplitudes, index, binHz) {
  if (index <= 0 || index >= amplitudes.length - 1) {
    return { hz: index * binHz, amp: amplitudes[index] ?? 0 };
  }
  const a = Math.log(Math.max(amplitudes[index - 1], 1e-12));
  const b = Math.log(Math.max(amplitudes[index], 1e-12));
  const c = Math.log(Math.max(amplitudes[index + 1], 1e-12));
  const denominator = a - 2 * b + c;
  const offset = denominator !== 0 ? clamp(0.5 * (a - c) / denominator, -0.5, 0.5) : 0;
  return { hz: (index + offset) * binHz, amp: amplitudes[index] };
}

/** Hann spreads a tone over adjacent bins. The main-lobe energy recovers the
 *  true peak amplitude even when the tone sits between two bin centers; the
 *  parabolic vertex alone underestimates by up to 6% at 0.5-bin offset. */
function lobeAmplitude(amplitudes, index) {
  if (index < 0) return 0;
  let power = 0;
  const first = Math.max(1, index - 3);
  const last = Math.min(amplitudes.length - 2, index + 3);
  for (let k = first; k <= last; k += 1) power += amplitudes[k] ** 2;
  return Math.sqrt(power / 1.5);
}

const amplitudeToDb = (amplitude, reference) => amplitude > 0 && reference > 0
  ? Math.max(DB_FLOOR, 20 * Math.log10(amplitude / reference))
  : DB_FLOOR;

/**
 * Compute a Hann-windowed one-sided amplitude spectrum.
 * Only the most recent contiguous run of valid samples is used; a null/NaN
 * sample breaks continuity and the window waits for fresh data.
 */
export function computeSpectrum(samples, fs = 250, { fftSize = DEFAULT_FFT_SIZE } = {}) {
  const size = normalizeSpectrumSize(fftSize);
  const rate = number(fs);
  const pending = {
    ready: false,
    fftSize: size,
    fs: rate !== null && rate > 0 ? rate : null,
    sampleCount: 0,
    collected: 0,
    required: size,
  };
  if (rate === null || rate <= 0) return pending;
  if (!Array.isArray(samples) && !ArrayBuffer.isView(samples)) return pending;
  if (typeof samples.length !== 'number') return pending;
  const length = samples.length;
  let start = length;
  while (start > 0 && validSample(samples[start - 1])) start -= 1;
  const collected = length - start;
  if (collected < size) return { ...pending, sampleCount: collected, collected };

  const offset = length - size;
  let sum = 0;
  for (let i = 0; i < size; i += 1) sum += Number(samples[offset + i]);
  const mean = sum / size;
  const real = new Float64Array(size);
  const imaginary = new Float64Array(size);
  let windowSum = 0;
  for (let n = 0; n < size; n += 1) {
    const window = 0.5 * (1 - Math.cos(2 * Math.PI * n / (size - 1)));
    windowSum += window;
    real[n] = (Number(samples[offset + n]) - mean) * window;
  }
  fftInPlace(real, imaginary);

  const bins = size / 2 + 1;
  const binHz = rate / size;
  const freqs = new Float64Array(bins);
  const amplitudes = new Float64Array(bins);
  for (let k = 0; k < bins; k += 1) {
    freqs[k] = k * binHz;
    const magnitude = Math.hypot(real[k], imaginary[k]);
    amplitudes[k] = k === 0 || k === size / 2
      ? magnitude / windowSum
      : 2 * magnitude / windowSum;
  }

  let totalPeak = 0;
  let totalIndex = -1;
  for (let k = 1; k < bins; k += 1) {
    if (amplitudes[k] > totalPeak) { totalPeak = amplitudes[k]; totalIndex = k; }
  }
  const totalAmp = lobeAmplitude(amplitudes, totalIndex);
  const hasSignal = totalPeak > 0;
  const bandHigh = Math.min(40, rate / 2);
  const dominantIndex = peakIndex(amplitudes, freqs, 0.5, bandHigh);
  const bandPeak = dominantIndex >= 0 ? amplitudes[dominantIndex] : 0;
  // Ignore numerical leakage in the ECG band when the signal is pure mains or
  // pure high-frequency interference; there is no meaningful dominant ECG tone.
  const hasBandSignal = hasSignal && bandPeak > totalPeak * 0.01;
  const dominant = hasBandSignal && dominantIndex >= 0
    ? {
      hz: interpolatePeak(amplitudes, dominantIndex, binHz).hz,
      amp: lobeAmplitude(amplitudes, dominantIndex),
    }
    : { hz: 0, amp: 0 };

  // The ECG-band peak is the preferred 0 dB reference. Mains-only windows fall
  // back to the overall peak so their 50 Hz reading stays near 0 dB rather than
  // turning numerical leakage into hundreds of positive decibels.
  let reference = hasBandSignal ? Math.max(dominant.amp, bandPeak) : totalPeak;
  if (!(reference > 0)) reference = 1;

  const notchIndex = peakIndex(amplitudes, freqs, 49, Math.min(51, rate / 2));
  let notch = hasSignal && notchIndex >= 0
    ? {
      hz: interpolatePeak(amplitudes, notchIndex, binHz).hz,
      amp: lobeAmplitude(amplitudes, notchIndex),
    }
    : { hz: 0, amp: 0 };
  // Sidelobe leakage alone is not a 50 Hz reading.
  if (notch.amp < totalPeak * 1e-4) notch = { hz: 0, amp: 0 };
  if (!hasBandSignal) reference = Math.max(reference, totalAmp, notch.amp, dominant.amp);

  const db = new Float64Array(bins);
  for (let k = 0; k < bins; k += 1) db[k] = amplitudeToDb(amplitudes[k], reference);

  // Parseval: one-sided amplitude squares carry half power except DC/Nyquist.
  // Hann's equivalent noise bandwidth of 1.5 bins restores the time-domain RMS.
  let power = 0;
  for (let k = 1; k < bins; k += 1) {
    if (freqs[k] < 52 || freqs[k] > rate / 2) continue;
    power += (k === size / 2 ? 1 : 0.5) * amplitudes[k] ** 2;
  }
  const highFreqRms = power > 0 ? Math.sqrt(power / 1.5) : 0;

  return {
    ready: true,
    fftSize: size,
    fs: rate,
    sampleCount: size,
    collected: size,
    required: size,
    binHz,
    duration: size / rate,
    freqs,
    amplitudes,
    db,
    dbReference: reference,
    dominantHz: hasSignal ? dominant.hz : 0,
    dominantAmp: hasSignal ? dominant.amp : 0,
    dominantDb: amplitudeToDb(hasSignal ? dominant.amp : 0, reference),
    notch50Hz: notch.hz,
    notch50Amp: notch.amp,
    notch50Db: amplitudeToDb(notch.amp, reference),
    highFreqRms,
  };
}

/** Responsive, throttled spectrum canvas with the same lifecycle discipline
 *  as ECGChart: DPR-aware sizing, ResizeObserver, pause and destroy. */
export class SpectrumChart {
  constructor(canvas, {
    fftSize = DEFAULT_FFT_SIZE, scale = 'db', interval = COMPUTE_INTERVAL_MS, onSpectrum = null,
  } = {}) {
    if (!canvas || typeof canvas.getContext !== 'function') {
      throw new TypeError('SpectrumChart requires a canvas element.');
    }
    this.canvas = canvas;
    this.context = canvas.getContext('2d');
    this.fftSize = normalizeSpectrumSize(fftSize);
    this.scale = scale === 'linear' ? 'linear' : 'db';
    this.interval = Math.max(100, number(interval) ?? COMPUTE_INTERVAL_MS);
    this.onSpectrum = typeof onSpectrum === 'function' ? onSpectrum : () => {};
    this.fs = null;
    this.paused = false;
    this._samples = [];
    this._endT = null;
    this._metrics = null;
    this._lastComputeAt = null;
    this._forceCompute = true;
    this._dirty = true;
    this._destroyed = false;
    this._width = 0;
    this._height = 0;
    this._ratio = 1;
    this._frame = null;
    this._layout = null;
    this._document = canvas.ownerDocument || globalThis.document;
    this._tick = this._tick.bind(this);
    this._resize = this._resize.bind(this);
    this._visibilityChanged = this._visibilityChanged.bind(this);
    this._document?.addEventListener('visibilitychange', this._visibilityChanged);
    this._observer = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(this._resize) : null;
    this._observer?.observe(canvas);
    if (!this._observer && typeof window !== 'undefined') {
      window.addEventListener('resize', this._resize);
    }
    this._resize();
  }

  /** Append a decoded packet. Invalid values and clock gaps break continuity. */
  push({ t0, fs, samples } = {}) {
    if (this._destroyed) return false;
    const rate = number(fs);
    if (rate === null || rate <= 0 || rate > 100000) return false;
    if (!Array.isArray(samples) && !ArrayBuffer.isView(samples)) return false;
    if (typeof samples.length !== 'number' || !samples.length) return false;
    if (this.fs !== null && this.fs !== rate) this._clearData();
    this.fs = rate;
    const start = number(t0);
    if (start !== null && this._endT !== null && Math.abs(start - this._endT) > 1.5 / rate) {
      // A lost packet or restarted clock must not be stitched into one window.
      this._samples.push(null);
    }
    for (const value of samples) this._samples.push(validSample(value) ? Number(value) : null);
    this._endT = start === null ? null : start + (samples.length - 1) / rate;
    const capacity = Math.max(this.fftSize * 4, 2048);
    if (this._samples.length > capacity) {
      this._samples.splice(0, this._samples.length - capacity);
    }
    if (!this.paused) {
      this._dirty = true;
      this._schedule();
    }
    return true;
  }

  /** Replace the analysis window with a server backlog. */
  setSnapshot(blocks = []) {
    if (this._destroyed) return;
    this.reset();
    for (const block of Array.isArray(blocks) ? blocks : []) this.push(block);
    this._dirty = true;
    this._schedule();
  }

  reset() {
    if (this._destroyed) return;
    this._clearData();
    this._dirty = true;
    this._forceCompute = true;
    this._schedule();
  }

  setScale(scale) {
    if (this._destroyed) return;
    const next = scale === 'linear' ? 'linear' : 'db';
    if (next === this.scale) return;
    this.scale = next;
    this._dirty = true;
    this._forceCompute = true;
    this._schedule();
  }

  setFftSize(size) {
    if (this._destroyed) return;
    const next = normalizeSpectrumSize(size);
    if (next === this.fftSize) return;
    this.fftSize = next;
    this._metrics = null;
    this._lastComputeAt = null;
    this._dirty = true;
    this._forceCompute = true;
    this._schedule();
  }

  setPaused(paused) {
    if (this._destroyed) return;
    const next = Boolean(paused);
    if (next === this.paused) return;
    this.paused = next;
    if (next) {
      if (this._frame !== null) cancelAnimationFrame(this._frame);
      this._frame = null;
      this._dirty = false;
    } else {
      this._dirty = true;
      this._forceCompute = true;
      this._schedule();
    }
  }

  getMetrics() {
    return this._metrics;
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    if (this._frame !== null) cancelAnimationFrame(this._frame);
    this._frame = null;
    this._observer?.disconnect();
    if (!this._observer && typeof window !== 'undefined') {
      window.removeEventListener('resize', this._resize);
    }
    this._document?.removeEventListener('visibilitychange', this._visibilityChanged);
    this._samples = [];
    this._metrics = null;
  }

  _clearData() {
    this._samples = [];
    this.fs = null;
    this._endT = null;
    this._metrics = null;
    this._lastComputeAt = null;
  }

  _invalidateLayout() {
    this._layout = null;
  }

  _visibilityChanged() {
    if (this._destroyed) return;
    if (this._document?.hidden) {
      if (this._frame !== null) cancelAnimationFrame(this._frame);
      this._frame = null;
    } else if (!this.paused) {
      this._dirty = true;
      this._schedule();
    }
  }

  _resize() {
    if (this._destroyed) return;
    const bounds = this.canvas.getBoundingClientRect();
    this._width = Math.max(0, bounds.width);
    this._height = Math.max(0, bounds.height);
    this._ratio = clamp(globalThis.devicePixelRatio || 1, 1, 3);
    const width = Math.round(this._width * this._ratio);
    const height = Math.round(this._height * this._ratio);
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    this._invalidateLayout();
    this._dirty = true;
    this._forceCompute = true;
    this._schedule();
  }

  _schedule() {
    if (!this._destroyed && !this._document?.hidden && this._frame === null
      && typeof requestAnimationFrame === 'function') {
      this._frame = requestAnimationFrame(this._tick);
    }
  }

  _tick(now) {
    this._frame = null;
    if (this._destroyed || this._document?.hidden || !this._dirty) return;
    const stamp = Number.isFinite(now) ? now : performance.now();
    // A packet every 200 ms must not trigger an FFT every 200 ms. While the
    // throttle is active, keep one lightweight rAF pending until it expires.
    if (!this._forceCompute && this._lastComputeAt !== null
      && stamp < this._lastComputeAt + this.interval) {
      this._schedule();
      return;
    }
    this._dirty = false;
    this._forceCompute = false;
    this._compute(stamp);
  }

  _compute(now) {
    this._lastComputeAt = now;
    const result = computeSpectrum(this._samples, this.fs ?? 250, { fftSize: this.fftSize });
    this._metrics = result.ready ? result : null;
    if (this._width >= 30 && this._height >= 30 && this.context) this._draw(result);
    this.onSpectrum(result);
  }

  _getLayout() {
    if (this._layout) return this._layout;
    const width = this._width;
    const height = this._height;
    const left = width < 440 ? 38 : 45;
    const right = 12;
    const top = 18;
    const bottom = 24;
    this._layout = {
      left, right, top, bottom,
      plotWidth: Math.max(1, width - left - right),
      plotHeight: Math.max(1, height - top - bottom),
    };
    return this._layout;
  }

  _xTicks(xMax) {
    const ticks = [];
    for (let value = 0; value <= xMax + 0.001; value += 25) ticks.push(value);
    if (ticks.at(-1) < xMax - 0.001) ticks.push(xMax);
    return ticks;
  }

  _yRange(result) {
    if (this.scale === 'db') return { min: DB_MIN, max: 0, ticks: [0, -10, -20, -30, -40, -50, -60, -70] };
    let peak = result?.ready ? 0 : 1;
    if (result?.ready) {
      for (let k = 1; k < result.amplitudes.length; k += 1) {
        peak = Math.max(peak, result.amplitudes[k]);
      }
    }
    peak = Math.max(peak, 1);
    const rough = peak / 4;
    const magnitude = 10 ** Math.floor(Math.log10(rough));
    const step = [1, 2, 2.5, 5, 10].map((value) => value * magnitude).find((value) => value >= rough) || magnitude * 10;
    const max = step * 4;
    return { min: 0, max, ticks: [0, step, step * 2, step * 3, max] };
  }

  _formatTick(value, step) {
    if (Math.abs(value - Math.round(value)) < 1e-9) return String(Math.round(value));
    const digits = step < 1 ? Math.min(3, Math.ceil(-Math.log10(step)) + 1) : 1;
    return Number(value.toFixed(digits)).toString();
  }

  _drawGrid(ctx, layout, xMax, yRange, xTicks) {
    const { left, top, plotWidth, plotHeight } = layout;
    ctx.fillStyle = '#fefcfc';
    ctx.fillRect(left, top, plotWidth, plotHeight);

    const bandStart = left + 0.5 / xMax * plotWidth;
    const bandEnd = left + Math.min(40, xMax) / xMax * plotWidth;
    if (bandEnd > bandStart) {
      ctx.fillStyle = 'rgba(33, 123, 112, .05)';
      ctx.fillRect(bandStart, top, bandEnd - bandStart, plotHeight);
      if (plotWidth >= 460) {
        ctx.fillStyle = 'rgba(33, 123, 112, .58)';
        ctx.font = `9px ${FONT}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText('心电有效频带 0.5–40 Hz', bandStart + 5, top + 5);
      }
    }

    ctx.lineWidth = 0.65;
    for (const tick of xTicks) {
      const px = left + tick / xMax * plotWidth;
      ctx.strokeStyle = tick === 0 || tick === xMax ? '#e6dbda' : '#f1e9e8';
      ctx.beginPath();
      ctx.moveTo(px, top);
      ctx.lineTo(px, top + plotHeight);
      ctx.stroke();
    }
    const { min, max } = yRange;
    for (const tick of yRange.ticks) {
      const py = top + (max - tick) / Math.max(1e-9, max - min) * plotHeight;
      ctx.strokeStyle = tick === 0 ? '#e6dbda' : '#f1e9e8';
      ctx.beginPath();
      ctx.moveTo(left, py);
      ctx.lineTo(left + plotWidth, py);
      ctx.stroke();
    }

    ctx.font = `11px ${FONT}`;
    ctx.fillStyle = '#879392';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const tick of yRange.ticks) {
      const py = top + (max - tick) / Math.max(1e-9, max - min) * plotHeight;
      ctx.fillText(this._formatTick(tick, yRange.ticks[1] - yRange.ticks[0]), left - 7, py);
    }
    ctx.textAlign = 'left';
    ctx.font = `10px ${FONT}`;
    ctx.fillText(this.scale === 'db' ? 'dB' : '码值', 3, 10);
    ctx.font = `11px ${FONT}`;
    ctx.textBaseline = 'top';
    for (let index = 0; index < xTicks.length; index += 1) {
      const tick = xTicks[index];
      ctx.textAlign = index === 0 ? 'left' : index === xTicks.length - 1 ? 'right' : 'center';
      ctx.fillText(index === xTicks.length - 1 ? `${this._formatTick(tick, 1)} Hz` : this._formatTick(tick, 1),
        left + tick / xMax * plotWidth, top + plotHeight + 9);
    }
  }

  _drawMarkers(ctx, layout, xMax) {
    const { left, top, plotWidth, plotHeight } = layout;
    const marker = (hz, color, dash, label) => {
      if (hz > xMax) return;
      const px = left + hz / xMax * plotWidth;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.1;
      ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.moveTo(px, top);
      ctx.lineTo(px, top + plotHeight);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = color;
      ctx.font = `10px ${FONT}`;
      ctx.textBaseline = 'top';
      ctx.textAlign = px > left + plotWidth - 34 ? 'right' : 'left';
      ctx.fillText(label, px + (ctx.textAlign === 'right' ? -3 : 3), top + 3);
    };
    marker(100, 'rgba(175, 123, 48, .34)', [2, 5], '100 Hz');
    marker(50, MARKER, [4, 4], '50 Hz');
  }

  _draw(result) {
    const ctx = this.context;
    const layout = this._getLayout();
    const { left, top, plotWidth, plotHeight } = layout;
    const xMax = (result?.fs ?? this.fs ?? 250) / 2;
    const yRange = this._yRange(result);
    const xTicks = this._xTicks(xMax);
    ctx.setTransform(this._ratio, 0, 0, this._ratio, 0, 0);
    ctx.clearRect(0, 0, this._width, this._height);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, this._width, this._height);
    this._drawGrid(ctx, layout, xMax, yRange, xTicks);

    const x = (hz) => left + hz / xMax * plotWidth;
    const y = (value) => top + (yRange.max - clamp(value, yRange.min, yRange.max))
      / Math.max(1e-9, yRange.max - yRange.min) * plotHeight;
    if (result?.ready) {
      const startIndex = Math.max(1, Math.ceil(0.5 / result.binHz));
      const curve = (close) => {
        ctx.beginPath();
        let started = false;
        for (let k = startIndex; k < result.freqs.length; k += 1) {
          const px = x(result.freqs[k]);
          const py = y(this.scale === 'db' ? result.db[k] : result.amplitudes[k]);
          if (started) ctx.lineTo(px, py);
          else { ctx.moveTo(px, py); started = true; }
        }
        if (close && started) {
          ctx.lineTo(x(result.freqs.at(-1)), top + plotHeight);
          ctx.lineTo(x(result.freqs[startIndex]), top + plotHeight);
          ctx.closePath();
        }
        return started;
      };
      ctx.save();
      ctx.beginPath();
      ctx.rect(left, top, plotWidth, plotHeight);
      ctx.clip();
      if (curve(true)) {
        const gradient = ctx.createLinearGradient(0, top, 0, top + plotHeight);
        gradient.addColorStop(0, 'rgba(33, 123, 112, .20)');
        gradient.addColorStop(1, 'rgba(33, 123, 112, .01)');
        ctx.fillStyle = gradient;
        ctx.fill();
      }
      if (curve(false)) {
        ctx.strokeStyle = TRACE;
        ctx.lineWidth = 1.6;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.stroke();
      }
      ctx.restore();
    }
    this._drawMarkers(ctx, layout, xMax);

    if (!result?.ready) {
      const seconds = ((result?.fftSize ?? this.fftSize) / (result?.fs ?? this.fs ?? 250)).toFixed(1);
      const text = `正在积累采样，约 ${seconds} 秒后显示频谱`;
      const detail = `已收集 ${result?.collected ?? 0} / ${result?.fftSize ?? this.fftSize} 点`;
      ctx.fillStyle = 'rgba(254, 252, 252, .94)';
      const boxWidth = Math.min(260, plotWidth - 8);
      ctx.fillRect(left + (plotWidth - boxWidth) / 2, top + plotHeight / 2 - 27, boxWidth, 54);
      ctx.fillStyle = '#879392';
      ctx.font = `12px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, left + plotWidth / 2, top + plotHeight / 2 - 9);
      ctx.font = `10px ${FONT}`;
      ctx.fillStyle = '#a0aca7';
      ctx.fillText(detail, left + plotWidth / 2, top + plotHeight / 2 + 11);
    } else if (this.paused) {
      ctx.fillStyle = 'rgba(255, 255, 255, .9)';
      ctx.fillRect(left + plotWidth - 58, top + 4, 52, 20);
      ctx.fillStyle = '#8b9991';
      ctx.font = `10px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('已暂停', left + plotWidth - 32, top + 14);
    }
  }
}
