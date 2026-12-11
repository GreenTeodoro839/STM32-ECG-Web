import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { ApiClient } from '../dashboard/assets/api.js';
import { DemoClient } from '../dashboard/assets/demo.js';
import { buildShareUrl, shareStatusInfo, renderSharingTab, mountSharingTab } from '../dashboard/assets/sharing.js';
import { renderHistory } from '../dashboard/assets/history.js';
import { icon } from '../dashboard/assets/icons.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function mockFetch(handler) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), options });
    return handler(String(url), options);
  };
  return { requests, restore() { globalThis.fetch = original; } };
}

test('ApiClient member and share management use the documented paths and payloads', async () => {
  const mock = mockFetch(url => {
    if (url.endsWith('/members')) return json({ members: [{ user_id: 1, username: 'bob' }] });
    if (url.endsWith('/shares')) return json({ shares: [{ id: 3, token: 'shr_x' }] });
    return json({ ok: true });
  });
  try {
    const api = new ApiClient({ baseUrl: 'https://example.com', token: 'opaque' });
    assert.deepEqual(await api.getMembers('dev/x'), [{ user_id: 1, username: 'bob' }]);
    await api.addMember('dev/x', { username: 'bob', role: 'viewer', ignored: true });
    await api.updateMember('dev/x', 42, { role: 'manager', username: 'ignored' });
    await api.removeMember('dev/x', 42);
    assert.deepEqual(await api.getShares('dev/x'), [{ id: 3, token: 'shr_x' }]);
    await api.createShare('dev/x', { label: '王医生复诊', ttl_hours: 24, ignored: true });
    await api.createShare('dev/x');
    await api.revokeShare('dev/x', 7);

    assert.equal(mock.requests[0].url, 'https://example.com/api/devices/dev%2Fx/members');
    assert.equal(mock.requests[0].options.headers.Authorization, 'Bearer opaque');
    assert.deepEqual(JSON.parse(mock.requests[1].options.body), { username: 'bob', role: 'viewer' });
    assert.equal(mock.requests[2].url, 'https://example.com/api/devices/dev%2Fx/members/42');
    assert.equal(mock.requests[2].options.method, 'PATCH');
    assert.deepEqual(JSON.parse(mock.requests[2].options.body), { role: 'manager' });
    assert.equal(mock.requests[3].url, 'https://example.com/api/devices/dev%2Fx/members/42');
    assert.equal(mock.requests[3].options.method, 'DELETE');
    assert.equal(mock.requests[4].url, 'https://example.com/api/devices/dev%2Fx/shares');
    assert.equal(mock.requests[5].options.method, 'POST');
    assert.deepEqual(JSON.parse(mock.requests[5].options.body), { label: '王医生复诊', ttl_hours: 24 });
    assert.deepEqual(JSON.parse(mock.requests[6].options.body), {});
    assert.equal(mock.requests[7].url, 'https://example.com/api/devices/dev%2Fx/shares/7');
    assert.equal(mock.requests[7].options.method, 'DELETE');
    api.logout();
  } finally { mock.restore(); }
});

test('public share REST never sends Authorization even when the client holds a token', async () => {
  const mock = mockFetch(url => {
    if (url.includes('/vitals')) return json([]);
    if (url.includes('/events/9/replay')) return json({ samples: [] });
    if (url.includes('/events')) return json([]);
    return json({ share: { label: '医生' }, device: {}, active_events: [] });
  });
  try {
    const api = new ApiClient({ baseUrl: 'https://example.com', token: 'must-not-leak' });
    const token = 'shr a/b';
    await api.getPublicShare(token);
    await api.getPublicShareVitals(token, { from: 1, to: 2, limit: 10, empty: '' });
    await api.getPublicShareEvents(token, { limit: 5 });
    await api.getPublicShareReplay(token, 'ev/1');

    assert.equal(mock.requests[0].url, 'https://example.com/api/share/shr%20a%2Fb');
    assert.equal(mock.requests[1].url, 'https://example.com/api/share/shr%20a%2Fb/vitals?from=1&to=2&limit=10');
    assert.equal(mock.requests[2].url, 'https://example.com/api/share/shr%20a%2Fb/events?limit=5');
    assert.equal(mock.requests[3].url, 'https://example.com/api/share/shr%20a%2Fb/events/ev%2F1/replay');
    for (const request of mock.requests) {
      assert.equal(request.options.headers.Authorization, undefined);
      assert.equal(request.options.credentials, 'omit');
    }
    api.logout();
  } finally { mock.restore(); }
});

