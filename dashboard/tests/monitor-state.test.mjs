import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// Execute the production controller with controlled HTTP/WS delivery. Only the
// imports and automatic startup are isolated; no application function is copied.
const source = (await readFile(new URL('../dashboard/assets/app.js', import.meta.url), 'utf8'))
  .replace(/^import .*;\r?\n/gm, '')
  .replace(/\r?\ninit\(\)\.catch\([^\r\n]+\);\s*$/, '');
const copy = value => JSON.parse(JSON.stringify(value));
const packet = (t0, extra = {}) => ({ type: 'ecg', device_id: 'ecg-01', t0, fs: 250, samples: Array(50).fill(2048), ...extra });
const device = (extra = {}) => ({
  device_id: 'ecg-01', bed_name: '一号设备', online: true, boot_id: 'boot-a', fs: 250,
  my_role: 'owner', vitals: { hr: 72, sqi: 98 }, link: { last_frame_ms: 1000 }, ...extra,
});
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function monitor(initial = device()) {
  let now = 100000;
  let timerId = 0;
  const timers = new Map();
  const ids = new Map();
  const live = new Map();
  const pageIds = new Set();
  const modalIds = new Set();
  const charts = [];
  const subscriptions = [];
  let picker = null;

  // Minimal DOM fixtures for the monitor's actual render/update paths. The
  // fixture notices replacement of the page, select, options and canvas so that
  // a full rerender cannot accidentally pass a test for incremental updates.
  class Element {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase(); this.textContent = ''; this._html = '';
      this.value = ''; this.children = []; this.isConnected = true;
      this.style = {}; this.attributes = new Map(); this.dataset = {}; this.appended = []; this.htmlWrites = 0;
      const classes = new Set();
      this.classList = {
        toggle(name, force) { const enabled = force ?? !classes.has(name); if (enabled) classes.add(name); else classes.delete(name); return enabled; },
        add(name) { classes.add(name); }, remove(name) { classes.delete(name); }, contains(name) { return classes.has(name); },
      };
    }
    get innerHTML() { return this._html; }
    set innerHTML(html) {
      this._html = String(html); this.htmlWrites++;
      if (this.id === 'page-content') installPage(this._html);
      if (this.id === 'modal-root') installModal(this._html);
    }
    get options() { return this.children; }
    replaceChildren(...children) { this.children = children; if (this.id === 'modal-root') installModal(''); }
    setAttribute(name, value) { this.attributes.set(name, value); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    append(child) { this.appended.push(child); }
    addEventListener() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
    focus() { document.activeElement = this; }
  }
  const addId = id => { const node = new Element(id.endsWith('canvas') ? 'canvas' : 'div'); node.id = id; ids.set(id, node); return node; };
  const decode = value => value.replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'");
  function installPage(html) {
    for (const id of pageIds) { const old = ids.get(id); if (old) old.isConnected = false; ids.delete(id); }
    pageIds.clear(); live.clear(); picker = null;
    for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) { addId(id); pageIds.add(id); }
    for (const [, name] of html.matchAll(/\bdata-live="([^"]+)"/g)) live.set(name, new Element());
    const selectMarkup = html.match(/<select\s+data-action="device-select"[^>]*>([\s\S]*?)<\/select>/);
    if (selectMarkup) {
      picker = new Element('select');
      for (const [, value, attrs, text] of selectMarkup[1].matchAll(/<option value="([^"]*)"([^>]*)>(.*?)<\/option>/g)) {
        const option = new Element('option'); option.value = decode(value); option.textContent = decode(text);
        picker.children.push(option); if (attrs.includes('selected')) picker.value = option.value;
      }
    }
  }
  function installModal(html) {
    for (const id of modalIds) { const old = ids.get(id); if (old) old.isConnected = false; ids.delete(id); }
    modalIds.clear();
    for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) { addId(id); modalIds.add(id); }
    ids.get('modal-root').children = html ? [new Element()] : [];
  }
  const document = {
    body: new Element('body'), activeElement: null, title: '',
    createElement: tag => new Element(tag), addEventListener() {},
    querySelectorAll(selector) {
      if (selector === '[data-action="device-select"]') return picker ? [picker] : [];
      const metric = selector.match(/^\[data-live="([^"]+)"\]$/);
      if (metric) return live.has(metric[1]) ? [live.get(metric[1])] : [];
      // Trend drawing is covered independently; no trend data is supplied here.
      if (selector === '#monitor-trend') return [];
      if (selector.startsWith('#') && !selector.includes(' ')) return ids.has(selector.slice(1)) ? [ids.get(selector.slice(1))] : [];
      if (['.modal', '.modal-body'].includes(selector) && ids.get('modal-root').children.length) return ids.get('modal-root').children;
      return [];
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
  };
  for (const id of ['page-content', 'breadcrumb', 'modal-root', 'toast-root']) addId(id);

  class Chart {
    constructor(canvas, options = {}) {
      this.canvas = canvas; this.streaming = options.streaming ?? true; this.blocks = [];
      this.snapshots = []; this.streamingChanges = []; this.pushes = []; this.resets = 0;
      this.paused = false; this.destroyed = false; charts.push(this);
    }
    setSnapshot(blocks, options = {}) { this.snapshots.push({ blocks: [...blocks], ...options }); this.blocks = [...blocks]; this.streaming = options.streaming; }
    setStreaming(value) { this.streaming = value; this.streamingChanges.push(value); }
    push(block) { this.pushes.push(block); this.blocks.push(block); return true; }
    reset() { this.resets++; this.blocks = []; }
    setAmplitude() {}
    setPaused(value) { this.paused = value; }
    getStats() { return { fps: this.streaming && !this.paused ? 120 : 0 }; }
    destroy() { this.destroyed = true; }
  }
  class SpectrumChart {
    constructor(canvas, options = {}) {
      this.canvas = canvas; this.options = options; this.blocks = [];
      this.snapshots = []; this.pushes = []; this.resets = 0;
      this.paused = false; this.destroyed = false; this.scale = options.scale; this.fftSize = options.fftSize;
    }
    setSnapshot(blocks) { this.snapshots.push([...blocks]); this.blocks = [...blocks]; }
    push(block) { this.pushes.push(block); this.blocks.push(block); return true; }
    reset() { this.resets++; this.blocks = []; }
    setScale(scale) { this.scale = scale; }
    setFftSize(size) { this.fftSize = size; }
    setPaused(value) { this.paused = value; }
    getMetrics() { return null; }
    destroy() { this.destroyed = true; }
  }
  const storage = { getItem() { return null; }, setItem() {}, removeItem() {} };
  const context = vm.createContext({
    document, window: { addEventListener() {}, scrollTo() {} }, location: { hash: '#/monitor' },
    history: { replaceState() {} }, localStorage: storage, sessionStorage: storage,
    Date: class extends Date { static now() { return now; } },
    setTimeout: (callback, delay = 0) => { const id = ++timerId; timers.set(id, { at: now + delay, callback }); return id; },
    clearTimeout: id => timers.delete(id), setInterval() { return 0; }, clearInterval() {},
    requestAnimationFrame() { return 0; }, cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} disconnect() {} },
    ApiClient: class {}, DemoClient: class {}, ECGChart: Chart, SpectrumChart,
    icon: () => '', sparkline: () => '', trendChart: () => '', accEnvelopeChart: (samples, opts = {}) => `<svg data-acc="${samples.length}" data-fs="${opts.fs || 8}"></svg>`, renderHistory: () => '', mountHistory: () => null,
    renderSharingTab: () => '', mountSharingTab: () => () => {}, shareStatusInfo: () => ({ key: 'active', label: '有效', badgeType: '' }),
    createNotificationUI: () => ({ reset() {}, destroy() {}, renderNotifyCenter: () => '', mountNotifyCenter: () => () => {}, load: async () => {} }),
  });
  vm.runInContext(`${source}\nglobalThis.appTest = { state, onMessage, updateLive, setDeviceSnapshot, selectDevice, loadRouteData, refreshBackground, renderPage, expandWave, closeModal, openEvent, resendSosAck };`, context);
  const app = context.appTest;
  const client = {
    mode: 'live', commands: [],
    async getDevice(id) { return copy(app.state.devices.find(row => row.device_id === id)); },
    async getDevices() { return copy(app.state.devices); },
    async getVitals() { return []; }, async getEvents() { return []; },
    async getReplay() { return { samples: [], fs: 250 }; },
    async command(id, op, params) { this.commands.push({ id, op, params }); return { status: 'pending', op, params }; },
    subscribe(id, handlers) { const subscription = { id, ...handlers, stopped: false }; subscriptions.push(subscription); return () => { subscription.stopped = true; }; },
  };
  Object.assign(app.state, { client, device: copy(initial), devices: [copy(initial)], loading: false, connection: 'connected', deviceEpoch: 1 });
  app.renderPage();
  return {
    ...app, client, charts, subscriptions, document,
    get picker() { return picker; },
    id: id => ids.get(id), metric: name => live.get(name),
    get now() { return now; },
    run: code => vm.runInContext(code, context),
    message(message, epoch = app.state.deviceEpoch) { app.onMessage(message, epoch); },
    advance(milliseconds = 250) {
      const target = now + milliseconds;
      while (true) {
        let next;
        for (const [id, job] of timers) if (job.at <= target && (!next || job.at < next.job.at)) next = { id, job };
        if (!next) break;
        timers.delete(next.id); now = next.job.at; next.job.callback();
      }
      now = target;
    },
  };
}

