import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiClient, ApiError } from '../dashboard/assets/api.js';
import { DemoClient } from '../dashboard/assets/demo.js';
import {
  NOTIFY_EVENT_KINDS, COOLDOWN_OPTIONS, NOTIFY_PROVIDERS,
  serializeNotifySettings, serializeChannelDraft, maskTarget, wechatStatusInfo,
  eventKindDescription, providerLabel, createNotificationUI,
} from '../dashboard/assets/notifications.js';

const ALL_KINDS = ['sos', 'fall', 'tachy', 'brady', 'arrhythmia', 'lead_off', 'offline', 'symptom', 'env_temp', 'env_humi', 'env_pressure'];
const device = { device_id: 'ecg-01', bed_name: '客厅监护', my_role: 'viewer' };
const fullSettings = {
  device_id: 'ecg-01', enabled: true, event_kinds: ALL_KINDS,
  cooldown_s: 300, notify_on_recover: false, offline_threshold_s: 60, updated_at_ms: 0,
};
const wechat = {
  configured: true, push_configured: true, bound: true, openid_masked: 'oDemo***8888',
  push_enabled: true, scope: 'urgent', quota_exhausted: false,
  last_push_at_ms: null, last_push_ok: null, last_push_errcode: null, last_push_error: null,
};
const channel = {
  id: 7, owner_user_id: 0, provider: 'wecom', name: '家人企业微信',
  target: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=demo-key',
  secret: '', has_secret: false, scope: 'all', enabled: true,
  created_at_ms: 1, updated_at_ms: 1,
};

test('the event catalog matches API_CONTRACT 4.1 exactly, grouped for the two cards', () => {
  assert.deepEqual(NOTIFY_EVENT_KINDS.map(item => item.key), ALL_KINDS);
  assert.deepEqual(NOTIFY_EVENT_KINDS.filter(item => item.group === 'urgent').map(item => item.key), ['sos', 'fall', 'tachy', 'brady', 'arrhythmia']);
  assert.deepEqual(NOTIFY_EVENT_KINDS.filter(item => item.group === 'daily').map(item => item.key), ['lead_off', 'offline', 'symptom', 'env_temp', 'env_humi', 'env_pressure']);
  const labels = Object.fromEntries(NOTIFY_EVENT_KINDS.map(item => [item.key, item.label]));
  assert.deepEqual(labels, {
    sos: 'SOS 紧急呼叫', fall: '跌倒告警', tachy: '心动过速', brady: '心动过缓', arrhythmia: '心律不齐 / 室早',
    lead_off: '导联脱落', offline: '设备离线', symptom: '患者症状打标', env_temp: '环境温度异常',
    env_humi: '环境湿度异常', env_pressure: '气压骤变预警',
  });
  assert.deepEqual(NOTIFY_EVENT_KINDS.filter(item => item.noCooldown).map(item => item.key), ['sos', 'fall']);
  const offline = NOTIFY_EVENT_KINDS.find(item => item.key === 'offline');
  assert.equal(eventKindDescription(offline, 60), '设备断连超过 60 秒');
  assert.equal(eventKindDescription(offline, 85), '设备断连超过 85 秒');
  assert.equal(eventKindDescription(NOTIFY_EVENT_KINDS.find(item => item.key === 'sos'), 60), '患者长按设备 SOS 求助键');
  assert.deepEqual(COOLDOWN_OPTIONS.map(item => [item.value, item.label]), [[60, '1 分钟'], [300, '5 分钟'], [900, '15 分钟']]);
  assert.deepEqual(NOTIFY_PROVIDERS.map(item => item.key), ['serverchan', 'wecom', 'dingtalk', 'feishu']);
  assert.equal(providerLabel('wechat'), '微信小程序');
});