test('subscribeShare uses the path token only and never retries 4404/4410', () => {
  const original = globalThis.WebSocket;
  const instances = [];
  class TestSocket {
    constructor(url) { this.url = String(url); instances.push(this); }
    close() { this.closed = true; }
  }
  globalThis.WebSocket = TestSocket;
  try {
    const api = new ApiClient({ baseUrl: 'https://example.com', token: 'must-not-leak' });
    const notFound = [];
    const stop = api.subscribeShare('shr a/b', { onState: (value, message) => notFound.push([value, message]) });
    assert.equal(instances.length, 1);
    assert.equal(instances[0].url, 'wss://example.com/ws/share/shr%20a%2Fb');
    assert.ok(!instances[0].url.includes('token='));
    instances[0].onclose({ code: 4404 });
    assert.equal(notFound.at(-1)[0], 'not_found');
    assert.match(notFound.at(-1)[1], /分享链接不存在/);
    assert.equal(instances.length, 1, '4404 must not schedule a reconnect');
    stop();

    const expired = [];
    const stopExpired = api.subscribeShare('shr_expired', { onState: value => expired.push(value) });
    assert.equal(instances.length, 2);
    instances[1].onclose({ code: 4410 });
    assert.equal(expired.at(-1), 'expired');
    assert.equal(instances.length, 2, '4410 must not schedule a reconnect');
    stopExpired();
    assert.equal(api._subscriptions.size, 0);
    api.logout();
  } finally { globalThis.WebSocket = original; }
});

test('demo members enforce owner-only management, protect the owner, and allow self-leave', async () => {
  const demo = new DemoClient();
  const seeded = await demo.getMembers('ecg-01');
  assert.ok(seeded.some(member => member.role === 'owner' && member.user_id === 0));
  assert.ok(seeded.some(member => member.username === 'family_li' && member.role === 'viewer'));

  const added = await demo.addMember('ecg-01', { username: 'family_wang', role: 'manager' });
  assert.equal(added.role, 'manager');
  await assert.rejects(demo.addMember('ecg-01', { username: 'family_wang', role: 'viewer' }), error => error.status === 409);
  await assert.rejects(demo.addMember('ecg-01', { username: 'x', role: 'viewer' }), error => error.status === 422);
  await assert.rejects(demo.addMember('ecg-01', { username: 'valid_name', role: 'owner' }), error => error.status === 422);
  assert.equal((await demo.updateMember('ecg-01', added.user_id, { role: 'viewer' })).role, 'viewer');
  await assert.rejects(demo.updateMember('ecg-01', 0, { role: 'viewer' }), error => error.status === 403);
  await assert.rejects(demo.updateMember('ecg-01', 99999, { role: 'viewer' }), error => error.status === 404);
  await assert.rejects(demo.updateMember('ecg-01', added.user_id, { role: 'owner' }), error => error.status === 422);
  await demo.removeMember('ecg-01', added.user_id);
  assert.ok(!(await demo.getMembers('ecg-01')).some(member => member.user_id === added.user_id));
  await assert.rejects(demo.removeMember('ecg-01', 0), error => error.status === 403);

  demo._data.devices.find(device => device.device_id === 'ecg-01').my_role = 'manager';
  await assert.rejects(demo.addMember('ecg-01', { username: 'another_one', role: 'viewer' }), error => error.status === 403);
  await assert.rejects(demo.updateMember('ecg-01', 101, { role: 'manager' }), error => error.status === 403);
  assert.ok((await demo.getMembers('ecg-01')).length, 'managers may still read the member list');
  demo.close();

  const leaver = new DemoClient();
  leaver.user.id = 101;
  leaver._data.devices.find(device => device.device_id === 'ecg-01').my_role = 'viewer';
  await leaver.removeMember('ecg-01', 101);
  assert.ok(!leaver._data.devices.some(device => device.device_id === 'ecg-01'));
  assert.equal(leaver._data.members['ecg-01'], undefined);
  assert.equal(leaver._data.shares['ecg-01'], undefined);
  leaver.close();
});