test('remote beep enforces the device duration range before sending', async () => {
  const h = monitor();
  h.client.getCommands = async () => [];
  await h.run("openDeviceManager('ecg-01', 'commands')");
  const form = h.id('device-manager-body').innerHTML;
  assert.match(form, /id="command-beep-duration" min="0" max="3000" step="1" value="1000"/);
  assert.match(form, /20–3000 毫秒，或填 0 使用默认时长/);
  // Register the controls from the asynchronously loaded tab in the test DOM.
  h.id('modal-root').innerHTML = form;
  const field = h.id('command-beep-duration');
  const send = value => {
    field.value = value;
    return h.run("sendCommand({dataset:{id:'ecg-01',op:'beep'}})");
  };
  for (const value of ['-1', '1', '19', '20.5', '3001', '60000']) {
    await send(value);
    assert.equal(h.document.activeElement, field);
    assert.match(h.id('toast-root').appended.at(-1).innerHTML, /20–3000/);
  }
  assert.equal(h.client.commands.length, 0);
  for (const value of ['0', '20', '']) await send(value);
  h.id('command-beep-pattern').value = 'page';
  h.id('command-beep-tts').value = '  请按时服药  ';
  await send('3000');
  assert.deepEqual(copy(h.client.commands.map(c => c.params)), [
    { pattern: 'short', duration_ms: 0 }, { pattern: 'short', duration_ms: 20 },
    { pattern: 'short', duration_ms: 1000 }, { pattern: 'page', duration_ms: 3000, tts: '请按时服药' },
  ]);
});

