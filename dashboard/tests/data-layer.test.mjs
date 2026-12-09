import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiClient, ApiError, normalizeBaseUrl } from '../dashboard/assets/api.js';
import { DemoClient } from '../dashboard/assets/demo.js';

test('a new, disconnected device has no invented monitoring history', async () => {
  const demo = new DemoClient();
  const { device } = await demo.createDevice({ device_id: 'test-new-device', bed_name: '新设备' });
  assert.equal(device.online, false);
  assert.deepEqual(await demo.getVitals(device.device_id), []);
  assert.deepEqual(await demo.getLinks(device.device_id), []);
  const command = await demo.command(device.device_id, 'beep', { pattern: 'short' });
  assert.equal(command.status, 'offline');
  await demo.deleteDevice(device.device_id);
  demo.close();
});

test('pair-code creation brings the demo device online and re-pairing rotates its token', async () => {
  const demo = new DemoClient();
  assert.equal(demo.bindDevice, undefined);
  const created = await demo.createDevice({
    device_id: 'pair-demo', bed_name: '配对床', pair_code: '482915',
    iotda_host: 'iotda.example.com', iotda_port: 8883,
    iotda_device_id: 'stm32-001', iotda_secret: 'secret',
  });
  assert.equal(created.device.online, true);
  assert.equal(created.device.iotda_configured, true);
  assert.equal(created.device.device_token, undefined);
  assert.equal(created.device.iotda_secret, undefined);
  assert.ok(created.device_token);
  let credentials = await demo.getCredentials('pair-demo');
  assert.equal(credentials.iotda_host, 'iotda.example.com');
  assert.equal(credentials.iotda_device_id, 'stm32-001');
  assert.equal(credentials.iotda_secret, 'secret');
  const oldToken = credentials.device_token;

  const paired = await demo.pairDevice('pair-demo', {
    pair_code: '000000', rotate_token: true,
    iotda_host: '', iotda_port: 1883, iotda_device_id: '', iotda_secret: '',
  });
  assert.equal(paired.pairing.ok, true);
  assert.equal(paired.device.iotda_configured, false);
  credentials = await demo.getCredentials('pair-demo');
  assert.notEqual(credentials.device_token, oldToken);
  assert.equal(credentials.iotda_host, '');

  await assert.rejects(
    demo.createDevice({ device_id: 'bad-pair', bed_name: 'x', pair_code: '123' }),
    error => error instanceof ApiError && error.status === 422,
  );
  await assert.rejects(
    demo.pairDevice('pair-demo', { pair_code: '123456', iotda_host: 'only-host' }),
    error => error instanceof ApiError && error.status === 422,
  );
  await demo.deleteDevice('pair-demo');
  demo.close();
});

test('acknowledgement preserves the event state and replay identity', async () => {
  const demo = new DemoClient();
  const event = (await demo.getEvents('ecg-01')).find(item => !item.ack_at_ms && item.has_wave);
  assert.ok(event);
  const result = await demo.ackEvent(event.id, { note: '已查看波形' });
  assert.equal(result.event.state, event.state);
  assert.ok(result.event.ack_at_ms);
  assert.equal(result.event.ack_note, '已查看波形');
  const replay = await demo.getReplay(event.id);
  assert.equal(replay.device_id, event.device_id);
  assert.equal(replay.samples.length, replay.fs * 10);
  assert.ok(replay.samples.every(sample => Number.isInteger(sample) && sample >= 0 && sample <= 4095));
  demo.close();
});

test('demo subscription yields ADC data and cancellation suppresses later packets', async () => {
  const demo = new DemoClient();
  const messages = [];
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('No ECG block')), 2000);
    const stop = demo.subscribe('ecg-01', { onMessage(message) {
      messages.push(message);
      if (message.type === 'ecg') {
        stop(); clearTimeout(deadline); resolve();
      }
    } });
  });
  assert.equal(messages[0].type, 'snapshot');
  assert.equal(messages[0].backlog[0].samples.length, 2500);
  assert.equal(messages[1].samples.length, 50);
  const delivered = messages.length;
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(messages.length, delivered);
  assert.equal(demo._subscriptions.size, 0);
  demo.close();
});

test('API adapters preserve authorization and unwrap only documented collections', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify(url.includes('/rules') ? { rules: [{ id: 1 }] } : { devices: [{ device_id: 'ecg-01' }] }), { headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const api = new ApiClient({ baseUrl: 'https://example.com/api/', token: 'opaque-token' });
    assert.equal(normalizeBaseUrl('https://example.com/api/'), 'https://example.com');
    assert.equal((await api.getDevices())[0].device_id, 'ecg-01');
    assert.equal((await api.getRules('device/space'))[0].id, 1);
    assert.equal(requests[0].options.headers.Authorization, 'Bearer opaque-token');
    assert.equal(requests[1].url, 'https://example.com/api/devices/device%2Fspace/rules');
    assert.equal(requests[0].options.credentials, 'omit');
    api.logout(); assert.equal(api.token, '');
  } finally { globalThis.fetch = originalFetch; }
});

