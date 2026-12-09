import test from 'node:test';
import assert from 'node:assert/strict';
import { ECGChart, accEnvelopeChart, adcToVoltage, sparkline, trendChart } from '../dashboard/assets/charts.js';
import { DemoClient } from '../dashboard/assets/demo.js';

const close = (actual, expected, tolerance = 1e-9) => {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} should equal ${expected} ± ${tolerance}`);
};

/** A deterministic display clock and recorded Canvas calls, not a GPU benchmark. */
function display(t, { ratio = 1, width = 900, height = 300, drawCost = 0, path2D = true, timers = false } = {}) {
  let now = 0;
  let nextId = 0;
  const queued = new Map();
  const canvases = [];
  const paths = [];
  const listeners = new Map();
  const observers = [];
  const charts = [];
  const cleanups = [];
  const jobs = new Map();
  let timerId = 0;
  const original = new Map();

  class Context {
    constructor(canvas) {
      this.canvas = canvas;
      this.text = [];
      this.strokes = [];
      this.path = [];
      this.transform = [0, 0];
      this.stack = [];
      this.clears = 0;
      this.images = 0;
    }
    setTransform() { this.transform = [0, 0]; }
    clearRect() { this.clears += 1; }
    fillRect() {}
    beginPath() { this.path = []; }
    rect() {}
    clip() {}
    moveTo(x, y) { this.path.push(['M', x, y]); }
    lineTo(x, y) { this.path.push(['L', x, y]); }
    fillText(value, x, y) { this.text.push({ value, x, y }); }
    drawImage() { this.images += 1; }
    save() { this.stack.push([...this.transform]); }
    restore() { this.transform = this.stack.pop(); }
    translate(x, y) { this.transform[0] += x; this.transform[1] += y; }
    stroke(path) {
      this.strokes.push({ path: path || { commands: [...this.path] }, translation: [...this.transform] });
      if (this.canvas === canvases[0]) now += drawCost;
    }
  }

  class Canvas {
    constructor(w = width, h = height) {
      this.width = 0;
      this.height = 0;
      this.bounds = { width: w, height: h };
      this.ownerDocument = document;
      this.context = new Context(this);
      canvases.push(this);
    }
    getContext() { return this.context; }
    getBoundingClientRect() { return this.bounds; }
  }

  const document = {
    hidden: false,
    addEventListener(type, handler) { listeners.set(type, handler); },
    removeEventListener(type, handler) { if (listeners.get(type) === handler) listeners.delete(type); },
    createElement() { return new Canvas(1, 1); },
  };
  class RecordedPath {
    constructor() { this.commands = []; paths.push(this); }
    moveTo(x, y) { this.commands.push(['M', x, y]); }
    lineTo(x, y) { this.commands.push(['L', x, y]); }
  }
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
    Path2D: path2D ? RecordedPath : undefined,
    OffscreenCanvas: Canvas,
  };
  if (timers) {
    const schedule = (callback, delay, repeat) => {
      const id = ++timerId;
      jobs.set(id, { at: now + delay, callback, repeat });
      return id;
    };
    Object.assign(replacements, {
      setTimeout: (callback, delay = 0) => schedule(callback, delay, 0),
      clearTimeout: (id) => jobs.delete(id),
      setInterval: (callback, delay) => schedule(callback, delay, delay),
      clearInterval: (id) => jobs.delete(id),
    });
  }
  for (const [name, value] of Object.entries(replacements)) {
    original.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  t.after(() => {
    for (const cleanup of cleanups) cleanup();
    for (const chart of charts) chart.destroy();
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });

  const canvas = new Canvas();
  return {
    canvas, canvases, paths, observers, listeners,
    chart(options) { const chart = new ECGChart(canvas, options); charts.push(chart); return chart; },
    cleanup(callback) { cleanups.push(callback); },
    get now() { return now; },
    get pending() { return queued.size; },
    time(time) { assert.ok(time >= now - 1e-8, 'test clock moves forwards'); now = time; },
    advance(time) {
      while (true) {
        let next = null;
        for (const [id, job] of jobs) if (job.at <= time && (!next || job.at < next.job.at)) next = { id, job };
        if (!next) break;
        this.time(Math.max(now, next.job.at));
        if (next.job.repeat) next.job.at += next.job.repeat;
        else jobs.delete(next.id);
        next.job.callback();
      }
      this.time(time);
    },
    frame(time, timestamp = time) {
      this.time(time);
      const callbacks = [...queued.values()];
      queued.clear();
      for (const callback of callbacks) callback(timestamp);
      return callbacks.length;
    },
    visibility(hidden) { document.hidden = hidden; listeners.get('visibilitychange')?.(); },
    resize(w, h) { canvas.bounds = { width: w, height: h }; observers[0].callback(); },
  };
}

const packet = (index, value = 2048) => ({ t0: index * 0.2, fs: 250, samples: new Uint16Array(50).fill(value) });

function play(display, chart, { hz, seconds, arrivals }) {
  const pending = arrivals.map((at, index) => ({ at, index }));
  let packetIndex = 0;
  for (let frame = 0; frame <= Math.round(hz * seconds); frame += 1) {
    const at = frame * 1000 / hz;
    while (packetIndex < pending.length && pending[packetIndex].at <= at + 1e-8) {
      const input = pending[packetIndex++];
      display.time(input.at);
      chart.push(packet(input.index));
    }
    display.frame(at);
  }
}

// A fixed first packet at t0=0 keeps path coordinates stable in these <12 s runs.
function displayedEnds(display, seconds = 5) {
  const left = display.canvas.bounds.width < 420 ? 42 : 48;
  const pxPerSecond = (display.canvas.bounds.width - left - 14) / seconds;
  return display.canvas.context.strokes.map(({ translation }) => seconds - (translation[0] - left) / pxPerSecond);
}

test('12-bit ADC values map to ADC-pin volts, including both endpoints and midpoint', () => {
  assert.equal(adcToVoltage(0), 0);
  assert.equal(adcToVoltage(4095), 3.3);
  assert.equal(adcToVoltage(2047.5), 1.65);
  close(adcToVoltage(2048), 1.6504029304029304);
  for (const invalid of [null, undefined, '', NaN, Infinity, -1, 4096, 65535]) {
    assert.equal(adcToVoltage(invalid), null);
  }
});

for (const replay of [false, true]) {
  test(`${replay ? 'event replay' : 'live chart'} uses the full 0–3.3 V axis and actual voltage zoom ticks`, (t) => {
    const h = display(t);
    const chart = h.chart({ live: false });
    const block = { t0: 0, fs: 2, samples: [0, 2047.5, 4095] };
    if (replay) chart.setReplay(block);
    else chart.push(block);
    h.frame(0);
    const points = h.paths.at(-1).commands;
    assert.equal(points.length, 3);
    close(points[0][2], 273);
    close(points[1][2], 149);
    close(points[2][2], 25);
    const labels = h.canvases[1].context.text.map(({ value }) => value);
    assert.deepEqual(labels.slice(0, 4), ['0', '1.65', '3.3', 'V']);
    assert.ok(!labels.includes('ADC'));
    chart.setAmplitude(2);
    h.frame(10);
    const zoomLabels = h.canvases[1].context.text.slice(-10).map(({ value }) => value);
    assert.deepEqual(zoomLabels.slice(0, 4), ['0.825', '1.65', '2.475', 'V']);
    assert.equal(h.pending, 0, 'static views do not keep requesting frames');
  });
}

for (const hz of [120, 144]) {
  test(`${hz} Hz callbacks produce ${hz} draws per second without a 30 ms gate`, (t) => {
    const h = display(t, { drawCost: 0.125 });
    const chart = h.chart();
    play(h, chart, { hz, seconds: 2, arrivals: Array.from({ length: 11 }, (_, index) => index * 200) });
    const stats = chart.getStats();
    assert.equal(stats.frames, 2 * hz + 1);
    assert.equal(h.canvas.context.strokes.length, stats.frames);
    close(stats.fps, hz, 1e-7);
    close(stats.averageDrawMs, 0.125, 1e-7);
    close(stats.peakDrawMs, 0.125, 1e-7);
    assert.equal(h.canvases[1].context.clears, 1, 'static grid is rasterized once');
    assert.equal(h.paths.length, 11, 'waveform geometry is rebuilt once per packet, not per frame');
    assert.equal(h.canvas.context.images, 2 * hz + 1);
    const ends = displayedEnds(h);
    for (let index = 1; index < ends.length; index += 1) close(ends[index] - ends[index - 1], 1 / hz, 1e-7);
    t.diagnostic(`Synthetic ${hz} Hz: ${stats.frames} draws in 2 s including initial frame; measured callback cadence ${stats.fps.toFixed(2)} fps. This is not hardware/GPU throughput.`);
  });
}

test('jittered 200 ms packets scroll continuously without reversing, jumping or waiting for each packet', (t) => {
  const h = display(t);
  const chart = h.chart();
  const arrivals = [0, 225, 390, 645, 815, 985, 1210, 1425, 1590, 1840, 2005, 2200, 2390];
  play(h, chart, { hz: 120, seconds: 2.4, arrivals });
  const ends = displayedEnds(h);
  assert.equal(ends.length, 289);
  let minimum = Infinity, maximum = -Infinity;
  for (let index = 1; index < ends.length; index += 1) {
    const step = ends[index] - ends[index - 1];
    minimum = Math.min(minimum, step);
    maximum = Math.max(maximum, step);
    assert.ok(step > 0, 'a new packet never moves the viewport backwards or makes it stall');
    assert.ok(step >= 0.98 / 120 - 1e-9 && step <= 1.02 / 120 + 1e-9, 'motion is display-clock paced');
  }
  assert.ok(ends.at(-1) <= packet(12).t0 + 49 / 250, 'no unseen future sample is displayed');
  t.diagnostic(`Jitter regression: 289/289 frames rendered; device-time advance ${(minimum * 1000).toFixed(4)}–${(maximum * 1000).toFixed(4)} ms per 8.3333 ms display frame.`);
});

test('pause freezes the frame while ingesting data; resume returns to the current buffered window', (t) => {
  const h = display(t);
  const chart = h.chart();
  chart.push(packet(0));
  h.frame(0);
  h.frame(50);
  chart.setPaused(true);
  h.frame(60);
  const paused = h.canvas.context.strokes.at(-1);
  const draws = chart.getStats().frames;
  assert.equal(h.pending, 0);
  for (let index = 1; index <= 8; index += 1) {
    h.time(index * 200);
    chart.push(packet(index));
    assert.equal(h.pending, 0, 'incoming packets cannot animate a paused chart');
  }
  assert.equal(chart.getStats().frames, draws);
  assert.equal(chart.getStats().fps, 0);
  assert.equal(h.canvas.context.strokes.at(-1), paused);
  chart.setPaused(false);
  h.frame(1600);
  const end = displayedEnds(h).at(-1);
  close(end, 1.6 + 49 / 250 - 0.32);
  assert.equal(h.pending, 1);
  h.frame(1600 + 1000 / 120);
  assert.ok(displayedEnds(h).at(-1) > end);
});

test('missing packets and invalid values produce disconnected paths; a dry buffer stops animation', (t) => {
  const h = display(t);
  const chart = h.chart();
  chart.push({ t0: 0, fs: 250, samples: [1000, 2000, null, 2048] });
  h.frame(0);
  for (let frame = 1; frame <= 60; frame += 1) h.frame(frame * 1000 / 120);
  close(displayedEnds(h).at(-1), 3 / 250);
  assert.equal(h.pending, 0, 'no polling or redraw after the confirmed samples run out');
  assert.equal(chart.getStats().fps, 0);
  const draws = chart.getStats().frames;
  h.frame(800);
  assert.equal(chart.getStats().frames, draws);
  chart.push({ t0: 0.8, fs: 250, samples: [3000, 4096, 0, 4095] });
  h.frame(800 + 1000 / 120);
  const commands = h.paths.at(-1).commands;
  assert.equal(commands.filter(([command]) => command === 'M').length, 4,
    'null, packet loss and out-of-range ADC each break the trace');
  const moveTimes = commands.filter(([command]) => command === 'M').map(([, x]) => x / ((900 - 48 - 14) / 5));
  [0, 0.012, 0.8, 0.808].forEach((expected, index) => close(moveTimes[index], expected));
  const resumedEnd = displayedEnds(h).at(-1);
  assert.ok(resumedEnd > 0.012 && resumedEnd < 0.025, 'new data resumes from the frozen clock without jumping across the outage');
});

test('an outage beyond the retained buffer resumes near available data, not discarded history', (t) => {
  const h = display(t);
  const chart = h.chart();
  chart.push(packet(0));
  h.frame(0);
  h.frame(1000);
  assert.equal(h.pending, 0);
  h.time(20000);
  chart.push(packet(100));
  h.frame(20000);
  // The retained path's origin is now the new packet at device time 20 s.
  close(20 + displayedEnds(h).at(-1), 20 + 49 / 250 - 0.32);
  assert.equal(h.paths.at(-1).commands.filter(([command]) => command === 'M').length, 1);
  assert.equal(h.pending, 1);
});

test('an offline snapshot renders its final frame immediately and never plays its old buffer', (t) => {
  const h = display(t);
  const chart = h.chart({ streaming: false });
  const backlog = Array.from({ length: 50 }, (_, index) => packet(index));
  chart.setSnapshot(backlog, { streaming: false });
  h.frame(0);
  close(displayedEnds(h).at(-1), 9.996);
  assert.equal(h.pending, 0);
  const frames = chart.getStats().frames;
  h.frame(1000);
  assert.equal(chart.getStats().frames, frames, 'opening an offline page never starts a 320 ms animation');
  h.visibility(true);
  h.visibility(false);
  h.frame(2000);
  close(displayedEnds(h).at(-1), 9.996, 1e-8);
  assert.equal(h.pending, 0, 'returning to the tab cannot restart an offline trace');
  chart.setPaused(true);
  chart.setPaused(false);
  h.frame(3000);
  close(displayedEnds(h).at(-1), 9.996);
  assert.equal(h.pending, 0, 'the user pause button does not override device availability');
  chart.setSnapshot(backlog, { streaming: false });
  h.frame(4000);
  close(displayedEnds(h).at(-1), 9.996);
  assert.equal(h.pending, 0, 'rebuilding or expanding a static snapshot stays still');
  assert.equal(chart.getStats().fps, 0);
});

test('device disconnect freezes the visible frame and reconnect waits for fresh samples', (t) => {
  const h = display(t);
  const reports = [];
  const chart = h.chart({ onFrame: frame => reports.push(frame) });
  chart.setSnapshot(Array.from({ length: 50 }, (_, index) => packet(index)));
  h.frame(0);
  h.frame(50);
  const stoppedEnd = displayedEnds(h).at(-1);
  chart.setStreaming(false);
  h.frame(1000);
  close(displayedEnds(h).at(-1), stoppedEnd);
  assert.equal(h.pending, 0);
  chart.setStreaming(true);
  h.frame(2000);
  close(displayedEnds(h).at(-1), stoppedEnd);
  assert.equal(h.pending, 0, 'online telemetry alone cannot replay stale data');
  assert.equal(chart.push(packet(49)), false, 'the last cached packet is not fresh data');
  h.frame(3000);
  assert.equal(h.pending, 0);
  h.time(4000);
  assert.equal(chart.push(packet(90)), true);
  h.frame(4000);
  close(reports.at(-1).end, 18.196 - 0.32);
  assert.equal(h.pending, 1);
  const commands = h.paths.at(-1).commands;
  assert.equal(commands.filter(([command]) => command === 'M').length, 2,
    'rejoining the live edge preserves the real missing interval between both traces');
});

test('a restarted clock less than twelve seconds behind is accepted on reconnect', (t) => {
  const h = display(t);
  const reports = [];
  const chart = h.chart({ onFrame: frame => reports.push(frame) });
  chart.setSnapshot(Array.from({ length: 50 }, (_, index) => packet(index, 0)));
  h.frame(0);
  chart.setStreaming(false);
  h.frame(500);
  chart.setStreaming(true);
  h.time(1000);
  assert.equal(chart.push(packet(0, 4095)), true);
  h.frame(1000);
  close(reports.at(-1).end, 0.196 - 0.32);
  assert.ok(h.paths.at(-1).commands.every(([, , y]) => Math.abs(y - 25) < 1e-9),
    'samples from before the clock restart are never joined to the new boot');
  assert.equal(chart.push(packet(1, 4095)), true, 'fresh packets continue immediately instead of waiting for the old timestamp');
});

for (const seconds of [5, 10]) {
  test(`${seconds} s view retains its whole waveform after a time jump inside the twelve-second buffer`, (t) => {
    const h = display(t);
    const chart = h.chart({ seconds });
    chart.setSnapshot(Array.from({ length: 50 }, (_, index) => packet(index)));
    h.frame(0);
    h.frame(1000);
    // No offline telemetry is delivered: this also covers short outages or
    // lost telemetry. Old code kept an eight-second lag and cropped the trace
    // from the middle of the viewport when its buffer began to expire.
    let nextPacket = 0;
    const left = 48;
    const right = 886;
    for (let frame = 0; frame <= 120 * 16; frame += 1) {
      const elapsed = frame / 120;
      const at = 2000 + elapsed * 1000;
      while (nextPacket * 0.2 <= elapsed + 1e-8) {
        h.time(2000 + nextPacket * 200);
        chart.push(packet(90 + nextPacket++));
      }
      h.frame(at);
      if (elapsed < seconds + 1) continue;
      const drawn = h.canvas.context.strokes.at(-1);
      const visible = drawn.path.commands.map(([, x]) => x + drawn.translation[0])
        .filter(x => x >= left && x <= right);
      assert.ok(visible.length > 100, 'the resumed stream is visible across the viewport');
      assert.ok(Math.min(...visible) < left + 2,
        `at ${elapsed.toFixed(3)} s a valid trace must reach the left edge instead of disappearing early`);
      assert.ok(Math.max(...visible) > right - 2);
    }
    close(chart.getStats().fps, 120, 0.05);
  });
}

test('an old out-of-order packet cannot erase an uninterrupted stream', (t) => {
  const h = display(t);
  const chart = h.chart();
  chart.setSnapshot(Array.from({ length: 50 }, (_, index) => packet(100 + index)));
  h.frame(0);
  const original = h.paths.at(-1);
  assert.equal(chart.push(packet(0, 0)), false);
  h.frame(10);
  assert.equal(h.paths.at(-1), original, 'an unrelated late frame does not reset valid sample history');
  assert.equal(chart.push(packet(150)), true);
});

test('disconnect and reconnect never cancel the user pause state', (t) => {
  const h = display(t);
  const chart = h.chart();
  chart.setSnapshot(Array.from({ length: 50 }, (_, index) => packet(index)));
  h.frame(0);
  chart.setPaused(true);
  h.frame(100);
  const frozen = h.canvas.context.strokes.at(-1);
  chart.setStreaming(false);
  h.frame(200);
  chart.setStreaming(true);
  chart.push(packet(90));
  h.frame(300);
  assert.equal(chart.paused, true);
  assert.deepEqual(h.canvas.context.strokes.at(-1).path.commands, frozen.path.commands);
  assert.deepEqual(h.canvas.context.strokes.at(-1).translation, frozen.translation);
  assert.equal(h.pending, 0);
  chart.setPaused(false);
  h.frame(500);
  assert.equal(h.pending, 1);
});

test('dense data keeps real extrema and temporal order when reducing to screen pixels', (t) => {
  const h = display(t, { width: 300, ratio: 1 });
  const chart = h.chart({ live: false });
  const samples = new Uint16Array(10000).fill(2048);
  samples[4501] = 0;
  samples[4502] = 4095;
  chart.push({ t0: 0, fs: 1000, samples });
  h.frame(0);
  const commands = h.paths.at(-1).commands;
  assert.ok(commands.length < 2500, '10,000 samples are reduced to bounded pixel geometry');
  assert.ok(commands.some(([, , y]) => Math.abs(y - 25) < 1e-9), 'the narrow high peak is retained');
  assert.ok(commands.some(([, , y]) => Math.abs(y - 273) < 1e-9), 'the narrow low peak is retained');
  for (let index = 1; index < commands.length; index += 1) {
    assert.ok(commands[index][1] >= commands[index - 1][1], 'extrema stay in source time order');
  }
  assert.equal(samples[4502], 4095, 'the source packet is not rewritten');
});

test('hidden tabs stop rAF and resume at current data; reset and destroy release ongoing work', (t) => {
  const h = display(t);
  const chart = h.chart();
  h.frame(0);
  assert.equal(h.pending, 0, 'empty chart does not spin');
  chart.push(packet(0));
  h.frame(10);
  h.visibility(true);
  assert.equal(h.pending, 0);
  const draws = chart.getStats().frames;
  for (let index = 1; index <= 5; index += 1) {
    h.time(index * 200);
    chart.push(packet(index));
    assert.equal(h.pending, 0);
  }
  assert.equal(chart.getStats().frames, draws);
  assert.equal(chart.getStats().fps, 0);
  h.visibility(false);
  h.frame(1000);
  close(displayedEnds(h).at(-1), 1 + 49 / 250 - 0.32);
  chart.reset();
  h.frame(1010);
  assert.equal(h.paths.at(-1).commands.length, 0, 'reset does not retain an old ECG');
  assert.equal(h.pending, 0);
  assert.ok(h.canvas.context.text.some(({ value }) => value === '等待心电数据'));
  chart.push(packet(0));
  assert.equal(h.pending, 1);
  chart.destroy();
  assert.equal(h.pending, 0);
  assert.equal(h.observers[0].connected, false);
  assert.equal(h.listeners.size, 0);
  chart.push(packet(1));
  chart.setPaused(false);
  chart.setAmplitude(2);
  chart.setSeconds(10);
  chart.reset();
  assert.equal(h.pending, 0, 'destroyed charts cannot restart');
});

test('a startup backlog starts near its latest packet and resize invalidates cached geometry', (t) => {
  const h = display(t);
  const chart = h.chart();
  for (let index = 0; index < 50; index += 1) chart.push(packet(index));
  h.frame(0);
  close(displayedEnds(h).at(-1), 9.8 + 49 / 250 - 0.32);
  assert.equal(h.paths.length, 1);
  h.frame(10);
  assert.equal(h.paths.length, 1);
  h.resize(1100, 320);
  h.frame(20);
  assert.equal(h.paths.length, 2);
  assert.equal(h.canvases[1].context.clears, 2);
  assert.equal(h.canvas.width, 1100);
  assert.equal(h.canvas.height, 320);
});

test('fallback Canvas rendering preserves gaps when Path2D is unavailable', (t) => {
  const h = display(t, { path2D: false });
  const chart = h.chart({ live: false });
  chart.push({ t0: 0, fs: 250, samples: [0, 4095, null, 2048] });
  h.frame(0);
  assert.deepEqual(h.canvas.context.strokes.at(-1).path.commands.map(([command]) => command), ['M', 'L', 'M']);
  assert.equal(h.pending, 0);
});

test('existing small chart helpers retain their callable SVG interfaces', () => {
  assert.match(sparkline([1, null, 3], { width: 80, height: 24 }), /width="80" height="24"/);
  assert.match(trendChart([{ t_ms: 0, hr: 70 }, { t_ms: 1000, hr: 75 }]), /心率趋势/);
  const envSvg = accEnvelopeChart([1.0, 0.5, 3.42, 1.02], { fs: 8 });
  assert.match(envSvg, /跌倒冲击加速度包络/);
  assert.match(envSvg, /峰值 3\.42 g/);
  assert.match(accEnvelopeChart([]), /暂无加速度包络数据/);
});

for (const hz of [120, 144, 1]) {
  test(`actual DemoClient snapshot + 200 ms stream has observable ${hz} Hz stats between frames`, (t) => {
    const h = display(t, { timers: true });
    const chart = h.chart();
    const demo = new DemoClient();
    h.cleanup(() => demo.close());
    const reads = [];
    let uiTimer = null;
    const update = () => { uiTimer = null; reads.push({ at: h.now, ...chart.getStats() }); };
    demo.subscribe('ecg-01', { onMessage(message) {
      if (message.type === 'snapshot') {
        chart.reset();
        for (const block of message.backlog) chart.push(block);
      } else if (message.type === 'ecg') chart.push(message);
      if (uiTimer === null) uiTimer = setTimeout(update, 250);
    } });
    setInterval(update, 1000);
    for (let frame = 0; frame <= hz * 6; frame += 1) {
      const timestamp = frame * 1000 / hz;
      // Browser rAF timestamps refer to the presentation interval; callbacks
      // execute slightly later on the same performance timeline.
      h.advance(timestamp + 0.75);
      h.frame(timestamp + 0.75, timestamp);
    }
    const settled = reads.filter(read => read.at >= 2500);
    assert.ok(settled.length > 5);
    const zeroes = settled.filter(read => read.fps === 0).length;
    t.diagnostic(`Actual DemoClient at ${hz} Hz: ${zeroes}/${settled.length} settled UI polls returned zero; drawing ${chart.getStats().frames} frames.`);
    for (const read of settled) assert.ok(read.fps > 0, `drawing frames must not report zero at ${read.at} ms`);
    close(chart.getStats().fps, hz, 0.05);
  });
}

test('frame callbacks can read diagnostics while the next rAF is not yet scheduled', (t) => {
  const h = display(t);
  const reads = [];
  let chart;
  chart = h.chart({ onFrame: () => reads.push(chart.getStats().fps) });
  play(h, chart, { hz: 120, seconds: 2, arrivals: Array.from({ length: 11 }, (_, index) => index * 200) });
  assert.ok(reads.length >= 3);
  assert.ok(reads.every(fps => fps > 0), `onFrame reported ${reads.join(', ')} while drawing`);
});