test('online/offline telemetry updates the picker and monitor in place', () => {
  const h = monitor();
  const picker = h.picker, option = picker.options[0], chart = h.state.chart;
  const writes = h.id('page-content').htmlWrites;
  h.document.activeElement = picker;
  for (const online of [false, true, false, true]) {
    h.message({ type: 'telemetry', device: device({ online }) });
    h.advance();
    assert.equal(h.picker, picker, 'stream state cannot replace a focused device selector');
    assert.equal(picker.options[0], option);
    assert.equal(option.textContent, `一号设备 · ${online ? '在线' : '离线'}`);
    assert.equal(picker.value, 'ecg-01');
    assert.match(h.metric('online').innerHTML, online ? /在线/ : /离线/);
    assert.match(h.id('wave-live-label').innerHTML, online ? /等待数据/ : /离线/);
    assert.equal(h.state.chart, chart);
    assert.equal(h.id('page-content').htmlWrites, writes);
  }
});

test('an offline snapshot stays historical across remounts and expanded view', () => {
  const h = monitor(device({ online: false }));
  const backlog = [{ t0: 20, fs: 250, samples: Array(2500).fill(2048) }];
  h.message({ type: 'snapshot', device: device({ online: false }), backlog });
  h.advance();
  assert.equal(h.state.signalAt, 0, 'receiving retained samples does not establish live signal freshness');
  assert.equal(h.state.blocks.length, 1);
  assert.equal(h.state.chart.streaming, false);
  assert.equal(h.state.chart.snapshots.at(-1).streaming, false);
  assert.equal(h.state.chart.pushes.length, 0, 'snapshot loading is an atomic chart operation');
  assert.match(h.id('wave-overlay').textContent, /设备离线.*保留最近一次波形/);
  h.advance(10000);
  h.renderPage();
  assert.equal(h.state.chart.snapshots.at(-1).streaming, false);
  assert.equal(h.state.chart.blocks.length, 1);
  h.expandWave();
  assert.equal(h.state.modalChart.snapshots.at(-1).streaming, false);
  assert.equal(h.state.modalChart.blocks.length, 1);
  assert.equal(h.state.signalAt, 0);
});

