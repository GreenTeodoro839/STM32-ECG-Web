/* ==========================================================================
   公共枚举文案与格式化工具
   枚举文案严格取自 API_CONTRACT.md §6（前后端保持一致）
   ========================================================================== */

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)
export const pad2 = (n) => String(Math.trunc(Math.abs(n))).padStart(2, '0')
export const isNum = (v) => typeof v === 'number' && Number.isFinite(v)

/* ---------------- 时间 ---------------- */
export function fmtClock(ms) {
  if (!isNum(ms)) return '--:--:--'
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export function fmtDateTime(ms, withYear = false) {
  if (!isNum(ms)) return '--'
  const d = new Date(ms)
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  const hm = fmtClock(ms)
  return withYear ? `${d.getFullYear()}-${md} ${hm}` : `${md} ${hm}`
}

export function fmtDate(ms) {
  if (!isNum(ms)) return '--'
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** 持续时长：00:14 / 1:02:03 */
export function fmtElapsed(sec) {
  if (!isNum(sec) || sec < 0) return '--:--'
  const s = Math.floor(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s % 60)}` : `${pad2(m)}:${pad2(s % 60)}`
}

/** 秒 → 人读时长：820 ms / 12.4 s / 2 分 05 秒 / 1 小时 03 分 */
export function fmtDur(s) {
  if (!isNum(s)) return '--'
  const abs = Math.abs(s)
  if (abs < 1) return `${Math.round(abs * 1000)} ms`
  if (abs < 60) return `${abs.toFixed(1)} s`
  if (abs < 3600) return `${Math.floor(abs / 60)} 分 ${pad2(Math.floor(abs % 60))} 秒`
  return `${Math.floor(abs / 3600)} 小时 ${pad2(Math.floor((abs % 3600) / 60))} 分`
}

export function relTime(ms, now = Date.now()) {
  if (!isNum(ms)) return '--'
  const d = Math.max(0, (now - ms) / 1000)
  if (d < 8) return '刚刚'
  if (d < 60) return `${Math.floor(d)} 秒前`
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`
  return `${Math.floor(d / 86400)} 天前`
}

/* ---------------- 数值 ---------------- */
export function fmtNum(v, d = 1, empty = '--') {
  return isNum(v) ? v.toFixed(d) : empty
}

export function fmtInt(v, empty = '--') {
  return isNum(v) ? String(Math.round(v)) : empty
}

export function fmtKb(kb, empty = '--') {
  if (!isNum(kb)) return empty
  return kb >= 1024 ? `${(kb / 1024).toFixed(kb >= 10240 ? 0 : 1)} MB` : `${Math.round(kb)} KB`
}

/** WiFi RSSI(dBm, 负值) → 0..4 格 */
export function rssiBars(rssi) {
  if (!isNum(rssi) || rssi >= 0) return 0
  if (rssi >= -57) return 4
  if (rssi >= -67) return 3
  if (rssi >= -77) return 2
  return 1
}

/** 4G CSQ(0..31) → 0..4 格 */
export function csqBars(csq) {
  if (!isNum(csq) || csq <= 0 || csq > 31) return 0
  if (csq >= 20) return 4
  if (csq >= 14) return 3
  if (csq >= 8) return 2
  return 1
}

/** 4G CSQ → 估算 RSSI(dBm)：rssi = -113 + 2·csq */
export function csqToRssi(csq) {
  return isNum(csq) && csq > 0 && csq <= 31 ? -113 + 2 * csq : NaN
}

/* ---------------- 枚举文案（契约 §6） ---------------- */
export const RHYTHM = {
  0: { label: '未知', tone: 'muted' },
  1: { label: '窦性心律正常', tone: 'good' },
  2: { label: '心动过速', tone: 'high' },
  3: { label: '心动过缓', tone: 'high' },
  4: { label: '心律不齐 / 疑似早搏', tone: 'warn' },
  5: { label: '导联脱落 / 无信号', tone: 'critical' },
}
export const rhythmInfo = (code) => RHYTHM[code] ?? RHYTHM[0]

export const POSTURE = {
  unknown: '未知',
  supine: '平躺',
  sitting: '静坐',
  standing: '站立',
  walking: '活动行走',
  fallen: '疑似跌倒',
}
export const postureLabel = (p) => POSTURE[p] ?? POSTURE.unknown

export const ENV_LEVEL = { comfort: '舒适', warn: '预警', danger: '异常' }
export const envLevelLabel = (l) => ENV_LEVEL[l] ?? '--'
export const ENV_TONE = { comfort: 'good', warn: 'warn', danger: 'critical' }

export const KIND_LABEL = {
  sos: 'SOS 紧急呼叫',
  fall: '跌倒告警',
  tachy: '心动过速',
  brady: '心动过缓',
  arrhythmia: '心律不齐',
  lead_off: '导联脱落',
  symptom: '患者症状打标',
  env_temp: '环境温度异常',
  env_humi: '环境湿度异常',
  env_pressure: '气压骤变预警',
  net_switch: '双网链路切换',
  local_mute: '本地静音操作',
  rule: '自定义规则告警',
}
export const kindLabel = (k) => KIND_LABEL[k] ?? k ?? '--'

export const SEVERITY = {
  none: { label: '正常', rank: 0, tone: 'muted' },
  info: { label: '提示', rank: 1, tone: 'info' },
  warn: { label: '预警', rank: 2, tone: 'warn' },
  high: { label: '高危', rank: 3, tone: 'high' },
  critical: { label: '危急', rank: 4, tone: 'critical' },
}
export const sevInfo = (s) => SEVERITY[s] ?? SEVERITY.none
export const sevRank = (s) => sevInfo(s).rank

export const SOURCE_LABEL = { edge: '端侧', cloud: '云端', backfill: '补传', rule: '规则' }
export const SOURCE_TONE = { edge: 'muted', cloud: 'info', backfill: 'cyan', rule: 'violet' }

export const SYNC_LABEL = { synced: '已落盘同步', pending: '下发待确认', offline: '设备离线待同步' }
export const SYNC_TONE = { synced: 'good', pending: 'warn', offline: 'muted' }

export const NET_POLICY = {
  auto: { label: '自动切换', hint: 'WiFi 优先，断链自动切 4G' },
  wifi_only: { label: '仅 WiFi', hint: '不启用 4G 备份链路' },
  '4g_only': { label: '仅 4G', hint: '关闭 WiFi，使用蜂窝链路' },
}
export const FALL_SENS = { low: '低灵敏', medium: '中等', high: '高灵敏' }
export const LIGHT_STATE = { day: '白天', dim: '昏暗', night: '夜间' }
export const PRESS_TREND = { rising: '上升', stable: '平稳', falling: '下降' }
export const LIGHT_ICON = { day: 'sun', dim: 'sun-dim', night: 'moon' }

/** 事件分组（事件流筛选） */
const GROUP_OF = {
  sos: ['critical', 'safety'],
  fall: ['critical', 'safety'],
  tachy: ['rhythm'],
  brady: ['rhythm'],
  arrhythmia: ['rhythm'],
  lead_off: ['rhythm'],
  symptom: ['safety'],
  env_temp: ['env'],
  env_humi: ['env'],
  env_pressure: ['env'],
  net_switch: ['system'],
  local_mute: ['system'],
}
export const eventGroups = (kind) => GROUP_OF[kind] ?? ['system']
export const inGroup = (ev, group) => group === 'all' || eventGroups(ev?.kind).includes(group)

export const EVENT_FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'critical', label: '危急' },
  { key: 'rhythm', label: '心律' },
  { key: 'safety', label: '安全' },
  { key: 'env', label: '环境' },
  { key: 'system', label: '系统' },
]