test('demo share links validate TTL, sort newest first, and revoke', async () => {
  const demo = new DemoClient();
  assert.deepEqual(await demo.getShares('ecg-01'), []);
  await assert.rejects(demo.createShare('ecg-01', { ttl_hours: 2 }), error => error.status === 422);
  await assert.rejects(demo.createShare('ecg-01', { ttl_hours: 'forever' }), error => error.status === 422);
  const permanent = await demo.createShare('ecg-01', { label: '永久', ttl_hours: null });
  assert.ok(permanent.token.startsWith('shr_demo_'));
  assert.equal(permanent.expires_at_ms, null);
  const hourly = await demo.createShare('ecg-01', { label: '一小时', ttl_hours: 1 });
  assert.ok(hourly.expires_at_ms > Date.now());
  const shares = await demo.getShares('ecg-01');
  assert.deepEqual(shares.map(share => share.id), [hourly.id, permanent.id]);
  await demo.revokeShare('ecg-01', permanent.id);
  assert.equal((await demo.getShares('ecg-01')).find(share => share.id === permanent.id).revoked, true);
  await assert.rejects(demo.revokeShare('ecg-01', 99999), error => error.status === 404);

  demo._data.devices.find(device => device.device_id === 'ecg-01').my_role = 'viewer';
  await assert.rejects(demo.getShares('ecg-01'), error => error.status === 403);
  await assert.rejects(demo.createShare('ecg-01', {}), error => error.status === 403);
  demo.close();
});

test('demo public share access is sanitised, counted, scoped, and expires', async () => {
  const demo = new DemoClient();
  const share = await demo.createShare('ecg-01', { label: '王医生复诊', ttl_hours: 24 });
  const body = await demo.getPublicShare(share.token);
  assert.equal(body.share.label, '王医生复诊');
  assert.equal(body.share.device_id, 'ecg-01');
  assert.equal(body.device.my_role, 'share');
  assert.equal(body.device.config_shadow, undefined);
  assert.equal(body.device.device_token, undefined);
  assert.equal(body.device.iotda_secret, undefined);
  assert.ok(Array.isArray(body.active_events));
  assert.equal((await demo.getShares('ecg-01')).find(item => item.id === share.id).view_count, 1);
  await demo.getPublicShare(share.token);
  const listed = (await demo.getShares('ecg-01')).find(item => item.id === share.id);
  assert.equal(listed.view_count, 2);
  assert.ok(listed.last_viewed_at_ms);

  const vitals = await demo.getPublicShareVitals(share.token, { limit: 5 });
  assert.ok(Array.isArray(vitals) && vitals.length <= 5);
  const events = await demo.getPublicShareEvents(share.token, { limit: 1000 });
  assert.ok(events.every(event => event.device_id === 'ecg-01'));

  const otherEvent = (await demo.getEvents('ecg-02'))[0];
  assert.ok(otherEvent);
  await assert.rejects(demo.getPublicShareReplay(share.token, otherEvent.id), error => error.status === 404);
  const ownEvent = (await demo.getEvents('ecg-01')).find(event => event.has_wave);
  assert.ok(ownEvent);
  assert.equal((await demo.getPublicShareReplay(share.token, ownEvent.id)).device_id, 'ecg-01');

  await demo.revokeShare('ecg-01', share.id);
  await assert.rejects(demo.getPublicShare(share.token), error => error.status === 410);
  await assert.rejects(demo.getPublicShareVitals(share.token), error => error.status === 410);

  const expiring = await demo.createShare('ecg-01', { ttl_hours: 1 });
  demo._data.shares['ecg-01'].find(item => item.id === expiring.id).expires_at_ms = Date.now() - 1;
  await assert.rejects(demo.getPublicShare(expiring.token), error => error.status === 410);
  await assert.rejects(demo.getPublicShare('shr_demo_missing'), error => error.status === 404);
  demo.close();
});