test('online telemetry waits for real ECG; connection loss and rejoin do not play retained data', async () => {
  const h = monitor(device({ online: false }));
  await h.selectDevice('ecg-01');
  const subscription = h.subscriptions.at(-1);
  subscription.onState('connected');
  subscription.onMessage({ type: 'snapshot', device: device({ online: false }), backlog: [packet(10)] });
  subscription.onMessage({ type: 'telemetry', device: device({ online: true }) });
  assert.equal(h.state.chart.streaming, false);
  assert.equal(h.state.signalAt, 0);
  subscription.onMessage(packet(10.2));
  assert.equal(h.state.chart.streaming, true);
  assert.equal(h.state.signalAt, h.now);
  subscription.onState('reconnecting');
  assert.equal(h.state.chart.streaming, false, 'socket loss freezes immediately, before another UI timer');
  assert.equal(h.state.signalAt, 0);
  subscription.onState('connected');
  assert.equal(h.state.chart.streaming, false, 'an open socket is not a newly sampled ECG');
  subscription.onMessage(packet(10.4));
  assert.equal(h.state.chart.streaming, true);
  h.advance(6001);
  h.updateLive();
  assert.equal(h.state.chart.streaming, false, 'no new ECG eventually becomes a stationary retained trace');
});

test('initial slow REST completion cannot overwrite a newer boot and its waveform', async () => {
  const h = monitor(device({ online: false }));
  const details = deferred(), vitals = deferred(), events = deferred();
  h.client.getDevice = () => details.promise;
  h.client.getVitals = () => vitals.promise;
  h.client.getEvents = () => events.promise;
  const pending = h.selectDevice('ecg-01', { render: false });
  details.resolve(device({ online: false, boot_id: 'boot-a' }));
  await Promise.resolve();
  const subscription = h.subscriptions.at(-1);
  subscription.onState('connected');
  subscription.onMessage({ type: 'telemetry', device: device({ boot_id: 'boot-b' }) });
  subscription.onMessage(packet(0));
  subscription.onMessage(packet(0.2));
  vitals.resolve([]); events.resolve([]);
  await pending;
  assert.equal(h.state.device.boot_id, 'boot-b');
  assert.equal(h.state.device.online, true);
  assert.equal(h.state.blocks.length, 2);
  assert.equal(h.state.chart.blocks.length, 2);
  assert.equal(h.state.chart.streaming, true);
  assert.equal(h.state.devices[0].boot_id, 'boot-b');
  assert.match(h.picker.options[0].textContent, /在线$/);
});

test('a background device list cannot roll back newer stream state, while other devices refresh', async () => {
  const h = monitor(device({ online: false }));
  const list = deferred();
  h.client.getDevices = () => list.promise;
  h.run('refreshCount = 14');
  const pending = h.refreshBackground();
  h.message({ type: 'telemetry', device: device({ boot_id: 'boot-b' }) });
  h.message(packet(0));
  const chart = h.state.chart, resets = chart.resets;
  list.resolve([device({ online: false, boot_id: 'boot-a' }), device({ device_id: 'ecg-02', bed_name: '二号设备', online: false })]);
  await pending;
  assert.equal(h.state.device.boot_id, 'boot-b');
  assert.equal(h.state.device.online, true);
  assert.equal(h.state.devices[0].boot_id, 'boot-b');
  assert.equal(h.state.devices[1].online, false);
  assert.equal(h.state.blocks.length, 1);
  assert.equal(chart.resets, resets);
  assert.equal(h.picker.options[0].textContent, '一号设备 · 在线');
  assert.equal(h.picker.options[1].textContent, '二号设备 · 离线');
});

test('a same-boot fresh packet also prevents stale polling from changing online to offline', async () => {
  const h = monitor(device({ online: false }));
  const list = deferred();
  h.client.getDevices = () => list.promise;
  h.run('refreshCount = 14');
  const pending = h.refreshBackground();
  h.message(packet(1));
  list.resolve([device({ online: false })]);
  await pending;
  assert.equal(h.state.device.online, true);
  assert.equal(h.state.devices[0].online, true);
  assert.equal(h.state.blocks.length, 1);
  assert.equal(h.state.chart.streaming, true);
});

