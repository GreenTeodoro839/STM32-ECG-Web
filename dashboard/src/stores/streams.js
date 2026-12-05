/* ==========================================================================
   实时流管理
   --------------------------------------------------------------------------
   acquireDevice(id) —— 单床实时流 WS /ws/devices/{id}（引用计数，页面卸载自动释放）
     snapshot / ecg / telemetry / event / backfill_progress / cmd_update / config_shadow
   acquireWard()     —— 中央站流 WS /ws/ward（避免浏览器开 4 条独立连接）
     ward_snapshot / ward_ecg / ward_telemetry / ward_event
   演示模式下由本地仿真引擎提供完全相同接口的“虚拟连接”，上层逻辑零差异。
   ========================================================================== */
import { shallowReactive } from 'vue'
import { state, applySnapshot, ensureLive, isOn } from './registry'
import { getRt, noteWallOffset, hrvStats, eachRuntime } from './runtime'
import { api } from '../api/index'
import { createSocket } from '../api/http'
import { getDemo } from '../demo/engine'
import { applyEvent, mergeEvents } from './events'
import { toast } from './toast'
import { evaluateAlarm } from './alarm'

/** 每条流的连接状态：id → idle | connecting | open | closed | unknown */
export const streamState = shallowReactive({})
const setStatus = (key, s) => {
  if (streamState[key] !== s) streamState[key] = s
}

/* ------------------------------------------------------------------ 单床 -- */

export function acquireDevice(id) {
  const rt = getRt(id)
  rt.refs++
  if (rt.refs === 1) openDevice(rt)
  return () => {
    rt.refs = Math.max(0, rt.refs - 1)
    if (rt.refs === 0) closeDevice(rt)
  }
}

function openDevice(rt) {
  const h = deviceHandlers(rt)
  if (state.mode === 'demo') rt.stream = getDemo().connectDevice(rt.id, h)
  else rt.stream = createSocket(`/ws/devices/${encodeURIComponent(rt.id)}`, h)
}

/** 临时只读分享流：WS /ws/share/{shareToken}（免登，与单床共享同一套解析管线） */
export function acquireShare(shareToken, deviceId, { onInvalid } = {}) {
  const rt = getRt(deviceId)
  rt.refs++
  if (rt.stream) {
    rt.stream.close()
    rt.stream = null
  }
  const h = {
    onStatus: (s, info) => {
      setStatus(deviceId, s)
      if (s === 'expired' || info?.code === 4410 || info?.code === 4404) {
        onInvalid?.(info?.code ?? 4410)
      }
    },
    onMessage: (msg) => handleDeviceMsg(rt, msg, shareToken),
    auth: false,
    stopOnMissing: true,
  }
  if (state.mode === 'demo') rt.stream = getDemo().connectShare(shareToken, h)
  else rt.stream = createSocket(`/ws/share/${encodeURIComponent(shareToken)}`, h)
  return () => {
    rt.refs = Math.max(0, rt.refs - 1)
    if (rt.refs === 0) closeDevice(rt)
  }
}

/** 退出登录时立即断开所有活跃实时流 */
export function closeAllStreams() {
  for (const rt of allRuntimes()) {
    rt.refs = 0
    closeDevice(rt)
  }
  wardRefs = 0
  if (wardStream) {
    wardStream.close()
    wardStream = null
    state.wardStatus = 'idle'
  }
}

function closeDevice(rt) {
  clearTimeout(rt.trendTimer)
  if (rt.stream) {
    rt.stream.close()
    rt.stream = null
  }
  setStatus(rt.id, 'idle')
}

function deviceHandlers(rt) {
  const id = rt.id
  return {
    onStatus: (s) => setStatus(id, s),
    onMessage: (msg) => handleDeviceMsg(rt, msg),
  }
}

