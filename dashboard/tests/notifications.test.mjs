import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiClient } from '../dashboard/assets/api.js';
import { DemoClient } from '../dashboard/assets/demo.js';
import { RULE_EVENT_KINDS, describeRule, serializeRuleDraft, serializeChannelDraft, buildPreviewValues, renderRulePreview, renderTemplate, createNotificationUI } from '../dashboard/assets/notifications.js';

const fullRule = {
  id: 32, name: '心率异常推送', preset_key: 'hr_rhythm', enabled: true, severity: 'high',
  trigger_type: 'event', event_kinds: ['tachy', 'brady'], offline_s: null,
  cooldown_s: 120, notify_on_recover: true,
  title_template: '【#BED_NAME#】#RULE_NAME#', message_template: '#HR# bpm · #STATE#', channel_ids: [8, 99],
};
const offlineRule = {
  id: 33, name: '离线守卫', preset_key: 'link_offline', enabled: true, severity: 'warn',
  trigger_type: 'offline', event_kinds: [], offline_s: 90,
  cooldown_s: 300, notify_on_recover: true, title_template: '', message_template: '', channel_ids: [],
};
const fullChannel = {
  name: '课设手机', preset_key: 'webhook', enabled: true, url: 'https://example.com/ecg-webhook', request_method: 'PUT',
  request_type: 'text', request_headers: { 'X-Source': 'ECG-IoT', 'X-Notice': '#RULE_NAME#' }, request_body: '#TITLE#\n#MESSAGE#', verify_tls: false,
};

test('rule PUT retains every backend field and invisible bindings while editing known selections', () => {
  const body = serializeRuleDraft({ name: '改名', channel_ids: [7], enabled: false }, { original: fullRule, availableChannelIds: [7, 8] });
  assert.deepEqual(body, { ...fullRule, name: '改名', channel_ids: [7, 99], enabled: false });
  assert.equal(body.preset_key, 'hr_rhythm');
  assert.equal(body.notify_on_recover, true);
  assert.deepEqual(body.event_kinds, ['tachy', 'brady']);
  assert.equal(body.offline_s, null);
  assert.equal(body.title_template, fullRule.title_template);
  assert.equal(body.message_template, fullRule.message_template);
  assert.deepEqual(fullRule.channel_ids, [8, 99], 'serialization must not modify the rule being viewed');
  // No condition-engine fields may leak into the PUT body.
  for (const legacy of ['logic', 'conditions', 'duration_s', 'ignore_motion_artifact']) assert.equal(legacy in body, false);
});

test('event and offline triggers serialize with backend types and reject bad shapes', () => {
  assert.deepEqual(RULE_EVENT_KINDS.map(item => item.key), [
    'sos', 'fall', 'tachy', 'brady', 'arrhythmia', 'lead_off', 'symptom', 'env_temp', 'env_humi', 'env_pressure',
  ]);
  const event = serializeRuleDraft({ ...fullRule, event_kinds: ['sos', 'sos', 'fall'], cooldown_s: '60', offline_s: 120 });
  assert.deepEqual(event.event_kinds, ['sos', 'fall']);
  assert.equal(event.cooldown_s, 60);
  assert.equal(event.offline_s, null, 'event rules must not persist an offline timeout');
  const offline = serializeRuleDraft({ ...fullRule, trigger_type: 'offline', event_kinds: ['sos'], offline_s: '75' });
  assert.equal(offline.trigger_type, 'offline');
  assert.deepEqual(offline.event_kinds, []);
  assert.equal(offline.offline_s, 75);
  const defaultOffline = serializeRuleDraft({ ...fullRule, trigger_type: 'offline', offline_s: '' });
  assert.equal(defaultOffline.offline_s, 60);

  assert.throws(() => serializeRuleDraft({ ...fullRule, event_kinds: [] }), /至少选择一个设备上报事件/);
  assert.throws(() => serializeRuleDraft({ ...fullRule, event_kinds: ['bogus'] }), /不支持/);
  assert.throws(() => serializeRuleDraft({ ...fullRule, trigger_type: 'metric' }), /触发方式/);
  assert.throws(() => serializeRuleDraft({ ...fullRule, trigger_type: 'offline', offline_s: 0 }), /离线超时/);
  assert.throws(() => serializeRuleDraft({ ...fullRule, cooldown_s: 604801 }), /提醒间隔/);
  assert.throws(() => serializeRuleDraft({ ...fullRule, title_template: 'x'.repeat(256) }), /标题最多/);
});