test('late subscription and REST replies from a previous selected device are ignored', async () => {
  const h = monitor();
  const second = device({ device_id: 'ecg-02', bed_name: '二号设备', boot_id: 'other-boot' });
  h.state.devices.push(second);
  const oldDetails = deferred();
  h.client.getDevice = id => id === 'ecg-01' ? oldDetails.promise : Promise.resolve(copy(second));
  const firstSelection = h.selectDevice('ecg-01', { render: false });
  const oldSubscription = h.subscriptions.at(-1);
  await h.selectDevice('ecg-02');
  oldSubscription.onMessage({ type: 'telemetry', device: device({ online: false }) });
  oldSubscription.onMessage(packet(80));
  oldSubscription.onState('reconnecting');
  oldDetails.resolve(device({ online: false }));
  await firstSelection;
  assert.equal(h.state.device.device_id, 'ecg-02');
  assert.equal(h.state.device.boot_id, 'other-boot');
  assert.equal(h.state.device.online, true);
  assert.equal(h.state.blocks.length, 0);
  assert.equal(h.picker.value, 'ecg-02');
  assert.equal(oldSubscription.stopped, true);
});

test('reconnection to a small restarted device clock replaces the old cache once, then accumulates', () => {
  const h = monitor();
  h.message({ type: 'snapshot', device: device(), backlog: [packet(8), packet(8.2), packet(8.4)] });
  h.message({ type: 'telemetry', device: device({ online: false }) });
  h.message({ type: 'telemetry', device: device({ online: true }) });
  h.message(packet(0));
  const resets = h.state.chart.resets;
  for (let index = 1; index <= 50; index++) h.message(packet(index / 5));
  assert.equal(h.state.blocks[0].t0, 0, 'new epoch cannot retain old packets at larger t0');
  assert.equal(h.state.blocks.at(-1).t0, 10);
  assert.equal(h.state.blocks.length, 51);
  assert.equal(h.state.chart.resets, resets, 'later packets accumulate instead of repeatedly clearing the trace');
  assert.equal(h.state.chart.streaming, true);
});

test('duplicate, invalid and wrong-device messages cannot establish false freshness', () => {
  const h = monitor(device({ online: false }));
  h.message({ type: 'snapshot', device: device({ online: false }), backlog: [packet(1)] });
  for (const invalid of [packet(1), packet(null), packet(2, { fs: 0 }), packet(2, { samples: [] }), packet(2, { device_id: 'ecg-02' })]) h.message(invalid);
  h.message({ type: 'telemetry', device: device({ device_id: 'ecg-02', boot_id: 'wrong' }) });
  assert.equal(h.state.signalAt, 0);
  assert.equal(h.state.device.online, false);
  assert.equal(h.state.device.boot_id, 'boot-a');
  assert.equal(h.state.blocks.length, 1);
  assert.equal(h.state.chart.streaming, false);
});

test('mute telemetry exposes the header mute control and clears it after unmute', () => {
  const h = monitor();
  const chip = h.id('mute-chip');
  assert.ok(chip, 'monitor page renders the mute control');
  assert.equal(chip.classList.contains('hidden'), true);
  h.message({ type: 'telemetry', device: device({ mute_active: true, mute_since_ms: 90000, mute_source: 'remote_cmd' }) });
  assert.equal(chip.classList.contains('hidden'), false);
  assert.match(chip.title, /点击取消静音/);
  assert.match(chip.attributes.get('aria-label'), /当前设备已静音/);
  assert.equal(chip.attributes.get('aria-disabled'), 'false');
  h.message({ type: 'telemetry', device: device({ mute_active: false, mute_since_ms: null, mute_source: null }) });
  assert.equal(chip.classList.contains('hidden'), true);
  assert.match(h.id('mute-status-live').textContent, /解除静音/);
});

const sosEvent = (extra = {}) => ({
  id: 7, device_id: 'ecg-01', kind: 'sos', severity: 'critical', title: '患者长按 SOS 急呼',
  state: 'on', t_end_ms: null, t_start_ms: 90000, ack_at_ms: 95000,
  ack_by: '值班护士', ack_note: '已到床旁', has_wave: false, meta: {}, ...extra,
});
const resendButton = html => html.match(/<button[^>]*data-action="resend-sos-ack"[^>]*>/)[0];

