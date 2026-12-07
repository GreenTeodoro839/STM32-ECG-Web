/** Alarm rules and account-owned notification channels for the supplied backend. */
import { icon } from './icons.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const copy = value => JSON.parse(JSON.stringify(value));
const selected = (a, b) => String(a) === String(b) ? ' selected' : '';
const checked = value => value ? ' checked' : '';
const disabled = value => value ? ' disabled' : '';
const severityLabels = { info: '提示', warn: '预警', high: '重要', critical: '紧急' };
const presetLabels = { hr_classic: '经典心率上下限', sos_fall: 'SOS / 跌倒急救', resting_tachy: '静息心动过速守护', heat_stress: '高温热应激预警', night_guard: '夜间异常守护', link_offline: '设备离线守卫' };
const providerLabels = { bark: 'Bark', feishu: '飞书', dingtalk: '钉钉', wecom: '企业微信', telegram: 'Telegram', pushplus: 'PushPlus', webhook: '通用 Webhook' };
const postureLabels = { unknown: '未知', supine: '平躺', sitting: '静坐', standing: '站立', walking: '活动行走', fallen: '疑似跌倒' };
const operatorLabels = { '>': '大于', '>=': '大于或等于', '<': '小于', '<=': '小于或等于', '==': '等于', '!=': '不等于', in: '属于任一项' };
const defaultRule = { name: '', preset_key: null, enabled: true, severity: 'warn', logic: 'AND', conditions: [{ metric: 'hr', op: '>', value: 120 }], duration_s: 0, cooldown_s: 60, ignore_motion_artifact: false, notify_on_recover: false, title_template: '', message_template: '', channel_ids: [] };
const defaultChannel = { name: '', preset_key: 'webhook', enabled: true, url: '', request_method: 'POST', request_type: 'json', request_headers: {}, request_body: '{"title":"#TITLE#","message":"#MESSAGE#"}', verify_tls: true };

export const RULE_METRICS = [
  { key: 'hr', label: '心率', unit: 'bpm' }, { key: 'rr_ms', label: 'R-R 间期', unit: 'ms' },
  { key: 'sqi', label: '信号质量', unit: '0–100' }, { key: 'motion_score', label: '体动强度', unit: '0–100' },
  { key: 'tilt_deg', label: '倾斜角度', unit: '°' }, { key: 'temp_c', label: '环境温度', unit: '°C' },
  { key: 'humi_pct', label: '环境湿度', unit: '%' }, { key: 'press_hpa', label: '气压', unit: 'hPa' },
  { key: 'lux', label: '光照强度', unit: 'lx' }, { key: 'offline_s', label: '设备离线时长', unit: '秒' },
  { key: 'rhythm_code', label: '心律状态', options: { 0: '未知', 1: '窦性心律正常', 2: '心动过速', 3: '心动过缓', 4: '心律不齐 / 疑似早搏', 5: '导联脱落 / 无信号' }, numeric: true },
  { key: 'posture', label: '体位', options: postureLabels },
  { key: 'light_state', label: '光照状态', options: { day: '明亮', dim: '昏暗', night: '夜间' } },
  { key: 'env_level', label: '环境评级', options: { comfort: '舒适', warn: '预警', danger: '异常' } },
  { key: 'event_kind', label: '设备端事件', options: { sos: 'SOS 紧急呼叫', fall: '跌倒告警', tachy: '心动过速', brady: '心动过缓', arrhythmia: '心律不齐', lead_off: '导联脱落', symptom: '症状标记', env_temp: '环境温度异常', env_humi: '环境湿度异常', env_pressure: '气压骤变', local_mute: '本地静音' } },
];
const metricByKey = key => RULE_METRICS.find(metric => metric.key === key);
const ruleFields = Object.keys(defaultRule);
const knownRuleTokens = [
  ['#BED_NAME#', '设备名称'], ['#DEVICE_ID#', '设备 ID'], ['#PATIENT_NOTE#', '设备备注'],
  ['#RULE_NAME#', '规则名称'], ['#SEVERITY#', '事件等级'], ['#KIND#', '事件类型'], ['#STATE#', '触发 / 恢复'],
  ['#HR#', '心率'], ['#RR#', 'R-R 间期'], ['#SQI#', '信号质量'], ['#POSTURE#', '体位'], ['#MOTION#', '体动'],
  ['#TEMP#', '温度'], ['#HUMI#', '湿度'], ['#PRESSURE#', '气压'], ['#TIME#', '当前时间'], ['#TIMESTAMP#', '毫秒时间戳'],
  ['#LUX#', '光照强度'], ['#ENV_LEVEL#', '环境评级'], ['#LIGHT_STATE#', '光照状态'], ['#RHYTHM_CODE#', '心律代码'], ['#OFFLINE_S#', '离线秒数'],
].map(([tag, label]) => ({ tag, label }));

function validationError(message, tab = 'conditions') { const error = new Error(message); error.tab = tab; return error; }

/** Complete PUT body, retaining channel bindings the current account cannot list. */
export function serializeRuleDraft(input, { original = {}, availableChannelIds = null } = {}) {
  const merged = { ...copy(defaultRule), ...copy(original), ...copy(input) };
  const body = Object.fromEntries(ruleFields.map(key => [key, merged[key]]));
  if (merged.id != null) body.id = merged.id;
  body.name = String(body.name || '').trim();
  if (!body.name || body.name.length > 128) throw validationError('请填写规则名称，最多 128 字。');
  body.preset_key = body.preset_key ? String(body.preset_key).trim() : null;
  if ((body.preset_key || '').length > 64) throw validationError('规则预设标识最多 64 字。');
  if (!Object.hasOwn(severityLabels, body.severity) || !['AND', 'OR'].includes(body.logic)) throw validationError('请选择有效的事件等级和满足方式。');
  for (const [key, max, label] of [['duration_s', 86400, '连续满足时长'], ['cooldown_s', 604800, '再次提醒间隔']]) {
    const raw = body[key]; body[key] = Number(raw);
    if (raw === '' || !Number.isInteger(body[key]) || body[key] < 0 || body[key] > max) throw validationError(`${label}应为 0–${max} 秒的整数。`);
  }
  for (const key of ['enabled', 'ignore_motion_artifact', 'notify_on_recover']) body[key] = Boolean(body[key]);
  if (!Array.isArray(body.conditions) || !body.conditions.length) throw validationError('请添加至少一个触发条件。');
  body.conditions = body.conditions.map((condition, index) => {
    const metric = metricByKey(condition.metric);
    if (!metric) throw validationError(`第 ${index + 1} 个条件包含不支持的指标，请重新选择。`);
    const allowed = metric.options ? ['==', '!=', 'in'] : Object.keys(operatorLabels);
    if (!allowed.includes(condition.op)) throw validationError(`第 ${index + 1} 个条件的比较方式不适用于此指标。`);
    let value = condition.value;
    if (condition.op === 'in') {
      if (!Array.isArray(value)) value = String(value ?? '').split(/[,，]/).map(item => item.trim()).filter(Boolean);
      if (!value.length) throw validationError(`请为第 ${index + 1} 个条件选择至少一项。`);
    }
    const normalize = item => {
      if (item === '' || item === null || item === undefined) throw validationError(`请填写第 ${index + 1} 个条件的数值。`);
      if (!metric.options || metric.numeric) {
        const number = Number(item);
        if (!Number.isFinite(number)) throw validationError(`第 ${index + 1} 个条件需要有效的数值。`);
        return number;
      }
      if (metric.key === 'event_kind' && !Object.hasOwn(metric.options, item)) throw validationError(`第 ${index + 1} 个条件包含不支持的设备事件。`);
      return String(item);
    };
    return { metric: metric.key, op: condition.op, value: condition.op === 'in' ? value.map(normalize) : normalize(value) };
  });
  body.title_template = String(body.title_template ?? ''); body.message_template = String(body.message_template ?? '');
  if (body.title_template.length > 255 || body.message_template.length > 4000) throw validationError('通知标题最多 255 字，正文最多 4000 字。', 'content');
  const available = availableChannelIds === null ? null : new Set(availableChannelIds.map(Number));
  const preserved = available ? (original.channel_ids || []).filter(id => !available.has(Number(id))) : [];
  body.channel_ids = [...new Set([...(body.channel_ids || []), ...preserved].map(Number))];
  if (body.channel_ids.some(id => !Number.isInteger(id))) throw validationError('通知渠道绑定无效，请刷新后重试。', 'content');
  return body;
}