test('preview substitutes the real snapshot fields, recovery state and event/offline kinds without sending', () => {
  const device = { device_id: 'ecg-01', bed_name: '1 号设备', patient_note: '课设', online: true,
    vitals: { hr: 72, rr_ms: 833, sqi: 98, rhythm_code: 1 }, imu: { posture: 'sitting', motion_score: 0 },
    env: { temp_c: 0, humi_pct: 46, press_hpa: 1013.2, lux: 20, env_level: 'comfort', light_state: 'night' } };
  const values = buildPreviewValues(device, fullRule, { now: 1700000000000, state: '恢复' });
  assert.equal(values['#TEMP#'], '0', 'zero must not become missing data');
  assert.equal(values['#MOTION#'], '0');
  assert.equal(values['#POSTURE#'], '静坐');
  assert.equal(values['#KIND#'], '心动过速');
  assert.equal(values['#TIMESTAMP#'], '1700000000000');
  const preview = renderRulePreview({ ...fullRule, title_template: '#BED_NAME# · #KIND# · #STATE#', message_template: '#HR# / #HR# / #RHYTHM_CODE# / #ENV_LEVEL# / #LIGHT_STATE# / #LUX# / #OFFLINE_S#' }, device, { now: 1700000000000, state: '恢复' });
  assert.equal(preview.title, '1 号设备 · 心动过速 · 恢复');
  assert.equal(preview.message, '72 / 72 / 1 / comfort / night / 20 / 0');
  assert.deepEqual(preview.unresolved, []);
  const blank = renderRulePreview({ name: '离线守卫', trigger_type: 'offline', offline_s: 90, title_template: '', message_template: '' }, device, { state: '恢复' });
  assert.equal(blank.title, '【1 号设备】离线守卫');
  assert.match(blank.message, /已恢复在线/);
  assert.equal(buildPreviewValues(device, { ...offlineRule }, { state: '触发' })['#OFFLINE_S#'], '90');
  assert.deepEqual(renderRulePreview({ ...fullRule, title_template: '#UNKNOWN#' }, device).unresolved, ['#UNKNOWN#']);
  assert.equal(renderTemplate('#HR# / #HR#', { '#HR#': 72 }), '72 / 72');
  assert.equal(describeRule(offlineRule), '设备离线超过 90 秒时推送');
  assert.equal(describeRule(fullRule), '设备上报 心动过速、心动过缓 时推送');
});

test('channel serializer preserves headers, body, method and TLS across edits', () => {
  assert.deepEqual(serializeChannelDraft({ name: '新名字', request_headers: JSON.stringify(fullChannel.request_headers) }, fullChannel), { ...fullChannel, name: '新名字' });
  assert.throws(() => serializeChannelDraft({ ...fullChannel, request_headers: '{bad' }), /JSON 格式/);
  assert.throws(() => serializeChannelDraft({ ...fullChannel, request_headers: { number: 3 } }), /字符串/);
  assert.throws(() => serializeChannelDraft({ ...fullChannel, url: 'file:///etc/passwd' }), /HTTP/);
});