test('ApiClient sends pairing payloads and drops the legacy bind endpoint', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify({ device: { device_id: 'ecg-x' }, pairing: { ok: true } }), { headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const api = new ApiClient({ baseUrl: 'https://example.com', token: 'opaque-token' });
    assert.equal(api.bindDevice, undefined);
    await api.createDevice({ device_id: 'ecg-x', bed_name: '床', pair_code: '482915', iotda_host: 'iotda.example.com', iotda_port: 8883, iotda_device_id: 'stm32-001', iotda_secret: 'secret' });
    const created = JSON.parse(requests[0].options.body);
    assert.equal(requests[0].url, 'https://example.com/api/devices');
    assert.equal(created.pair_code, '482915');
    assert.equal(created.iotda_secret, 'secret');

    await api.pairDevice('device/space', { pair_code: '654321', rotate_token: true });
    assert.equal(requests[1].url, 'https://example.com/api/devices/device%2Fspace/pair');
    assert.equal(requests[1].options.method, 'POST');
    assert.deepEqual(JSON.parse(requests[1].options.body), { pair_code: '654321', rotate_token: true });

    await api.updateDevice('ecg-x', { bed_name: '新床', iotda_host: 'h', iotda_port: 8883, iotda_device_id: 'd', iotda_secret: 's', ignored: true });
    assert.deepEqual(JSON.parse(requests[2].options.body), { bed_name: '新床', iotda_host: 'h', iotda_port: 8883, iotda_device_id: 'd', iotda_secret: 's' });
    api.logout();
  } finally { globalThis.fetch = originalFetch; }
});

test('emergency phone config matches the backend contract in demo and live clients', async () => {
  const demo = new DemoClient();
  try {
    const saved = await demo.updateConfig('ecg-01', {
      emergency_phone_1: ' 13800138000 ',
      emergency_phone_2: '120',
    });
    assert.equal(saved.config_shadow.desired.emergency_phone_1, '13800138000');
    assert.equal(saved.config_shadow.desired.emergency_phone_2, '120');
    assert.equal(saved.config_shadow.desired.thr_low, 50);
    assert.equal(saved.config_shadow.desired.thr_high, 120);

    // Threshold-only changes keep both numbers.
    const thresholds = await demo.updateConfig('ecg-01', { thr_low: 46 });
    assert.equal(thresholds.config_shadow.desired.thr_low, 46);
    assert.equal(thresholds.config_shadow.desired.emergency_phone_1, '13800138000');
    assert.equal(thresholds.config_shadow.desired.emergency_phone_2, '120');

    // Phone-only changes keep the acquisition configuration.
    const phoneOnly = await demo.updateConfig('ecg-01', { emergency_phone_2: '119' });
    assert.equal(phoneOnly.config_shadow.desired.emergency_phone_2, '119');
    assert.equal(phoneOnly.config_shadow.desired.thr_low, 46);
    assert.equal(phoneOnly.config_shadow.desired.thr_high, 120);
    assert.equal(phoneOnly.config_shadow.desired.fs, 250);

    // "" clears the number instead of being ignored.
    const cleared = await demo.updateConfig('ecg-01', { emergency_phone_1: '' });
    assert.equal(cleared.config_shadow.desired.emergency_phone_1, '');
    assert.equal(cleared.config_shadow.desired.emergency_phone_2, '119');

    for (const bad of ['12', '138-0013-8000', 'abc', '1234567890123', '１３８００１３８０００']) {
      await assert.rejects(
        demo.updateConfig('ecg-01', { emergency_phone_1: bad }),
        error => error instanceof ApiError && error.status === 422,
        bad,
      );
    }
  } finally {
    demo.close();
  }

  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(
      JSON.stringify({ config_shadow: { sync_state: 'offline' }, cmd: null }),
      { headers: { 'Content-Type': 'application/json' } },
    );
  };
  try {
    const api = new ApiClient({ baseUrl: 'https://example.com', token: 'opaque-token' });
    await api.updateConfig('ecg-01', {
      thr_low: 46,
      emergency_phone_1: '120',
      emergency_phone_2: '',
    });
    assert.deepEqual(JSON.parse(requests[0].options.body), {
      thr_low: 46,
      emergency_phone_1: '120',
      emergency_phone_2: '',
    });
    api.logout();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('an expired session is reported explicitly, never changed to demonstration data', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'token expired' }), { status: 401 });
  let expirations = 0;
  try {
    const api = new ApiClient({ baseUrl: 'https://example.com', token: 'expired', onUnauthorized: () => expirations++ });
    await assert.rejects(api.getDevices(), error => error instanceof ApiError && error.status === 401);
    assert.equal(expirations, 1); assert.equal(api.mode, 'live');
    await assert.rejects(api.login({ username: 'a', password: 'bad' }));
    assert.equal(expirations, 1, 'a rejected login must not invalidate another active client session');
  } finally { globalThis.fetch = originalFetch; }
});

test('permanent websocket authorization failures do not schedule retries', async () => {
  const originalSocket = globalThis.WebSocket;
  const instances = [];
  class TestSocket {
    constructor(url) { this.url = url; instances.push(this); }
    close() { this.closed = true; }
  }
  globalThis.WebSocket = TestSocket;
  let expired = 0;
  try {
    const api = new ApiClient({ baseUrl: 'https://example.com', token: 'opaque', onUnauthorized: () => expired++ });
    const states = [];
    const stop = api.subscribe('ecg-01', { onState: value => states.push(value) });
    assert.ok(instances[0].url.toString().startsWith('wss://'));
    instances[0].onclose({ code: 4401 });
    assert.deepEqual(states, ['connecting', 'unauthorized']);
    assert.equal(expired, 1);
    stop(); assert.equal(api._subscriptions.size, 0);
  } finally { globalThis.WebSocket = originalSocket; }
});

test('closing a client cancels late HTTP responses from the previous session', async () => {
  const originalFetch = globalThis.fetch;
  let release;
  globalThis.fetch = async () => new Promise(resolve => { release = resolve; });
  try {
    const api = new ApiClient({ baseUrl: 'https://example.com', token: 'old-session' });
    const pending = api.getDevices();
    api.close();
    release(new Response(JSON.stringify({ devices: [{ device_id: 'old-device' }] })));
    await assert.rejects(pending, error => error instanceof ApiError && error.code === 'CANCELLED');
    assert.equal(api._requests.size, 0);
  } finally { globalThis.fetch = originalFetch; }
});