test('an acknowledged but still active SOS offers a working resend control', async () => {
  const h = monitor();
  h.state.events = [sosEvent()];
  await h.openEvent(7);
  const html = h.id('modal-root').innerHTML;
  assert.match(html, /设备端尚未解除 SOS/);
  assert.match(html, /重新下发 SOS 响应/);
  assert.ok(!resendButton(html).includes('disabled'));

  const button = h.document.createElement('button');
  button.dataset.id = '7'; button.isConnected = true; button.innerHTML = '重新下发';
  await h.resendSosAck(button);
  assert.equal(h.client.commands.length, 1);
  const [sent] = h.client.commands;
  assert.equal(sent.id, 'ecg-01');
  assert.equal(sent.op, 'sos_ack');
  assert.equal(sent.params.ack_by, '值班护士');
  assert.equal(sent.params.note, '已到床旁');
  assert.match(h.id('toast-root').appended.at(-1)._html, /已重新下发/);
});

test('the SOS resend control is disabled without an online device or manage rights', async () => {
  const h = monitor(device({ online: false }));
  h.state.events = [sosEvent()];
  await h.openEvent(7);
  let html = h.id('modal-root').innerHTML;
  assert.match(html, /设备当前离线/);
  assert.ok(resendButton(html).includes('disabled'));

  const button = h.document.createElement('button');
  button.dataset.id = '7'; button.isConnected = true; button.innerHTML = '重新下发';
  await h.resendSosAck(button);
  assert.equal(h.client.commands.length, 0);
  assert.match(h.id('toast-root').appended.at(-1)._html, /设备离线/);

  h.state.device.online = true; h.state.device.my_role = 'viewer';
  await h.openEvent(7);
  html = h.id('modal-root').innerHTML;
  assert.match(html, /仅有查看权限/);
  assert.ok(resendButton(html).includes('disabled'));
  await h.resendSosAck(button);
  assert.equal(h.client.commands.length, 0);
  assert.match(h.id('toast-root').appended.at(-1)._html, /仅有查看权限/);
});

test('the resend control only appears for acknowledged, still-active SOS events', async () => {
  const h = monitor();
  h.state.events = [sosEvent({ state: 'off', t_end_ms: 96000 })];
  await h.openEvent(7);
  assert.equal(h.id('modal-root').innerHTML.includes('resend-sos-ack'), false);

  h.state.events = [sosEvent({ ack_at_ms: null, ack_by: null, ack_note: null })];
  await h.openEvent(7);
  const html = h.id('modal-root').innerHTML;
  assert.equal(html.includes('resend-sos-ack'), false);
  assert.match(html, /确认事件/);
});

const liveEvent = (extra = {}) => ({
  id: 42, device_id: 'ecg-01', kind: 'tachy', severity: 'high', title: '端侧心动过速',
  state: 'on', t_end_ms: null, ack_at_ms: null, t_start_ms: 120000, has_wave: false, meta: {}, ...extra,
});

test('a delayed events reply cannot erase an event delivered over WebSocket', async () => {
  const h = monitor();
  const events = deferred();
  h.client.getEvents = () => events.promise;
  const pending = h.selectDevice('ecg-01', { render: false });
  const subscription = h.subscriptions.at(-1);
  subscription.onMessage({ type: 'event', action: 'on', event: liveEvent() });
  assert.equal(h.state.events.length, 1);
  assert.equal(h.state.events[0].id, 42);

  events.resolve([]); // queried before the event was inserted
  await pending;
  assert.equal(h.state.events.length, 1, 'the stale REST reply must not drop the WebSocket event');
  assert.equal(h.state.events[0].id, 42);

  h.run("state.route='events'; state.eventsTab='records'");
  h.renderPage();
  assert.match(h.id('page-content').innerHTML, /端侧心动过速/);
});

test('an event-center reload merges instead of dropping an event received mid-flight', async () => {
  const h = monitor();
  await h.selectDevice('ecg-01', { render: false });
  h.run("state.route='events'; state.eventsTab='records'");
  const events = deferred();
  h.client.getEvents = () => events.promise;
  const reload = h.loadRouteData();
  h.message({ type: 'event', action: 'on', event: liveEvent({ id: 44, kind: 'lead_off', severity: 'warn', title: '导联脱落', t_start_ms: 140000 }) });
  events.resolve([]);
  await reload;
  assert.equal(h.state.events.length, 1);
  assert.equal(h.state.events[0].id, 44);
  assert.match(h.id('page-content').innerHTML, /导联脱落/);
});