test('settings serialization keeps only the four PUT fields and validates the contract limits', () => {
  assert.deepEqual(serializeNotifySettings({ ...fullSettings, ignored: true }), {
    enabled: true, event_kinds: ALL_KINDS, cooldown_s: 300, notify_on_recover: false,
  });
  const deduped = serializeNotifySettings({ ...fullSettings, event_kinds: ['sos', 'sos', 'fall'] });
  assert.deepEqual(deduped.event_kinds, ['sos', 'fall']);
  assert.deepEqual(serializeNotifySettings({ ...fullSettings, event_kinds: [] }).event_kinds, []);
  assert.throws(() => serializeNotifySettings({ ...fullSettings, event_kinds: ['bogus'] }), /不支持的事件类型/);
  assert.throws(() => serializeNotifySettings({ ...fullSettings, event_kinds: 'sos' }), /事件类型/);
  assert.throws(() => serializeNotifySettings({ ...fullSettings, cooldown_s: 120 }), /1 分钟、5 分钟或 15 分钟/);
  assert.equal(serializeNotifySettings({ ...fullSettings, cooldown_s: '900' }).cooldown_s, 900);
});

test('channel drafts accept SendKey or URLs, require webhooks elsewhere, and never leak extra fields', () => {
  assert.deepEqual(serializeChannelDraft({
    provider: 'serverchan', name: ' 家人提醒 ', target: ' SCTdemoKey123 ', secret: ' ', scope: 'urgent', enabled: true, extra: 'x',
  }), { provider: 'serverchan', name: '家人提醒', target: 'SCTdemoKey123', secret: '', scope: 'urgent', enabled: true });
  assert.equal(serializeChannelDraft({ provider: 'serverchan', name: 'x', target: 'https://sctapi.ftqq.com/key.send' }).target, 'https://sctapi.ftqq.com/key.send');
  assert.equal(serializeChannelDraft({ provider: 'wecom', name: 'x', target: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x' }).scope, 'all');
  assert.equal(serializeChannelDraft({ provider: 'dingtalk', name: 'x', target: 'https://example.com', secret: ' SECdemo ' }).secret, 'SECdemo');
  assert.equal(serializeChannelDraft({ provider: 'wecom', name: 'x', target: 'https://example.com', secret: 'leftover' }).secret, '', 'platforms without signing never keep a secret');
  assert.throws(() => serializeChannelDraft({ provider: 'wecom', name: 'x', target: 'ftp://example.com/hook' }), /https:\/\/ 或 http:\/\//);
  assert.throws(() => serializeChannelDraft({ provider: 'feishu', name: 'x', target: 'not-a-url' }), /https:\/\/ 或 http:\/\//);
  assert.throws(() => serializeChannelDraft({ provider: 'serverchan', name: '', target: 'SCTdemoKey123' }), /名称/);
  assert.throws(() => serializeChannelDraft({ provider: 'serverchan', name: 'x', target: 'SCTdemoKey123', scope: 'some' }), /接收级别/);
  assert.throws(() => serializeChannelDraft({ provider: 'webhook', name: 'x', target: 'https://example.com' }), /推送平台/);
  assert.throws(() => serializeChannelDraft({ provider: 'dingtalk', name: 'x', target: 'https://example.com', secret: 's'.repeat(256) }), /255/);
  assert.equal(serializeChannelDraft({ provider: 'feishu', name: 'x', target: 'https://example.com', id: 9 }).id, 9);
  assert.equal(serializeChannelDraft({ provider: 'feishu', name: 'x', target: 'https://example.com', enabled: undefined }).enabled, true);
});

test('target summaries hide credentials and WeChat status copy is unambiguous', () => {
  assert.equal(maskTarget({ provider: 'serverchan', target: 'SCTdemoKey123' }), 'SCT***');
  assert.equal(maskTarget({ provider: 'serverchan', target: 'https://sctapi.ftqq.com/key.send' }), 'sctapi.ftqq.com');
  assert.equal(maskTarget({ provider: 'wecom', target: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=secret' }), 'qyapi.weixin.qq.com');
  assert.equal(maskTarget({ provider: 'dingtalk', target: '' }), '尚未填写');
  assert.deepEqual(wechatStatusInfo({ configured: false, push_configured: false }).key, 'unconfigured');
  assert.equal(wechatStatusInfo({ configured: true, push_configured: false }).description, '服务端暂未启用微信订阅消息。');
  assert.equal(wechatStatusInfo({ configured: true, push_configured: true, bound: false }).description, '请在微信小程序「我的」页面绑定当前账号并授权订阅提醒。');
  assert.equal(wechatStatusInfo({ ...wechat, quota_exhausted: true }).badge, '一次性订阅次数已用完，请在小程序重新订阅');
  assert.equal(wechatStatusInfo({ ...wechat }).badge, '已开启订阅');
  assert.equal(wechatStatusInfo({ ...wechat, push_enabled: false }).badge, '已暂停（需在小程序重新订阅）');
});

test('API adapters use the new paths, complete bodies, and keep channel_id=0 in log queries', async () => {
  const originalFetch = globalThis.fetch, requests = [];
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), options });
    let body = { ok: true };
    if (url.endsWith('/notify-settings')) body = { ...fullSettings };
    if (url === '/api/notify-channels' && (options.method || 'GET') === 'GET') body = { wechat: { ...wechat }, channels: [{ ...channel }] };
    if (url === '/api/notify-channels' && options.method === 'POST') body = { ...channel, id: 8 };
    if (url === '/api/notify-channels/7' && options.method === 'PUT') body = { ...channel };
    if (url.endsWith('/test')) body = { ok: true, status_code: 200, latency_ms: 12, response_preview: '{}', message_preview: '测试', error: null };
    if (url === '/api/auth/wechat/preferences') body = { ...wechat, scope: 'all' };
    if (url === '/api/auth/wechat/test') body = { ok: true, errcode: 0, errmsg: 'ok', status_code: 200, latency_ms: 12, message_preview: '测试', error: null };
    if (url.startsWith('/api/notify-logs')) body = { logs: [{ id: 3, channel_id: 0, ok: true }] };
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  };
  const api = new ApiClient({ token: 'opaque-token' });
  try {
    for (const legacy of ['getRules', 'getPresets', 'saveRule', 'deleteRule', 'getNotifyPresets']) assert.equal(api[legacy], undefined, `${legacy} must be removed`);

    const settings = await api.getNotifySettings('a/b');
    assert.equal(settings.device_id, 'ecg-01');
    await api.saveNotifySettings('a/b', { ...fullSettings, device_id: 'ignored', offline_threshold_s: 60 });
    const account = await api.getChannels();
    assert.equal(account.wechat.openid_masked, 'oDemo***8888');
    assert.equal(account.channels[0].id, 7);
    await api.saveChannel({ ...channel, id: undefined, owner_user_id: 9, has_secret: true, edited_at_ms: 2 });
    await api.saveChannel(channel);
    await api.testChannel(7, { device_id: 'a/b' });
    await api.testChannel(7);
    await api.updateWeChatPreferences({ scope: 'all', ignored: true });
    await api.updateWeChatPreferences({ push_enabled: false });
    await api.testWeChat({ device_id: 'a/b' });
    await api.testWeChat();
    const logs = await api.getNotifyLogs({ channel_id: 0, limit: 50 });
    assert.equal(logs[0].channel_id, 0);
    await api.deleteChannel(7);

    assert.deepEqual(requests.map(request => [request.options.method || 'GET', request.url]), [
      ['GET', '/api/devices/a%2Fb/notify-settings'],
      ['PUT', '/api/devices/a%2Fb/notify-settings'],
      ['GET', '/api/notify-channels'],
      ['POST', '/api/notify-channels'],
      ['PUT', '/api/notify-channels/7'],
      ['POST', '/api/notify-channels/7/test'],
      ['POST', '/api/notify-channels/7/test'],
      ['PATCH', '/api/auth/wechat/preferences'],
      ['PATCH', '/api/auth/wechat/preferences'],
      ['POST', '/api/auth/wechat/test'],
      ['POST', '/api/auth/wechat/test'],
      ['GET', '/api/notify-logs?channel_id=0&limit=50'],
      ['DELETE', '/api/notify-channels/7'],
    ]);
    assert.deepEqual(JSON.parse(requests[1].options.body), {
      enabled: true, event_kinds: ALL_KINDS, cooldown_s: 300, notify_on_recover: false,
    });
    assert.deepEqual(Object.keys(JSON.parse(requests[3].options.body)).sort(), ['enabled', 'name', 'provider', 'scope', 'secret', 'target']);
    assert.deepEqual(JSON.parse(requests[3].options.body), {
      provider: 'wecom', name: '家人企业微信', target: channel.target, secret: '', scope: 'all', enabled: true,
    });
    assert.deepEqual(JSON.parse(requests[5].options.body), { device_id: 'a/b' });
    assert.deepEqual(JSON.parse(requests[6].options.body), {});
    assert.deepEqual(JSON.parse(requests[7].options.body), { scope: 'all' });
    assert.deepEqual(JSON.parse(requests[8].options.body), { push_enabled: false });
    assert.deepEqual(JSON.parse(requests[9].options.body), { device_id: 'a/b' });
    assert.deepEqual(JSON.parse(requests[10].options.body), {});
    for (const request of requests) assert.equal(request.options.headers.Authorization, 'Bearer opaque-token');
  } finally { api.close(); globalThis.fetch = originalFetch; }
});

test('demo seeds per-device subscriptions, a bound WeChat account, and local-only delivery records', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), storage = new Map(), originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) } });
  let networkCalls = 0;
  globalThis.fetch = async () => { networkCalls++; throw new Error('Demo must not send HTTP'); };
  const clients = [];
  try {
    const demo = new DemoClient(); clients.push(demo);
    const defaults = await demo.getNotifySettings('ecg-01');
    assert.equal(defaults.enabled, true);
    assert.deepEqual(defaults.event_kinds, ALL_KINDS);
    assert.equal(defaults.cooldown_s, 300);
    assert.equal(defaults.notify_on_recover, false);
    assert.equal(defaults.offline_threshold_s, 60);
    assert.equal(defaults.updated_at_ms, 0);

    const saved = await demo.saveNotifySettings('ecg-01', {
      enabled: false, event_kinds: ['sos', 'fall', 'offline'], cooldown_s: 60, notify_on_recover: true, ignored: true,
    });
    assert.deepEqual(saved.event_kinds, ['sos', 'fall', 'offline']);
    assert.equal(saved.cooldown_s, 60);
    assert.equal(saved.notify_on_recover, true);
    assert.ok(saved.updated_at_ms > 0);
    assert.deepEqual((await demo.getNotifySettings('ecg-02')).event_kinds, ALL_KINDS, 'subscriptions are per device');
    await assert.rejects(demo.saveNotifySettings('ecg-01', { cooldown_s: 120 }), error => error.status === 422);
    await assert.rejects(demo.saveNotifySettings('ecg-01', { event_kinds: ['bogus'] }), error => error.status === 422);

    const account = await demo.getChannels();
    assert.equal(account.wechat.configured, true);
    assert.equal(account.wechat.push_configured, true);
    assert.equal(account.wechat.bound, true);
    assert.equal(account.wechat.openid_masked, 'oDemo***8888');
    assert.equal(account.wechat.push_enabled, true);
    assert.equal(account.wechat.scope, 'urgent');
    assert.equal(account.wechat.quota_exhausted, false);
    assert.deepEqual(account.channels, []);

    const created = await demo.saveChannel({
      provider: 'dingtalk', name: '家人钉钉', target: 'https://oapi.dingtalk.com/robot/send?access_token=demo',
      secret: 'SECdemo', scope: 'urgent', enabled: true,
    });
    assert.equal(created.has_secret, true);
    assert.equal(created.scope, 'urgent');
    await assert.rejects(demo.saveChannel({ provider: 'wecom', name: '坏地址', target: 'ftp://example.com/hook' }), error => error.status === 422);
    await assert.rejects(demo.saveChannel({ provider: 'webhook', name: 'x', target: 'https://example.com' }), error => error.status === 422);

    const result = await demo.testChannel(created.id, { device_id: 'ecg-01' });
    assert.equal(result.ok, true);
    assert.equal(result.simulated, true);
    assert.equal(result.status_code, 200);
    assert.match(result.message_preview, /心迹测试提醒/);
    assert.match(result.message_preview, /1 号监测设备/);
    let logs = await demo.getNotifyLogs();
    assert.equal(logs[0].channel_id, created.id);
    assert.equal(logs[0].provider, 'dingtalk');
    assert.match(logs[0].message_preview, /这是一条测试提醒/);

    const scoped = await demo.updateWeChatPreferences({ scope: 'all' });
    assert.equal(scoped.scope, 'all');
    await assert.rejects(demo.updateWeChatPreferences({ push_enabled: true }), error => error.status === 422);
    const push = await demo.testWeChat({ device_id: 'ecg-01' });
    assert.equal(push.ok, true);
    assert.equal(push.errcode, 0);
    assert.match(push.message_preview, /心迹测试提醒/);
    const wechatStatus = (await demo.getChannels()).wechat;
    assert.ok(wechatStatus.last_push_at_ms > 0);
    assert.equal(wechatStatus.last_push_ok, true);
    logs = await demo.getNotifyLogs({ channel_id: 0 });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].channel_name, '微信订阅消息');
    assert.equal(logs[0].provider, 'wechat');
    const paused = await demo.updateWeChatPreferences({ push_enabled: false });
    assert.equal(paused.push_enabled, false);

    const restored = new DemoClient(); clients.push(restored);
    assert.deepEqual((await restored.getNotifySettings('ecg-01')).event_kinds, ['sos', 'fall', 'offline']);
    assert.equal((await restored.getChannels()).channels[0].name, '家人钉钉');
    assert.equal((await restored.getNotifyLogs()).length, 2);
    await restored.deleteChannel(created.id);
    assert.deepEqual((await restored.getChannels()).channels, []);
    assert.equal((await restored.getNotifyLogs()).length, 2, 'historical logs survive channel deletion');
    assert.equal(networkCalls, 0);
  } finally {
    for (const client of clients) client.close();
    globalThis.fetch = originalFetch;
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor); else delete globalThis.localStorage;
  }
});

