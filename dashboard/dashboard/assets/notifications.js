/** Personal notification settings, account-level push methods and delivery logs. */
import { icon } from './icons.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const copy = value => JSON.parse(JSON.stringify(value));
const checked = value => value ? ' checked' : '';
const disabled = value => value ? ' disabled' : '';
const selected = (a, b) => String(a) === String(b) ? ' selected' : '';
const errorText = error => error?.message || '操作未完成，请稍后重试。';

/** The exact 11 device event kinds from API_CONTRACT 4.1, split for the two cards. */
export const NOTIFY_EVENT_KINDS = [
  { key: 'sos', label: 'SOS 紧急呼叫', description: '患者长按设备 SOS 求助键', group: 'urgent', noCooldown: true },
  { key: 'fall', label: '跌倒告警', description: '端侧检测到疑似跌倒', group: 'urgent', noCooldown: true },
  { key: 'tachy', label: '心动过速', description: '心率超过设备设定上限', group: 'urgent' },
  { key: 'brady', label: '心动过缓', description: '心率低于设备设定下限', group: 'urgent' },
  { key: 'arrhythmia', label: '心律不齐 / 室早', description: 'R-R 初筛心律不齐或端侧 AI 检出室性早搏', group: 'urgent' },
  { key: 'lead_off', label: '导联脱落', description: '电极脱落或心电信号中断', group: 'daily' },
  { key: 'offline', label: '设备离线', description: '设备断连超过 60 秒', group: 'daily', offline: true },
  { key: 'symptom', label: '患者症状打标', description: '患者短按按键记录不适', group: 'daily' },
  { key: 'env_temp', label: '环境温度异常', description: '室内温度超出设定范围', group: 'daily' },
  { key: 'env_humi', label: '环境湿度异常', description: '室内湿度高于设定上限', group: 'daily' },
  { key: 'env_pressure', label: '气压骤变预警', description: '室内气压短时明显变化', group: 'daily' },
];
const eventKindKeys = new Set(NOTIFY_EVENT_KINDS.map(item => item.key));
const eventKindLabels = Object.fromEntries(NOTIFY_EVENT_KINDS.map(item => [item.key, item.label]));

export const COOLDOWN_OPTIONS = [
  { value: 60, label: '1 分钟' },
  { value: 300, label: '5 分钟' },
  { value: 900, label: '15 分钟' },
];
const cooldownValues = new Set(COOLDOWN_OPTIONS.map(item => item.value));

/** The four built-in platforms from API_CONTRACT 5.1, with friendly form copy. */
export const NOTIFY_PROVIDERS = [
  {
    key: 'serverchan', label: 'Server酱', optionLabel: 'Server酱', defaultName: 'Server酱 · 微信提醒',
    credentialLabel: 'SendKey', placeholder: 'SCT... 或 sctp...',
    help: '填写 Server酱 SendKey，或完整推送地址',
  },
  {
    key: 'wecom', label: '企业微信', optionLabel: '企业微信群机器人', defaultName: '企业微信群机器人',
    credentialLabel: 'Webhook 地址', placeholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...',
    help: '在企业微信群中添加「群机器人」，复制它的 Webhook 地址。',
  },
  {
    key: 'dingtalk', label: '钉钉', optionLabel: '钉钉群机器人', defaultName: '钉钉群机器人',
    credentialLabel: 'Webhook 地址', placeholder: 'https://oapi.dingtalk.com/robot/send?access_token=...',
    help: '在钉钉群中添加自定义机器人，复制它的 Webhook 地址。',
    secretLabel: '加签密钥（选填）', secretPlaceholder: 'SEC...',
    secretHelp: '机器人启用「加签」时填写 SEC 开头的密钥；未启用可留空。',
  },
  {
    key: 'feishu', label: '飞书', optionLabel: '飞书群机器人', defaultName: '飞书群机器人',
    credentialLabel: 'Webhook 地址', placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
    help: '在飞书群中添加自定义机器人，复制它的 Webhook 地址。',
    secretLabel: '签名校验密钥（选填）', secretPlaceholder: '留空表示未开启签名校验',
    secretHelp: '机器人启用签名校验时填写对应密钥；未启用可留空。',
  },
];
const providerMap = new Map(NOTIFY_PROVIDERS.map(item => [item.key, item]));
const providerKeys = new Set(NOTIFY_PROVIDERS.map(item => item.key));
const providerNames = { serverchan: 'Server酱', wecom: '企业微信', dingtalk: '钉钉', feishu: '飞书', wechat: '微信小程序' };

export function eventKindLabel(kind) { return eventKindLabels[kind] || kind || '提醒'; }
export function eventKindDescription(item, offlineThresholdS = 60) {
  if (item?.offline) return `设备断连超过 ${Math.max(1, Math.round(Number(offlineThresholdS) || 60))} 秒`;
  return item?.description || '';
}
export function providerLabel(provider) { return providerNames[provider] || '推送方式'; }
export function scopeLabel(scope, short = false) {
  if (short) return scope === 'urgent' ? '仅紧急' : '全部提醒';
  return scope === 'urgent' ? '仅紧急告警' : '全部已开提醒';
}
export function providerMeta(provider) { return providerMap.get(provider) || NOTIFY_PROVIDERS[0]; }

function defaultSettings(deviceId = '') {
  return {
    device_id: String(deviceId || ''),
    enabled: true,
    event_kinds: NOTIFY_EVENT_KINDS.map(item => item.key),
    cooldown_s: 300,
    notify_on_recover: false,
    offline_threshold_s: 60,
    updated_at_ms: 0,
  };
}
export function normalizeSettings(input = {}) {
  const rawKinds = Array.isArray(input.event_kinds) ? input.event_kinds : NOTIFY_EVENT_KINDS.map(item => item.key);
  const kinds = NOTIFY_EVENT_KINDS.map(item => item.key).filter(key => rawKinds.includes(key));
  const cooldown = Number(input.cooldown_s);
  const threshold = Number(input.offline_threshold_s);
  return {
    device_id: String(input.device_id || ''),
    enabled: input.enabled !== false,
    event_kinds: kinds,
    cooldown_s: cooldownValues.has(cooldown) ? cooldown : 300,
    notify_on_recover: Boolean(input.notify_on_recover),
    offline_threshold_s: Number.isFinite(threshold) && threshold > 0 ? Math.round(threshold) : 60,
    updated_at_ms: Number(input.updated_at_ms) || 0,
  };
}

