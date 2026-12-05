/* ==========================================================================
   报警规则引擎 & 通用 HTTP 通知通道元数据与内置预设（API_CONTRACT v2 §4 & §5）
   ========================================================================== */

export const NUM_OPS = [
  { v: '>', l: '大于 (>)' },
  { v: '>=', l: '大于等于 (>=)' },
  { v: '<', l: '小于 (<)' },
  { v: '<=', l: '小于等于 (<=)' },
  { v: '==', l: '等于 (==)' },
  { v: '!=', l: '不等于 (!=)' },
]

export const ENUM_OPS = [
  { v: '==', l: '等于 (==)' },
  { v: '!=', l: '不等于 (!=)' },
  { v: 'in', l: '属于任一 (in)' },
]

export const RULE_METRICS = [
  // 数值型
  { key: 'hr', label: '心率', unit: 'bpm', kind: 'num', group: '体征与信号', defOp: '>', defVal: 120 },
  { key: 'rr_ms', label: 'R-R 间期', unit: 'ms', kind: 'num', group: '体征与信号', defOp: '<', defVal: 500 },
  { key: 'sqi', label: '信号质量 SQI', unit: '分', kind: 'num', group: '体征与信号', defOp: '<', defVal: 50 },
  { key: 'motion_score', label: '体动强度', unit: '', kind: 'num', group: '体位与运动', defOp: '<', defVal: 20 },
  { key: 'tilt_deg', label: '躯干倾角', unit: '°', kind: 'num', group: '体位与运动', defOp: '>', defVal: 70 },
  { key: 'temp_c', label: '环境温度', unit: '°C', kind: 'num', group: '环境微气候', defOp: '>', defVal: 32 },
  { key: 'humi_pct', label: '相对湿度', unit: '%', kind: 'num', group: '环境微气候', defOp: '>', defVal: 80 },
  { key: 'press_hpa', label: '大气压', unit: 'hPa', kind: 'num', group: '环境微气候', defOp: '<', defVal: 995 },
  { key: 'lux', label: '环境照度', unit: 'lx', kind: 'num', group: '环境微气候', defOp: '<', defVal: 20 },
  { key: 'offline_s', label: '离线时长', unit: '秒', kind: 'num', group: '链路与系统', defOp: '>=', defVal: 60 },
  // 枚举 / 事件型
  {
    key: 'event_kind',
    label: '端侧事件类型',
    kind: 'enum',
    group: '事件与状态',
    defOp: 'in',
    defVal: ['sos', 'fall'],
    options: [
      { v: 'sos', l: 'SOS 紧急呼叫' },
      { v: 'fall', l: '跌倒告警' },
      { v: 'tachy', l: '心动过速' },
      { v: 'brady', l: '心动过缓' },
      { v: 'arrhythmia', l: '心律不齐' },
      { v: 'lead_off', l: '导联脱落' },
      { v: 'symptom', l: '症状打标' },
      { v: 'env_temp', l: '温度异常' },
      { v: 'env_humi', l: '湿度异常' },
      { v: 'env_pressure', l: '气压骤变' },
      { v: 'net_switch', l: '双网切换' },
    ],
  },
  {
    key: 'rhythm_code',
    label: '端侧心律判定',
    kind: 'enum',
    group: '事件与状态',
    defOp: '==',
    defVal: 4,
    options: [
      { v: 1, l: '1 · 窦性正常' },
      { v: 2, l: '2 · 心动过速' },
      { v: 3, l: '3 · 心动过缓' },
      { v: 4, l: '4 · 心律不齐' },
      { v: 5, l: '5 · 导联脱落' },
    ],
  },
  {
    key: 'posture',
    label: '当前体位姿态',
    kind: 'enum',
    group: '事件与状态',
    defOp: '==',
    defVal: 'fallen',
    options: [
      { v: 'supine', l: '平躺 (supine)' },
      { v: 'sitting', l: '静坐 (sitting)' },
      { v: 'standing', l: '站立 (standing)' },
      { v: 'walking', l: '行走 (walking)' },
      { v: 'fallen', l: '疑似跌倒 (fallen)' },
    ],
  },
  {
    key: 'light_state',
    label: '昼夜光照状态',
    kind: 'enum',
    group: '事件与状态',
    defOp: '==',
    defVal: 'night',
    options: [
      { v: 'day', l: '白天 (day)' },
      { v: 'dim', l: '昏暗 (dim)' },
      { v: 'night', l: '夜间 (night)' },
    ],
  },
  {
    key: 'env_level',
    label: '环境舒适度等级',
    kind: 'enum',
    group: '事件与状态',
    defOp: '==',
    defVal: 'danger',
    options: [
      { v: 'comfort', l: '舒适 (comfort)' },
      { v: 'warn', l: '预警 (warn)' },
      { v: 'danger', l: '异常 (danger)' },
    ],
  },
  {
    key: 'net',
    label: '当前通信链路',
    kind: 'enum',
    group: '事件与状态',
    defOp: '==',
    defVal: '4g',
    options: [
      { v: 'wifi', l: 'WiFi' },
      { v: '4g', l: '4G 蜂窝' },
    ],
  },
]