test('demo share subscription filters and sanitises live frames', async () => {
  const demo = new DemoClient();
  const share = await demo.createShare('ecg-01', { label: '订阅', ttl_hours: 24 });
  const messages = [];
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('no telemetry frame from share subscription')), 4000);
    const stop = demo.subscribeShare(share.token, {
      onMessage(message) {
        messages.push(message);
        if (message.type === 'telemetry') { stop(); clearTimeout(deadline); resolve(); }
      },
    });
  });
  const snapshot = messages.find(message => message.type === 'snapshot');
  assert.equal(snapshot.device.my_role, 'share');
  assert.equal(snapshot.device.config_shadow, undefined);
  assert.equal(snapshot.device.device_token, undefined);
  const ecg = messages.find(message => message.type === 'ecg');
  assert.equal(ecg.device_id, 'ecg-01');
  const telemetry = messages.find(message => message.type === 'telemetry');
  assert.equal(telemetry.device.my_role, 'share');
  assert.equal(telemetry.device.config_shadow, undefined);
  assert.equal(telemetry.device.device_token, undefined);

  const states = [];
  const stopMissing = demo.subscribeShare('shr_demo_missing', { onState: value => states.push(value) });
  assert.deepEqual(states, ['not_found']);
  stopMissing();

  const expiredShare = await demo.createShare('ecg-01', { ttl_hours: 1 });
  demo._data.shares['ecg-01'].find(item => item.id === expiredShare.id).revoked = true;
  const expiredStates = [];
  const stopExpired = demo.subscribeShare(expiredShare.token, { onState: value => expiredStates.push(value) });
  assert.deepEqual(expiredStates, ['expired']);
  stopExpired();
  demo.close();
});

test('sharing helpers build public URLs and status labels', () => {
  assert.equal(buildShareUrl('shr a/b', { origin: 'https://ecg.example.com', pathname: '/dashboard/' }), 'https://ecg.example.com/dashboard/#/share/shr%20a%2Fb');
  assert.equal(buildShareUrl('shr_x', null), '#/share/shr_x');
  assert.equal(buildShareUrl('shr_x', {}), '#/share/shr_x');
  assert.deepEqual(shareStatusInfo({ revoked: true }, 100), { key: 'revoked', label: '已吊销', badgeType: 'neutral' });
  assert.deepEqual(shareStatusInfo({ expires_at_ms: 99 }, 100), { key: 'expired', label: '已过期', badgeType: 'warn' });
  assert.deepEqual(shareStatusInfo({ expires_at_ms: 101 }, 100), { key: 'active', label: '有效', badgeType: '' });
  assert.deepEqual(shareStatusInfo({ expires_at_ms: null }, 100), { key: 'active', label: '有效', badgeType: '' });
});

test('renderSharingTab separates owner member controls from manager share links', () => {
  const members = [
    { user_id: 0, username: 'alice', display_name: '爱丽丝', role: 'owner', created_at_ms: 1 },
    { user_id: 101, username: 'family_li', display_name: '家人示例', role: 'viewer', created_at_ms: 2 },
  ];
  const shares = [{
    id: 3, device_id: 'ecg-01', token: 'shr_test', label: '王医生复诊', created_by: 'alice',
    created_at_ms: 10, expires_at_ms: 4102444800000, revoked: false, view_count: 2, last_viewed_at_ms: 20,
  }];
  const ownerHtml = renderSharingTab({ device: { owner_username: 'alice' }, members, shares, currentUserId: 0, isOwner: true, lastCreatedToken: 'shr_test', now: 100 });
  assert.match(ownerHtml, /id="member-add-form"/);
  assert.match(ownerHtml, /data-share-action="member-role"/);
  assert.match(ownerHtml, /data-share-action="member-remove"/);
  assert.match(ownerHtml, /@family_li/);
  assert.match(ownerHtml, /拥有者/);
  assert.match(ownerHtml, /协作管理/);
  assert.ok(!ownerHtml.includes('当前账号：'));
  assert.ok(!ownerHtml.includes('>管理员<'));
  assert.match(ownerHtml, /id="share-create-form"/);
  assert.match(ownerHtml, /data-share-action="share-copy"/);
  assert.match(ownerHtml, /data-share-action="share-revoke"/);
  assert.match(ownerHtml, /class="share-created-box"/);
  assert.match(ownerHtml, /已访问 2 次/);
  assert.match(ownerHtml, /有效期至/);

  const managerHtml = renderSharingTab({ device: { owner_username: 'alice' }, members, shares, currentUserId: 5, isOwner: false, now: 100 });
  assert.ok(!managerHtml.includes('member-add-form'));
  assert.ok(!managerHtml.includes('data-share-action="member-role"'));
  assert.ok(!managerHtml.includes('data-share-action="member-remove"'));
  assert.match(managerHtml, /只有设备拥有者可以添加或调整成员权限/);
  assert.match(managerHtml, /id="share-create-form"/);
  assert.match(managerHtml, /data-share-action="share-copy"/);

  const revokedHtml = renderSharingTab({ device: {}, members, shares: [{ ...shares[0], revoked: true }], isOwner: false, now: 100 });
  assert.match(revokedHtml, /已吊销/);
  assert.ok(!revokedHtml.includes('data-share-action="share-copy"'));
  assert.match(renderSharingTab({ device: {}, members: [], shares: [], isOwner: true }), /还没有临时分享链接/);
});