function handleDeviceMsg(rt, msg, shareToken = null) {
  const id = rt.id
  switch (msg.type) {
    case 'snapshot': {
      // 契约 §5：active_events 位于 snapshot 消息顶层（与 device / backlog 并列）
      const dev = { ...msg.device }
      if (shareToken) dev.my_role = 'share'
      if (Array.isArray(msg.active_events)) dev.active_events = msg.active_events
      applySnapshot(dev, { withActive: true })
      const boot = msg.device?.boot_id
      if (rt.bootId !== boot || rt.timeline.size === 0) {
        rt.bootId = boot
        rt.timeline.reset()
      }
      const backlog = (msg.backlog ?? []).slice().sort((a, b) => a.t0 - b.t0)
      for (const b of backlog) rt.timeline.pushBlock(b)
      ensureTrendHistory(rt, { shareToken })
      ensureEvents(rt, { shareToken })
      break
    }
    case 'ecg': {
      // 补传块绝不写入实时播放游标（PROTOCOL §4.3）：仅 live 块进入时间轴
      if (msg.source === 'backfill') return
      if (msg.device_id && msg.device_id !== id) return
      const tl = rt.timeline
      const n = msg.samples?.length ?? 0
      // 设备重启/时间回退：整块早于已有数据 → 重置时间轴
      if (tl.size && Number.isFinite(msg.t0) && msg.t0 + n / msg.fs < tl.lastT - 3) tl.reset()
      const gap = tl.pushBlock(msg)
      if (gap?.blocks) {
        const L = ensureLive(id)
        L.lost = (L.lost ?? 0) + gap.blocks
      }
      const now = performance.now()
      tl.noteArrival(now)
      noteWallOffset(rt, tl.lastT, Date.now())
      noteBeat(rt, msg)
      const L = ensureLive(id)
      const fs = msg.fs
      L.hr = msg.hr > 0 ? msg.hr : NaN
      L.rrMs = msg.rr_ms > 0 ? msg.rr_ms : NaN
      L.sqi = msg.sqi
      L.rhythmCode = msg.rhythm_code
      L.ecgFlags = msg.ecg_flags ?? 0
      if (fs > 0) L.fs = fs
      L.net = msg.net ?? L.net
      L.blockAt = Date.now()
      L.snaps = tl.snapCount
      break
    }
    case 'telemetry': {
      const dev = shareToken ? { ...msg.device, my_role: 'share' } : msg.device
      applySnapshot(dev)
      pushTrend(rt, dev)
      const d = dev?.link?.delay_ms
      if (d != null) rt.timeline.noteLinkDelay(d)
      break
    }
    case 'event':
      applyEvent(msg, id)
      break
    case 'backfill_progress': {
      const prev = state.backfill[id]
      state.backfill[id] = msg
      if (!prev?.syncing && msg.syncing) {
        toast(`断网期间缓存 ${msg.total_blocks ?? '-'} 块历史数据，开始补传`, {
          type: 'info',
          title: `SDRAM 补传 · ${state.devices[id]?.bed_name ?? id}`,
        })
      }
      if (msg.done) {
        toast(`已缝合 ${msg.synced_blocks ?? msg.total_blocks ?? '-'} 块，断网期间的时序与波形已完整恢复`, {
          type: 'success',
          title: `SDRAM 补传完成 · ${state.devices[id]?.bed_name ?? id}`,
        })
        scheduleTrendRefetch(rt, 400, shareToken)
      } else scheduleTrendRefetch(rt, 1600, shareToken)
      break
    }
    case 'cmd_update': {
      const list = (state.cmds[id] ?? []).filter((c) => c.cmd_id !== msg.cmd?.cmd_id)
      state.cmds[id] = [msg.cmd, ...list].slice(0, 50)
      break
    }
    case 'config_shadow': {
      const snap = state.devices[id]
      if (snap) state.devices[id] = { ...snap, config_shadow: msg.config_shadow }
      break
    }
    default:
      break
  }
}

/** 设备端心搏：beat_count 变化 → 记录 R-R 间期（HRV 用）并驱动心搏脉冲 */
function noteBeat(rt, msg) {
  const bc = msg.beat_count
  if (!Number.isFinite(bc)) return
  const L = ensureLive(rt.id)
  if (L.beatCount == null) {
    L.beatCount = bc
    return
  }
  if (bc === L.beatCount) return
  const d = (bc - L.beatCount) & 0xffff // uint16 回绕
  if (d > 0 && d < 20) {
    L.beatCount = bc
    L.beatTick++
    const rr = msg.rr_ms
    const n = msg.samples?.length ?? 0
    const t = msg.t0 + n / msg.fs
    if (rr > 250 && rr < 2500) rt.rr.push({ t, wall: Date.now(), rr })
    if (rt.rr.length > 2400) rt.rr.splice(0, rt.rr.length - 2400)
  } else L.beatCount = bc // 异常跳变：仅同步计数
}