export const METRIC_MAP = Object.fromEntries(RULE_METRICS.map((m) => [m.key, m]))

export function formatCondition(c) {
  const m = METRIC_MAP[c?.metric]
  const name = m ? m.label : c?.metric ?? '?'
  const op = c?.op ?? '=='
  let val = c?.value
  if (m?.options) {
    const optLabel = (v) => m.options.find((o) => String(o.v) === String(v))?.l ?? String(v)
    if (Array.isArray(val)) val = val.map(optLabel).join(' / ')
    else val = optLabel(val)
  } else if (m?.unit && val != null && val !== '') {
    val = `${val} ${m.unit}`
  }
  const opTxt = op === 'in' ? '属于' : op
  return `${name} ${opTxt} ${val ?? '--'}`
}

export const PLACEHOLDERS = [
  { tag: '#TITLE#', label: '告警标题', group: 'notify' },
  { tag: '#MESSAGE#', label: '告警正文', group: 'notify' },
  { tag: '#BED_NAME#', label: '床位名称', group: 'both' },
  { tag: '#DEVICE_ID#', label: '设备 ID', group: 'both' },
  { tag: '#PATIENT_NOTE#', label: '患者备注', group: 'both' },
  { tag: '#RULE_NAME#', label: '规则名称', group: 'both' },
  { tag: '#SEVERITY#', label: '严重级别', group: 'both' },
  { tag: '#KIND#', label: '事件类型', group: 'both' },
  { tag: '#STATE#', label: '触发/恢复', group: 'both' },
  { tag: '#TIME#', label: '本地时间', group: 'both' },
  { tag: '#TIMESTAMP#', label: '毫秒时间戳', group: 'both' },
  { tag: '#HR#', label: '当前心率', group: 'both' },
  { tag: '#RR#', label: 'R-R 间期', group: 'both' },
  { tag: '#SQI#', label: '信号质量', group: 'both' },
  { tag: '#POSTURE#', label: '当前体位', group: 'both' },
  { tag: '#MOTION#', label: '体动强度', group: 'both' },
  { tag: '#TEMP#', label: '环境温度', group: 'both' },
  { tag: '#HUMI#', label: '环境湿度', group: 'both' },
  { tag: '#PRESSURE#', label: '大气压', group: 'both' },
  { tag: '#NET#', label: '当前链路', group: 'both' },
]

export const RULE_PLACEHOLDERS = PLACEHOLDERS.filter((p) => p.group === 'both')