test('the notification center renders all three sections and leaves viewer subscriptions editable', async () => {
  const client = {
    mode: 'live',
    async getNotifySettings() { return { ...fullSettings }; },
    async getChannels() { return { wechat: { ...wechat }, channels: [{ ...channel }] }; },
    async getNotifyLogs() { return [{ id: 1, channel_id: 0, channel_name: '微信订阅消息', provider: 'wechat', event_kind: 'offline', state: 'on', title: '【客厅监护】设备离线', message_preview: '设备已离线超过 60 秒', ok: true, status_code: 200, latency_ms: 20, created_at_ms: 1 }]; },
  };
  const ui = createNotificationUI({ getClient: () => client, getDevice: () => ({ ...device, my_role: 'viewer' }), onRender: () => {} });
  try {
    await ui.load();
    const html = ui.renderNotifyCenter();
    assert.match(html, /客厅监护 · 个人提醒设置/);
    assert.match(html, /以下设置仅发给你自己，不影响其他家庭成员/);
    assert.match(html, /按单类事件独立计时；SOS 与跌倒永远立即提醒/);
    assert.match(html, /事件恢复或设备重新上线时提醒，仅通过第三方方式发送，不消耗微信配额/);
    assert.match(html, /紧急健康告警/);
    assert.match(html, /微信默认直达/);
    assert.match(html, /设备与日常提醒/);
    assert.match(html, /第三方默认接收/);
    assert.match(html, /心率、温湿度与跌倒判定阈值请在「设备管理 → 采集配置」中修改并下发到设备。/);
    assert.match(html, /data-notify-kind="sos"/);
    assert.match(html, /免冷却/);
    assert.doesNotMatch(html, /data-notify-kind="sos"[^>]*disabled/);
    assert.match(html, /我的接收方式/);
    assert.match(html, /发送测试/);
    assert.match(html, /暂停/);
    assert.match(html, /最近推送记录/);
    assert.match(html, /已送达/);
    assert.match(html, /微信小程序/);
  } finally { ui.destroy(); }
});