/** telemetry → 1 Hz 实时趋势行（与 /vitals 历史行同构） */
function pushTrend(rt, s) {
  const t = s?.link?.last_frame_ms
  const now = Date.now()
  const tMs = Number.isFinite(t) && Math.abs(t - now) < 10000 ? Math.round(t / 1000) * 1000 : Math.round(now / 1000) * 1000
  rt.trend.pushLive({
    t_ms: tMs,
    hr: s?.vitals?.hr,
    rr_ms: s?.vitals?.rr_ms,
    sqi: s?.vitals?.sqi,
    rhythm_code: s?.vitals?.rhythm_code,
    posture: s?.imu?.posture,
    motion_score: s?.imu?.motion_score,
    temp_c: s?.env?.temp_c,
    humi_pct: s?.env?.humi_pct,
    press_hpa: s?.env?.press_hpa,
    lux: s?.env?.lux,
    env_level: s?.env?.env_level,
    net: s?.link?.net,
    source: 'live',
  })
}

/* -------------------------------------------------------------- 趋势历史 -- */

export async function ensureTrendHistory(rt, { force = false, minutes = 70, shareToken = null } = {}) {
  if (!force && Date.now() - rt.trend.histAt < 30000) return
  rt.histLoading = true
  try {
    const to = Date.now()
    const from = to - minutes * 60000
    const q = { from, to, limit: minutes * 60 + 600 }
    const rows = shareToken ? await api.shareVitals(shareToken, q) : await api.vitals(rt.id, q)
    rt.trend.setHistory(rows)
  } catch {
    /* 历史拉取失败：趋势图退化为纯实时曲线 */
  } finally {
    rt.histLoading = false
  }
}

export function scheduleTrendRefetch(rt, delay = 1500, shareToken = null) {
  clearTimeout(rt.trendTimer)
  rt.trendTimer = setTimeout(() => ensureTrendHistory(rt, { force: true, shareToken }), delay)
}

/* -------------------------------------------------------------- 事件历史 -- */

/** 拉取最近事件（WS 只推送新事件，首屏需 REST 补齐） */
export async function ensureEvents(rt, { force = false, limit = 120, shareToken = null } = {}) {
  if (!force && rt.eventsLoaded) return
  try {
    const rows = shareToken ? await api.shareEvents(shareToken, { limit }) : await api.events(rt.id, { limit })
    mergeEvents(rt.id, rows)
    rt.eventsLoaded = true
  } catch {
    /* 事件历史拉取失败：仅显示实时推送 */
  }
}

/* -------------------------------------------------------------- 1 Hz 维护 -- */

let maintStarted = false
export function startMaintenance() {
  if (maintStarted) return
  maintStarted = true
  setInterval(() => {
    const now = Date.now()
    for (const rt of allRuntimes()) {
      if (rt.refs <= 0) continue
      // HRV：近 5 分钟 R-R 间期
      const cutoff = now - 300000
      while (rt.rr.length && rt.rr[0].wall < cutoff) rt.rr.shift()
      const h = hrvStats(rt.rr.map((x) => x.rr))
      const L = ensureLive(rt.id)
      const t = L.hrv
      if (t.sdnn !== h.sdnn || t.rmssd !== h.rmssd || t.n !== h.n) L.hrv = h
      rt.hrv = h
    }
    evaluateAlarm()
  }, 1000)
}

export function allRuntimes() {
  const out = []
  eachRuntime((rt) => out.push(rt))
  return out
}

/* ------------------------------------------------------------------ 中央站 -- */

let wardRefs = 0
let wardStream = null

export function acquireWard() {
  wardRefs++
  if (wardRefs === 1) {
    const h = {
      onStatus: (s) => {
        state.wardStatus = s
      },
      onMessage: handleWardMsg,
    }
    wardStream = state.mode === 'demo' ? getDemo().connectWard(h) : createSocket('/ws/ward', h)
  }
  return () => {
    wardRefs = Math.max(0, wardRefs - 1)
    if (wardRefs === 0 && wardStream) {
      wardStream.close()
      wardStream = null
      state.wardStatus = 'idle'
    }
  }
}

function handleWardMsg(msg) {
  switch (msg.type) {
    case 'ward_snapshot': {
      const devs = msg.devices ?? []
      for (const d of devs) applySnapshot(d)
      state.order = devs.map((d) => d.device_id)
      const byId = {}
      for (const e of msg.active_events ?? []) {
        if (!isOn(e)) continue
        ;(byId[e.device_id] ??= []).push(e)
      }
      for (const d of devs) state.active[d.device_id] = byId[d.device_id] ?? []
      break
    }
    case 'ward_ecg': {
      if (!msg.device_id) return
      const rt = getRt(msg.device_id)
      rt.mini.pushBlock(msg)
      rt.mini.noteArrival(performance.now())
      break
    }
    case 'ward_telemetry':
      for (const d of msg.devices ?? []) applySnapshot(d)
      break
    case 'ward_event':
      applyEvent(msg, msg.event?.device_id)
      break
    default:
      break
  }
}