test('a stale events reply cannot roll a WebSocket off event back to on', async () => {
  const h = monitor();
  const events = deferred();
  h.client.getEvents = () => events.promise;
  const pending = h.selectDevice('ecg-01', { render: false });
  const subscription = h.subscriptions.at(-1);
  const on = liveEvent({ id: 43, kind: 'brady', title: '端侧心动过缓', t_start_ms: 130000 });
  const off = { ...on, state: 'off', t_end_ms: 139000 };
  subscription.onMessage({ type: 'event', action: 'on', event: on });
  subscription.onMessage({ type: 'event', action: 'off', event: off });

  events.resolve([on]); // the REST query ran before the off transition
  await pending;
  assert.equal(h.state.events.length, 1);
  assert.equal(h.state.events[0].id, 43);
  assert.equal(h.state.events[0].state, 'off', 'the newer WebSocket lifecycle must win');
  assert.equal(h.state.events[0].t_end_ms, 139000);
});

test('AI-detected PVC episodes are shown apart from R-R arrhythmia', async () => {
  const aiMeta = {
    source: 'ai', ai_model: 'ecg_beat_1dcnn_int8', ai_class: 'V', confidence: 0.87,
    infer_ms: 12.3, rr_prev_ms: 520, rr_next_ms: 980, ectopic_beats: 3, window_beats: 30,
  };
  const initial = device({
    vitals: { hr: 88, sqi: 95, rhythm_code: 4, rhythm_label: '心律不齐 / 疑似早搏' },
  });
  const h = monitor(initial);
  h.client.getReplay = async () => ({ samples: [], fs: 250, meta: aiMeta });
  const aiEvent = liveEvent({
    id: 51, kind: 'arrhythmia', severity: 'warn', label: '室性早搏（AI）',
    title: '端侧 AI：频发室性早搏（PVC）', hr_trigger: 88, source: 'edge', meta: aiMeta,
  });

  h.message({ type: 'event', action: 'on', event: aiEvent });
  h.advance();
  assert.equal(h.metric('rhythm').textContent, '频发室性早搏（AI）');

  await h.openEvent(51);
  const html = h.id('modal-root').innerHTML;
  assert.match(html, /端侧 AI：频发室性早搏（PVC）/);
  assert.match(html, /端侧 AI 判定/);
  assert.match(html, /端侧 AI 单拍分类/);
  assert.match(html, /室性早搏（V）/);
  assert.match(html, /87 %/);
  assert.match(html, /3 \/ 30 拍/);
  assert.match(html, /12\.3 ms/);
  assert.match(html, /ecg_beat_1dcnn_int8/);

  h.run("state.route='events'; state.eventsTab='records'");
  h.renderPage();
  assert.match(h.id('page-content').innerHTML, /端侧 AI：频发室性早搏（PVC）/);
  assert.match(h.id('page-content').innerHTML, /端侧 AI 判定/);

  h.message({ type: 'event', action: 'off', event: { ...aiEvent, state: 'off', t_end_ms: 150000 } });
  h.run("state.route='monitor'");
  h.renderPage();
  assert.equal(h.metric('rhythm').textContent, '心律不齐 / 疑似早搏');

  // R-R screening events keep the generic 心律不齐 label and show their own meta.
  const rrEvent = liveEvent({
    id: 52, kind: 'arrhythmia', severity: 'warn', label: '心律不齐',
    title: '端侧初筛心律不齐', meta: { rr_prev_ms: 800, rr_curr_ms: 560, delta_pct: 30.0 },
  });
  h.state.events = [rrEvent];
  await h.openEvent(52);
  const rrHtml = h.id('modal-root').innerHTML;
  assert.match(rrHtml, /端侧初筛心律不齐/);
  assert.match(rrHtml, /R-R 间期突变/);
  assert.match(rrHtml, /800 → 560 ms/);
  assert.match(rrHtml, /30\.0 %/);
});