test('renderHistory hides CSV export in read-only share mode', () => {
  const rows = [{ t_ms: 1000, hr: 72, sqi: 90, source: 'live' }];
  const full = renderHistory({ rows, range: { from: 0, to: 2000 } });
  assert.match(full, /导出原始 CSV/);
  assert.match(full, /导出保留全部原始记录/);
  const readOnly = renderHistory({ rows, range: { from: 0, to: 2000 }, allowExport: false });
  assert.ok(!readOnly.includes('导出原始 CSV'));
  assert.ok(!readOnly.includes('导出保留全部原始记录'));
});

// --- app.js integration harness -------------------------------------------
const source = (await readFile(new URL('../dashboard/assets/app.js', import.meta.url), 'utf8'))
  .replace(/^import .*;\r?\n/gm, '')
  .replace(/\r?\ninit\(\)\.catch\([^\r\n]+\);\s*$/, '');

function createApp() {
  const ids = new Map();
  const modalIds = new Set();
  class Element {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase(); this.textContent = ''; this._html = ''; this.children = [];
      this.isConnected = true; this.style = {}; this.attributes = new Map(); this.dataset = {};
      const classes = new Set();
      this.classList = {
        toggle(name, force) { const enabled = force ?? !classes.has(name); if (enabled) classes.add(name); else classes.delete(name); return enabled; },
        add(name) { classes.add(name); }, remove(name) { classes.delete(name); }, contains(name) { return classes.has(name); },
      };
    }
    get innerHTML() { return this._html; }
    set innerHTML(html) { this._html = String(html); if (this.id === 'modal-root') installModal(this._html); }
    setAttribute(name, value) { this.attributes.set(name, value); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    addEventListener() {}
    append(child) { this.children.push(child); }
    replaceChildren() { this.children = []; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    focus() { document.activeElement = this; }
    get options() { return this.children; }
  }
  const root = new Element(); root.id = 'modal-root'; ids.set('modal-root', root);
  function installModal(html) {
    for (const id of modalIds) ids.delete(id);
    modalIds.clear();
    for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
      const element = new Element();
      element.id = id;
      ids.set(id, element);
      modalIds.add(id);
    }
    root.children = html ? [new Element()] : [];
  }
  const document = {
    body: new Element('body'), activeElement: null, title: '',
    createElement: tag => new Element(tag), addEventListener() {},
    querySelectorAll(selector) {
      if (selector.startsWith('#') && !selector.includes(' ')) return ids.has(selector.slice(1)) ? [ids.get(selector.slice(1))] : [];
      if (selector === '.modal' || selector === '.modal-body') return root.children;
      return [];
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
  };
  const findId = id => ids.get(id);
  const context = vm.createContext({
    __findId: findId,
    document, window: { addEventListener() {}, scrollTo() {} }, location: { hash: '#/monitor' },
    history: { replaceState() {} },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    Date, setTimeout, clearTimeout, setInterval() { return 0; }, clearInterval() {},
    requestAnimationFrame() { return 0; }, cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} disconnect() {} },
    ApiClient: class {}, DemoClient: class {},
    ECGChart: class {
      constructor() { this.streaming = false; }
      setSnapshot() {} setStreaming() {} setAmplitude() {} setPaused() {} setReplay() {}
      getStats() { return { fps: 0 }; } destroy() {} reset() {} push() {}
    },
    icon, sparkline: () => '', trendChart: () => '', accEnvelopeChart: () => '',
    renderHistory: () => '', mountHistory: () => () => {},
    renderSharingTab, mountSharingTab, shareStatusInfo,
    describeRule: () => '',
    createNotificationUI: () => ({ reset() {}, destroy() {}, renderChannels: () => '', mountChannels: () => () => {}, openRuleEditor() {} }),
  });
  vm.runInContext(`${source}\nglobalThis.appTest = { state, parseRoute, openEvent, openDeviceManager, closeModal, find: __findId };`, context);
  return { app: context.appTest, document, root };
}