/** 内置 6 套临床报警规则预设（同步用于演示模式及后端未返回时的兜底） */
export const DEFAULT_ALARM_PRESETS = [
  {
    preset_key: 'hr_bounds',
    name: '经典心率上下限守护',
    description: '心率高于 120 bpm 或低于 50 bpm 持续 8 秒立即触发高危告警，自动过滤体动伪影',
    severity: 'high',
    logic: 'OR',
    conditions: [
      { metric: 'hr', op: '>', value: 120 },
      { metric: 'hr', op: '<', value: 50 },
    ],
    duration_s: 8,
    cooldown_s: 60,
    ignore_motion_artifact: true,
    notify_on_recover: true,
    title_template: '【#BED_NAME#】心率越限告警（#STATE#）',
    message_template: '#TIME# 检测到心率 #HR# bpm（R-R #RR# ms，SQI #SQI#），当前姿态 #POSTURE#，请及时关注。',
  },
  {
    preset_key: 'sos_fall',
    name: 'SOS / 跌倒急救告警',
    description: '患者长按物理 SOS 呼叫或端侧检测到跌倒冲击时秒级推送危急告警',
    severity: 'critical',
    logic: 'OR',
    conditions: [{ metric: 'event_kind', op: 'in', value: ['sos', 'fall'] }],
    duration_s: 0,
    cooldown_s: 30,
    ignore_motion_artifact: false,
    notify_on_recover: false,
    title_template: '【紧急 · #BED_NAME#】#RULE_NAME#',
    message_template: '#TIME# 触发 #KIND#！当前心率 #HR# bpm，体位 #POSTURE#，备注：#PATIENT_NOTE#，请立即联系或赶赴现场！',
  },
  {
    preset_key: 'resting_tachy',
    name: '静息心动过速守护',
    description: '静息低体动（体动 < 20）状态下心率仍持续超过 115 bpm，精准识别非运动性过速',
    severity: 'high',
    logic: 'AND',
    conditions: [
      { metric: 'hr', op: '>', value: 115 },
      { metric: 'motion_score', op: '<', value: 20 },
    ],
    duration_s: 10,
    cooldown_s: 60,
    ignore_motion_artifact: true,
    notify_on_recover: true,
    title_template: '【#BED_NAME#】#RULE_NAME#（#STATE#）',
    message_template: '#TIME# 检测到静息心率 #HR# bpm（体动 #MOTION#），当前姿态 #POSTURE#，室温 #TEMP#°C。',
  },
  {
    preset_key: 'heat_stress',
    name: '高温热应激守护',
    description: '病房温度超过 32°C 且相对湿度偏高，预防高龄/心血管患者热应激风险',
    severity: 'warn',
    logic: 'AND',
    conditions: [
      { metric: 'temp_c', op: '>', value: 32 },
      { metric: 'humi_pct', op: '>', value: 70 },
    ],
    duration_s: 30,
    cooldown_s: 300,
    ignore_motion_artifact: false,
    notify_on_recover: true,
    title_template: '【#BED_NAME#】高温闷热预警',
    message_template: '#TIME# 监测到环境温度 #TEMP#°C、湿度 #HUMI#%，当前心率 #HR# bpm，建议开启通风或降温。',
  },
  {
    preset_key: 'night_guard',
    name: '夜间异常起夜/心率守护',
    description: '夜间低照度（night）期间出现站立/行走或心率异常升高，防跌倒重点照护',
    severity: 'warn',
    logic: 'AND',
    conditions: [
      { metric: 'light_state', op: '==', value: 'night' },
      { metric: 'posture', op: 'in', value: ['standing', 'walking', 'fallen'] },
    ],
    duration_s: 5,
    cooldown_s: 120,
    ignore_motion_artifact: false,
    notify_on_recover: false,
    title_template: '【#BED_NAME#】夜间离床/姿态守护',
    message_template: '#TIME# 夜间检测到患者姿态为 #POSTURE#（体动 #MOTION#），心率 #HR# bpm，请注意防跌倒安全。',
  },
  {
    preset_key: 'link_offline',
    name: '链路切换 / 设备离线守卫',
    description: '设备连续离线超过 60 秒或切换至 4G 备用链路时及时提醒检查网络与供电',
    severity: 'warn',
    logic: 'OR',
    conditions: [
      { metric: 'offline_s', op: '>=', value: 60 },
      { metric: 'net', op: '==', value: '4g' },
    ],
    duration_s: 15,
    cooldown_s: 300,
    ignore_motion_artifact: false,
    notify_on_recover: true,
    title_template: '【#BED_NAME#】通信链路/离线提醒（#STATE#）',
    message_template: '#TIME# 设备 #DEVICE_ID# 当前网络链路 #NET#，请确认设备供电与 WiFi 覆盖情况。',
  },
]