test('notification and rule API adapters use authenticated same-origin paths and complete bodies', async () => {
  const originalFetch = globalThis.fetch, requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    let body = { ok: true };
    if (url === '/api/notify-presets') body = { presets: [{ preset_key: 'bark' }], placeholders: [{ tag: '#HR#' }], tokens: [{ tag: '#HR#' }] };
    if (url === '/api/notify-channels' && options.method === 'GET') body = { channels: [{ id: 7, ...fullChannel }] };
    if (url.startsWith('/api/notify-logs')) body = { logs: [{ id: 2, ok: false }] };
    if (url.endsWith('/rules')) body = { id: 5 };
    if (url.endsWith('/rules/32')) body = { id: 32 };
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  };
  const api = new ApiClient({ token: 'opaque-token' });
  try {
    assert.equal((await api.getNotifyPresets()).presets[0].preset_key, 'bark');
    assert.equal((await api.getChannels())[0].id, 7);
    await api.saveChannel(fullChannel);
    await api.saveChannel({ ...fullChannel, id: 7, owner_user_id: 999, created_at_ms: 10 });
    await api.testChannel(7, { device_id: 'a/b' });
    await api.testChannel(7);
    assert.equal((await api.getNotifyLogs({ channel_id: 7, device_id: 'a/b', limit: 50 }))[0].ok, false);
    await api.deleteChannel(7);
    await api.saveRule('a/b', { ...fullRule, id: undefined });
    await api.saveRule('a/b', fullRule);
    assert.deepEqual(requests.map(request => [request.options.method, request.url]), [
      ['GET', '/api/notify-presets'], ['GET', '/api/notify-channels'], ['POST', '/api/notify-channels'], ['PUT', '/api/notify-channels/7'],
      ['POST', '/api/notify-channels/7/test'], ['POST', '/api/notify-channels/7/test'], ['GET', '/api/notify-logs?channel_id=7&device_id=a%2Fb&limit=50'], ['DELETE', '/api/notify-channels/7'],
      ['POST', '/api/devices/a%2Fb/rules'], ['PUT', '/api/devices/a%2Fb/rules/32'],
    ]);
    assert.deepEqual(JSON.parse(requests[2].options.body), fullChannel);
    assert.deepEqual(JSON.parse(requests[3].options.body), fullChannel);
    assert.deepEqual(JSON.parse(requests[4].options.body), { device_id: 'a/b' });
    assert.deepEqual(JSON.parse(requests[5].options.body), {});
    const ruleBody = JSON.parse(requests[8].options.body);
    assert.equal(ruleBody.id, undefined);
    assert.deepEqual(Object.keys(ruleBody).sort(), [
      'channel_ids', 'cooldown_s', 'enabled', 'event_kinds', 'message_template', 'name', 'notify_on_recover',
      'offline_s', 'preset_key', 'severity', 'title_template', 'trigger_type',
    ].sort());
    for (const request of requests) assert.equal(request.options.headers.Authorization, 'Bearer opaque-token');
  } finally { api.close(); globalThis.fetch = originalFetch; }
});

