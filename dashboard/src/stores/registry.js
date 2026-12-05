/* ==========================================================================
   全局注册表（响应式）—— 只存放低频快照与事件，绝不存放高频 ECG 采样数组
   devices[id]  DeviceSnapshot  整体替换（shallow：不做深层代理，读取开销最小）
   active[id]   活跃事件（state==='on' 且未结束）
   events[id]   最近事件（新的在前，≤200 条）
   backfill[id] 最近一条 backfill_progress
   cmds[id]     最近下行指令反馈（新的在前，≤50 条）
   ========================================================================== */
import { shallowReactive, reactive } from 'vue'
import { sevRank } from '../core/format'
import { getRt } from './runtime'

export const state = shallowReactive({
  mode: 'live', // 'live'（默认，真实后端） | 'demo'（内置演示引擎）
  booted: false,
  backend: 'unknown', // unknown | ok | down
  wsStatus: 'idle', // idle | connecting | open | closed | unknown
  wardStatus: 'idle',
  devices: shallowReactive({}),
  snapAt: shallowReactive({}), // devices[id] 最近一次到达的本地时间（判定读数是否过期）
  active: shallowReactive({}),
  events: shallowReactive({}),
  backfill: shallowReactive({}),
  cmds: shallowReactive({}),
  order: [], // 床位顺序（设备 id 列表）
  tick: 0, // 1 Hz 心跳
  now: Date.now(),
  online: typeof navigator === 'undefined' ? true : navigator.onLine,
})

/** 每床逐块（200 ms）更新的标量：仅少量字段，驱动心率读数与心搏脉冲 */
export const live = shallowReactive({})

export function ensureLive(id) {
  let L = live[id]
  if (!L) {
    L = reactive({
      hr: NaN,
      rrMs: NaN,
      sqi: NaN,
      rhythmCode: 0,
      ecgFlags: 0,
      beatCount: null,
      beatTick: 0, // 每次心搏 +1（驱动心搏图标律动）
      fs: 250,
      net: 'wifi',
      blockAt: 0, // 最近一块的本地到达时间
      hrv: { sdnn: NaN, rmssd: NaN, meanRr: NaN, n: 0 },
      lost: 0, // 累计丢块
      snaps: 0, // 播放时钟吸附次数（诊断）
    })
    live[id] = L
  }
  return L
}

export const getSnap = (id) => state.devices[id] ?? null
export const getLive = (id) => live[id] ?? null

const EMPTY = []

/** 事件是否处于活跃态（瞬时事件由后端直接存为已完结，带 t_end_ms） */
export function isOn(ev) {
  return !!ev && ev.state === 'on' && ev.t_end_ms == null
}

export const activeOf = (id) => state.active[id] ?? EMPTY

/** 应用一次设备快照（WS snapshot/telemetry、REST 均可） */
export function applySnapshot(snap, { withActive = false } = {}) {
  if (!snap || !snap.device_id) return
  const id = snap.device_id
  state.devices[id] = snap
  state.snapAt[id] = Date.now()
  if (!state.order.includes(id)) state.order = [...state.order, id]
  if (Array.isArray(snap.active_events) || withActive) {
    state.active[id] = (snap.active_events ?? []).filter(isOn)
  }
}

/** 整体同步当前账号可见的设备列表（移除已解绑/被取消共享的旧设备） */
export function setDeviceList(list) {
  const arr = Array.isArray(list) ? list : []
  const keep = new Set(arr.map((d) => d.device_id))
  for (const id of Object.keys(state.devices)) {
    if (!keep.has(id)) {
      delete state.devices[id]
      delete state.snapAt[id]
      delete state.active[id]
      delete state.events[id]
      delete state.backfill[id]
      delete state.cmds[id]
      delete live[id]
    }
  }
  for (const d of arr) applySnapshot(d)
  state.order = arr.map((d) => d.device_id)
}

/** 从本地注册表移除单台设备（删除/退出共享后） */
export function removeDeviceFromRegistry(id) {
  if (!id) return
  delete state.devices[id]
  delete state.snapAt[id]
  delete state.active[id]
  delete state.events[id]
  delete state.backfill[id]
  delete state.cmds[id]
  delete live[id]
  state.order = state.order.filter((x) => x !== id)
}

/** 退出登录或切换账号时清空所有设备缓存 */
export function resetRegistry() {
  for (const k of Object.keys(state.devices)) delete state.devices[k]
  for (const k of Object.keys(state.snapAt)) delete state.snapAt[k]
  for (const k of Object.keys(state.active)) delete state.active[k]
  for (const k of Object.keys(state.events)) delete state.events[k]
  for (const k of Object.keys(state.backfill)) delete state.backfill[k]
  for (const k of Object.keys(state.cmds)) delete state.cmds[k]
  for (const k of Object.keys(live)) delete live[k]
  state.order = []
}

/** 活跃度最高的事件（按 severity，再按开始时间新者优先） */
export function topEventOf(id) {
  const list = activeOf(id)
  let best = null
  for (const e of list) {
    if (!best || sevRank(e.severity) > sevRank(best.severity) || (sevRank(e.severity) === sevRank(best.severity) && e.t_start_ms > best.t_start_ms)) best = e
  }
  return best
}

const SEV_BY_RANK = ['none', 'info', 'warn', 'high', 'critical']

/** 一组床位的最高报警级别（综合快照 highest_severity / sos_active 与活跃事件） */
export function topSeverityOf(ids) {
  let r = 0
  for (const id of ids) {
    const s = state.devices[id]
    if (!s) continue
    r = Math.max(r, sevRank(s.highest_severity))
    if (s.sos_active) r = Math.max(r, 4)
    for (const e of activeOf(id)) r = Math.max(r, sevRank(e.severity))
  }
  return SEV_BY_RANK[r]
}

/** 设备是否离线（无快照视为离线） */
export function isOffline(id) {
  const s = state.devices[id]
  return !s || s.online === false
}

export const runtimeOf = getRt