/** Complete PUT body: only the four fields the contract accepts. */
export function serializeNotifySettings(input = {}, { offline_threshold_s = 60 } = {}) {
  const merged = { ...defaultSettings(), offline_threshold_s, ...copy(input) };
  if (!Array.isArray(merged.event_kinds)) throw new Error('请选择要接收的事件类型。');
  const kinds = [];
  for (const raw of merged.event_kinds) {
    const kind = String(raw || '').trim();
    if (!eventKindKeys.has(kind)) throw new Error(`包含不支持的事件类型：${kind || '(空)'}。`);
    if (!kinds.includes(kind)) kinds.push(kind);
  }
  const cooldown = Number(merged.cooldown_s);
  if (!cooldownValues.has(cooldown)) throw new Error('防重复提醒间隔只能选择 1 分钟、5 分钟或 15 分钟。');
  return {
    enabled: Boolean(merged.enabled),
    event_kinds: kinds,
    cooldown_s: cooldown,
    notify_on_recover: Boolean(merged.notify_on_recover),
  };
}

function validHttpUrl(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  return ['http:', 'https:'].includes(url.protocol) && Boolean(url.hostname);
}

/** Friendly create/update body; rejects only what the backend rejects. */
export function serializeChannelDraft(input = {}, original = {}) {
  const merged = { ...copy(original), ...copy(input) };
  const provider = String(merged.provider || '');
  if (!providerKeys.has(provider)) throw new Error('请选择推送平台。');
  const name = String(merged.name || '').trim();
  if (!name) throw new Error('请填写推送方式名称。');
  if (name.length > 128) throw new Error('推送方式名称最多 128 字。');
  const target = String(merged.target ?? '').trim();
  if (!target) throw new Error(provider === 'serverchan' ? '请填写 Server酱 SendKey 或推送地址。' : '请填写群机器人 Webhook 地址。');
  if (target.length > 1024) throw new Error('推送地址或凭据最多 1024 字。');
  if (provider === 'serverchan') {
    if (!validHttpUrl(target) && !/^[A-Za-z0-9_-]{8,128}$/.test(target)) {
      throw new Error('请填写有效的 Server酱 SendKey（SCT... / sctp...），或完整的 http(s) 推送地址。');
    }
  } else if (!validHttpUrl(target)) {
    throw new Error('请填写以 https:// 或 http:// 开头的 Webhook 地址。');
  }
  const rawSecret = String(merged.secret ?? '').trim();
  if (rawSecret.length > 255) throw new Error('加签密钥最多 255 字。');
  const secret = ['dingtalk', 'feishu'].includes(provider) ? rawSecret : '';
  const scope = merged.scope === undefined ? 'all' : String(merged.scope);
  if (!['urgent', 'all'].includes(scope)) throw new Error('请选择接收级别。');
  const body = { provider, name, target, secret, scope, enabled: merged.enabled !== false };
  if (merged.id != null) body.id = merged.id;
  return body;
}

/** A quiet, non-secret summary of where pushes are delivered. */
export function maskTarget(channel = {}) {
  const target = String(channel.target || '').trim();
  if (!target) return '尚未填写';
  if (channel.provider === 'serverchan' && !/^https?:\/\//i.test(target)) {
    return target.length > 6 ? `${target.slice(0, 3)}***` : 'SendKey 已配置';
  }
  try { return new URL(target).host; } catch { return '自定义地址'; }
}

/** Status copy shared by the WeChat card and tests. */
export function wechatStatusInfo(wechat = {}) {
  if (!wechat.configured || !wechat.push_configured) {
    return { key: 'unconfigured', badge: '服务端未启用', type: 'neutral', description: '服务端暂未启用微信订阅消息。' };
  }
  if (!wechat.bound) {
    return { key: 'unbound', badge: '未绑定', type: 'neutral', description: '请在微信小程序「我的」页面绑定当前账号并授权订阅提醒。' };
  }
  if (wechat.quota_exhausted) {
    return { key: 'quota', badge: '一次性订阅次数已用完，请在小程序重新订阅', type: 'high', description: '微信返回「用户未授权或订阅次数耗尽」，重新授权后会恢复推送。' };
  }
  if (wechat.push_enabled) {
    return { key: 'enabled', badge: '已开启订阅', type: 'info', description: '提醒会通过微信小程序订阅消息发送给你，一次性订阅每授权一次可接收一条。' };
  }
  return { key: 'paused', badge: '已暂停（需在小程序重新订阅）', type: 'neutral', description: '微信提醒当前暂停，需要在小程序重新授权订阅后才能继续接收。' };
}

function normalizeWechat(input = {}) {
  return {
    configured: Boolean(input.configured),
    push_configured: Boolean(input.push_configured),
    bound: Boolean(input.bound),
    openid_masked: input.openid_masked || null,
    push_enabled: Boolean(input.push_enabled),
    scope: input.scope === 'all' ? 'all' : 'urgent',
    quota_exhausted: Boolean(input.quota_exhausted),
    last_push_at_ms: input.last_push_at_ms ?? null,
    last_push_ok: input.last_push_ok ?? null,
    last_push_errcode: input.last_push_errcode ?? null,
    last_push_error: input.last_push_error || null,
  };
}
function dateLabel(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}
function truncate(value, length = 80) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > length ? `${text.slice(0, length)}…` : text;
}
function logStatus(log, simulated) {
  if (!log.ok) return '发送失败';
  return simulated ? '模拟成功' : '已送达';
}
function stateLabel(state) { return ({ on: '触发', off: '恢复', test: '测试' })[state] || '—'; }
function logEventLabel(kind) { return kind === 'test' ? '测试提醒' : eventKindLabel(kind); }
function platformMark(provider) {
  return `<span class="notify-provider-mark">${esc(({ serverchan: '酱', wecom: '企', dingtalk: '钉', feishu: '飞' })[provider] || '推')}</span>`;
}

/**
 * The notification center owns loading, optimistic writes and dialogs. The
 * parent owns routing and modal chrome; every listener here is scoped.
 * Any device member (including viewer) may edit their own settings.
 */