test('the recent-events queries leave the time window to the server clock', async () => {
  const h = monitor();
  const calls = [];
  h.client.getEvents = (id, query) => { calls.push({ id, query }); return Promise.resolve([]); };
  await h.selectDevice('ecg-01', { render: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'ecg-01');
  assert.equal(JSON.stringify(calls[0].query), '{"limit":1000}');

  h.run("state.route='events'; state.eventsTab='records'");
  calls.length = 0;
  await h.loadRouteData();
  assert.equal(calls.length, 1);
  assert.equal(JSON.stringify(calls[0].query), '{"limit":1000}');
});

test('six-cell sensor telemetry updates in place and surfaces fall alerts', () => {
  const h = monitor();
  const writes = h.id('page-content').htmlWrites;
  h.message({
    type: 'telemetry',
    device: device({
      imu: { posture: 'walking', posture_label: '活动行走', tilt_deg: 14, motion_score: 42, motion_artifact: true },
      env: { temp_c: 29.2, humi_pct: 31, press_hpa: 1025.1, press_trend: 'falling', lux: 3, light_state: 'night', env_level: 'warn', heat_index_c: 28.6 },
    }),
  });
  assert.equal(h.id('page-content').htmlWrites, writes, 'sensor telemetry must not rerender the monitor page');
  assert.equal(h.metric('posture').textContent, '活动行走');
  assert.equal(h.metric('tilt').textContent, '· 14°');
  assert.equal(h.metric('motion').textContent, '体动干扰');
  assert.equal(h.metric('motion').classList.contains('detail-warn'), true);
  assert.equal(h.metric('temp').textContent, '29.2');
  assert.equal(h.metric('heat-index').textContent, '· 体感 28.6°');
  assert.equal(h.metric('humi').textContent, '31');
  assert.equal(h.metric('press').textContent, '1025.1');
  assert.equal(h.metric('press-trend').textContent, '· ↘ 下降');
  assert.equal(h.metric('lux').textContent, '3');
  assert.equal(h.metric('light-state').textContent, '· 夜间');
  assert.match(h.id('env-level-slot').innerHTML, /环境预警/);
  assert.match(h.id('stream-notice').innerHTML, /检测到较强体动/);

  h.message({
    type: 'telemetry',
    device: device({
      imu: { posture: 'walking', posture_label: '活动行走', tilt_deg: 10, motion_score: 24, motion_artifact: false },
      env: { temp_c: 26.0, humi_pct: 45, press_hpa: 1025.2, press_trend: 'stable', lux: 180, light_state: 'day', env_level: 'comfort', heat_index_c: 25.8 },
    }),
  });
  assert.equal(h.metric('motion').textContent, '轻度活动');
  assert.equal(h.metric('motion').classList.contains('detail-warn'), false);

  h.message({
    type: 'telemetry',
    device: device({
      imu: { posture: 'fallen', posture_label: '疑似跌倒', tilt_deg: 82, motion_score: 4, motion_artifact: false },
      env: { temp_c: 26.0, humi_pct: 45, press_hpa: 1025.2, press_trend: 'stable', lux: 180, light_state: 'day', env_level: 'comfort', heat_index_c: 25.8 },
    }),
  });
  assert.equal(h.metric('posture').classList.contains('detail-alert'), true);
  assert.equal(h.metric('motion').classList.contains('detail-warn'), false);
  assert.equal(h.metric('motion').textContent, '平静');
  assert.match(h.id('env-level-slot').innerHTML, /环境舒适/);
  assert.match(h.id('stream-notice').innerHTML, /疑似跌倒/);
});

test('fall event detail renders sensor metadata and acceleration envelope', async () => {
  const h = monitor();
  h.state.events = [{
    id: 88, device_id: 'ecg-01', kind: 'fall', severity: 'critical', title: '端侧检测到跌倒冲击并静止',
    state: 'on', t_end_ms: null, t_start_ms: 91000, ack_at_ms: null, has_wave: true,
    meta: { impact_g: 3.42, tilt_before_deg: 8, tilt_after_deg: 81, still_sec: 2.4, confidence: 0.94 },
  }];
  h.client.getReplay = async () => ({
    samples: Array(250).fill(2048), fs: 250, acc_fs: 8,
    acc_mag_g: [1.0, 0.98, 0.45, 3.42, 1.15, 1.01, 1.0, 1.0],
    meta: { impact_g: 3.42, tilt_before_deg: 8, tilt_after_deg: 81, still_sec: 2.4, confidence: 0.94 },
  });
  await h.openEvent(88);
  const modal = h.id('modal-root').innerHTML;
  assert.match(modal, /3\.42 g/);
  assert.match(modal, /8° → 81°/);
  assert.match(modal, /2\.4 秒/);
  assert.match(modal, /94 %/);
  assert.match(h.id('event-acc-replay').innerHTML, /冲击加速度包络/);
  assert.match(h.id('event-acc-replay').innerHTML, /data-acc="8" data-fs="8"/);
});