/* ---------------- ecg_flags 位定义（PROTOCOL.md §4.2） ---------------- */
export const FLAG = {
  NO_HR: 0x01,
  LOCAL_ALARM: 0x02,
  NOTCH: 0x04,
  DAC: 0x08,
  ARTIFACT: 0x10,
  SOS: 0x20,
  SDRAM_PENDING: 0x40,
}
export const hasFlag = (flags, bit) => ((flags ?? 0) & bit) !== 0

/* ---------------- 其它 ---------------- */
export const DEFAULT_DEVICE = 'ecg-01'
export const BED_FALLBACK = (id) => (id ? `${id.toUpperCase()} 床位` : '未知床位')

/** 0..100 → SQI 质量档位 */
export function sqiTone(sqi) {
  if (!isNum(sqi)) return 'muted'
  if (sqi >= 80) return 'good'
  if (sqi >= 60) return 'warn'
  return 'high'
}

/** 心率是否越限 → 用于读数着色（状态语义：正常 / 预警 / 高危） */
export function hrTone(hr, thrLow, thrHigh) {
  if (!isNum(hr) || hr <= 0) return 'muted'
  if (!isNum(thrLow) || !isNum(thrHigh)) return 'good'
  if (hr > thrHigh + 15 || hr < thrLow - 10) return 'high'
  if (hr > thrHigh || hr < thrLow) return 'warn'
  return 'good'
}