export function createNotificationUI({
  getClient,
  getDevice = () => null,
  showModal = () => {},
  closeModal = () => {},
  toast = () => {},
  onRender = () => {},
}) {
  let epoch = 0, modalSerial = 0, mountedCleanup = null, modalCleanup = null;
  let pendingSettings = null, pendingAccount = null;
  let settingsRevision = 0, accountRevision = 0, logsReadSeq = 0;
  let settingsWriteSeq = 0, wechatWriteSeq = 0, settingsInflight = 0, settingsNeedsRefresh = false;
  let data = freshState();

  function freshState() {
    return {
      deviceId: '', settings: null, settingsLoading: false, settingsError: '',
      wechat: null, channels: [], accountLoaded: false, accountLoading: false, accountError: '',
      logs: [], logsLoaded: false, logsLoading: false, logsError: '', logFilter: '',
      busy: new Set(), wechatBusy: false,
    };
  }
  const active = (client, generation) => getClient() === client && generation === epoch;
  const draw = () => onRender();
  const signalModal = () => { modalCleanup?.(); modalCleanup = null; return ++modalSerial; };
  const aliveModal = (form, serial, client, generation) => Boolean(form?.isConnected && serial === modalSerial && active(client, generation));

  function loadAccount() {
    if (pendingAccount) return pendingAccount;
    const client = getClient(), generation = epoch;
    if (!client) return Promise.resolve();
    const readRevision = accountRevision;
    let needsRefresh = false;
    data.accountLoading = true; data.accountError = ''; draw();
    const task = (async () => {
      try {
        const result = await client.getChannels();
        if (!active(client, generation)) return;
        if (readRevision !== accountRevision) { needsRefresh = true; return; }
        data.wechat = normalizeWechat(result?.wechat || {});
        data.channels = Array.isArray(result?.channels) ? result.channels : [];
        data.accountLoaded = true;
        const beforeFilter = data.logFilter;
        reconcileLogFilter();
        if (beforeFilter !== data.logFilter) loadLogs();
      } catch (error) {
        if (active(client, generation) && error?.code !== 'CANCELLED') data.accountError = errorText(error);
      } finally {
        if (active(client, generation)) data.accountLoading = false;
      }
    })();
    pendingAccount = task;
    task.finally(() => {
      if (pendingAccount === task) pendingAccount = null;
      if (!active(client, generation)) return;
      if (needsRefresh) loadAccount().then(draw);
      else draw();
    });
    return task;
  }

  function loadSettings() {
    const device = getDevice();
    const deviceId = device?.device_id || '';
    if (!deviceId || !getClient()) return Promise.resolve();
    if (pendingSettings && pendingSettings.deviceId === deviceId) return pendingSettings.promise;
    const client = getClient(), generation = epoch, readRevision = settingsRevision;
    let needsRefresh = false;
    data.settingsLoading = true; data.settingsError = ''; draw();
    const task = (async () => {
      try {
        const settings = await client.getNotifySettings(deviceId);
        if (!active(client, generation) || data.deviceId !== deviceId) return;
        if (readRevision !== settingsRevision) { needsRefresh = true; return; }
        data.settings = normalizeSettings(settings);
      } catch (error) {
        if (active(client, generation) && data.deviceId === deviceId && error?.code !== 'CANCELLED') data.settingsError = errorText(error);
      } finally {
        if (active(client, generation) && data.deviceId === deviceId) data.settingsLoading = false;
      }
    })();
    const entry = { deviceId, promise: task };
    pendingSettings = entry;
    task.finally(() => {
      if (pendingSettings === entry) pendingSettings = null;
      if (!active(client, generation) || data.deviceId !== deviceId) return;
      if (needsRefresh) loadSettings().then(draw);
      else draw();
    });
    return task;
  }

  async function loadLogs({ filter } = {}) {
    const client = getClient();
    if (!client) return;
    const generation = epoch;
    if (filter !== undefined) data.logFilter = filter;
    const filterValue = data.logFilter;
    const seq = ++logsReadSeq;
    data.logsLoading = true; data.logsError = ''; draw();
    try {
      const query = { limit: 50 };
      if (filterValue !== '') query.channel_id = Number(filterValue);
      const logs = await client.getNotifyLogs(query);
      if (!active(client, generation) || seq !== logsReadSeq) return;
      data.logs = Array.isArray(logs) ? logs : [];
      data.logsLoaded = true;
    } catch (error) {
      if (active(client, generation) && seq === logsReadSeq && error?.code !== 'CANCELLED') data.logsError = errorText(error);
    } finally {
      if (active(client, generation) && seq === logsReadSeq) { data.logsLoading = false; draw(); }
    }
  }

  async function load({ refresh = false } = {}) {
    const client = getClient();
    if (!client) return;
    const generation = epoch;
    const device = getDevice();
    const deviceId = device?.device_id || '';
    if (data.deviceId !== deviceId) {
      data.deviceId = deviceId;
      data.settings = null;
      data.settingsError = '';
      data.settingsLoading = false;
      settingsInflight = 0;
      settingsNeedsRefresh = false;
    }
    const tasks = [loadAccount(), loadLogs()];
    if (deviceId) tasks.push(loadSettings());
    if (refresh) { data.accountError = ''; }
    await Promise.all(tasks);
    if (active(client, generation)) draw();
  }

  function reconcileLogFilter() {
    if (data.logFilter === '' || data.logFilter === '0') return;
    if (!data.channels.some(channel => String(channel.id) === data.logFilter)) data.logFilter = '';
  }

  function currentSettings() {
    const device = getDevice();
    if (!device || data.deviceId !== device.device_id) return null;
    return data.settings;
  }

  async function saveSettings(patch, successMessage = '提醒设置已保存。') {
    const device = getDevice();
    const client = getClient();
    const previous = currentSettings();
    if (!device || !client || !previous) return;
    let body;
    try { body = serializeNotifySettings({ ...previous, ...patch }, { offline_threshold_s: previous.offline_threshold_s }); }
    catch (error) { toast(errorText(error), true); return; }
    const generation = epoch, deviceId = device.device_id, seq = ++settingsWriteSeq;
    settingsRevision++;
    settingsInflight++;
    data.settings = { ...previous, ...body };
    draw();
    try {
      const saved = await client.saveNotifySettings(deviceId, body);
      if (!active(client, generation) || data.deviceId !== deviceId || seq !== settingsWriteSeq) return;
      settingsRevision++;
      data.settings = normalizeSettings({ ...data.settings, ...saved });
      toast(successMessage);
    } catch (error) {
      if (!active(client, generation) || data.deviceId !== deviceId) return;
      if (seq !== settingsWriteSeq) {
        // A newer write superseded this failure; re-read once it settles so
        // the UI cannot keep an optimistic value that never reached the server.
        settingsNeedsRefresh = true;
        return;
      }
      settingsRevision++;
      data.settings = previous;
      if (error?.code !== 'CANCELLED') toast(errorText(error), true);
    } finally {
      settingsInflight = Math.max(0, settingsInflight - 1);
      if (!active(client, generation) || data.deviceId !== deviceId) return;
      if (settingsInflight === 0 && settingsNeedsRefresh) {
        settingsNeedsRefresh = false;
        loadSettings().then(draw);
      } else if (seq === settingsWriteSeq) draw();
    }
  }

  function toggleSetting(key, value) {
    if (!currentSettings()) return;
    const message = key === 'enabled' ? (value ? '已开启当前设备的提醒。' : '已暂停当前设备的提醒。') : '提醒设置已保存。';
    saveSettings({ [key]: value }, message);
  }
  function setCooldown(value) {
    const cooldown = Number(value);
    if (!cooldownValues.has(cooldown) || currentSettings()?.cooldown_s === cooldown) return;
    saveSettings({ cooldown_s: cooldown });
  }
  function toggleKind(key, enabled) {
    const settings = currentSettings();
    if (!settings || !eventKindKeys.has(key)) return;
    const chosen = new Set(settings.event_kinds);
    if (enabled) chosen.add(key); else chosen.delete(key);
    saveSettings({ event_kinds: NOTIFY_EVENT_KINDS.map(item => item.key).filter(value => chosen.has(value)) });
  }

  async function updateWechat(patch, successMessage) {
    const client = getClient();
    if (!client || !data.wechat || data.wechatBusy) return;
    const generation = epoch, previous = data.wechat, seq = ++wechatWriteSeq;
    accountRevision++;
    data.wechat = { ...previous, ...patch };
    data.wechatBusy = true;
    draw();
    try {
      const saved = await client.updateWeChatPreferences(patch);
      if (!active(client, generation) || seq !== wechatWriteSeq) return;
      accountRevision++;
      data.wechat = normalizeWechat(saved);
      toast(successMessage);
    } catch (error) {
      if (!active(client, generation) || seq !== wechatWriteSeq) return;
      accountRevision++;
      data.wechat = previous;
      if (error?.code !== 'CANCELLED') toast(errorText(error), true);
    } finally {
      if (active(client, generation) && seq === wechatWriteSeq) { data.wechatBusy = false; draw(); }
    }
  }

  async function testWeChat() {
    const client = getClient();
    if (!client || !data.wechat?.bound || data.wechatBusy) return;
    const generation = epoch, device = getDevice();
    data.wechatBusy = true; draw();
    try {
      const result = await client.testWeChat(device?.device_id ? { device_id: device.device_id } : {});
      if (!active(client, generation)) return;
      await Promise.all([loadAccount(), loadLogs()]);
      if (!active(client, generation)) return;
      resultDialog('微信提醒测试', result, { wechat: true });
    } catch (error) {
      if (active(client, generation) && error?.code !== 'CANCELLED') toast(errorText(error), true);
    } finally {
      if (active(client, generation)) { data.wechatBusy = false; draw(); }
    }
  }

  async function toggleChannel(channel, enabled) {
    const client = getClient();
    if (!client || data.busy.has(channel.id)) return;
    const generation = epoch;
    accountRevision++;
    data.busy.add(channel.id);
    data.channels = data.channels.map(item => item.id === channel.id ? { ...item, enabled } : item);
    draw();
    try {
      const saved = await client.saveChannel({ ...channel, enabled });
      if (!active(client, generation)) return;
      accountRevision++;
      data.channels = data.channels.map(item => item.id === saved.id ? saved : item);
      toast(enabled ? '推送方式已启用。' : '推送方式已停用。');
    } catch (error) {
      if (active(client, generation) && error?.code !== 'CANCELLED') {
        accountRevision++;
        // Restore only this row; a concurrent write to another channel may
        // already have succeeded and must not be rolled back.
        data.channels = data.channels.map(item => item.id === channel.id ? channel : item);
        toast(errorText(error), true);
      }
    } finally {
      if (active(client, generation)) { data.busy.delete(channel.id); draw(); }
    }
  }

  async function testChannel(channel) {
    const client = getClient();
    if (!client || data.busy.has(channel.id)) return;
    const generation = epoch, device = getDevice();
    data.busy.add(channel.id); draw();
    try {
      const result = await client.testChannel(channel.id, device?.device_id ? { device_id: device.device_id } : {});
      if (!active(client, generation)) return;
      await loadLogs();
      if (!active(client, generation)) return;
      resultDialog('推送测试结果', result, { channelName: channel.name });
    } catch (error) {
      if (active(client, generation) && error?.code !== 'CANCELLED') toast(errorText(error), true);
    } finally {
      if (active(client, generation)) { data.busy.delete(channel.id); draw(); }
    }
  }

  function resultDialog(title, result, { channelName = '', wechat = false } = {}) {
    signalModal();
    const simulated = getClient()?.mode === 'demo' || result?.simulated;
    const ok = Boolean(result?.ok);
    const status = logStatus({ ok }, simulated);
    const preview = result?.message_preview || '';
    showModal(title, `<div class="notify-result">
      <div class="inline">${`<span class="badge ${ok ? (simulated ? 'neutral' : 'info') : 'high'}">${status}</span>`}${channelName ? `<span class="muted">${esc(channelName)}</span>` : ''}</div>
      <p>${simulated ? '本次为浏览器内模拟，没有向外部服务发送通知。' : ok ? '服务端已完成发送。若接收端未看到消息，请核对平台配置。' : '本次发送未成功，请根据下方信息检查配置。'}</p>
      ${preview ? `<div class="notify-message-block"><span>发出的消息内容</span><pre>${esc(preview)}</pre></div>` : ''}
      <dl class="notify-result-meta">
        ${wechat ? `<div><dt>微信返回码</dt><dd>${esc(result?.errcode ?? '—')}</dd></div>` : ''}
        <div><dt>HTTP 状态</dt><dd>${result?.status_code == null ? '未收到响应' : esc(result.status_code)}</dd></div>
        <div><dt>请求耗时</dt><dd>${result?.latency_ms == null ? '—' : `${esc(result.latency_ms)} ms`}</dd></div>
      </dl>
      ${result?.errmsg ? `<div class="notify-help">${esc(result.errmsg)}</div>` : ''}
      ${result?.error ? `<div class="form-error" role="alert">${esc(result.error)}</div>` : ''}
      ${result?.response_preview ? `<details class="notify-details"><summary>原始响应</summary><pre class="notify-response">${esc(result.response_preview)}</pre></details>` : ''}
      <div class="form-actions"><button type="button" class="btn" data-action="close-modal">关闭</button></div>
    </div>`, 'wide');
  }

  function logDialog(log) {
    signalModal();
    const simulated = getClient()?.mode === 'demo' || log.simulated;
    const ok = Boolean(log.ok);
    showModal('推送记录详情', `<div class="notify-result">
      <div class="inline">${`<span class="badge ${ok ? (simulated ? 'neutral' : 'info') : 'high'}">${logStatus(log, simulated)}</span>`}<span class="muted">${esc(providerLabel(log.provider))}</span></div>
      <dl class="notify-result-meta">
        <div><dt>接收方式</dt><dd>${esc(log.channel_name || providerLabel(log.provider))}</dd></div>
        <div><dt>事件类型</dt><dd>${esc(logEventLabel(log.event_kind))} · ${esc(stateLabel(log.state))}</dd></div>
        <div><dt>触发时间</dt><dd>${dateLabel(log.created_at_ms)}</dd></div>
        <div><dt>HTTP 状态</dt><dd>${log.status_code == null ? '未收到响应' : esc(log.status_code)}</dd></div>
        <div><dt>请求耗时</dt><dd>${log.latency_ms == null ? '—' : `${esc(log.latency_ms)} ms`}</dd></div>
        <div><dt>关联设备</dt><dd>${esc(log.device_id || '未关联')}</dd></div>
      </dl>
      ${log.message_preview ? `<div class="notify-message-block"><span>发出的消息内容</span><pre>${esc(log.message_preview)}</pre></div>` : ''}
      ${log.error ? `<div class="form-error" role="alert">${esc(log.error)}</div>` : ''}
      ${log.response_preview ? `<details class="notify-details"><summary>原始响应</summary><pre class="notify-response">${esc(log.response_preview)}</pre></details>` : ''}
      <div class="form-actions"><button type="button" class="btn" data-action="close-modal">关闭</button></div>
    </div>`, 'wide');
  }

  function openChannelEditor(input = null) {
    if (data.accountLoading) return;
    const client = getClient(), generation = epoch, serial = signalModal();
    const channel = { provider: 'serverchan', name: '', target: '', secret: '', scope: 'all', enabled: true, ...copy(input || {}) };
    const providerChoices = NOTIFY_PROVIDERS.map(meta => `<label class="notify-provider-option">
      <input type="radio" name="provider" value="${meta.key}"${checked(channel.provider === meta.key)}>
      <span><strong>${esc(meta.optionLabel)}</strong><small>${esc(meta.help)}</small></span>
    </label>`).join('');
    showModal(channel.id != null ? '编辑推送方式' : '添加推送方式', `<form class="form notify-form" data-notify-channel-form novalidate>
      <fieldset class="notify-provider-picker"><legend>推送平台</legend><div class="notify-provider-grid">${providerChoices}</div></fieldset>
      <div class="field"><label for="notify-channel-name">名称</label><input id="notify-channel-name" name="name" maxlength="128" autocomplete="off" value="${esc(channel.name)}" placeholder="例如：家人企业微信"></div>
      <div class="field"><label for="notify-channel-target" data-notify-credential-label>凭据</label><input id="notify-channel-target" name="target" maxlength="1024" autocomplete="off" spellcheck="false" value="${esc(channel.target)}" placeholder=""><small data-notify-credential-help></small></div>
      <div class="field" data-notify-secret-row hidden><label for="notify-channel-secret" data-notify-secret-label>加签密钥（选填）</label><input id="notify-channel-secret" name="secret" type="password" maxlength="255" autocomplete="off" value="${esc(channel.secret || '')}" placeholder=""><small data-notify-secret-help></small></div>
      <div class="field"><label for="notify-channel-scope">接收级别</label><select id="notify-channel-scope" name="scope"><option value="all"${selected('all', channel.scope)}>全部已开提醒</option><option value="urgent"${selected('urgent', channel.scope)}>仅紧急告警</option></select><small>「仅紧急」只接收 SOS、跌倒、心动过速、心动过缓与心律不齐 / 室早。</small></div>
      <label class="switch"><input type="checkbox" name="enabled"${checked(channel.enabled !== false)}><span class="switch-track"></span>启用这个推送方式</label>
      <div class="form-error" data-notify-error role="alert"></div>
      <div class="form-actions"><button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn primary">保存推送方式</button></div>
    </form>`, '', () => {
      const form = document.querySelector('[data-notify-channel-form]');
      if (!form) return;
      const controller = new AbortController();
      modalCleanup = () => controller.abort();
      const on = (type, callback) => form.addEventListener(type, callback, { signal: controller.signal });
      const applyProvider = () => {
        const provider = form.querySelector('input[name="provider"]:checked')?.value || 'serverchan';
        const meta = providerMeta(provider);
        const name = form.elements.name;
        if (!name.value.trim() || NOTIFY_PROVIDERS.some(item => item.defaultName === name.value.trim())) name.value = meta.defaultName;
        form.querySelector('[data-notify-credential-label]').textContent = meta.credentialLabel;
        form.elements.target.placeholder = meta.placeholder;
        form.querySelector('[data-notify-credential-help]').textContent = meta.help;
        const secretRow = form.querySelector('[data-notify-secret-row]');
        secretRow.hidden = !meta.secretLabel;
        if (meta.secretLabel) {
          form.querySelector('[data-notify-secret-label]').textContent = meta.secretLabel;
          form.elements.secret.placeholder = meta.secretPlaceholder;
          form.querySelector('[data-notify-secret-help]').textContent = meta.secretHelp;
        }
      };
      on('change', event => { if (event.target.name === 'provider') applyProvider(); });
      on('submit', event => {
        event.preventDefault();
        if (form.dataset.submitting === 'true') return;
        form.dataset.submitting = 'true';
        const errorEl = form.querySelector('[data-notify-error]');
        const submit = form.querySelector('button[type="submit"]');
        const label = submit.innerHTML;
        submit.disabled = true; submit.textContent = '正在保存…';
        errorEl.textContent = '';
        (async () => {
          try {
            const provider = form.querySelector('input[name="provider"]:checked')?.value || '';
            const body = serializeChannelDraft({
              provider,
              name: form.elements.name.value,
              target: form.elements.target.value,
              secret: form.elements.secret.value,
              scope: form.elements.scope.value,
              enabled: form.elements.enabled.checked,
            }, channel);
            accountRevision++;
            const saved = await client.saveChannel(body);
            if (!active(client, generation)) return;
            accountRevision++;
            data.channels = data.channels.some(item => item.id === saved.id)
              ? data.channels.map(item => item.id === saved.id ? saved : item)
              : [...data.channels, saved];
            data.accountLoaded = true;
            if (aliveModal(form, serial, client, generation)) { closeModal(); toast(channel.id != null ? '推送方式已更新。' : '推送方式已添加。'); }
            draw();
          } catch (error) {
            if (!form.isConnected || error?.code === 'CANCELLED') return;
            errorEl.textContent = errorText(error);
            errorEl.scrollIntoView?.({ block: 'nearest' });
          } finally {
            if (form.isConnected) {
              form.dataset.submitting = 'false';
              submit.disabled = false;
              submit.innerHTML = label;
            }
          }
        })();
      });
      applyProvider();
    });
  }

  function deleteChannelDialog(channel) {
    const client = getClient(), generation = epoch, serial = signalModal();
    showModal('删除推送方式', `<form class="form" data-notify-delete-channel>
      <p class="modal-description">删除「${esc(channel.name)}」后，提醒将不再发送到这个方式，历史推送记录会保留。</p>
      <div class="form-error" data-notify-error role="alert"></div>
      <div class="form-actions"><button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn danger">删除</button></div>
    </form>`, '', () => {
      const form = document.querySelector('[data-notify-delete-channel]');
      if (!form) return;
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (form.dataset.submitting === 'true') return;
        form.dataset.submitting = 'true';
        const errorEl = form.querySelector('[data-notify-error]');
        const submit = form.querySelector('button[type="submit"]');
        submit.disabled = true;
        (async () => {
          try {
            accountRevision++;
            await client.deleteChannel(channel.id);
            if (!active(client, generation)) return;
            accountRevision++;
            data.channels = data.channels.filter(item => item.id !== channel.id);
            if (String(data.logFilter) === String(channel.id)) data.logFilter = '';
            if (aliveModal(form, serial, client, generation)) { closeModal(); toast('推送方式已删除。'); }
            draw();
            loadLogs();
          } catch (error) {
            if (form.isConnected && error?.code !== 'CANCELLED') errorEl.textContent = errorText(error);
          } finally {
            if (form.isConnected) { form.dataset.submitting = 'false'; submit.disabled = false; }
          }
        })();
      });
    });
  }

  function renderWeChatCard() {
    const wechat = data.wechat;
    if (!wechat) {
      return `<article class="notify-wechat-card"><div class="notify-empty small" role="status">正在读取微信订阅消息状态…</div></article>`;
    }
    const info = wechatStatusInfo(wechat);
    const busy = data.wechatBusy || data.accountLoading;
    const lastPush = wechat.last_push_at_ms
      ? `<p class="notify-wechat-last">最近推送 <span>${dateLabel(wechat.last_push_at_ms)}</span> · ${wechat.last_push_ok === false ? '失败' : '成功'}</p>`
      : '';
    const lastError = wechat.last_push_at_ms && wechat.last_push_ok === false && wechat.last_push_error
      ? `<p class="notify-wechat-error">${icon('alert', 14)}<span>${esc(wechat.last_push_error)}</span></p>`
      : '';
    const quota = wechat.quota_exhausted
      ? `<p class="notify-quota-note">${icon('alert', 15)}<span>一次性订阅次数已用完，请在小程序重新订阅。</span></p>`
      : '';
    return `<article class="notify-wechat-card${wechat.quota_exhausted ? ' has-warning' : ''}">
      <div class="notify-wechat-head">
        <div class="notify-wechat-title"><span class="notify-channel-mark">${icon('bell', 19)}</span><div><h3>微信小程序订阅消息</h3><p>${esc(info.description)}</p></div></div>
        <span class="badge ${info.type}">${esc(info.badge)}</span>
      </div>
      ${wechat.bound ? `<div class="notify-wechat-body">
        <div class="notify-wechat-meta"><span>绑定账号</span><code>${esc(wechat.openid_masked || '—')}</code></div>
        <div class="notify-wechat-scope"><span>接收级别</span><div class="segmented" role="group" aria-label="微信接收级别">
          <button type="button" data-action="notify-wechat-scope" data-scope="urgent" class="${wechat.scope === 'urgent' ? 'selected' : ''}" aria-pressed="${wechat.scope === 'urgent'}"${disabled(busy)}>仅紧急告警（推荐，省配额）</button>
          <button type="button" data-action="notify-wechat-scope" data-scope="all" class="${wechat.scope === 'all' ? 'selected' : ''}" aria-pressed="${wechat.scope === 'all'}"${disabled(busy)}>全部已开提醒</button>
        </div></div>
        ${quota}${lastPush}${lastError}
        <div class="notify-wechat-actions">
          <button type="button" class="btn small" data-action="notify-wechat-test"${disabled(busy)}>${data.wechatBusy ? '发送中…' : '发送测试'}</button>
          ${wechat.push_enabled ? `<button type="button" class="btn small quiet" data-action="notify-wechat-pause"${disabled(busy)}>暂停</button>` : ''}
        </div>
      </div>` : ''}
    </article>`;
  }

  function eventCard(title, tag, group, settings) {
    const items = NOTIFY_EVENT_KINDS.filter(item => item.group === group);
    return `<section class="notify-event-card" aria-label="${esc(title)}">
      <div class="notify-event-head"><div><h3>${esc(title)}</h3></div><span class="badge ${group === 'urgent' ? '' : 'neutral'}">${esc(tag)}</span></div>
      <div class="notify-event-list">${items.map(item => {
        const on = settings.event_kinds.includes(item.key);
        return `<div class="notify-event-row${on ? ' is-on' : ''}">
          <label class="notify-event-main">
            <span class="notify-event-copy"><span class="notify-event-title">${esc(item.label)}${item.noCooldown ? '<span class="notify-mini-badge">免冷却</span>' : ''}</span><small>${esc(eventKindDescription(item, settings.offline_threshold_s))}</small></span>
            <span class="switch"><input type="checkbox" name="notify_kind_${item.key}" data-notify-kind="${item.key}"${checked(on)} aria-label="${esc(item.label)}"><span class="switch-track"></span></span>
          </label>
        </div>`;
      }).join('')}</div>
    </section>`;
  }

  function renderDeviceSection() {
    const device = getDevice();
    const deviceId = device?.device_id || '';
    const settings = device && data.deviceId === deviceId ? data.settings : null;
    const title = device ? `${device.bed_name || device.device_id} · 个人提醒设置` : '设备提醒';
    const header = `<div class="notify-device-head"><div><h2>${esc(title)}</h2><p>以下设置仅发给你自己，不影响其他家庭成员。</p></div>${settings ? `<label class="switch notify-master"><input type="checkbox" name="notify_enabled" data-notify-setting="enabled"${checked(settings.enabled)} aria-label="开启当前设备提醒"><span class="switch-track"></span><span>${settings.enabled ? '提醒已开启' : '提醒已暂停'}</span></label>` : ''}</div>`;
    if (!device) {
      return `<section class="panel notify-device-panel">${header}<div class="notify-device-empty">${icon('device', 28)}<p>添加或接入设备后，可在此逐项开关该设备的健康提醒。</p><a class="btn small" href="#/devices">前往设备管理</a></div></section>`;
    }
    if (!settings) {
      if (data.settingsError) {
        return `<section class="panel notify-device-panel">${header}<div class="notify-device-empty is-error"><div class="form-error" role="alert">${esc(data.settingsError)}</div><button type="button" class="btn small" data-action="notify-settings-retry">重新加载</button></div></section>`;
      }
      return `<section class="panel notify-device-panel">${header}<div class="notify-device-empty" role="status">正在读取提醒设置…</div></section>`;
    }
    const dimmed = !settings.enabled;
    return `<section class="panel notify-device-panel">${header}
      <div class="notify-settings${dimmed ? ' is-muted' : ''}">
        <div class="notify-controls">
          <div class="notify-control">
            <div class="notify-control-head"><span class="notify-control-label">防重复提醒</span><div class="segmented" role="group" aria-label="防重复提醒">${COOLDOWN_OPTIONS.map(option => `<button type="button" data-action="notify-cooldown" data-value="${option.value}" class="${settings.cooldown_s === option.value ? 'selected' : ''}" aria-pressed="${settings.cooldown_s === option.value}">${option.label}</button>`).join('')}</div></div>
            <small>按单类事件独立计时；SOS 与跌倒永远立即提醒</small>
          </div>
          <div class="notify-control">
            <label class="switch"><input type="checkbox" name="notify_on_recover" data-notify-setting="notify_on_recover"${checked(settings.notify_on_recover)}><span class="switch-track"></span>恢复时通知</label>
            <small>事件恢复或设备重新上线时提醒，仅通过第三方方式发送，不消耗微信配额</small>
          </div>
        </div>
        <div class="notify-event-grid">${eventCard('紧急健康告警', '微信默认直达', 'urgent', settings)}${eventCard('设备与日常提醒', '第三方默认接收', 'daily', settings)}</div>
        <p class="notify-device-note">${icon('info', 14)}<span>心率、温湿度与跌倒判定阈值请在「设备管理 → 采集配置」中修改并下发到设备。</span></p>
      </div>
    </section>`;
  }

  function renderAccountSection() {
    const busy = data.accountLoading;
    const channels = data.channels;
    const list = !data.accountLoaded && data.accountLoading
      ? '<div class="notify-empty small" role="status">正在读取推送方式…</div>'
      : channels.length
        ? `<div class="notify-channel-list">${channels.map(channel => {
          const channelBusy = busy || data.busy.has(channel.id);
          return `<article class="notify-channel">
            ${platformMark(channel.provider)}
            <div class="notify-channel-main"><h3>${esc(channel.name)}</h3><p><span>${esc(providerLabel(channel.provider))}</span><span>·</span><span>${esc(maskTarget(channel))}</span></p></div>
            <div class="notify-channel-side"><span class="badge ${channel.scope === 'urgent' ? 'warn' : 'neutral'}">${scopeLabel(channel.scope, true)}</span><label class="switch"><input type="checkbox" name="notify_channel_${channel.id}" data-action="notify-toggle-channel" data-id="${channel.id}"${checked(channel.enabled)} aria-label="启用 ${esc(channel.name)}"${disabled(channelBusy)}><span class="switch-track"></span><span>${channel.enabled ? '已启用' : '已停用'}</span></label></div>
            <div class="notify-channel-actions"><button type="button" class="btn small" data-action="notify-test-channel" data-id="${channel.id}"${disabled(channelBusy)}>测试</button><button type="button" class="btn small" data-action="notify-edit-channel" data-id="${channel.id}"${disabled(channelBusy)}>编辑</button><button type="button" class="icon-button" data-action="notify-delete-channel" data-id="${channel.id}" aria-label="删除 ${esc(channel.name)}"${disabled(channelBusy)}>${icon('trash', 16)}</button></div>
          </article>`;
        }).join('')}</div>`
        : `<div class="notify-empty">${icon('bell', 26)}<strong>还没有第三方推送方式</strong><p>添加 Server酱、企业微信、钉钉或飞书后，提醒会同时发送到这些地方。</p><button type="button" class="btn" data-action="notify-new-channel"${disabled(busy)}>添加推送方式</button></div>`;
    return `<section class="panel notify-account-panel" aria-label="我的接收方式">
      <div class="notify-section-head"><div><h2>我的接收方式</h2><p>账号级配置，在你所有有权限的设备上复用。</p></div><div class="notify-actions"><button type="button" class="btn" data-action="notify-refresh"${disabled(busy)}>${icon('refresh', 16)}刷新</button><button type="button" class="btn primary" data-action="notify-new-channel"${disabled(busy)}>${icon('plus', 16)}添加推送方式</button></div></div>
      ${data.accountError ? `<div class="form-error" role="alert">${esc(data.accountError)}</div>` : ''}
      ${renderWeChatCard()}
      ${list}
    </section>`;
  }

  function renderLogsSection() {
    const simulated = getClient()?.mode === 'demo';
    const logs = data.logs;
    const filterOptions = `<option value=""${selected('', data.logFilter)}>全部方式</option><option value="0"${selected('0', data.logFilter)}>微信小程序</option>${data.channels.map(channel => `<option value="${channel.id}"${selected(String(channel.id), data.logFilter)}>${esc(channel.name)}</option>`).join('')}`;
    const rows = logs.map(log => {
      const status = logStatus(log, simulated || log.simulated);
      return `<tr>
        <td><span>${dateLabel(log.created_at_ms)}</span><small>${esc(providerLabel(log.provider))} · ${esc(log.channel_name || '—')}</small></td>
        <td><span>${esc(log.title || logEventLabel(log.event_kind) || '提醒')}</span><small>${esc(truncate(log.message_preview, 88))}</small></td>
        <td><span class="badge ${log.ok ? (simulated || log.simulated ? 'neutral' : 'info') : 'high'}">${esc(status)}</span><small>${log.status_code == null ? '未收到响应' : `HTTP ${esc(log.status_code)}`}${log.latency_ms == null ? '' : ` · ${esc(log.latency_ms)} ms`}</small></td>
        <td><button type="button" class="text-btn" data-action="notify-log-detail" data-id="${log.id}">详情</button></td>
      </tr>`;
    }).join('');
    return `<section class="panel notify-log-panel" aria-label="最近推送记录">
      <div class="notify-log-head"><div><h2>最近推送记录</h2><p>最近 50 次提醒 · 失败原因可在详情中查看。</p></div><label class="notify-log-filter"><span class="sr-only">按接收方式筛选</span><select id="notify-log-filter" name="notify_log_filter" data-action="notify-log-filter" aria-label="按接收方式筛选">${filterOptions}</select></label></div>
      ${data.logsError ? `<div class="form-error" role="alert">${esc(data.logsError)}</div>` : ''}
      ${logs.length ? `<div class="table-scroll"><table class="notify-log-table"><thead><tr><th>时间与方式</th><th>提醒内容</th><th>状态</th><th><span class="sr-only">详情</span></th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="notify-empty small"><p>${data.logsLoading ? '正在读取推送记录…' : '还没有推送记录。发送测试或等待设备事件后，这里会显示每次提醒的结果。'}</p></div>`}
    </section>`;
  }

  function renderNotifyCenter() {
    return `<div class="notify-center" data-notify-center>
      ${renderDeviceSection()}
      ${renderAccountSection()}
      ${renderLogsSection()}
    </div>`;
  }

  function mountNotifyCenter(container) {
    mountedCleanup?.();
    const root = container?.matches?.('[data-notify-center]') ? container : container?.querySelector?.('[data-notify-center]');
    if (!root) return () => {};
    const controller = new AbortController();
    const findChannel = id => data.channels.find(item => item.id === Number(id));
    root.addEventListener('click', event => {
      const target = event.target.closest('[data-action]');
      if (!target || !root.contains(target) || target.disabled) return;
      const action = target.dataset.action;
      if (!action?.startsWith('notify-')) return;
      if (['notify-toggle-channel', 'notify-log-filter'].includes(action)) return;
      event.preventDefault();
      if (action === 'notify-cooldown') setCooldown(target.dataset.value);
      else if (action === 'notify-wechat-scope') updateWechat({ scope: target.dataset.scope }, '微信接收级别已更新。');
      else if (action === 'notify-wechat-test') testWeChat();
      else if (action === 'notify-wechat-pause') updateWechat({ push_enabled: false }, '微信提醒已暂停。');
      else if (action === 'notify-refresh') { loadAccount(); loadLogs(); if (data.deviceId) loadSettings(); draw(); }
      else if (action === 'notify-settings-retry') loadSettings();
      else if (action === 'notify-new-channel') openChannelEditor();
      else if (action === 'notify-edit-channel') { const channel = findChannel(target.dataset.id); if (channel) openChannelEditor(channel); }
      else if (action === 'notify-delete-channel') { const channel = findChannel(target.dataset.id); if (channel) deleteChannelDialog(channel); }
      else if (action === 'notify-test-channel') { const channel = findChannel(target.dataset.id); if (channel) testChannel(channel); }
      else if (action === 'notify-log-detail') { const log = data.logs.find(item => item.id === Number(target.dataset.id)); if (log) logDialog(log); }
    }, { signal: controller.signal });
    root.addEventListener('change', event => {
      const target = event.target;
      if (target.matches('[data-notify-setting]')) toggleSetting(target.dataset.notifySetting, target.checked);
      else if (target.matches('[data-notify-kind]')) toggleKind(target.dataset.notifyKind, target.checked);
      else if (target.dataset.action === 'notify-toggle-channel') {
        const channel = findChannel(target.dataset.id);
        if (channel) toggleChannel(channel, target.checked);
      } else if (target.dataset.action === 'notify-log-filter') {
        data.logFilter = target.value;
        loadLogs();
      }
    }, { signal: controller.signal });
    const cleanup = () => { controller.abort(); if (mountedCleanup === cleanup) mountedCleanup = null; };
    mountedCleanup = cleanup;
    return cleanup;
  }

  function reset() {
    epoch++;
    settingsRevision++;
    accountRevision++;
    logsReadSeq++;
    settingsWriteSeq++;
    wechatWriteSeq++;
    settingsInflight = 0;
    settingsNeedsRefresh = false;
    signalModal();
    mountedCleanup?.();
    pendingSettings = null;
    pendingAccount = null;
    data = freshState();
  }

  return { renderNotifyCenter, load, mountNotifyCenter, reset, destroy: reset };
}

export { defaultSettings as defaultNotifySettings };