test('share routes parse tokens and tabs without touching the workbench session', () => {
  const { app } = createApp();
  const route = hash => JSON.parse(JSON.stringify(app.parseRoute(hash)));
  assert.deepEqual(route('#/share/shr_abc'), { route: 'share', shareToken: 'shr_abc', shareTab: 'monitor' });
  assert.deepEqual(route('#/share/shr%20a%2Fb/history'), { route: 'share', shareToken: 'shr a/b', shareTab: 'history' });
  assert.deepEqual(route('#/share/shr_abc/events?from=1'), { route: 'share', shareToken: 'shr_abc', shareTab: 'events' });
  assert.deepEqual(route('#/devices'), { route: 'devices', shareToken: '', shareTab: 'monitor' });
  assert.deepEqual(route('#/share/'), { route: 'monitor', shareToken: '', shareTab: 'monitor' });
});

test('share event detail is read-only and loads the public replay endpoint', async () => {
  const { app, root } = createApp();
  const calls = [];
  const client = {
    mode: 'live',
    async getPublicShareReplay(token, eventId) { calls.push({ token, eventId }); return { samples: [2048, 2049], fs: 250 }; },
    async getReplay() { throw new Error('authenticated replay must not be used in share mode'); },
  };
  Object.assign(app.state, {
    route: 'share', shareToken: 'shr_abc', device: { device_id: 'ecg-01', bed_name: '分享床' }, client,
    events: [{ id: 7, device_id: 'ecg-01', kind: 'tachy', severity: 'high', title: '心动过速', state: 'on', t_end_ms: null, t_start_ms: 1000, ack_at_ms: null, has_wave: true, meta: {} }],
  });
  await app.openEvent(7);
  const html = root.innerHTML;
  assert.ok(!html.includes('id="ack-form"'));
  assert.ok(!html.includes('id="sos-resend"'));
  assert.match(html, /临时分享链接仅支持只读查看与波形回放/);
  assert.deepEqual(calls, [{ token: 'shr_abc', eventId: 7 }]);
});

test('device manager exposes sharing to managers and leaving to shared members', async () => {
  const { app, root } = createApp();
  const device = { device_id: 'ecg-09', bed_name: '共享床', online: true, my_role: 'manager', owner_username: 'alice' };
  const client = {
    mode: 'live',
    async getMembers() {
      return [
        { user_id: 0, username: 'alice', display_name: '爱丽丝', role: 'owner', created_at_ms: 1 },
        { user_id: 5, username: 'bob', display_name: '鲍勃', role: 'manager', created_at_ms: 2 },
      ];
    },
    async getShares() { return []; },
    subscribe() { return () => {}; },
  };
  Object.assign(app.state, { route: 'devices', devices: [device], device: null, user: { id: 5, username: 'bob' }, client });
  await app.openDeviceManager('ecg-09', 'sharing');
  let html = root.innerHTML + (app.find('device-manager-body')?._html || '');
  assert.match(html, /共享与分享/);
  assert.match(html, /id="share-create-form"/);
  assert.ok(!html.includes('member-add-form'));
  assert.match(html, /只有设备拥有者可以添加或调整成员权限/);

  app.closeModal();
  await app.openDeviceManager('ecg-09', 'basic');
  html = root.innerHTML;
  assert.match(html, /退出共享设备/);
  assert.match(html, /data-action="leave-device"/);
});