/** 哪吒探针风格常用 HTTP 通知渠道预设（API_CONTRACT v2 §5.3） */
export const DEFAULT_NOTIFY_PRESETS = [
  {
    key: 'bark',
    name: 'Bark（iOS 推送）',
    tip: '替换 URL 中的 YOUR_KEY 为 Bark App 设备 Key；适合紧急呼叫强提醒（可附带 ?level=timeSensitive）。',
    url: 'https://api.day.app/YOUR_KEY/#TITLE#/#MESSAGE#?group=ECG监护&level=timeSensitive',
    request_method: 'GET',
    request_type: 'json',
    request_headers: {},
    request_body: '',
    verify_tls: true,
  },
  {
    key: 'wecom',
    name: '企业微信机器人',
    tip: '在企业微信群添加自定义机器人，将 webhook key 填入 URL。',
    url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=YOUR_KEY',
    request_method: 'POST',
    request_type: 'json',
    request_headers: {},
    request_body: JSON.stringify(
      {
        msgtype: 'markdown',
        markdown: {
          content: '### #TITLE#\n> 床位：#BED_NAME#（#DEVICE_ID#）\n> 状态：#STATE# · 级别：#SEVERITY#\n> 心率：#HR# bpm · 体位：#POSTURE#\n> 详情：#MESSAGE#\n> 时间：#TIME#',
        },
      },
      null,
      2,
    ),
    verify_tls: true,
  },
  {
    key: 'feishu',
    name: '飞书群机器人',
    tip: '在飞书群设置 -> 群机器人 -> 自定义机器人中复制 Webhook 地址。',
    url: 'https://open.feishu.cn/open-apis/bot/v2/hook/YOUR_HOOK_ID',
    request_method: 'POST',
    request_type: 'json',
    request_headers: {},
    request_body: JSON.stringify(
      {
        msg_type: 'text',
        content: {
          text: '#TITLE#\n#MESSAGE#\n床位：#BED_NAME# | 心率：#HR# bpm | 姿态：#POSTURE# | 时间：#TIME#',
        },
      },
      null,
      2,
    ),
    verify_tls: true,
  },
  {
    key: 'dingtalk',
    name: '钉钉群机器人',
    tip: '安全设置建议勾选自定义关键词（如「告警」或「监护」），确保标题或正文包含该词。',
    url: 'https://oapi.dingtalk.com/robot/send?access_token=YOUR_ACCESS_TOKEN',
    request_method: 'POST',
    request_type: 'json',
    request_headers: {},
    request_body: JSON.stringify(
      {
        msgtype: 'markdown',
        markdown: {
          title: '#TITLE#',
          text: '### #TITLE#\n- 床位：#BED_NAME#\n- 心率：#HR# bpm（SQI #SQI#）\n- 姿态：#POSTURE# · 温度：#TEMP#°C\n- 详情：#MESSAGE#\n- 时间：#TIME#',
        },
      },
      null,
      2,
    ),
    verify_tls: true,
  },
  {
    key: 'telegram',
    name: 'Telegram Bot',
    tip: '将 BOT_TOKEN 与 chat_id 替换为你的机器人令牌与会话 ID。',
    url: 'https://api.telegram.org/botYOUR_BOT_TOKEN/sendMessage',
    request_method: 'POST',
    request_type: 'json',
    request_headers: {},
    request_body: JSON.stringify(
      {
        chat_id: 'YOUR_CHAT_ID',
        text: '#TITLE#\n#MESSAGE#\n床位：#BED_NAME# | 心率：#HR# bpm | 时间：#TIME#',
      },
      null,
      2,
    ),
    verify_tls: true,
  },
  {
    key: 'pushplus',
    name: 'PushPlus（微信推送）',
    tip: '填入 PushPlus 个人 token，支持微信服务号实时触达家人。',
    url: 'https://www.pushplus.plus/send',
    request_method: 'POST',
    request_type: 'json',
    request_headers: {},
    request_body: JSON.stringify(
      {
        token: 'YOUR_TOKEN',
        title: '#TITLE#',
        content: '<b>#BED_NAME#</b>（#DEVICE_ID#）<br/>#MESSAGE#<br/>心率：#HR# bpm · 体位：#POSTURE# · 室温：#TEMP#°C<br/>时间：#TIME#',
        template: 'html',
      },
      null,
      2,
    ),
    verify_tls: true,
  },
  {
    key: 'webhook',
    name: '自定义 Webhook',
    tip: '向任意 HTTP/HTTPS 接口推送 JSON/Form/Text 载荷，自由组合 #TAG# 保留字。',
    url: 'https://example.com/webhook/ecg-alert',
    request_method: 'POST',
    request_type: 'json',
    request_headers: { 'X-Source': 'ECG-IoT' },
    request_body: JSON.stringify(
      {
        title: '#TITLE#',
        message: '#MESSAGE#',
        device_id: '#DEVICE_ID#',
        bed_name: '#BED_NAME#',
        rule_name: '#RULE_NAME#',
        severity: '#SEVERITY#',
        state: '#STATE#',
        hr: '#HR#',
        posture: '#POSTURE#',
        temp_c: '#TEMP#',
        time: '#TIME#',
      },
      null,
      2,
    ),
    verify_tls: true,
  },
]
