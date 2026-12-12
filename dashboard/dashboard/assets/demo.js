/** Explicit, browser-local demonstration data. Never used as a live-data fallback. */
import { ApiError } from './api.js';

const STORAGE_KEY = 'xinji.ecg.demo.v2';
const clone = value => JSON.parse(JSON.stringify(value));
const now = () => Date.now();
const MEMBER_ROLES = ['viewer', 'manager'];
const SHARE_TTL_HOURS = [1, 24, 168, 720];
function randomHex(bytes = 12) {
  const crypto = globalThis.crypto;
  if (crypto?.getRandomValues) {
    const data = new Uint8Array(bytes);
    crypto.getRandomValues(data);
    return [...data].map(value => value.toString(16).padStart(2, '0')).join('');
  }
  return Array.from({ length: bytes * 2 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}
const DEFAULT_CONFIG = { cfg_ver: 1, thr_low: 50, thr_high: 120, notch_50hz: true, fs: 250, fall_sens: 'medium', temp_high: 32, temp_low: 14, humi_high: 80 };
const CONFIG_KEYS = ['thr_low', 'thr_high', 'notch_50hz', 'fs', 'fall_sens', 'temp_high', 'temp_low', 'humi_high'];
const LABELS = { tachy: '心动过速', brady: '心动过缓', arrhythmia: '心律不齐', lead_off: '导联脱落', symptom: '症状标记', env_temp: '环境温度异常', env_humi: '环境湿度异常', env_pressure: '气压变化', offline: '设备离线', sos: 'SOS 紧急呼叫', fall: '跌倒告警' };
const RHYTHM_LABELS = { 0: '未知', 1: '窦性心律正常', 2: '心动过速', 3: '心动过缓', 4: '心律不齐 / 疑似早搏', 5: '导联脱落 / 无信号' };

// These templates are copied field-for-field from the supplied backend rules.py / notifier.py.
const baseRule = { enabled: true, preset_key: null, severity: 'warn', trigger_type: 'event', event_kinds: ['sos', 'fall'], offline_s: 60, cooldown_s: 60, notify_on_recover: false, title_template: '', message_template: '', channel_ids: [] };
const PRESETS = [
  {
    "preset_key": "sos_fall",
    "name": "SOS / 跌倒急救推送",
    "description": "设备上报 SOS 呼救或跌倒事件时立即推送急救通知。",
    "enabled": true,
    "severity": "critical",
    "trigger_type": "event",
    "event_kinds": [
      "sos",
      "fall"
    ],
    "offline_s": null,
    "cooldown_s": 30,
    "notify_on_recover": false,
    "title_template": "【#BED_NAME#】紧急： #KIND#",
    "message_template": "#TIME# #BED_NAME# 发生 #KIND#（患者 #PATIENT_NOTE#），当前心率 #HR# bpm，姿态 #POSTURE#，请立即查看！",
    "channel_ids": []
  },
  {
    "preset_key": "hr_rhythm",
    "name": "心率与心律异常推送",
    "description": "设备本地判定心动过速、心动过缓或心律异常并上报事件时推送通知。",
    "enabled": true,
    "severity": "high",
    "trigger_type": "event",
    "event_kinds": [
      "tachy",
      "brady",
      "arrhythmia"
    ],
    "offline_s": null,
    "cooldown_s": 120,
    "notify_on_recover": true,
    "title_template": "【#BED_NAME#】#RULE_NAME#",
    "message_template": "#TIME# 设备上报 #KIND#（#STATE#），心率 #HR# bpm（R-R #RR# ms，信号质量 #SQI#），姿态 #POSTURE#，体动 #MOTION#。",
    "channel_ids": []
  },
  {
    "preset_key": "lead_env",
    "name": "导联脱落与环境预警推送",
    "description": "设备上报导联脱落或温度、湿度、气压异常事件时推送通知。",
    "enabled": true,
    "severity": "warn",
    "trigger_type": "event",
    "event_kinds": [
      "lead_off",
      "env_temp",
      "env_humi",
      "env_pressure"
    ],
    "offline_s": null,
    "cooldown_s": 300,
    "notify_on_recover": true,
    "title_template": "【#BED_NAME#】#RULE_NAME#",
    "message_template": "#TIME# 设备上报 #KIND#（#STATE#），室温 #TEMP#°C、湿度 #HUMI#%、气压 #PRESSURE# hPa，环境评级 #ENV_LEVEL#，信号质量 #SQI#。",
    "channel_ids": []
  },
  {
    "preset_key": "link_offline",
    "name": "设备离线守卫",
    "description": "设备离线超过 60 秒时推送通知，恢复在线后自动解除并推送恢复通知。",
    "enabled": true,
    "severity": "warn",
    "trigger_type": "offline",
    "event_kinds": [],
    "offline_s": 60,
    "cooldown_s": 300,
    "notify_on_recover": true,
    "title_template": "【#BED_NAME#】#RULE_NAME#",
    "message_template": "#TIME# 设备 #DEVICE_ID# 的离线告警已#STATE#，已离线 #OFFLINE_S# 秒，请检查设备供电与 4G 信号。",
    "channel_ids": []
  }
];
const NOTIFY_PRESETS = [
  {
    "preset_key": "bark",
    "name": "Bark（iOS 推送）",
    "description": "GET 请求，标题与正文直接拼接在 URL 路径中。",
    "url": "https://api.day.app/YOUR_KEY/#TITLE#/#MESSAGE#?group=ECG监护",
    "request_method": "GET",
    "request_type": "json",
    "request_headers": {},
    "request_body": "",
    "verify_tls": true
  },
  {
    "preset_key": "wecom",
    "name": "企业微信群机器人",
    "description": "POST JSON 到群机器人 webhook。",
    "url": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=YOUR_KEY",
    "request_method": "POST",
    "request_type": "json",
    "request_headers": {},
    "request_body": "{\"msgtype\":\"text\",\"text\":{\"content\":\"#TITLE#\\n#MESSAGE#\"}}",
    "verify_tls": true
  },
  {
    "preset_key": "feishu",
    "name": "飞书自定义机器人",
    "description": "POST JSON 到飞书群机器人 webhook。",
    "url": "https://open.feishu.cn/open-apis/bot/v2/hook/YOUR_TOKEN",
    "request_method": "POST",
    "request_type": "json",
    "request_headers": {},
    "request_body": "{\"msg_type\":\"text\",\"content\":{\"text\":\"#TITLE#\\n#MESSAGE#\"}}",
    "verify_tls": true
  },
  {
    "preset_key": "dingtalk",
    "name": "钉钉群机器人",
    "description": "POST JSON 到钉钉群机器人 webhook。",
    "url": "https://oapi.dingtalk.com/robot/send?access_token=YOUR_TOKEN",
    "request_method": "POST",
    "request_type": "json",
    "request_headers": {},
    "request_body": "{\"msgtype\":\"text\",\"text\":{\"content\":\"#TITLE#\\n#MESSAGE#\"}}",
    "verify_tls": true
  },
  {
    "preset_key": "telegram",
    "name": "Telegram Bot",
    "description": "POST JSON 到 Telegram Bot API sendMessage。",
    "url": "https://api.telegram.org/botYOUR_BOT_TOKEN/sendMessage",
    "request_method": "POST",
    "request_type": "json",
    "request_headers": {},
    "request_body": "{\"chat_id\":\"YOUR_CHAT_ID\",\"text\":\"#TITLE#\\n#MESSAGE#\"}",
    "verify_tls": true
  },
  {
    "preset_key": "pushplus",
    "name": "PushPlus 微信推送",
    "description": "GET 请求，标题与正文作为查询参数。",
    "url": "https://www.pushplus.plus/send?token=YOUR_TOKEN&title=#TITLE#&content=#MESSAGE#&template=html",
    "request_method": "GET",
    "request_type": "json",
    "request_headers": {},
    "request_body": "",
    "verify_tls": true
  },
  {
    "preset_key": "webhook",
    "name": "通用 Webhook",
    "description": "POST 结构化 JSON 到任意自建服务。",
    "url": "https://example.com/ecg-webhook",
    "request_method": "POST",
    "request_type": "json",
    "request_headers": {
      "X-Source": "ECG-IoT"
    },
    "request_body": "{\"title\":\"#TITLE#\",\"message\":\"#MESSAGE#\",\"device_id\":\"#DEVICE_ID#\",\"bed_name\":\"#BED_NAME#\",\"rule_name\":\"#RULE_NAME#\",\"severity\":\"#SEVERITY#\",\"kind\":\"#KIND#\",\"state\":\"#STATE#\",\"hr\":#HR#,\"time\":\"#TIME#\"}",
    "verify_tls": true
  }
];
const NOTIFY_TOKENS = [
  {
    "tag": "#TITLE#",
    "label": "规则渲染后的标题"
  },
  {
    "tag": "#MESSAGE#",
    "label": "规则渲染后的正文"
  },
  {
    "tag": "#BED_NAME#",
    "label": "床位名称"
  },
  {
    "tag": "#DEVICE_ID#",
    "label": "设备 ID"
  },
  {
    "tag": "#PATIENT_NOTE#",
    "label": "患者备注"
  },
  {
    "tag": "#RULE_NAME#",
    "label": "规则名称"
  },
  {
    "tag": "#SEVERITY#",
    "label": "严重级别"
  },
  {
    "tag": "#KIND#",
    "label": "事件类型"
  },
  {
    "tag": "#STATE#",
    "label": "触发 或 恢复"
  },
  {
    "tag": "#TIME#",
    "label": "本地时间 YYYY-MM-DD HH:mm:ss"
  },
  {
    "tag": "#TIMESTAMP#",
    "label": "Unix 毫秒时间戳"
  },
  {
    "tag": "#HR#",
    "label": "当前心率 bpm"
  },
  {
    "tag": "#RR#",
    "label": "R-R 间期 ms"
  },
  {
    "tag": "#SQI#",
    "label": "信号质量 0~100"
  },
  {
    "tag": "#POSTURE#",
    "label": "当前体位中文标签"
  },
  {
    "tag": "#MOTION#",
    "label": "体动强度 0~100"
  },
  {
    "tag": "#TEMP#",
    "label": "环境温度 °C"
  },
  {
    "tag": "#HUMI#",
    "label": "环境湿度 %"
  },
  {
    "tag": "#PRESSURE#",
    "label": "气压 hPa"
  }
];

/**
 * Synthetic P–QRS–T waveform; units are raw 12-bit ADC counts, not millivolts.
 * `notch` mirrors the board's notch_50hz setting: enabled leaves only a small
 * residual, disabled makes 50 Hz and high-frequency interference visible in
 * both the trace and the browser-side FFT.
 */
export function ecgSample(time, bpm = 72, { notch = true } = {}) {
  const phase = ((time * bpm / 60) % 1 + 1) % 1;
  const gaussian = (center, width, amplitude) => amplitude * Math.exp(-0.5 * ((phase - center) / width) ** 2);
  const mains = notch ? 2.4 * Math.sin(2 * Math.PI * 50 * time) : 30 * Math.sin(2 * Math.PI * 50 * time);
  const highFrequency = notch
    ? 8 * Math.sin(2 * Math.PI * 117.4 * time) + 3 * Math.sin(2 * Math.PI * 93 * time)
    : 18 * Math.sin(2 * Math.PI * 117.4 * time) + 8 * Math.sin(2 * Math.PI * 93 * time) + 5 * Math.sin(2 * Math.PI * 73 * time);
  const value = 2048 + gaussian(0.17, 0.035, 72) + gaussian(0.32, 0.012, -105)
    + gaussian(0.35, 0.010, 930) + gaussian(0.385, 0.015, -230) + gaussian(0.62, 0.065, 175)
    + 9 * Math.sin(time * 1.1) + 2 * Math.sin(time * 41) + mains + highFrequency;
  return Math.max(0, Math.min(4095, Math.round(value)));
}
export function generateWave(fs = 250, seconds = 10, start = 0, bpm = 72, options = {}) {
  return Array.from({ length: Math.round(fs * seconds) }, (_, index) => ecgSample(start + index / fs, bpm, options));
}
const notchEnabled = config => config?.notch_50hz !== false;

function seedDevice(id, name, online, index) {
  const config = clone(DEFAULT_CONFIG);
  return {
    device_id: id, bed_name: name, patient_note: ['STM32 心电采集 · 主监测设备', '备用采集节点', '离线状态展示'][index] || '',
    device_token: `demo-only-${id}-not-a-real-secret`,
    iotda_host: '', iotda_port: 1883, iotda_device_id: '', iotda_secret: '', iotda_configured: false,
    my_role: 'owner', owner_username: 'demo', online, boot_id: `demo-boot-${id}`, fw: '1.3.0', fs: 250, n: 50,
    capabilities: ['ecg', 'imu', 'env', 'sdram', 'dac'],
    link: { net: '4g', csq: online ? 26 - index * 3 : null, delay_ms: online ? 38 + index * 8 : 0, loss_pct: 0, gaps: 0, last_frame_ms: now() - (online ? 0 : 48 * 60000) },
    vitals: { hr: online ? 72 + index * 6 : 0, rr_ms: online ? Math.round(60000 / (72 + index * 6)) : 0, sqi: online ? 98 : 0, rhythm_code: online ? 1 : 0, rhythm_label: online ? RHYTHM_LABELS[1] : RHYTHM_LABELS[0], beat_count: 1268, ecg_flags: 0 },
    imu: { posture: online ? 'sitting' : 'unknown', posture_label: online ? '静坐' : '未知', tilt_deg: online ? 4.2 : null, motion_score: online ? 4 : 0, motion_artifact: false },
    env: { temp_c: online ? 24.6 : null, humi_pct: online ? 46 : null, press_hpa: online ? 1013.2 : null, press_trend: 'stable', lux: online ? 368 : null, light_state: 'day', env_level: 'comfort', heat_index_c: online ? 24.4 : null },
    sdram: { used_kb: 1360, total_kb: 32768, pending_blocks: 0, syncing: false, sync_pct: 100 },
    sos_active: false, mute_active: false, mute_since_ms: null, mute_source: null, active_alarm_count: 0, highest_severity: 'none',
    config_shadow: { desired: config, reported: online ? clone(config) : null, sync_state: online ? 'synced' : 'offline' },
    uptime_s: online ? 4128 + index * 156 : 0,
  };
}

function normalizeDemoIotda(body = {}, current = {}) {
  const pick = (key, fallback) => body[key] !== undefined ? body[key] : (current[key] ?? fallback);
  const host = String(pick('iotda_host', '') ?? '').trim();
  const deviceId = String(pick('iotda_device_id', '') ?? '').trim();
  const secret = String(pick('iotda_secret', '') ?? '').trim();
  const rawPort = pick('iotda_port', 1883);
  const port = rawPort === '' || rawPort == null ? 0 : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ApiError('iotda_port 必须为 1..65535 的整数。', 422);
  const enabled = Boolean(host || deviceId || secret) || ![0, 1883].includes(port);
  if (!enabled) return { iotda_host: '', iotda_port: 1883, iotda_device_id: '', iotda_secret: '', iotda_configured: false };
  if (!host || !deviceId || !secret) throw new ApiError('启用华为云时 iotda_host、iotda_device_id、iotda_secret 必须全部填写。', 422);
  if (!(port >= 1 && port <= 65535)) throw new ApiError('iotda_port 必须为 1..65535 的整数。', 422);
  return { iotda_host: host, iotda_port: port, iotda_device_id: deviceId, iotda_secret: secret, iotda_configured: true };
}

function seedData() {
  const timestamp = now();
  const devices = [seedDevice('ecg-01', '1 号监测设备', true, 0), seedDevice('ecg-02', '2 号监测设备', true, 1), seedDevice('ecg-03', '3 号监测设备', false, 2)];
  const kinds = ['symptom', 'tachy', 'lead_off', 'arrhythmia', 'symptom', 'brady', 'symptom', 'lead_off', 'env_temp', 'tachy', 'symptom', 'arrhythmia', 'symptom', 'brady', 'lead_off', 'env_temp', 'tachy', 'symptom', 'offline', 'lead_off'];
  const events = kinds.map((kind, index) => {
    const tStart = timestamp - (7 + index * 22) * 60000;
    const ongoing = index === 18;
    const acknowledged = index > 2 && index !== 18;
    return {
      id: index + 1, event_uid: `demo-event-${index + 1}`, device_id: index === 18 ? 'ecg-03' : index > 16 ? 'ecg-02' : 'ecg-01',
      kind, severity: ['tachy', 'brady'].includes(kind) ? 'high' : kind === 'symptom' ? 'info' : 'warn',
      label: LABELS[kind], title: LABELS[kind], state: ongoing ? 'on' : 'off', source: kind === 'offline' ? 'offline' : 'edge',
      t_start_ms: tStart, t_end_ms: ongoing ? null : tStart + (kind === 'symptom' ? 0 : 18000 + (index % 5) * 7000),
      duration_s: ongoing ? (timestamp - tStart) / 1000 : kind === 'symptom' ? 0 : 18 + (index % 5) * 7,
      hr_trigger: kind === 'tachy' ? 126 : kind === 'brady' ? 48 : 74,
      hr_min: kind === 'brady' ? 46 : 68, hr_max: kind === 'tachy' ? 129 : 82,
      meta: kind === 'symptom' ? { note: '演示：设备端按键标记' } : kind === 'offline' ? { offline_s: 88, rule_name: '设备离线守卫' } : {},
      has_wave: !['env_temp', 'offline'].includes(kind), has_acc: false,
      ack_by: acknowledged ? '演示访客' : null, ack_at_ms: acknowledged ? tStart + 65000 : null,
      ack_note: acknowledged ? '已查看本次记录。' : null, ack_latency_s: acknowledged ? 65 : null,
    };
  });
  const rules = Object.fromEntries(devices.map((device, index) => [device.device_id, [0, 1, 3].map((preset, j) => ({ ...clone(PRESETS[preset]), id: index * 10 + j + 1, device_id: device.device_id, created_at_ms: timestamp - 86400000, updated_at_ms: timestamp - 86400000 }))]));
  return { version: 2, created_at_ms: timestamp, devices, events, rules };
}

export class DemoClient {
  constructor({ baseUrl = '', token = '', onUnauthorized = () => {} } = {}) {
    this.mode = 'demo'; this.baseUrl = baseUrl; this.token = token || 'demo-only'; this.onUnauthorized = onUnauthorized;
    this.user = { id: 0, username: 'demo', display_name: '演示访客', is_admin: false, created_at_ms: now() };
    this._startedAt = now(); this._listeners = new Map(); this._subscriptions = new Set(); this._commands = [];
    this._pending = new Set();
    let persisted;
    try { persisted = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) || 'null'); } catch { persisted = null; }
    this._data = persisted?.version === 2 && Array.isArray(persisted.devices) && Array.isArray(persisted.events) && persisted.rules ? persisted : seedData();
    if (!this._data.notification_accounts || typeof this._data.notification_accounts !== 'object') this._data.notification_accounts = {};
    this._data.notification_schema = 2;
    const existingMembers = this._data.members && typeof this._data.members === 'object' ? this._data.members : null;
    this._data.members = existingMembers || {};
    const deviceIds = new Set(this._data.devices.map(device => device.device_id));
    for (const deviceId of Object.keys(this._data.members)) if (!deviceIds.has(deviceId)) delete this._data.members[deviceId];
    for (const device of this._data.devices) {
      const list = Array.isArray(this._data.members[device.device_id]) ? this._data.members[device.device_id] : (this._data.members[device.device_id] = []);
      if (!list.some(member => member.role === 'owner' || Number(member.user_id) === 0)) {
        list.unshift({ user_id: 0, username: 'demo', display_name: '演示访客', role: 'owner', created_at_ms: this._data.created_at_ms });
      }
    }
    if (!existingMembers && this._data.members['ecg-01'] && !this._data.members['ecg-01'].some(member => Number(member.user_id) === 101)) {
      this._data.members['ecg-01'].push({ user_id: 101, username: 'family_li', display_name: '家人示例', role: 'viewer', created_at_ms: this._data.created_at_ms });
    }
    if (!this._data.shares || typeof this._data.shares !== 'object') this._data.shares = {};
    for (const deviceId of Object.keys(this._data.shares)) if (!deviceIds.has(deviceId)) delete this._data.shares[deviceId];
    for (const device of this._data.devices) if (!Array.isArray(this._data.shares[device.device_id])) this._data.shares[device.device_id] = [];
    this._sequence = Math.max(now(), ...Object.values(this._data.rules).flat().map(rule => Number(rule.id) || 0));
    for (const device of this._data.devices) {
      if (device.iotda_host === undefined) device.iotda_host = '';
      if (device.iotda_port === undefined) device.iotda_port = 1883;
      if (device.iotda_device_id === undefined) device.iotda_device_id = '';
      if (device.iotda_secret === undefined) device.iotda_secret = '';
      if (device.iotda_configured === undefined) device.iotda_configured = Boolean(device.iotda_host && device.iotda_device_id && device.iotda_secret);
      if (!device.device_token) device.device_token = `demo-only-${device.device_id}-not-a-real-secret`;
      if (device.online && device.config_shadow?.sync_state === 'pending') {
        device.config_shadow.reported = clone(device.config_shadow.desired);
        device.config_shadow.sync_state = 'synced';
        device.fs = device.config_shadow.desired.fs;
      }
    }
    // Keep saved demo records inside a useful time window without changing live data.
    const age = now() - this._data.created_at_ms;
    if (age > 86400000) {
      for (const event of this._data.events) for (const field of ['t_start_ms', 't_end_ms', 'ack_at_ms']) if (event[field] != null) event[field] += age;
      this._data.created_at_ms = now();
    }
    this._persist();
  }
  _persist() { try { globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(this._data)); } catch { /* Private browsing and storage quota must not break the demo. */ } }
  _notificationAccount() {
    const key = `user:${this.user?.username || 'demo'}`;
    return this._data.notification_accounts[key] ||= { channels: [], logs: [] };
  }
  _channel(id) {
    const channel = this._notificationAccount().channels.find(item => item.id === Number(id));
    if (!channel) throw new ApiError('通知渠道不存在或无权使用。', 404);
    return channel;
  }
  _device(id) {
    const device = this._data.devices.find(item => item.device_id === id);
    if (!device) throw new ApiError('设备不存在。', 404);
    return device;
  }
  _requireRole(id, owner = false) {
    const device = this._device(id);
    if (owner ? device.my_role !== 'owner' : !['owner', 'manager'].includes(device.my_role)) throw new ApiError('当前账号没有此操作权限。', 403);
    return device;
  }
  _snapshot(id) {
    const device = clone(this._device(id));
    // Match the real DeviceSnapshot: credentials stay behind getCredentials().
    delete device.device_token;
    delete device.iotda_host;
    delete device.iotda_port;
    delete device.iotda_device_id;
    delete device.iotda_secret;
    const active = this._data.events.filter(event => event.device_id === id && event.state === 'on');
    device.active_alarm_count = active.length;
    device.highest_severity = active.length ? active[0].severity : 'none';
    if (device.online) {
      const offset = id === 'ecg-02' ? 6 : 0;
      const phase = (now() - this._startedAt) / 1000;
      const hr = 72 + offset + Math.round(1.5 * Math.sin(phase / 19));
      device.vitals = { ...device.vitals, hr, rr_ms: Math.round(60000 / hr), sqi: 98 + Math.round(Math.sin(phase / 31)), rhythm_code: 1, rhythm_label: RHYTHM_LABELS[1], beat_count: 1268 + Math.floor(phase * hr / 60) };
      device.link.last_frame_ms = now();
      device.link.delay_ms = 38 + offset + Math.round(3 * Math.sin(phase / 5));
      device.uptime_s += Math.floor(phase);
      device.env.temp_c = Math.round((24.6 + 0.1 * Math.sin(phase / 50)) * 10) / 10;
    }
    const notch = notchEnabled(device.config_shadow?.desired);
    const flags = Number(device.vitals?.ecg_flags) || 0;
    device.vitals.ecg_flags = notch ? (flags | 0x04) : (flags & ~0x04);
    return device;
  }
  _emit(id, message) { for (const fn of this._listeners.get(id) || []) fn(clone(message)); }
  _later(fn, delay) {
    const timer = setTimeout(() => { this._pending.delete(timer); fn(); }, delay);
    this._pending.add(timer); return timer;
  }
  async health() { return { ok: true, ts_ms: now(), devices_online: this._data.devices.filter(device => device.online).length, devices_total: this._data.devices.length }; }
  async authConfig() { return { allow_register: true }; }
  async login(body = {}) { this.user = { ...this.user, username: body.username || 'demo', display_name: body.display_name || '演示访客' }; return { token: this.token, user: clone(this.user), expires_at_ms: now() + 7 * 86400000 }; }
  async register(body = {}) { return this.login(body); }
  async me() { return { authenticated: true, user: clone(this.user) }; }
  async changePassword() { return { ok: true }; }
  async getDevices() { return this._data.devices.map(device => this._snapshot(device.device_id)); }
  async getDevice(id) { return { ...this._snapshot(id), active_events: clone(this._data.events.filter(event => event.device_id === id && event.state === 'on')) }; }

  _members(id) { return this._data.members[id] || (this._data.members[id] = []); }
  _findMember(id, userId) { return this._members(id).find(member => Number(member.user_id) === Number(userId)) || null; }
  _nextUserId() { return Math.max(100, ...Object.values(this._data.members).flat().map(member => Number(member.user_id) || 0)) + 1; }
  _nextShareId() { return Math.max(0, ...Object.values(this._data.shares).flat().map(share => Number(share.id) || 0)) + 1; }
  async getMembers(id) { this._requireRole(id); return clone(this._members(id)); }
  async addMember(id, { username, role } = {}) {
    this._requireRole(id, true);
    const name = String(username || '').trim();
    if (!/^[A-Za-z0-9_]{3,32}$/.test(name)) throw new ApiError('用户名需为 3–32 位字母、数字或下划线。', 422);
    if (!MEMBER_ROLES.includes(role)) throw new ApiError('成员角色只能是只读查看或协作管理。', 422);
    const members = this._members(id);
    if (members.some(member => member.username === name)) throw new ApiError('该账号已是设备成员。', 409);
    const member = { user_id: this._nextUserId(), username: name, display_name: name, role, created_at_ms: now() };
    members.push(member);
    this._persist();
    return clone(member);
  }
  async updateMember(id, userId, { role } = {}) {
    this._requireRole(id, true);
    const member = this._findMember(id, userId);
    if (!member) throw new ApiError('成员不存在。', 404);
    if (member.role === 'owner' || Number(member.user_id) === 0) throw new ApiError('不可修改拥有者角色。', 403);
    if (!MEMBER_ROLES.includes(role)) throw new ApiError('成员角色只能是只读查看或协作管理。', 422);
    member.role = role;
    this._persist();
    return clone(member);
  }
  async removeMember(id, userId) {
    const device = this._device(id);
    const member = this._findMember(id, userId);
    if (!member) throw new ApiError('成员不存在。', 404);
    if (member.role === 'owner' || Number(member.user_id) === 0) throw new ApiError('不可移除设备拥有者。', 403);
    const isOwner = device.my_role === 'owner';
    if (!isOwner && Number(userId) !== Number(this.user.id)) throw new ApiError('只有拥有者可以移除其他成员。', 403);
    const members = this._members(id);
    members.splice(members.indexOf(member), 1);
    if (!isOwner && Number(userId) === Number(this.user.id)) {
      this._data.devices = this._data.devices.filter(item => item.device_id !== id);
      this._data.events = this._data.events.filter(event => event.device_id !== id);
      delete this._data.rules[id];
      delete this._data.members[id];
      delete this._data.shares[id];
    }
    this._persist();
    return { ok: true };
  }
  async getShares(id) {
    this._requireRole(id);
    return clone([...(this._data.shares[id] || [])].sort((a, b) => Number(b.id) - Number(a.id)));
  }
  async createShare(id, { label = '', ttl_hours = null } = {}) {
    this._requireRole(id);
    const ttl = ttl_hours === null || ttl_hours === undefined || ttl_hours === '' ? null : Number(ttl_hours);
    if (ttl !== null && !SHARE_TTL_HOURS.includes(ttl)) throw new ApiError('有效期只能选择 1 小时、24 小时、7 天、30 天或永久。', 422);
    const created = now();
    const share = {
      id: this._nextShareId(), device_id: id, token: `shr_demo_${randomHex(16)}`,
      label: String(label || '').trim().slice(0, 128), created_by: this.user?.username || 'demo',
      created_at_ms: created, expires_at_ms: ttl === null ? null : created + ttl * 3600 * 1000,
      revoked: false, view_count: 0, last_viewed_at_ms: null,
    };
    (this._data.shares[id] || (this._data.shares[id] = [])).unshift(share);
    this._persist();
    return clone(share);
  }
  async revokeShare(id, shareId) {
    this._requireRole(id);
    const share = (this._data.shares[id] || []).find(item => Number(item.id) === Number(shareId));
    if (!share) throw new ApiError('分享链接不存在。', 404);
    share.revoked = true;
    this._persist();
    return { ok: true };
  }
  _resolveDemoShare(token) {
    const share = Object.values(this._data.shares || {}).flat().find(item => item.token === String(token));
    if (!share) throw new ApiError('分享链接不存在。', 404);
    if (share.revoked || (share.expires_at_ms != null && Number(share.expires_at_ms) <= now())) throw new ApiError('分享链接已失效。', 410);
    if (!this._data.devices.some(device => device.device_id === share.device_id)) throw new ApiError('设备不存在。', 404);
    return share;
  }
  _shareSnapshot(deviceId) {
    const device = this._snapshot(deviceId);
    delete device.config_shadow;
    delete device.device_token;
    device.my_role = 'share';
    return device;
  }
  _touchShare(share) {
    share.view_count = Number(share.view_count || 0) + 1;
    share.last_viewed_at_ms = now();
    this._persist();
  }
  async getPublicShare(token) {
    const share = this._resolveDemoShare(token);
    this._touchShare(share);
    return {
      share: { label: share.label || '', expires_at_ms: share.expires_at_ms ?? null, device_id: share.device_id },
      device: this._shareSnapshot(share.device_id),
      active_events: clone(this._data.events.filter(event => event.device_id === share.device_id && event.state === 'on')),
    };
  }
  async getPublicShareVitals(token, query = {}) { const share = this._resolveDemoShare(token); return this.getVitals(share.device_id, query); }
  async getPublicShareEvents(token, query = {}) { const share = this._resolveDemoShare(token); return this.getEvents(share.device_id, query); }
  async getPublicShareReplay(token, eventId) {
    const share = this._resolveDemoShare(token);
    const event = this._data.events.find(item => item.id === Number(eventId) && item.device_id === share.device_id);
    if (!event) throw new ApiError('事件不存在。', 404);
    return this.getReplay(event.id);
  }
  subscribeShare(token, { onMessage = () => {}, onState = () => {} } = {}) {
    let share;
    try { share = this._resolveDemoShare(token); }
    catch (error) {
      onState(error.status === 410 ? 'expired' : 'not_found', error.status === 410 ? '分享链接已过期或已被吊销。' : '分享链接不存在，或对应设备已移除。');
      return () => {};
    }
    this._touchShare(share);
    const allowed = ['snapshot', 'ecg', 'telemetry', 'event', 'backfill_progress'];
    return this.subscribe(share.device_id, {
      onState,
      onMessage: message => {
        if (!allowed.includes(message.type)) return;
        if ((message.type === 'snapshot' || message.type === 'telemetry') && message.device) {
          onMessage({ ...message, device: this._shareSnapshot(share.device_id) });
        } else if (message.type === 'event') {
          if (message.event?.device_id === share.device_id) onMessage(message);
        } else if (!message.device_id || message.device_id === share.device_id) {
          onMessage(message);
        }
      },
    });
  }

  async getVitals(id, { from = now() - 3600000, to = now(), limit = 3600 } = {}) {
    const device = this._device(id);
    const start = Number(from); const requestedEnd = Number(to);
    if (!Number.isFinite(start) || !Number.isFinite(requestedEnd) || start > requestedEnd) throw new ApiError('开始时间不能晚于结束时间。', 422);
    if (!device.online && !device.link.last_frame_ms) return [];
    const end = Math.min(requestedEnd, now(), device.online ? Infinity : device.link.last_frame_ms);
    if (start > end) return [];
    const size = Math.min(Math.max(1, Number(limit) || 3600), 100000, Math.max(0, Math.floor((end - start) / 1000) + 1));
    const first = Math.floor(end / 1000) * 1000 - (size - 1) * 1000;
    const offset = id === 'ecg-02' ? 6 : id === 'ecg-03' ? -3 : 0;
    return Array.from({ length: size }, (_, index) => {
      const t_ms = first + index * 1000;
      const phase = t_ms / 1000;
      const hr = Math.round(72 + offset + 4 * Math.sin(phase / 151) + 2 * Math.sin(phase / 37) + 1.1 * Math.sin(phase / 11));
      return { t_ms, hr, rr_ms: Math.round(60000 / hr), sqi: 97 + Math.round(2 * Math.sin(phase / 109)), rhythm_code: 1, posture: 'sitting', motion_score: 4 + Math.round(2 * Math.sin(phase / 83)), temp_c: Math.round((24.6 + 0.4 * Math.sin(phase / 300)) * 10) / 10, humi_pct: 46, press_hpa: 1013.2, lux: 368, env_level: 'comfort', net: '4g', source: index % 179 < 8 ? 'backfill' : 'live' };
    }).filter(row => row.t_ms >= start);
  }
  async getEvents(id = null, { from = now() - 86400000, to = now(), limit = 100, kind, severity, state } = {}) {
    if (id) this._device(id);
    return clone(this._data.events.filter(event => (!id || event.device_id === id) && event.t_start_ms >= Number(from) && event.t_start_ms <= Number(to) && (!kind || event.kind === kind) && (!severity || event.severity === severity) && (!state || event.state === state)).sort((a, b) => b.t_start_ms - a.t_start_ms).slice(0, Math.min(1000, limit)));
  }
  async ackEvent(id, { note = '' } = {}) {
    const event = this._data.events.find(item => item.id === Number(id));
    if (!event) throw new ApiError('事件不存在。', 404);
    this._requireRole(event.device_id);
    event.ack_at_ms = now(); event.ack_by = this.user.display_name; event.ack_note = note;
    event.ack_latency_s = Math.round((event.ack_at_ms - event.t_start_ms) / 100) / 10;
    this._persist(); this._emit(event.device_id, { type: 'event', action: 'ack', event });
    const cmd = event.kind === 'sos' && event.state === 'on' ? await this.command(event.device_id, 'sos_ack', { note }) : null;
    return { event: clone(event), cmd };
  }
  async getReplay(id) {
    const event = this._data.events.find(item => item.id === Number(id));
    if (!event) throw new ApiError('事件不存在。', 404);
    const notch = notchEnabled(this._device(event.device_id).config_shadow?.desired);
    return { id: event.id, device_id: event.device_id, kind: event.kind, label: event.label, t_start_ms: event.t_start_ms, fs: 250, samples: event.has_wave ? generateWave(250, 10, 0, event.kind === 'tachy' ? 126 : event.kind === 'brady' ? 48 : 72, { notch }) : [], acc_fs: null, acc_mag_g: [], meta: clone(event.meta) };
  }
  async getConfig(id) { return clone(this._device(id).config_shadow); }
  async updateConfig(id, patch) {
    const device = this._requireRole(id);
    const unknown = Object.keys(patch).filter(key => !CONFIG_KEYS.includes(key));
    if (unknown.length) throw new ApiError('配置包含不支持的字段。', 422);
    const desired = { ...device.config_shadow.desired, ...patch };
    if (desired.thr_low >= desired.thr_high || desired.temp_low >= desired.temp_high) throw new ApiError('下限必须小于上限。', 422);
    if (desired.fs < 100 || desired.fs > 1000) throw new ApiError('采样率须在 100–1000 Hz 之间。', 422);
    desired.cfg_ver += 1;
    device.config_shadow = { desired, reported: device.config_shadow.reported, sync_state: device.online ? 'pending' : 'offline' };
    const cmd = device.online ? await this._command(id, 'set_cfg', desired) : null;
    this._persist(); this._emit(id, { type: 'config_shadow', device_id: id, config_shadow: device.config_shadow });
    if (device.online) this._later(() => {
      if (!this._data.devices.includes(device)) return;
      device.config_shadow.reported = clone(desired); device.config_shadow.sync_state = 'synced'; device.fs = desired.fs;
      this._persist(); this._emit(id, { type: 'config_shadow', device_id: id, config_shadow: device.config_shadow });
    }, 900);
    return { config_shadow: clone(device.config_shadow), cmd };
  }
  async getCommands(id, { limit = 50 } = {}) { this._device(id); return clone(this._commands.filter(cmd => cmd.device_id === id).slice(0, limit)); }
  async command(id, op, params = {}) {
    if (!['beep', 'mute', 'unmute', 'sos_ack', 'set_dac'].includes(op)) throw new ApiError('不支持的设备指令。', 422);
    if (op === 'mute' || op === 'unmute') return this._muteCommand(id, op, params);
    return this._command(id, op, params);
  }
  _muteCommand(id, op, params) {
    const device = this._requireRole(id);
    const cmd = { cmd_id: ++this._sequence, device_id: id, op, params: clone(params), operator: this.user.display_name, status: device.online ? 'sent' : 'offline', rtt_ms: null, sent_at_ms: now(), acked_at_ms: null, message: device.online ? '已下发（不记录）' : '设备离线，指令未下发。' };
    if (!device.online) return cmd;
    const active = op === 'mute';
    device.mute_active = active;
    device.mute_since_ms = active ? now() : null;
    device.mute_source = active ? 'remote_cmd' : null;
    this._persist();
    this._later(() => this._emit(id, { type: 'telemetry', device: clone(device) }), 450);
    if (active) {
      const duration = Math.max(0, Number(params.duration_s ?? 60) || 0);
      if (duration > 0) this._later(() => {
        if (!device.mute_active) return;
        device.mute_active = false; device.mute_since_ms = null; device.mute_source = null;
        this._persist(); this._emit(id, { type: 'telemetry', device: clone(device) });
      }, duration * 1000);
    }
    return cmd;
  }
  async _command(id, op, params) {
    const device = this._requireRole(id);
    const cmd = { cmd_id: ++this._sequence, device_id: id, op, params: clone(params), operator: this.user.display_name, status: device.online ? 'pending' : 'offline', rtt_ms: null, sent_at_ms: now(), acked_at_ms: null, message: device.online ? null : '设备离线，指令未下发。' };
    this._commands.unshift(cmd); this._commands = this._commands.slice(0, 500);
    if (device.online) this._later(() => {
      cmd.status = 'acked'; cmd.rtt_ms = 48; cmd.acked_at_ms = now(); cmd.message = '设备已确认';
      if (op === 'set_cfg') { cmd.cfg_ver = params.cfg_ver; cmd.saved_eeprom = true; }
      this._emit(id, { type: 'cmd_update', cmd });
    }, 700);
    return clone(cmd);
  }
  async getLinks(id, { limit = 50 } = {}) {
    if (!this._device(id).link.last_frame_ms) return [];
    return [{ id: 2, device_id: id, ts_ms: this._data.created_at_ms - 1300000, event: 'backfill_complete', batch_id: 'demo-sync-01', blocks: 64, pending_blocks: 0, detail: { boot_id: `demo-boot-${id}`, filled_from_ms: this._data.created_at_ms - 1320000, filled_to_ms: this._data.created_at_ms - 1307200, sync_pct: 100 } }, { id: 1, device_id: id, ts_ms: this._data.created_at_ms - 1310000, event: 'backfill_start', batch_id: 'demo-sync-01', blocks: null, pending_blocks: 64, detail: { boot_id: `demo-boot-${id}`, first_wall_ms: this._data.created_at_ms - 1320000 } }].slice(0, limit);
  }
  async getRules(id) { this._device(id); return clone(this._data.rules[id] || []); }
  async getPresets() { return { presets: clone(PRESETS) }; }
  async saveRule(id, rule) {
    this._requireRole(id);
    if (!String(rule.name || '').trim()) throw new ApiError('请填写规则名称。', 422);
    const rules = this._data.rules[id] || (this._data.rules[id] = []);
    let existing = rule.id != null ? rules.find(item => item.id === Number(rule.id)) : null;
    if (rule.id != null && !existing) throw new ApiError('规则不存在。', 404);
    const result = { ...clone(baseRule), ...clone(rule), id: existing?.id || ++this._sequence, device_id: id, created_at_ms: existing?.created_at_ms || now(), updated_at_ms: now() };
    const kinds = ['sos', 'fall', 'tachy', 'brady', 'arrhythmia', 'lead_off', 'symptom', 'env_temp', 'env_humi', 'env_pressure'];
    if (!['event', 'offline'].includes(result.trigger_type) || !['info', 'warn', 'high', 'critical'].includes(result.severity)) throw new ApiError('触发方式或事件等级无效。', 422);
    if (!Number.isInteger(result.cooldown_s) || result.cooldown_s < 0 || result.cooldown_s > 604800) throw new ApiError('再次提醒间隔超出范围。', 422);
    if (result.name.length > 128 || (result.title_template || '').length > 255 || (result.message_template || '').length > 4000) throw new ApiError('规则名称或通知内容超出长度限制。', 422);
    if (result.trigger_type === 'event') {
      result.event_kinds = [...new Set((result.event_kinds || []).map(String).filter(Boolean))];
      if (!result.event_kinds.length) throw new ApiError('请至少选择一个设备上报事件。', 422);
      if (result.event_kinds.some(kind => !kinds.includes(kind))) throw new ApiError('不支持的端侧事件类型。', 422);
      result.offline_s = null;
    } else {
      result.event_kinds = [];
      result.offline_s = Number(result.offline_s ?? 60);
      if (!Number.isInteger(result.offline_s) || result.offline_s < 1 || result.offline_s > 2592000) throw new ApiError('离线超时必须是正整数秒。', 422);
    }
    result.channel_ids = [...new Set((result.channel_ids || []).map(Number))];
    const owned = new Set(this._notificationAccount().channels.map(channel => channel.id));
    if (result.channel_ids.some(channelId => !owned.has(channelId))) throw new ApiError('通知渠道不存在或无权使用，已保留原有绑定，请由渠道拥有者调整。', 422);
    if (existing) rules.splice(rules.indexOf(existing), 1, result); else rules.push(result);
    this._persist(); return clone(result);
  }
  async deleteRule(id, ruleId) {
    this._requireRole(id);
    const rules = this._data.rules[id] || [];
    const index = rules.findIndex(rule => rule.id === Number(ruleId));
    if (index < 0) throw new ApiError('规则不存在。', 404);
    rules.splice(index, 1); this._persist(); return { ok: true };
  }
  async getNotifyPresets() { return { presets: clone(NOTIFY_PRESETS), placeholders: clone(NOTIFY_TOKENS), tokens: clone(NOTIFY_TOKENS) }; }
  async getChannels() { return clone(this._notificationAccount().channels); }
  async saveChannel(channel) {
    const account = this._notificationAccount();
    const existing = channel.id != null ? this._channel(channel.id) : null;
    const body = {
      name: String(channel.name || '').trim(), preset_key: channel.preset_key || null, enabled: channel.enabled !== false,
      url: String(channel.url || '').trim(), request_method: channel.request_method || 'POST', request_type: channel.request_type || 'json',
      request_headers: clone(channel.request_headers || {}), request_body: String(channel.request_body || ''), verify_tls: channel.verify_tls !== false,
    };
    let url;
    try { url = new URL(body.url); } catch { throw new ApiError('通知 URL 必须是 HTTP 或 HTTPS 地址。', 422); }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || body.url.length > 1024) throw new ApiError('通知 URL 必须是 HTTP 或 HTTPS 地址，且不超过 1024 字。', 422);
    if (!body.name || body.name.length > 128 || (body.preset_key || '').length > 64) throw new ApiError('请填写有效的渠道名称。', 422);
    if (!['GET', 'POST', 'PUT'].includes(body.request_method) || !['json', 'form', 'text'].includes(body.request_type)) throw new ApiError('请求方法或格式无效。', 422);
    if (!body.request_headers || Array.isArray(body.request_headers) || typeof body.request_headers !== 'object' || Object.values(body.request_headers).some(value => typeof value !== 'string')) throw new ApiError('请求头必须是字符串键值对象。', 422);
    if (body.request_body.length > 20000) throw new ApiError('请求正文不能超过 20000 字。', 422);
    const result = { ...body, id: existing?.id || ++this._sequence, owner_user_id: this.user.id, created_at_ms: existing?.created_at_ms || now(), updated_at_ms: now() };
    if (existing) account.channels.splice(account.channels.indexOf(existing), 1, result); else account.channels.push(result);
    this._persist(); return clone(result);
  }
  async deleteChannel(id) {
    const channel = this._channel(id);
    const account = this._notificationAccount();
    account.channels.splice(account.channels.indexOf(channel), 1);
    for (const rules of Object.values(this._data.rules)) for (const rule of rules) rule.channel_ids = (rule.channel_ids || []).filter(channelId => Number(channelId) !== channel.id);
    this._persist(); return { ok: true };
  }
  async testChannel(id, { device_id } = {}) {
    const channel = this._channel(id);
    if (device_id) this._device(device_id);
    // Local simulation only. Never fetch a channel URL, even when a real URL was entered.
    const unconfigured = /YOUR_[A-Z_]+/.test(`${channel.url} ${channel.request_body}`);
    const result = { ok: !unconfigured, status_code: unconfigured ? null : 200, latency_ms: 0, response_preview: unconfigured ? null : '演示模拟：请求已通过本地配置检查，未向任何外部服务发送通知。', error: unconfigured ? '演示校验失败：请先替换预设中的 YOUR_* 配置项。' : null, simulated: true };
    this._notificationAccount().logs.unshift({ ...result, id: ++this._sequence, channel_id: channel.id, channel_name: channel.name, device_id: device_id || null, rule_name: '通道测试', title: '【ECG 监护】测试通知（演示）', created_at_ms: now() });
    this._notificationAccount().logs = this._notificationAccount().logs.slice(0, 500);
    this._persist(); return clone(result);
  }
  async getNotifyLogs({ channel_id, device_id, limit = 50 } = {}) {
    return clone(this._notificationAccount().logs.filter(log => (channel_id == null || channel_id === '' || log.channel_id === Number(channel_id)) && (!device_id || log.device_id === device_id)).slice(0, Math.min(500, Math.max(1, Number(limit) || 50))));
  }
  async createDevice(body = {}) {
    const id = String(body.device_id || `ecg-${(++this._sequence).toString(36).slice(-6)}`).trim();
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) throw new ApiError('设备 ID 仅支持字母、数字、点、下划线和短横线。', 422);
    if (this._data.devices.some(device => device.device_id === id)) throw new ApiError('设备 ID 已存在。', 409);
    const paired = body.pair_code !== undefined && body.pair_code !== null && body.pair_code !== '';
    if (paired && !/^\d{6}$/.test(String(body.pair_code).trim())) throw new ApiError('配对码必须为 6 位数字。', 422);
    const iotda = normalizeDemoIotda(body);
    const device = seedDevice(id, String(body.bed_name || id).trim(), false, 3);
    Object.assign(device, iotda);
    device.patient_note = body.patient_note || '';
    device.link.last_frame_ms = 0; device.fw = null; device.boot_id = null; device.sdram.used_kb = 0;
    if (paired) {
      // Demo simulation: the board acknowledged the EEPROM write and rebooted.
      device.online = true; device.fw = '1.3.0'; device.boot_id = `demo-boot-${id}`;
      device.link.last_frame_ms = now(); device.link.delay_ms = 38;
      device.config_shadow = { desired: clone(DEFAULT_CONFIG), reported: clone(DEFAULT_CONFIG), sync_state: 'synced' };
    }
    this._data.devices.push(device); this._data.rules[id] = [];
    this._data.members[id] = [{ user_id: 0, username: 'demo', display_name: '演示访客', role: 'owner', created_at_ms: now() }];
    this._data.shares[id] = [];
    this._persist();
    return { device: this._snapshot(id), device_token: device.device_token };
  }
  async pairDevice(id, body = {}) {
    const device = this._requireRole(id, true);
    const code = String(body.pair_code ?? '').trim();
    if (!/^\d{6}$/.test(code)) throw new ApiError('配对码必须为 6 位数字。', 422);
    Object.assign(device, normalizeDemoIotda(body, device));
    if (body.rotate_token) device.device_token = `demo-only-${id}-${Math.random().toString(16).slice(2, 10)}`;
    device.online = true; device.boot_id = `demo-boot-${id}`; device.fw = device.fw || '1.3.0';
    device.link.last_frame_ms = now();
    const desired = clone(device.config_shadow?.desired || DEFAULT_CONFIG);
    device.config_shadow = { desired, reported: clone(desired), sync_state: 'synced' };
    this._persist(); this._emit(id, { type: 'telemetry', device: this._snapshot(id) });
    return { device: this._snapshot(id), pairing: { ok: true, code, message: 'saved' } };
  }
  async updateDevice(id, body) {
    const device = this._requireRole(id);
    const iotdaKeys = ['iotda_host', 'iotda_port', 'iotda_device_id', 'iotda_secret'];
    if (iotdaKeys.some(key => Object.prototype.hasOwnProperty.call(body || {}, key)) && device.my_role !== 'owner') throw new ApiError('只有设备拥有者可以修改华为云配置。', 403);
    if (body.bed_name !== undefined) device.bed_name = String(body.bed_name).trim().slice(0, 128);
    if (body.patient_note !== undefined) device.patient_note = String(body.patient_note).trim().slice(0, 512);
    if (iotdaKeys.some(key => Object.prototype.hasOwnProperty.call(body || {}, key))) Object.assign(device, normalizeDemoIotda(body, device));
    this._persist(); this._emit(id, { type: 'telemetry', device: this._snapshot(id) }); return this._snapshot(id);
  }
  async deleteDevice(id) {
    this._requireRole(id, true);
    this._data.devices = this._data.devices.filter(device => device.device_id !== id);
    this._data.events = this._data.events.filter(event => event.device_id !== id);
    delete this._data.rules[id]; delete this._data.members[id]; delete this._data.shares[id];
    this._persist(); return { ok: true };
  }
  async getCredentials(id) {
    const device = this._requireRole(id, true);
    return {
      device_id: id,
      device_token: device.device_token || `demo-only-${id}-not-a-real-secret`,
      tcp_port: 9000,
      iotda_host: device.iotda_host || '',
      iotda_port: Number(device.iotda_port) || 1883,
      iotda_device_id: device.iotda_device_id || '',
      iotda_secret: device.iotda_secret || '',
      iotda_configured: Boolean(device.iotda_configured),
    };
  }
  async exportCsv(id, query = {}) {
    const records = await this.getVitals(id, { ...query, limit: 100000 });
    const columns = ['timestamp_ms', 'iso_time', 'device', 'hr_bpm', 'rr_ms', 'sqi', 'posture', 'motion_score', 'temp_c', 'humi_pct', 'press_hpa', 'lux', 'env_level', 'net', 'source'];
    const quote = value => `"${String(value ?? '').replace(/"/g, '""')}"`;
    const lines = records.map(row => [row.t_ms, new Date(row.t_ms).toISOString(), id, row.hr, row.rr_ms, row.sqi, row.posture, row.motion_score, row.temp_c, row.humi_pct, row.press_hpa, row.lux, row.env_level, row.net, row.source].map(quote).join(','));
    return new Blob(['\uFEFF', columns.join(','), '\r\n', lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  }

  subscribe(id, { onMessage = () => {}, onState = () => {} } = {}) {
    this._device(id);
    let stopped = false; let timer = null; let streamTime = 10; let blockSequence = 50; let cycles = 0;
    const listeners = this._listeners.get(id) || new Set();
    const deliver = message => { if (!stopped) onMessage(message); };
    listeners.add(deliver); this._listeners.set(id, listeners);
    onState('connecting');
    const initial = setTimeout(() => {
      if (stopped) return;
      onState('connected');
      const device = this._snapshot(id); const bpm = id === 'ecg-02' ? 78 : 72;
      const fs = device.fs || 250;
      const notch = notchEnabled(device.config_shadow?.desired);
      deliver({ type: 'snapshot', device, active_events: clone(this._data.events.filter(event => event.device_id === id && event.state === 'on')), backlog: device.online ? [{ t0: 0, fs, samples: generateWave(fs, 10, 0, bpm, { notch }) }] : [] });
      timer = setInterval(() => {
        if (stopped) return;
        if (!this._data.devices.some(item => item.device_id === id)) { stop(); onState('forbidden', '设备已移除。'); return; }
        const current = this._snapshot(id); cycles++;
        if (current.online) {
          const sampleRate = current.fs || 250; const size = Math.round(sampleRate * 0.2); const t0 = streamTime;
          const notch = notchEnabled(current.config_shadow?.desired);
          const samples = Array.from({ length: size }, (_, i) => ecgSample(t0 + i / sampleRate, bpm, { notch }));
          deliver({ type: 'ecg', device_id: id, block_seq: blockSequence++, t0: Math.round(t0 * 1000) / 1000, fs: sampleRate, ...current.vitals, net: '4g', samples });
          streamTime += size / sampleRate;
        }
        if (cycles % 5 === 0) deliver({ type: 'telemetry', device: current });
      }, 200);
    }, 120);
    const stop = () => {
      if (stopped) return;
      stopped = true; clearTimeout(initial); clearInterval(timer); listeners.delete(deliver);
      if (!listeners.size) this._listeners.delete(id);
      this._subscriptions.delete(stop);
    };
    this._subscriptions.add(stop);
    return stop;
  }
  close() {
    for (const stop of [...this._subscriptions]) stop();
    for (const timer of this._pending) clearTimeout(timer);
    this._pending.clear();
  }
  logout() { this.close(); }
}