test('without a device the hint is shown while channels and logs stay usable', async () => {
  const client = {
    mode: 'live',
    async getChannels() { return { wechat: { ...wechat }, channels: [] }; },
    async getNotifyLogs() { return []; },
  };
  const ui = createNotificationUI({ getClient: () => client, getDevice: () => null, onRender: () => {} });
  try {
    await ui.load();
    const html = ui.renderNotifyCenter();
    assert.match(html, /添加或接入设备后，可在此逐项开关该设备的健康提醒/);
    assert.match(html, /我的接收方式/);
    assert.match(html, /最近推送记录/);
    assert.match(html, /添加推送方式/);
  } finally { ui.destroy(); }
});

test('a late pre-write channel GET cannot revert a completed enable/disable update', async () => {
  let requestCount = 0, releaseOldRead, writes = 0, stored = { ...channel };
  const client = {
    mode: 'live',
    async getNotifySettings() { return { ...fullSettings }; },
    getChannels: async () => {
      requestCount++;
      if (requestCount === 2) return new Promise(resolve => { releaseOldRead = resolve; });
      return { wechat: { ...wechat }, channels: [{ ...stored }] };
    },
    async getNotifyLogs() { return []; },
    async saveChannel(body) { writes++; stored = { ...body }; return { ...stored }; },
  };
  const ui = createNotificationUI({ getClient: () => client, getDevice: () => ({ ...device }), onRender: () => {} });
  const listeners = {};
  const root = { matches: () => true, addEventListener: (event, fn) => { listeners[event] = fn; } };
  try {
    await ui.load();
    ui.mountNotifyCenter(root);
    const refresh = ui.load();
    assert.match(ui.renderNotifyCenter(), /data-action="notify-toggle-channel"[^>]*disabled/, 'refresh disables mutations in the normal UI');
    // Model a handler already queued before the disabled UI redraw / an overlapping writer.
    listeners.change({ target: { matches: () => false, dataset: { action: 'notify-toggle-channel', id: '7' }, checked: false } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes, 1);
    assert.equal(stored.enabled, false);
    assert.match(ui.renderNotifyCenter(), /已停用/);
    releaseOldRead({ wechat: { ...wechat }, channels: [{ ...channel, enabled: true }] });
    await refresh;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requestCount, 3, 'a superseded snapshot gets one fresh read');
    assert.match(ui.renderNotifyCenter(), /已停用/);
    assert.doesNotMatch(ui.renderNotifyCenter(), /data-action="notify-toggle-channel"[^>]*checked/);
  } finally { ui.destroy(); }
});

