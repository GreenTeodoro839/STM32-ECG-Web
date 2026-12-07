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