test('demo exposes all four exact backend preset identities and seven notification services', async () => {
  const demo = new DemoClient();
  try {
    const presets = (await demo.getPresets()).presets;
    assert.deepEqual(presets.map(rule => [rule.preset_key, rule.trigger_type, rule.event_kinds, rule.offline_s, rule.cooldown_s, rule.notify_on_recover]), [
      ['sos_fall', 'event', ['sos', 'fall'], null, 30, false],
      ['hr_rhythm', 'event', ['tachy', 'brady', 'arrhythmia'], null, 120, true],
      ['lead_env', 'event', ['lead_off', 'env_temp', 'env_humi', 'env_pressure'], null, 300, true],
      ['link_offline', 'offline', [], 60, 300, true],
    ]);
    assert.equal(presets[0].title_template, '【#BED_NAME#】紧急： #KIND#');
    assert.match(presets[2].message_template, /#ENV_LEVEL#/);
    assert.match(presets[3].message_template, /#OFFLINE_S#/);
    for (const preset of presets) {
      assert.equal('conditions' in preset, false);
      assert.equal('logic' in preset, false);
      assert.equal('duration_s' in preset, false);
      assert.equal('ignore_motion_artifact' in preset, false);
    }
    const notification = await demo.getNotifyPresets();
    assert.deepEqual(notification.presets.map(preset => preset.preset_key).sort(), ['bark', 'wecom', 'feishu', 'dingtalk', 'telegram', 'pushplus', 'webhook'].sort());
    assert.deepEqual(notification.placeholders, notification.tokens);
    assert.equal(notification.presets.find(item => item.preset_key === 'telegram').request_body, '{"chat_id":"YOUR_CHAT_ID","text":"#TITLE#\\n#MESSAGE#"}');
  } finally { demo.close(); }
});

test('demo persists account channels and custom rules; tests stay local and deletion clears bindings on every device', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), storage = new Map(), originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) } });
  let networkCalls = 0;
  globalThis.fetch = async () => { networkCalls++; throw new Error('Demo must not send HTTP'); };
  const clients = [];
  try {
    const demo = new DemoClient(); clients.push(demo);
    const channel = await demo.saveChannel(fullChannel);
    const { id: ignored, ...ruleInput } = fullRule;
    const first = await demo.saveRule('ecg-01', { ...ruleInput, channel_ids: [channel.id] });
    const second = await demo.saveRule('ecg-01', { ...offlineRule, id: undefined, channel_ids: [channel.id] });
    assert.equal(second.trigger_type, 'offline');
    assert.equal(second.offline_s, 90);
    await demo.saveRule('ecg-02', { ...ruleInput, channel_ids: [channel.id], title_template: '#DEVICE_ID# 报警', message_template: '自定义 #TEMP#' });
    const result = await demo.testChannel(channel.id, { device_id: 'ecg-01' });
    assert.equal(result.ok, true); assert.equal(result.simulated, true); assert.equal(networkCalls, 0);
    assert.equal((await demo.getNotifyLogs({ channel_id: channel.id }))[0].channel_name, fullChannel.name);
    const restored = new DemoClient(); clients.push(restored);
    assert.deepEqual((await restored.getChannels())[0], channel);
    assert.equal((await restored.getRules('ecg-01')).find(rule => rule.id === first.id).message_template, fullRule.message_template);
    assert.equal((await restored.getNotifyLogs()).length, 1);
    const bark = (await restored.getNotifyPresets()).presets.find(item => item.preset_key === 'bark');
    const incomplete = await restored.saveChannel({ ...bark, enabled: true });
    const failure = await restored.testChannel(incomplete.id);
    assert.equal(failure.ok, false); assert.equal(failure.status_code, null); assert.match(failure.error, /YOUR_/);
    await restored.deleteChannel(channel.id);
    assert.ok((await restored.getRules('ecg-01')).every(rule => !rule.channel_ids.includes(channel.id)));
    assert.ok((await restored.getRules('ecg-02')).every(rule => !rule.channel_ids.includes(channel.id)));
    assert.equal((await restored.getNotifyLogs()).length, 2, 'historical logs survive channel deletion');
    await restored.login({ username: 'another_demo_account' });
    assert.deepEqual(await restored.getChannels(), []); assert.deepEqual(await restored.getNotifyLogs(), []);
    await restored.login({ username: 'demo' }); assert.equal((await restored.getChannels()).length, 1);
    assert.equal(networkCalls, 0);
  } finally {
    for (const client of clients) client.close(); globalThis.fetch = originalFetch;
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor); else delete globalThis.localStorage;
  }
});

test('a late pre-write channel GET cannot revert a completed enable/disable update', async () => {
  let requestCount = 0, releaseOldRead, stored = { id: 7, ...fullChannel }, writes = 0;
  const client = {
    mode: 'live',
    getChannels: async () => {
      requestCount++;
      if (requestCount === 2) return new Promise(resolve => { releaseOldRead = resolve; });
      return [{ ...stored }];
    },
    getNotifyPresets: async () => ({ presets: [{ preset_key: 'webhook' }], tokens: [] }),
    getNotifyLogs: async () => [],
    saveChannel: async channel => { writes++; stored = { ...channel }; return { ...stored }; },
  };
  const ui = createNotificationUI({ getClient: () => client, showModal: () => {}, closeModal: () => {} });
  const listeners = {};
  const root = { matches: () => true, addEventListener: (event, fn) => { listeners[event] = fn; } };
  try {
    await ui.loadChannels(); ui.mountChannels(root);
    const refresh = ui.loadChannels();
    assert.match(ui.renderChannels(), /data-action="notify-toggle-channel"[^>]*disabled/, 'refresh disables mutations in the normal UI');
    // Model a handler already queued before the disabled UI redraw / an overlapping writer.
    listeners.change({ target: { matches: () => false, dataset: { action: 'notify-toggle-channel', id: '7' }, checked: false } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes, 1); assert.equal(stored.enabled, false);
    assert.match(ui.renderChannels(), /已停用/);
    releaseOldRead([{ id: 7, ...fullChannel, enabled: true }]);
    await refresh; await new Promise(resolve => setImmediate(resolve));
    assert.equal(requestCount, 3, 'a superseded snapshot gets one fresh read');
    assert.match(ui.renderChannels(), /已停用/);
    assert.doesNotMatch(ui.renderChannels(), /data-action="notify-toggle-channel"[^>]*checked/);
  } finally { ui.destroy(); }
});