test('device switches save immediately, stay optimistic and roll back on failure', async () => {
  let stored = { ...fullSettings }, fail = false, writes = 0;
  const toasts = [];
  const client = {
    mode: 'live',
    async getNotifySettings() { return { ...stored }; },
    async getChannels() { return { wechat: { ...wechat }, channels: [] }; },
    async getNotifyLogs() { return []; },
    async saveNotifySettings(id, body) {
      writes++;
      if (fail) throw new ApiError('保存失败，请稍后重试。', 500);
      stored = { ...stored, ...body };
      return { ...stored };
    },
  };
  const ui = createNotificationUI({ getClient: () => client, getDevice: () => ({ ...device }), toast: (message, error) => toasts.push({ message, error }), onRender: () => {} });
  const listeners = {};
  const root = { matches: () => true, addEventListener: (event, fn) => { listeners[event] = fn; } };
  try {
    await ui.load();
    ui.mountNotifyCenter(root);
    listeners.change({ target: { matches: selector => selector === '[data-notify-setting]', dataset: { notifySetting: 'enabled' }, checked: false } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes, 1);
    assert.equal(stored.enabled, false);
    assert.match(ui.renderNotifyCenter(), /提醒已暂停/);

    fail = true;
    listeners.change({ target: { matches: selector => selector === '[data-notify-setting]', dataset: { notifySetting: 'enabled' }, checked: true } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes, 2);
    assert.equal(stored.enabled, false, 'a failed write never reaches the server state');
    assert.match(ui.renderNotifyCenter(), /提醒已暂停/, 'optimistic update rolls back');
    assert.ok(toasts.some(toast => toast.error && /保存失败/.test(toast.message)));
  } finally { ui.destroy(); }
});