/** Mirrors backend template_values, using a snapshot only: no request or notification. */
export function buildPreviewValues(device = {}, rule = {}, { now = Date.now(), state = '触发' } = {}) {
  const vitals = device?.vitals || {}, imu = device?.imu || {}, env = device?.env || {};
  const text = value => value == null ? '' : String(value);
  const date = new Date(now), pad = value => String(value).padStart(2, '0');
  const condition = (rule.conditions || []).find(item => item.metric === 'event_kind');
  const kind = (Array.isArray(condition?.value) ? condition.value[0] : condition?.value) || 'rule';
  return {
    '#BED_NAME#': text(device?.bed_name || device?.device_id), '#DEVICE_ID#': text(device?.device_id), '#PATIENT_NOTE#': text(device?.patient_note),
    '#RULE_NAME#': text(rule.name), '#SEVERITY#': text(rule.severity), '#KIND#': text(kind), '#STATE#': state,
    '#TIME#': `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`, '#TIMESTAMP#': String(now),
    '#HR#': text(vitals.hr), '#RR#': text(vitals.rr_ms), '#SQI#': text(vitals.sqi), '#POSTURE#': imu.posture_label || postureLabels[imu.posture] || '未知',
    '#MOTION#': text(imu.motion_score), '#TEMP#': text(env.temp_c), '#HUMI#': text(env.humi_pct), '#PRESSURE#': text(env.press_hpa), '#LUX#': text(env.lux),
    '#ENV_LEVEL#': text(env.env_level), '#LIGHT_STATE#': text(env.light_state), '#RHYTHM_CODE#': text(vitals.rhythm_code),
    '#OFFLINE_S#': device?.online ? '0' : device?.link?.last_frame_ms ? String(Math.max(0, Math.round((now - device.link.last_frame_ms) / 100) / 10)) : '',
  };
}
export function renderTemplate(template, values) {
  let result = String(template || '');
  for (const [tag, value] of Object.entries(values)) result = result.split(tag).join(value == null ? '' : String(value));
  return result;
}
export function renderRulePreview(rule, device, options = {}) {
  const values = buildPreviewValues(device, rule, options);
  const title = renderTemplate(rule.title_template || '【#BED_NAME#】#RULE_NAME#告警', values);
  const message = renderTemplate(rule.message_template || (options.state === '恢复' ? '#TIME# #BED_NAME# #RULE_NAME# 已恢复（#KIND#）。' : '#TIME# #BED_NAME# 触发 #RULE_NAME#（#KIND#），心率 #HR# bpm。'), values);
  return { title, message, unresolved: [...new Set(`${title}\n${message}`.match(/#[A-Z_]+#/g) || [])] };
}

export function serializeChannelDraft(input, original = {}) {
  const merged = { ...defaultChannel, ...copy(original), ...copy(input) };
  const body = Object.fromEntries(Object.keys(defaultChannel).map(key => [key, merged[key]]));
  if (merged.id != null) body.id = merged.id;
  body.name = String(body.name || '').trim(); body.url = String(body.url || '').trim(); body.preset_key ||= null;
  if (!body.name || body.name.length > 128) throw new Error('请填写渠道名称，最多 128 字。');
  let url;
  try { url = new URL(body.url); } catch { throw new Error('请填写完整的 HTTP 或 HTTPS 通知 URL。'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || body.url.length > 1024) throw new Error('通知 URL 须为 HTTP 或 HTTPS 地址，最多 1024 字。');
  if (!['GET', 'POST', 'PUT'].includes(body.request_method) || !['json', 'form', 'text'].includes(body.request_type)) throw new Error('请选择有效的请求方法和格式。');
  if (typeof body.request_headers === 'string') {
    try { body.request_headers = JSON.parse(body.request_headers || '{}'); } catch { throw new Error('请求头 JSON 格式不正确，例如 {"X-Source":"ECG-IoT"}。'); }
  }
  if (!body.request_headers || Array.isArray(body.request_headers) || typeof body.request_headers !== 'object' || Object.values(body.request_headers).some(value => typeof value !== 'string')) throw new Error('请求头应为 JSON 对象，每个值须为字符串。');
  body.request_body = String(body.request_body || '');
  if (body.request_body.length > 20000) throw new Error('请求正文最多 20000 字。');
  body.enabled = Boolean(body.enabled); body.verify_tls = Boolean(body.verify_tls);
  return body;
}

function optionsHtml(values, value, includeUnknown = true) {
  const entries = Object.entries(values);
  if (includeUnknown && value != null && !entries.some(([key]) => String(key) === String(value))) entries.push([value, `既有值：${value}`]);
  return entries.map(([key, label]) => `<option value="${esc(key)}"${selected(key, value)}>${esc(label)}</option>`).join('');
}
function dateLabel(ms) { return ms ? new Date(ms).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '—'; }
function shortOrigin(url) { try { return new URL(url).host; } catch { return '自定义地址'; } }
function errorText(error) { return error?.message || '操作未完成，请稍后重试。'; }
function tokenButtons(tokens, disabledValue = false) {
  return tokens.map(token => `<button class="notify-token" type="button" data-action="notify-insert-token" data-token="${esc(token.tag)}" title="${esc(token.tag)}"${disabled(disabledValue)}>${esc(token.label)}<span>${esc(token.tag)}</span></button>`).join('');
}
function conditionValueHtml(condition, index, editable) {
  const metric = metricByKey(condition.metric) || RULE_METRICS[0];
  if (metric.options) {
    if (condition.op === 'in') {
      const values = (Array.isArray(condition.value) ? condition.value : String(condition.value ?? '').split(',')).map(String);
      const choices = { ...metric.options };
      for (const value of values) if (!Object.hasOwn(choices, value)) choices[value] = `既有值：${value}`;
      const labels = values.map(value => choices[value]).filter(Boolean);
      return `<details class="notify-multiselect"><summary>${esc(labels.length ? labels.slice(0, 2).join('、') + (labels.length > 2 ? ` 等 ${labels.length} 项` : '') : '选择条件值')}</summary><div class="notify-choices">${Object.entries(choices).map(([value, label]) => `<label><input type="checkbox" data-condition-value value="${esc(value)}"${checked(values.includes(String(value)))}${disabled(!editable)}><span>${esc(label)}</span></label>`).join('')}</div></details>`;
    }
    return `<select data-condition-value aria-label="条件 ${index + 1} 的目标状态"${disabled(!editable)}>${optionsHtml(metric.options, Array.isArray(condition.value) ? condition.value[0] : condition.value)}</select>`;
  }
  return `<input data-condition-value type="${condition.op === 'in' ? 'text' : 'number'}" ${condition.op === 'in' ? 'inputmode="decimal" placeholder="例如 60, 72, 80"' : 'step="any"'} aria-label="条件 ${index + 1} 的数值" value="${esc(Array.isArray(condition.value) ? condition.value.join(', ') : condition.value)}"${disabled(!editable)}>`;
}
function conditionHtml(condition, index, editable) {
  const metric = metricByKey(condition.metric) || RULE_METRICS[0];
  const ops = metric.options ? ['==', '!=', 'in'] : Object.keys(operatorLabels);
  return `<div class="notify-condition" data-condition-row><label class="field"><span>指标</span><select data-condition-metric aria-label="条件 ${index + 1} 的指标"${disabled(!editable)}>${RULE_METRICS.map(item => `<option value="${item.key}"${selected(item.key, condition.metric)}>${esc(item.label)}${item.unit ? ` · ${item.unit}` : ''}</option>`).join('')}</select></label><label class="field"><span>比较方式</span><select data-condition-op aria-label="条件 ${index + 1} 的比较方式"${disabled(!editable)}>${ops.map(op => `<option value="${esc(op)}"${selected(op, condition.op)}>${esc(operatorLabels[op])}</option>`).join('')}</select></label><div class="field notify-condition-value"><span>条件值</span>${conditionValueHtml(condition, index, editable)}</div>${editable ? `<button type="button" class="icon-button notify-condition-remove" data-action="notify-remove-condition" aria-label="删除条件 ${index + 1}">${icon('close', 17)}</button>` : ''}</div>`;
}

/** The parent owns page routing/modal chrome; all listeners here are scoped and disposable. */
export function createNotificationUI({ getClient, getDevice = () => null, canManage = () => false, showModal, closeModal, toast = () => {}, onRulesChanged = () => {}, onGoChannels = () => {}, onRender = () => {} }) {
  let epoch = 0, modalSerial = 0, channelRevision = 0, logReadSequence = 0, mountedCleanup = null, modalCleanup = null;
  let data = { channels: [], logs: [], presets: [], tokens: [], loaded: false, loading: false, error: '', logsError: '', channelPage: 1, logPage: 1, logFilter: '', busy: new Set(), draft: null };
  let pendingLoad = null, pendingMetadata = null;
  const active = (client, generation) => getClient() === client && generation === epoch;
  const signalModal = () => { modalCleanup?.(); modalCleanup = null; return ++modalSerial; };
  const aliveModal = (form, serial, client, generation) => Boolean(form?.isConnected && serial === modalSerial && active(client, generation));
  const draw = () => onRender();
  const badge = (text, type = 'neutral') => `<span class="badge ${type}">${esc(text)}</span>`;

  async function metadata() {
    if (data.presets.length) return { presets: data.presets, tokens: data.tokens };
    if (pendingMetadata) return pendingMetadata;
    const client = getClient(), generation = epoch;
    const promise = client.getNotifyPresets().then(result => {
      if (!active(client, generation)) return null;
      data.presets = Array.isArray(result.presets) ? result.presets : [];
      data.tokens = result.placeholders || result.tokens || [];
      return result;
    }).finally(() => { if (pendingMetadata === promise) pendingMetadata = null; });
    pendingMetadata = promise; return promise;
  }
  async function loadChannels() {
    if (pendingLoad) return pendingLoad;
    const client = getClient(), generation = epoch, readRevision = channelRevision, logSequence = ++logReadSequence;
    let refreshAfterWrite = false;
    data.loading = true; data.error = ''; data.logsError = '';
    const promise = Promise.allSettled([client.getChannels(), metadata(), client.getNotifyLogs({ limit: 50 })]).then(results => {
      if (!active(client, generation)) return false;
      const [channels, presets, logs] = results;
      if (readRevision === channelRevision) {
        if (channels.status === 'fulfilled') { data.channels = channels.value; data.loaded = true; } else data.error = errorText(channels.reason);
      } else refreshAfterWrite = true;
      if (presets.status === 'rejected' && !data.error) data.error = `通知模板加载失败：${errorText(presets.reason)}`;
      if (logSequence === logReadSequence) {
        if (logs.status === 'fulfilled') data.logs = logs.value; else data.logsError = errorText(logs.reason);
      }
      data.loading = false;
      return !data.error;
    }).finally(() => {
      if (pendingLoad === promise) pendingLoad = null;
      // A pre-write snapshot cannot win over a completed PUT. Read current data once more.
      if (refreshAfterWrite && active(client, generation)) loadChannels().then(draw);
    });
    pendingLoad = promise; return promise;
  }
  function pageControls(page, pages, kind, count) {
    if (pages <= 1) return '';
    return `<div class="notify-pagination"><span>共 ${count} 条 · 第 ${page} / ${pages} 页</span><div><button class="btn small" data-action="notify-${kind}-page" data-page="${page - 1}" aria-label="上一页"${disabled(page <= 1)}>${icon('chevronLeft', 15)}</button><button class="btn small" data-action="notify-${kind}-page" data-page="${page + 1}" aria-label="下一页"${disabled(page >= pages)}>${icon('chevronRight', 15)}</button></div></div>`;
  }
  function renderChannels() {
    const channelPages = Math.max(1, Math.ceil(data.channels.length / 6)); data.channelPage = Math.min(data.channelPage, channelPages);
    const channels = data.channels.slice((data.channelPage - 1) * 6, data.channelPage * 6);
    const filtered = data.logs.filter(log => !data.logFilter || String(log.channel_id) === data.logFilter);
    const logPages = Math.max(1, Math.ceil(filtered.length / 8)); data.logPage = Math.min(data.logPage, logPages);
    const logs = filtered.slice((data.logPage - 1) * 8, data.logPage * 8);
    const demo = getClient()?.mode === 'demo';
    return `<div class="notify-center" data-notify-center>
      <div class="notify-toolbar"><div><h2>我的通知渠道</h2><p>账号级配置，可绑定到你管理的设备报警规则。</p></div><div class="notify-actions"><button class="btn" data-action="notify-refresh"${disabled(data.loading)} aria-label="刷新通知渠道">${icon('refresh', 16)}刷新</button><button class="btn primary" data-action="notify-new-channel"${disabled(data.loading)}>${icon('plus', 16)}添加渠道</button></div></div>
      ${demo ? '<p class="notify-mode-note">演示模式：配置保存在本浏览器，测试仅本地模拟，不向外发送。</p>' : ''}
      ${data.draft ? `<div class="notify-draft-note"><div><strong>有一份未保存的规则草稿</strong><span>${esc(data.draft.rule.name || '未命名规则')} · ${esc(data.draft.deviceName)}</span></div><button class="btn small" data-action="notify-resume-rule">继续编辑规则</button></div>` : ''}
      ${data.error ? `<div class="form-error" role="alert">${esc(data.error)}</div>` : ''}
      <section class="panel notify-channel-list" aria-label="通知渠道列表">${!data.loaded && data.loading ? '<div class="notify-empty" role="status">正在读取通知渠道…</div>' : channels.length ? channels.map(channel => {
        const busy = data.loading || data.busy.has(channel.id);
        return `<article class="notify-channel"><div class="notify-channel-mark">${icon('bell', 20)}</div><div class="notify-channel-main"><h3>${esc(channel.name)}</h3><p>${esc(providerLabels[channel.preset_key] || '自定义渠道')}<span>·</span>${esc(shortOrigin(channel.url))}</p></div><label class="switch notify-channel-switch"><input type="checkbox" data-action="notify-toggle-channel" data-id="${channel.id}" aria-label="启用 ${esc(channel.name)}"${checked(channel.enabled)}${disabled(busy)}><span class="switch-track"></span><span>${channel.enabled ? '已启用' : '已停用'}</span></label><div class="notify-channel-actions"><button class="btn small" data-action="notify-edit-channel" data-id="${channel.id}"${disabled(busy)}>编辑</button><button class="btn small" data-action="notify-test-channel" data-id="${channel.id}"${disabled(busy)}>${busy ? '处理中…' : demo ? '模拟测试' : '发送测试'}</button><button class="icon-button" data-action="notify-delete-channel" data-id="${channel.id}" aria-label="删除 ${esc(channel.name)}"${disabled(busy)}>${icon('trash', 16)}</button></div></article>`;
      }).join('') : `<div class="notify-empty">${icon('bell', 28)}<strong>还没有通知渠道</strong><p>添加接收服务后，在报警规则的「通知内容」页选择渠道。</p><button class="btn" data-action="notify-new-channel"${disabled(data.loading)}>添加第一个渠道</button></div>`}${pageControls(data.channelPage, channelPages, 'channel', data.channels.length)}</section>
      <section class="panel notify-log-panel"><div class="notify-log-head"><div><h3>发送记录</h3><p>最近 50 次请求 · ${demo ? '均为演示模拟' : 'HTTP 成功后，请以接收端实际收到为准'}</p></div><label class="notify-log-filter"><span class="sr-only">按通知渠道筛选</span><select data-notify-log-filter aria-label="按通知渠道筛选"><option value="">全部渠道</option>${data.channels.map(channel => `<option value="${channel.id}"${selected(channel.id, data.logFilter)}>${esc(channel.name)}</option>`).join('')}</select></label></div>
      ${data.logsError ? `<div class="form-error" role="alert">${esc(data.logsError)}</div>` : ''}
      ${logs.length ? `<div class="table-scroll"><table class="notify-log-table"><thead><tr><th>时间 / 渠道</th><th>通知内容</th><th>请求状态</th><th><span class="sr-only">详情</span></th></tr></thead><tbody>${logs.map(log => `<tr><td><span>${dateLabel(log.created_at_ms)}</span><small>${esc(log.channel_name)}</small></td><td><span>${esc(log.title || log.rule_name || '测试通知')}</span><small>${esc(log.device_id || '未关联设备')}</small></td><td>${badge(log.ok ? demo || log.simulated ? '模拟成功' : 'HTTP 成功' : '请求失败', log.ok ? 'info' : 'high')}<small>${log.status_code != null ? `HTTP ${esc(log.status_code)}` : '未收到响应'}${log.latency_ms != null ? ` · ${esc(log.latency_ms)} ms` : ''}</small></td><td><button class="text-btn" data-action="notify-log-detail" data-id="${log.id}">详情</button></td></tr>`).join('')}</tbody></table></div>${pageControls(data.logPage, logPages, 'log', filtered.length)}` : '<div class="notify-empty small"><p>暂无发送记录。保存渠道不会自动发送通知。</p></div>'}</section>
    </div>`;
  }
  function mountChannels(container) {
    mountedCleanup?.();
    const root = container?.matches?.('[data-notify-center]') ? container : container?.querySelector?.('[data-notify-center]');
    if (!root) return () => {};
    const controller = new AbortController();
    root.addEventListener('click', event => {
      const target = event.target.closest('[data-action]'); if (!target || !root.contains(target) || target.disabled) return;
      const action = target.dataset.action;
      if (!action?.startsWith('notify-') || action === 'notify-toggle-channel') return;
      event.preventDefault();
      const channel = data.channels.find(item => item.id === Number(target.dataset.id));
      if (action === 'notify-new-channel') openChannelEditor();
      else if (action === 'notify-edit-channel' && channel) openChannelEditor(channel);
      else if (action === 'notify-delete-channel' && channel) deleteChannelDialog(channel);
      else if (action === 'notify-test-channel' && channel) testChannel(channel);
      else if (action === 'notify-refresh') { loadChannels().then(draw); draw(); }
      else if (action === 'notify-channel-page') { data.channelPage = Number(target.dataset.page); draw(); }
      else if (action === 'notify-log-page') { data.logPage = Number(target.dataset.page); draw(); }
      else if (action === 'notify-resume-rule') resumeRule();
      else if (action === 'notify-log-detail') { const log = data.logs.find(item => item.id === Number(target.dataset.id)); if (log) logDialog(log); }
    }, { signal: controller.signal });
    root.addEventListener('change', event => {
      const target = event.target;
      if (target.matches('[data-notify-log-filter]')) { data.logFilter = target.value; data.logPage = 1; draw(); }
      if (target.dataset.action === 'notify-toggle-channel') { const channel = data.channels.find(item => item.id === Number(target.dataset.id)); if (channel) toggleChannel(channel, target.checked); }
    }, { signal: controller.signal });
    const cleanup = () => { controller.abort(); if (mountedCleanup === cleanup) mountedCleanup = null; };
    mountedCleanup = cleanup; return cleanup;
  }
  async function toggleChannel(channel, enabled) {
    const client = getClient(), generation = epoch;
    channelRevision++; data.busy.add(channel.id); draw();
    try {
      const result = await client.saveChannel({ ...channel, enabled });
      if (!active(client, generation)) return;
      channelRevision++;
      data.channels = data.channels.map(item => item.id === result.id ? result : item);
      toast(enabled ? '通知渠道已启用。' : '通知渠道已停用。');
    } catch (error) { if (active(client, generation) && error.code !== 'CANCELLED') toast(errorText(error), true); }
    finally { if (active(client, generation)) { data.busy.delete(channel.id); draw(); } }
  }
  function logDialog(log) {
    signalModal();
    const simulated = getClient()?.mode === 'demo' || log.simulated;
    showModal(simulated ? '模拟测试结果' : '通知请求详情', `<div class="notify-result"><div>${badge(log.ok ? simulated ? '模拟成功' : 'HTTP 请求成功' : '请求失败', log.ok ? 'info' : 'high')}</div><p>${simulated ? '本次为浏览器内模拟，没有向外部服务发送通知。' : log.ok ? '接收接口已返回成功状态。是否实际送达，请在通知接收端确认。' : '通知请求未成功，请根据下方信息检查渠道配置。'}</p><dl class="notify-result-meta"><div><dt>渠道</dt><dd>${esc(log.channel_name || '当前渠道')}</dd></div><div><dt>HTTP 状态</dt><dd>${esc(log.status_code ?? '未收到响应')}</dd></div><div><dt>请求耗时</dt><dd>${log.latency_ms == null ? '—' : `${esc(log.latency_ms)} ms`}</dd></div></dl>${log.error ? `<div class="form-error">${esc(log.error)}</div>` : ''}${log.response_preview ? `<details class="notify-details" open><summary>响应内容</summary><pre class="notify-response">${esc(log.response_preview)}</pre></details>` : ''}<div class="form-actions"><button class="btn" data-action="close-modal">关闭</button></div></div>`, 'wide');
  }
  async function testChannel(channel) {
    // Only the explicit row button reaches this method. Saving and previews never call it.
    const client = getClient(), generation = epoch, currentDevice = getDevice(), startingModal = modalSerial;
    data.busy.add(channel.id); draw();
    try {
      const result = await client.testChannel(channel.id, currentDevice?.device_id ? { device_id: currentDevice.device_id } : {});
      if (!active(client, generation)) return;
      const readSequence = ++logReadSequence;
      try { const logs = await client.getNotifyLogs({ limit: 50 }); if (active(client, generation) && readSequence === logReadSequence) { data.logs = logs; data.logsError = ''; data.logPage = 1; } } catch (error) { if (active(client, generation) && readSequence === logReadSequence) data.logsError = errorText(error); }
      if (active(client, generation)) {
        if (startingModal === modalSerial && document.querySelector('[data-notify-center]') && !document.querySelector('.modal')) logDialog({ ...result, channel_name: channel.name });
        else toast(client.mode === 'demo' ? result.ok ? '模拟测试成功，未对外发送。' : '模拟测试失败，请查看发送记录。' : result.ok ? '测试请求成功，请在接收端确认通知。' : '测试请求失败，请查看发送记录。', !result.ok);
      }
    } catch (error) { if (active(client, generation) && error.code !== 'CANCELLED') toast(errorText(error), true); }
    finally { if (active(client, generation)) { data.busy.delete(channel.id); draw(); } }
  }
  function deleteChannelDialog(channel) {
    const serial = signalModal(), client = getClient(), generation = epoch;
    showModal('删除通知渠道', `<form class="form notify-form" data-notify-delete-channel><p class="modal-description">删除「${esc(channel.name)}」后，会解除它与所有报警规则的绑定。</p><div class="form-error" data-notify-error role="alert"></div><div class="form-actions"><button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn danger">删除渠道</button></div></form>`, '', () => {
      const form = document.querySelector('[data-notify-delete-channel]');
      form.addEventListener('submit', event => { event.preventDefault(); submitForm(form, async () => {
        channelRevision++; await client.deleteChannel(channel.id); if (!active(client, generation)) return;
        channelRevision++;
        data.channels = data.channels.filter(item => item.id !== channel.id);
        if (data.draft) { data.draft.rule.channel_ids = (data.draft.rule.channel_ids || []).filter(id => Number(id) !== channel.id); data.draft.original.channel_ids = (data.draft.original.channel_ids || []).filter(id => Number(id) !== channel.id); }
        if (aliveModal(form, serial, client, generation)) { closeModal(); toast('通知渠道已删除，相关规则绑定已解除。'); }
        draw(); await onRulesChanged();
      }); });
    });
  }
  async function submitForm(form, operation) {
    if (form.dataset.submitting === 'true') return;
    form.dataset.submitting = 'true';
    const buttons = [...form.querySelectorAll('button')].map(button => [button, button.disabled]);
    for (const [button] of buttons) button.disabled = true;
    const errorEl = form.querySelector('[data-notify-error]'); if (errorEl) errorEl.textContent = '';
    try { await operation(); }
    catch (error) { if (form.isConnected && error.code !== 'CANCELLED') { if (error.tab) setRuleTab(form, error.tab); if (errorEl) { errorEl.textContent = errorText(error); errorEl.scrollIntoView({ block: 'nearest' }); } else toast(errorText(error), true); } }
    finally { if (form.isConnected) { form.dataset.submitting = 'false'; for (const [button, wasDisabled] of buttons) if (button.isConnected) button.disabled = wasDisabled; } }
  }

  function channelChoices(rule, editable) {
    const current = new Set((rule.channel_ids || []).map(Number));
    const invisible = [...current].filter(id => !data.channels.some(channel => channel.id === id));
    return `${data.channels.length ? `<div class="notify-channel-choices">${data.channels.map(channel => `<label><input type="checkbox" data-rule-channel value="${channel.id}"${checked(current.has(channel.id))}${disabled(!editable)}><span>${esc(channel.name)}<small>${esc(providerLabels[channel.preset_key] || '自定义渠道')}${channel.enabled ? '' : ' · 已停用，不发送'}</small></span></label>`).join('')}</div>` : '<p class="notify-help">尚未配置通知渠道。规则仍可记录事件，添加渠道后才能外部推送。</p>'}
      ${invisible.length ? `<p class="notify-binding-note">保留 ${invisible.length} 个当前账号不可见的既有绑定（${invisible.map(id => `#${esc(id)}`).join('、')}）。后端可能要求由渠道拥有者编辑此规则。</p>` : ''}
      ${editable ? '<div class="notify-inline-links"><button type="button" class="text-btn" data-action="notify-create-from-rule">新建渠道并返回</button><button type="button" class="text-btn" data-action="notify-manage-from-rule">管理全部渠道</button></div>' : ''}`;
  }
  function setRuleTab(form, tab) {
    for (const button of form.querySelectorAll('[data-notify-rule-tab]')) { const activeTab = button.dataset.notifyRuleTab === tab; button.classList.toggle('active', activeTab); button.setAttribute('aria-selected', String(activeTab)); }
    for (const panel of form.querySelectorAll('[data-notify-rule-panel]')) panel.hidden = panel.dataset.notifyRulePanel !== tab;
    form.dataset.activeTab = tab;
  }
  function readRuleForm(form, rule) {
    const read = name => form.elements.namedItem(name)?.value;
    return {
      ...copy(rule), name: read('name'), preset_key: read('preset_key') || null, severity: read('severity'), logic: read('logic'),
      duration_s: read('duration_s'), cooldown_s: read('cooldown_s'), enabled: form.elements.enabled.checked,
      ignore_motion_artifact: form.elements.ignore_motion_artifact.checked, notify_on_recover: form.elements.notify_on_recover.checked,
      title_template: read('title_template'), message_template: read('message_template'),
      conditions: [...form.querySelectorAll('[data-condition-row]')].map(row => {
        const valueEl = row.querySelector('[data-condition-value]');
        return { metric: row.querySelector('[data-condition-metric]').value, op: row.querySelector('[data-condition-op]').value,
          value: valueEl?.type === 'checkbox' ? [...row.querySelectorAll('[data-condition-value]:checked')].map(input => input.value) : valueEl?.value ?? '' };
      }),
      channel_ids: [...new Set([...form.querySelectorAll('[data-rule-channel]:checked')].map(input => Number(input.value)).concat((rule.channel_ids || []).filter(id => !data.channels.some(channel => channel.id === Number(id)))))],
    };
  }
  function rememberDraft(rule, original, device, tab) {
    data.draft = { rule: copy(rule), original: copy(original), deviceId: device.device_id, deviceName: device.bed_name || device.device_id, tab };
  }
  function resumeRule() {
    if (!data.draft) return;
    if (getDevice()?.device_id !== data.draft.deviceId) { toast(`请先切换到「${data.draft.deviceName}」，再继续编辑已保留的规则草稿。`, true); return; }
    openRuleEditor(data.draft.rule, { original: data.draft.original, tab: data.draft.tab });
  }
  function openRuleEditor(input = {}, { original = input, tab = 'conditions' } = {}) {
    const device = getDevice(); if (!device) { toast('请先选择要配置规则的设备。', true); return; }
    const client = getClient(), generation = epoch, serial = signalModal(), editable = Boolean(canManage(device));
    const rule = { ...copy(defaultRule), ...copy(input) };
    let channelsReady = data.loaded;
    const draftTitle = editable ? rule.id != null ? '编辑报警规则' : '添加报警规则' : '查看报警规则';
    showModal(draftTitle, `<form class="form notify-form notify-rule-form" data-notify-rule-form novalidate>
      <div class="notify-rule-name"><div class="field"><label for="notify-rule-name">规则名称</label><input id="notify-rule-name" name="name" maxlength="128" value="${esc(rule.name)}"${disabled(!editable)}></div><label class="switch"><input name="enabled" type="checkbox"${checked(rule.enabled)}${disabled(!editable)}><span class="switch-track"></span>启用规则</label></div>
      ${!editable ? '<p class="notify-mode-note">当前设备为查看权限，规则内容只读。</p>' : ''}
      <div class="tabs notify-rule-tabs" role="tablist" aria-label="规则编辑步骤"><button type="button" class="tab" role="tab" id="notify-conditions-tab" aria-controls="notify-conditions-panel" data-notify-rule-tab="conditions">触发条件</button><button type="button" class="tab" role="tab" id="notify-content-tab" aria-controls="notify-content-panel" data-notify-rule-tab="content">通知内容</button></div>
      <section data-notify-rule-panel="conditions" id="notify-conditions-panel" role="tabpanel" aria-labelledby="notify-conditions-tab" class="notify-rule-panel"><div class="form-grid"><div class="field"><label for="notify-severity">事件等级</label><select id="notify-severity" name="severity"${disabled(!editable)}>${optionsHtml(severityLabels, rule.severity)}</select></div><div class="field"><label for="notify-logic">满足方式</label><select id="notify-logic" name="logic"${disabled(!editable)}>${optionsHtml({ AND: '满足全部条件', OR: '满足任一条件' }, rule.logic)}</select></div></div>
      <div class="notify-condition-list" data-notify-conditions>${rule.conditions.map((condition, index) => conditionHtml(condition, index, editable)).join('')}</div>${editable ? `<div><button type="button" class="text-btn" data-action="notify-add-condition">${icon('plus', 14)}添加条件</button></div>` : ''}
      <div class="form-grid"><div class="field"><label for="notify-duration">连续满足 <span class="muted">（秒）</span></label><input id="notify-duration" name="duration_s" type="number" min="0" max="86400" step="1" value="${esc(rule.duration_s)}"${disabled(!editable)}><small>0 表示条件满足即触发。</small></div><div class="field"><label for="notify-cooldown">再次提醒间隔 <span class="muted">（秒）</span></label><input id="notify-cooldown" name="cooldown_s" type="number" min="0" max="604800" step="1" value="${esc(rule.cooldown_s)}"${disabled(!editable)}><small>限制同一规则重复提醒的频率。</small></div></div>
      <label class="notify-checkbox-line"><input name="ignore_motion_artifact" type="checkbox"${checked(rule.ignore_motion_artifact)}${disabled(!editable)}><span>体动干扰期间暂停判断</span></label><details class="notify-details"><summary>规则来源</summary><div class="field"><label for="notify-rule-preset">预设来源</label><select id="notify-rule-preset" name="preset_key"${disabled(!editable)}>${optionsHtml({ '': '自定义规则', ...presetLabels }, rule.preset_key || '')}</select><small>这里只记录规则来源，不会覆盖已编辑的条件。</small></div></details></section>
      <section data-notify-rule-panel="content" id="notify-content-panel" role="tabpanel" aria-labelledby="notify-content-tab" class="notify-rule-panel" hidden><div class="field"><label for="notify-rule-title">通知标题</label><input id="notify-rule-title" name="title_template" data-template-field maxlength="255" placeholder="留空使用后端默认标题" value="${esc(rule.title_template)}"${disabled(!editable)}></div><div class="field"><label for="notify-rule-message">通知正文</label><textarea id="notify-rule-message" name="message_template" data-template-field rows="4" maxlength="4000" placeholder="留空使用后端默认正文"${disabled(!editable)}>${esc(rule.message_template)}</textarea></div>
      <details class="notify-details"><summary>插入设备变量</summary><p class="notify-help">先点击标题或正文中的插入位置，再选择变量。</p><div class="notify-tokens">${tokenButtons(knownRuleTokens, !editable)}</div></details>
      <div class="notify-preview"><div class="notify-preview-head"><strong>本地内容预览</strong><select name="preview_state" aria-label="预览触发或恢复"><option value="触发">触发时</option><option value="恢复">恢复时</option></select></div><h4 data-notify-preview-title></h4><p data-notify-preview-message></p><small data-notify-preview-hint>按当前设备快照替换变量，不发送通知。</small></div>
      <div class="field"><label>接收渠道</label><div data-notify-rule-channels>${channelsReady ? channelChoices(rule, editable) : '<p class="notify-help" role="status">正在读取你的通知渠道…</p>'}</div></div><label class="notify-checkbox-line"><input name="notify_on_recover" type="checkbox"${checked(rule.notify_on_recover)}${disabled(!editable)}><span>恢复正常时也发送通知</span></label></section>
      <div class="form-error" data-notify-error role="alert"></div><div class="notify-delete-confirm" data-notify-delete-confirm hidden><p>删除后，这条规则将不再触发新的事件。</p><div class="notify-actions"><button type="button" class="btn small" data-action="notify-cancel-rule-delete">保留规则</button><button type="button" class="btn small danger" data-action="notify-confirm-rule-delete">确认删除</button></div></div>
      <div class="form-actions notify-form-actions">${editable && rule.id != null ? '<button type="button" class="btn quiet danger notify-delete-rule" data-action="notify-delete-rule">删除规则</button>' : ''}<button type="button" class="btn" data-action="close-modal">${editable ? '取消' : '关闭'}</button>${editable ? '<button type="submit" class="btn primary">保存规则</button>' : ''}</div>
    </form>`, 'wide', () => {
      const form = document.querySelector('[data-notify-rule-form]');
      const controller = new AbortController(); modalCleanup = () => controller.abort();
      const on = (type, callback) => form.addEventListener(type, callback, { signal: controller.signal });
      let insertionTarget = form.elements.message_template;
      const preview = () => {
        const draft = readRuleForm(form, rule), snapshot = getDevice()?.device_id === device.device_id ? getDevice() : device;
        const result = renderRulePreview(draft, snapshot, { state: form.elements.preview_state.value });
        form.querySelector('[data-notify-preview-title]').textContent = result.title;
        form.querySelector('[data-notify-preview-message]').textContent = result.message;
        form.querySelector('[data-notify-preview-hint]').textContent = result.unresolved.length ? `未识别变量：${result.unresolved.join('、')}。此处仅预览，不发送。` : '按当前设备快照替换变量；实际通知使用触发时的数据，此处不发送。';
      };
      setRuleTab(form, tab); preview();
      on('focusin', event => { if (event.target.matches('[data-template-field]')) insertionTarget = event.target; });
      on('input', preview);
      on('change', event => {
        const target = event.target, row = target.closest('[data-condition-row]');
        if (row && (target.matches('[data-condition-metric]') || target.matches('[data-condition-op]'))) {
          const metricKey = row.querySelector('[data-condition-metric]').value, metric = metricByKey(metricKey);
          let op = row.querySelector('[data-condition-op]').value;
          if (metric.options && !['==', '!=', 'in'].includes(op)) op = '==';
          const old = readRuleForm(form, rule).conditions[[...form.querySelectorAll('[data-condition-row]')].indexOf(row)];
          let value = target.matches('[data-condition-metric]') ? metric.options ? Object.keys(metric.options)[0] : '' : old.value;
          if (op === 'in' && !Array.isArray(value)) value = value === '' ? [] : [value];
          if (op !== 'in' && Array.isArray(value)) value = value[0] ?? '';
          row.outerHTML = conditionHtml({ metric: metricKey, op, value }, [...form.querySelectorAll('[data-condition-row]')].indexOf(row), editable);
        } else if (row && target.type === 'checkbox') {
          const choices = [...row.querySelectorAll('[data-condition-value]:checked')].map(input => input.closest('label').textContent.trim());
          row.querySelector('summary').textContent = choices.length ? choices.slice(0, 2).join('、') + (choices.length > 2 ? ` 等 ${choices.length} 项` : '') : '选择条件值';
        }
        preview();
      });
      on('click', event => {
        const target = event.target.closest('button'); if (!target || target.disabled) return;
        if (target.dataset.notifyRuleTab) { setRuleTab(form, target.dataset.notifyRuleTab); preview(); return; }
        const action = target.dataset.action;
        if (action === 'notify-insert-token') { insertToken(insertionTarget, target.dataset.token); preview(); }
        else if (action === 'notify-add-condition') { const count = form.querySelectorAll('[data-condition-row]').length; form.querySelector('[data-notify-conditions]').insertAdjacentHTML('beforeend', conditionHtml({ metric: 'hr', op: '>', value: 120 }, count, editable)); }
        else if (action === 'notify-remove-condition') { target.closest('[data-condition-row]').remove(); preview(); }
        else if (action === 'notify-delete-rule') { form.querySelector('[data-notify-delete-confirm]').hidden = false; form.querySelector('[data-notify-delete-confirm]').scrollIntoView({ block: 'nearest' }); }
        else if (action === 'notify-cancel-rule-delete') form.querySelector('[data-notify-delete-confirm]').hidden = true;
        else if (action === 'notify-confirm-rule-delete') submitForm(form, async () => {
          if (!canManage(device) || getDevice()?.device_id !== device.device_id) throw new Error('设备或操作权限已变化，请重新打开规则。');
          await client.deleteRule(device.device_id, rule.id); if (!active(client, generation)) return;
          if (aliveModal(form, serial, client, generation)) { data.draft = null; closeModal(); toast('报警规则已删除。'); draw(); }
          await onRulesChanged();
        });
        else if (action === 'notify-manage-from-rule' || action === 'notify-create-from-rule') {
          rememberDraft(readRuleForm(form, rule), original, device, 'content');
          if (action === 'notify-create-from-rule') openChannelEditor(null, { returnToRule: true });
          else { closeModal(); onGoChannels(); }
        }
        else if (action === 'notify-retry-rule-channels') loadRuleChannels();
      });
      on('submit', event => { event.preventDefault(); if (!editable) return; submitForm(form, async () => {
        if (!canManage(device) || getDevice()?.device_id !== device.device_id || getClient() !== client) throw new Error('设备或操作权限已变化，请重新打开规则。');
        const body = serializeRuleDraft(readRuleForm(form, rule), { original, availableChannelIds: channelsReady ? data.channels.map(channel => channel.id) : [] });
        await client.saveRule(device.device_id, body);
        if (!active(client, generation)) return;
        if (aliveModal(form, serial, client, generation)) { data.draft = null; closeModal(); toast('报警规则已保存。'); draw(); }
        await onRulesChanged();
      }); });
      async function loadRuleChannels() {
        const slot = form.querySelector('[data-notify-rule-channels]');
        try {
          const channels = await client.getChannels(); if (!aliveModal(form, serial, client, generation)) return;
          const currentDraft = readRuleForm(form, rule);
          data.channels = channels; data.loaded = true; channelsReady = true; slot.innerHTML = channelChoices(currentDraft, editable); preview();
        } catch (error) {
          if (aliveModal(form, serial, client, generation) && error.code !== 'CANCELLED') {
            const draft = readRuleForm(form, rule);
            slot.innerHTML = `${channelsReady ? channelChoices(draft, editable) : ''}<p class="notify-binding-note">${esc(errorText(error))} 已有渠道绑定会原样保留。</p><button type="button" class="text-btn" data-action="notify-retry-rule-channels">重新加载渠道</button>`;
          }
        }
      }
      // Refresh ownership/bindings when opening, without replacing any in-progress inputs.
      loadRuleChannels();
    });
  }
  function insertToken(input, token) {
    if (!input || input.disabled) return;
    input.focus();
    const start = input.selectionStart ?? input.value.length, end = input.selectionEnd ?? start;
    if (input.maxLength >= 0 && input.value.length - (end - start) + token.length > input.maxLength) return;
    input.setRangeText(token, start, end, 'end'); input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function openChannelEditor(input = null, { returnToRule = false } = {}) {
    const client = getClient(), generation = epoch, serial = signalModal();
    const channel = { ...copy(defaultChannel), ...copy(input || {}) };
    const templateChoices = { '': '自定义配置', ...providerLabels };
    showModal(channel.id != null ? '编辑通知渠道' : '添加通知渠道', `<form class="form notify-form" data-notify-channel-form novalidate>
      <div class="field"><label for="notify-channel-preset">接收服务</label><div class="notify-preset-picker"><select id="notify-channel-preset" name="preset_key">${optionsHtml(templateChoices, channel.preset_key || '')}</select><button type="button" class="btn" data-action="notify-apply-preset">应用模板</button></div><small data-notify-preset-help>应用模板会替换 URL 与请求设置，请再填写服务密钥。</small></div>
      <div class="field"><label for="notify-channel-name">渠道名称</label><input id="notify-channel-name" name="name" maxlength="128" value="${esc(channel.name)}" placeholder="例如：我的手机通知"></div><div class="field"><label for="notify-channel-url">通知 URL</label><textarea id="notify-channel-url" name="url" rows="2" maxlength="1024" spellcheck="false" data-channel-template-field placeholder="https://…">${esc(channel.url)}</textarea><small>请替换模板中的 YOUR_KEY / YOUR_TOKEN 等配置项。</small></div>
      <label class="switch"><input type="checkbox" name="enabled"${checked(channel.enabled)}><span class="switch-track"></span>启用这个渠道</label>
      <details class="notify-details notify-channel-advanced"${channel.preset_key === 'telegram' ? ' open' : ''}><summary>请求正文与高级设置</summary><div class="notify-advanced-body"><div class="form-grid"><div class="field"><label for="notify-method">请求方法</label><select name="request_method" id="notify-method">${optionsHtml({ GET: 'GET', POST: 'POST', PUT: 'PUT' }, channel.request_method)}</select></div><div class="field"><label for="notify-request-type">请求格式</label><select name="request_type" id="notify-request-type">${optionsHtml({ json: 'JSON', form: '表单', text: '纯文本' }, channel.request_type)}</select></div></div><div class="field"><label for="notify-request-headers">请求头 <span class="muted">（JSON 对象）</span></label><textarea id="notify-request-headers" name="request_headers" rows="3" spellcheck="false" class="notify-code" data-channel-template-field>${esc(JSON.stringify(channel.request_headers, null, 2))}</textarea></div><div class="field"><label for="notify-request-body">请求正文模板</label><textarea id="notify-request-body" name="request_body" rows="5" maxlength="20000" spellcheck="false" class="notify-code" data-channel-template-field>${esc(channel.request_body)}</textarea><small>GET 请求不发送正文；Telegram 的聊天 ID 在这里配置。</small></div><details class="notify-details"><summary>插入通知变量</summary><p class="notify-help">先点击 URL、请求头或正文中的位置，再选择变量。</p><div class="notify-tokens" data-notify-channel-tokens>${tokenButtons([{ tag: '#TITLE#', label: '规则标题' }, { tag: '#MESSAGE#', label: '规则正文' }])}</div></details><label class="notify-checkbox-line"><input type="checkbox" name="verify_tls"${checked(channel.verify_tls)}><span>校验 HTTPS 证书</span></label></div></details>
      <p class="notify-help">保存不会发送通知。需要验证时，在渠道列表点击「${client.mode === 'demo' ? '模拟测试' : '发送测试'}」。</p><div class="form-error" data-notify-error role="alert"></div><div class="form-actions"><button type="button" class="btn" data-action="${returnToRule ? 'notify-return-rule' : 'close-modal'}">${returnToRule ? '返回规则草稿' : '取消'}</button><button type="submit" class="btn primary">${returnToRule ? '保存并返回规则' : '保存渠道'}</button></div></form>`, 'wide', () => {
      const form = document.querySelector('[data-notify-channel-form]');
      const controller = new AbortController(); modalCleanup = () => controller.abort();
      let insertionTarget = form.elements.request_body;
      const on = (type, callback) => form.addEventListener(type, callback, { signal: controller.signal });
      on('focusin', event => { if (event.target.matches('[data-channel-template-field]')) insertionTarget = event.target; });
      on('click', async event => {
        const target = event.target.closest('[data-action]'); if (!target || target.disabled) return;
        if (target.dataset.action === 'notify-insert-token') insertToken(insertionTarget, target.dataset.token);
        if (target.dataset.action === 'notify-return-rule') { closeModal(); resumeRule(); }
        if (target.dataset.action === 'notify-apply-preset') {
          const requestedKey = form.elements.preset_key.value;
          target.disabled = true;
          try {
            await metadata(); if (!aliveModal(form, serial, client, generation) || form.elements.preset_key.value !== requestedKey) return;
            const preset = data.presets.find(item => item.preset_key === requestedKey);
            if (!preset) { form.querySelector('[data-notify-preset-help]').textContent = '自定义配置可直接填写 URL 和请求正文。'; return; }
            if (!form.elements.name.value.trim() || data.presets.some(item => item.name === form.elements.name.value)) form.elements.name.value = preset.name;
            for (const key of ['url', 'request_method', 'request_type', 'request_body']) form.elements[key].value = preset[key] ?? '';
            form.elements.request_headers.value = JSON.stringify(preset.request_headers || {}, null, 2); form.elements.verify_tls.checked = preset.verify_tls !== false;
            form.querySelector('[data-notify-preset-help]').textContent = `${preset.description || '模板已应用。'} 请替换 URL 或正文中的 YOUR_* 配置项。`;
            if (preset.preset_key === 'telegram') form.querySelector('.notify-channel-advanced').open = true;
            form.querySelector('[data-notify-error]').textContent = '';
          } catch (error) { if (aliveModal(form, serial, client, generation)) form.querySelector('[data-notify-error]').textContent = errorText(error); }
          finally { if (target.isConnected) target.disabled = false; }
        }
      });
      on('submit', event => { event.preventDefault(); submitForm(form, async () => {
        const body = serializeChannelDraft({ ...Object.fromEntries(new FormData(form)), enabled: form.elements.enabled.checked, verify_tls: form.elements.verify_tls.checked }, channel);
        channelRevision++; const result = await client.saveChannel(body); if (!active(client, generation)) return;
        channelRevision++;
        data.channels = data.channels.some(item => item.id === result.id) ? data.channels.map(item => item.id === result.id ? result : item) : [...data.channels, result];
        data.loaded = true;
        if (!aliveModal(form, serial, client, generation)) { draw(); return; }
        if (returnToRule && data.draft) {
          data.draft.rule.channel_ids = [...new Set([...(data.draft.rule.channel_ids || []), result.id])];
          closeModal(); toast('渠道已保存，已加入规则草稿。'); resumeRule();
        } else { closeModal(); toast('通知渠道已保存。'); draw(); }
      }); });
      metadata().then(() => { if (aliveModal(form, serial, client, generation)) form.querySelector('[data-notify-channel-tokens]').innerHTML = tokenButtons(data.tokens.length ? data.tokens : [{ tag: '#TITLE#', label: '规则标题' }, { tag: '#MESSAGE#', label: '规则正文' }]); }).catch(() => { /* Applying a preset reports any loading error in context. */ });
    });
  }
  function reset() {
    epoch++; channelRevision++; logReadSequence++; signalModal(); mountedCleanup?.(); pendingLoad = pendingMetadata = null;
    data = { channels: [], logs: [], presets: [], tokens: [], loaded: false, loading: false, error: '', logsError: '', channelPage: 1, logPage: 1, logFilter: '', busy: new Set(), draft: null };
  }
  return { renderChannels, loadChannels, mountChannels, openRuleEditor, openChannelEditor, reset, destroy: reset };
}
