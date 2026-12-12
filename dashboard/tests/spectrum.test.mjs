import test from 'node:test';
import assert from 'node:assert/strict';
import { SpectrumChart, computeSpectrum } from '../dashboard/assets/spectrum.js';
import { DemoClient, generateWave } from '../dashboard/assets/demo.js';

const FS = 250;
const TAU = Math.PI * 2;
const close = (actual, expected, tolerance, label = 'value') => {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label}: ${actual} should equal ${expected} ± ${tolerance}`);
};
const finite = (values) => [...values].every(Number.isFinite);

function sine(freq, amplitude, { seconds = 5, fs = FS, dc = 2048, phase = 0 } = {}) {
  return Array.from({ length: Math.round(fs * seconds) },
    (_, index) => dc + amplitude * Math.sin(TAU * freq * index / fs + phase));
}

/** Deterministic 2D canvas that records pixels-free draw calls and rAF time. */
function display(t, { width = 900, height = 240, ratio = 2 } = {}) {
  let now = 0;
  let nextId = 0;
  const queued = new Map();
  const listeners = new Map();
  const observers = [];
  const text = [];
  const strokes = [];
  let clears = 0;
  const original = new Map();

  class Context {
    constructor(canvas) { this.canvas = canvas; this.path = []; }
    setTransform() {}
    clearRect() { clears += 1; }
    fillRect() {}
    beginPath() { this.path = []; }
    closePath() {}
    rect() {}
    clip() {}
    moveTo(x, y) { this.path.push(['M', x, y]); }
    lineTo(x, y) { this.path.push(['L', x, y]); }
    stroke(path) { strokes.push({ path: path || { commands: [...this.path] } }); }
    fill() {}
    save() {}
    restore() {}
    setLineDash() {}
    createLinearGradient() { return { addColorStop() {} }; }
    fillText(value, x, y) { text.push({ value: String(value), x, y }); }
    measureText(value) { return { width: String(value).length * 6 }; }
  }

  class Canvas {
    constructor() {
      this.width = 0;
      this.height = 0;
      this.bounds = { width, height };
      this.ownerDocument = document;
      this.context = new Context(this);
    }
    getContext() { return this.context; }
    getBoundingClientRect() { return this.bounds; }
  }

  const document = {
    hidden: false,
    addEventListener(type, handler) { listeners.set(type, handler); },
    removeEventListener(type, handler) { if (listeners.get(type) === handler) listeners.delete(type); },
    createElement() { return new Canvas(); },
  };
  class Observer {
    constructor(callback) { this.callback = callback; this.connected = false; observers.push(this); }
    observe() { this.connected = true; }
    disconnect() { this.connected = false; }
  }

  const replacements = {
    performance: { now: () => now },
    requestAnimationFrame: (callback) => { const id = ++nextId; queued.set(id, callback); return id; },
    cancelAnimationFrame: (id) => queued.delete(id),
    devicePixelRatio: ratio,
    document,
    ResizeObserver: Observer,
  };
  for (const [name, value] of Object.entries(replacements)) {
    original.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const canvas = new Canvas();
  const charts = [];
  t.after(() => {
    for (const chart of charts) chart.destroy();
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });

  return {
    canvas, text, strokes, observers, listeners,
    chart(options) { const chart = new SpectrumChart(canvas, options); charts.push(chart); return chart; },
    get pending() { return queued.size; },
    get clears() { return clears; },
    get now() { return now; },
    frame(time) {
      now = time;
      const callbacks = [...queued.values()];
      queued.clear();
      for (const callback of callbacks) callback(time);
      return callbacks.length;
    },
    resize(nextWidth = width + 100, nextHeight = height + 20) {
      canvas.bounds = { width: nextWidth, height: nextHeight };
      observers[0].callback();
    },
    visibility(hidden) { document.hidden = hidden; listeners.get('visibilitychange')?.(); },
  };
}

test('Hann FFT resolves 10 Hz with a DC offset and a 0 dB ECG reference', () => {
  for (const fftSize of [512, 1024]) {
    const result = computeSpectrum(sine(10, 200), FS, { fftSize });
    assert.equal(result.ready, true);
    assert.equal(result.fftSize, fftSize);
    assert.equal(result.collected, fftSize);
    close(result.binHz, FS / fftSize, 1e-12, 'bin width');
    close(result.duration, fftSize / FS, 1e-12, 'window duration');
    close(result.freqs[result.freqs.length - 1], FS / 2, 1e-12, 'Nyquist');
    close(result.dominantHz, 10, 0.03, 'dominant frequency');
    close(result.dominantAmp, 200, 0.5, 'dominant amplitude');
    close(result.dominantDb, 0, 0.05, 'dominant dB');
    assert.ok(result.notch50Amp < 0.01, 'no mains peak');
    assert.equal(result.notch50Db, -120);
    assert.ok(result.highFreqRms < 0.01, 'a clean 10 Hz tone has no >52 Hz energy');
    assert.ok(finite(result.amplitudes) && finite(result.db) && finite(result.freqs));
  }
});

test('pure 50 Hz and 100 Hz tones report accurate notch and high-frequency energy', () => {
  const mains = computeSpectrum(sine(50, 120), FS, { fftSize: 512 });
  assert.equal(mains.ready, true);
  assert.equal(mains.dominantHz, 0, 'mains-only leakage is not reported as an ECG dominant tone');
  close(mains.notch50Hz, 50, 0.03, '50 Hz peak');
  close(mains.notch50Amp, 120, 0.5, '50 Hz amplitude');
  close(mains.notch50Db, 0, 0.05, '50 Hz is the 0 dB reference');

  const high = computeSpectrum(sine(100, 100), FS, { fftSize: 512 });
  assert.equal(high.ready, true);
  close(high.highFreqRms, 100 / Math.SQRT2, 0.1, '100 Hz RMS');
  assert.equal(high.notch50Amp, 0);
  close(high.dbReference, 100, 0.5, 'overall peak reference');
});

test('50 Hz and 117.4 Hz interference collapses after filtering', () => {
  const clean = sine(10, 200);
  const mixed = clean.map((value, index) => value
    + 12 * Math.sin(TAU * 50 * index / FS)
    + 8 * Math.sin(TAU * 117.4 * index / FS));
  const before = computeSpectrum(mixed, FS, { fftSize: 1024 });
  const after = computeSpectrum(clean, FS, { fftSize: 1024 });
  assert.equal(before.ready, true);
  assert.equal(after.ready, true);
  close(before.dominantHz, 10, 0.05, 'ECG dominant survives interference');
  close(before.notch50Amp, 12, 0.3, '50 Hz interference amplitude');
  assert.ok(before.notch50Db > -30 && before.notch50Db < -20, `mains dB was ${before.notch50Db}`);
  assert.ok(after.notch50Amp < before.notch50Amp * 0.01);
  assert.ok(after.notch50Db < before.notch50Db - 30);
  assert.ok(after.highFreqRms < before.highFreqRms * 0.05,
    `high-frequency RMS ${before.highFreqRms} -> ${after.highFreqRms}`);
  close(before.highFreqRms, 8 / Math.SQRT2, 0.1, '117.4 Hz RMS');
});

test('silent, constant, short and null-containing windows stay finite and never throw', () => {
  const short = computeSpectrum(Array(100).fill(2048), FS, { fftSize: 512 });
  assert.equal(short.ready, false);
  assert.equal(short.collected, 100);
  assert.equal(short.required, 512);
  assert.equal(short.sampleCount, 100);

  const empty = computeSpectrum([], FS);
  assert.equal(empty.ready, false);
  assert.equal(empty.collected, 0);

  for (const values of [Array(600).fill(0), Array(600).fill(2048)]) {
    const result = computeSpectrum(values, FS, { fftSize: 512 });
    assert.equal(result.ready, true);
    assert.equal(result.dominantHz, 0);
    assert.equal(result.dominantAmp, 0);
    assert.equal(result.notch50Amp, 0);
    assert.equal(result.highFreqRms, 0);
    assert.equal(result.notch50Db, -120);
    assert.ok(finite(result.amplitudes) && finite(result.db));
  }

  const nullGap = computeSpectrum([...Array(300).fill(2048), null, ...Array(600).fill(2048)], FS);
  assert.equal(nullGap.ready, true, 'the recent contiguous run is long enough');
  assert.ok(finite(nullGap.db));

  const trailingNull = computeSpectrum([...Array(600).fill(2048), null], FS);
  assert.equal(trailingNull.ready, false);
  assert.equal(trailingNull.collected, 0, 'a gap at the live edge restarts accumulation');

  for (const invalid of [null, undefined, 42, 'samples', new Float64Array(0)]) {
    assert.equal(computeSpectrum(invalid, FS).ready, false);
  }
  for (const rate of [0, -1, NaN, Infinity, null, '']) {
    assert.equal(computeSpectrum(Array(600).fill(2048), rate).ready, false);
  }
  assert.equal(computeSpectrum(Array(600).fill(2048), FS, { fftSize: 3 }).fftSize, 512,
    'unsupported FFT sizes fall back to 512');
});

test('SpectrumChart draws both scales, throttles FFT work, freezes and resets', (t) => {
  const h = display(t);
  const results = [];
  const chart = h.chart({
    fftSize: 512,
    scale: 'db',
    interval: 400,
    onSpectrum: (result) => results.push(result),
  });
  assert.equal(h.canvas.width, 1800, 'DPR-scaled backing store');
  assert.equal(h.canvas.height, 480);
  assert.equal(h.observers[0].connected, true);
  assert.equal(h.pending, 1, 'the accumulating hint is scheduled immediately');

  h.frame(0);
  assert.equal(results.length, 1);
  assert.equal(results[0].ready, false);
  assert.equal(results[0].collected, 0);
  assert.ok(h.text.some(({ value }) => value.includes('正在积累采样，约 2.0 秒后显示频谱')));
  assert.ok(h.text.some(({ value }) => value.includes('0 / 512')));

  chart.push({ fs: FS, samples: sine(10, 200, { seconds: 3 }) });
  h.frame(100);
  assert.equal(results.length, 1, 'a 100 ms packet cannot force a new FFT');
  assert.equal(h.pending, 1, 'the throttled frame stays scheduled');

  h.frame(420);
  assert.equal(results.length, 2);
  assert.equal(results[1].ready, true);
  close(chart.getMetrics().dominantHz, 10, 0.03);
  const labels = h.text.map(({ value }) => value).join(' ');
  assert.match(labels, /50 Hz/);
  assert.match(labels, /100 Hz/);
  assert.match(labels, /dB/);
  assert.match(labels, /125 Hz/);

  chart.setScale('linear');
  h.frame(430);
  const linearText = h.text.slice(-30).map(({ value }) => value).join(' ');
  assert.match(linearText, /码值/);
  assert.equal(chart.scale, 'linear');

  const computed = results.length;
  chart.setPaused(true);
  assert.equal(h.pending, 0, 'pausing cancels pending redraws');
  chart.push({ fs: FS, samples: sine(10, 200, { seconds: 1 }) });
  h.frame(1200);
  assert.equal(results.length, computed, 'pause freezes the displayed spectrum');
  assert.equal(h.pending, 0);

  chart.setPaused(false);
  h.frame(1300);
  assert.equal(results.length, computed + 1, 'resume recomputes from buffered samples');
  assert.equal(chart.getMetrics().ready, true);

  chart.setFftSize(1024);
  assert.equal(chart.getMetrics(), null);
  h.frame(1400);
  assert.equal(chart.getMetrics(), null, 'the shorter history cannot fill a 1024-point window');
  chart.push({ fs: FS, samples: sine(10, 200, { seconds: 2 }) });
  h.frame(1900);
  assert.equal(chart.getMetrics().fftSize, 1024);
  assert.equal(chart.getMetrics().ready, true);

  chart.reset();
  h.frame(2000);
  assert.equal(chart.getMetrics(), null);
  assert.equal(results.at(-1).ready, false);
  assert.ok(h.text.slice(-8).some(({ value }) => value.includes('正在积累采样')));
  assert.equal(h.pending, 0);
});

test('SpectrumChart ignores hidden tabs, resumes on visibility, and releases resources on destroy', (t) => {  const h = display(t, { width: 700, height: 200, ratio: 1 });
  const results = [];
  const chart = h.chart({ interval: 400, onSpectrum: (result) => results.push(result) });
  chart.push({ fs: FS, samples: sine(10, 200) });
  h.frame(0);
  assert.equal(results.at(-1).ready, true);
  h.visibility(true);
  assert.equal(h.pending, 0);
  chart.push({ fs: FS, samples: sine(10, 200, { seconds: 1 }) });
  assert.equal(h.pending, 0, 'hidden tabs do not schedule work');
  h.visibility(false);
  assert.equal(h.pending, 1, 'returning to the tab resumes once');
  h.frame(500);
  assert.equal(results.length, 2);

  h.resize(820, 220);
  assert.equal(h.canvas.width, 820);
  assert.equal(h.canvas.height, 220);
  h.frame(1000);
  assert.ok(h.text.slice(-20).some(({ value }) => value.includes('50 Hz')));

  assert.equal(chart.push({ fs: FS, samples: [2048] }), true);
  chart.destroy();
  assert.equal(h.pending, 0);
  assert.equal(h.observers[0].connected, false);
  assert.equal(h.listeners.size, 0);
  assert.equal(chart.push({ fs: FS, samples: [2048] }), false, 'destroyed charts reject data');
  chart.setScale('linear');
  chart.setFftSize(1024);
  chart.setPaused(false);
  chart.reset();
  assert.equal(h.pending, 0, 'destroyed charts cannot restart');
});

test('SpectrumChart breaks the analysis window across a packet-time gap', (t) => {
  const h = display(t, { width: 800, height: 220 });
  const results = [];
  const chart = h.chart({ fftSize: 512, interval: 400, onSpectrum: (result) => results.push(result) });
  chart.push({ t0: 0, fs: FS, samples: Array(512).fill(2048) });
  h.frame(0);
  assert.equal(results.at(-1).ready, true);
  chart.push({ t0: 10, fs: FS, samples: Array(100).fill(2048) });
  h.frame(450);
  assert.equal(results.at(-1).ready, false, 'samples from both sides of a lost interval are never joined');
  assert.equal(results.at(-1).collected, 100);
});

test('demo notch configuration drives ecg_flags and visible 50 Hz energy', async () => {
  const filtered = computeSpectrum(generateWave(FS, 5, 0, 72, { notch: true }), FS, { fftSize: 1024 });
  const raw = computeSpectrum(generateWave(FS, 5, 0, 72, { notch: false }), FS, { fftSize: 1024 });
  assert.ok(filtered.ready && raw.ready);
  assert.ok(raw.notch50Amp > filtered.notch50Amp * 4,
    `50 Hz amplitude ${filtered.notch50Amp} -> ${raw.notch50Amp}`);
  assert.ok(raw.highFreqRms > filtered.highFreqRms * 1.3,
    `high-frequency RMS ${filtered.highFreqRms} -> ${raw.highFreqRms}`);

  const demo = new DemoClient();
  try {
    assert.ok(demo._snapshot('ecg-01').vitals.ecg_flags & 0x04, 'enabled notch sets ECG_FLAG_NOTCH');
    await demo.updateConfig('ecg-01', { notch_50hz: false });
    assert.equal(demo._snapshot('ecg-01').config_shadow.desired.notch_50hz, false);
    assert.equal(demo._snapshot('ecg-01').vitals.ecg_flags & 0x04, 0, 'disabled notch clears the flag');
  } finally {
    demo.close();
  }
});
