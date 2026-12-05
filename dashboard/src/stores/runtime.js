/* ==========================================================================
   每床位运行时数据（普通 JS 对象，永不进入 Vue 响应式）
   · timeline  35 s 心电时间轴缓冲 + 自适应速率播放游标（主监护条带）
   · mini      12 s 缩略缓冲（多床位中央站，ward_ecg 可为 125 Hz）
   · trend     1 Hz 时序趋势缓冲（历史 + 实时归并）
   · rr        最近 5 分钟的 R-R 间期（来自设备端 rr_ms / beat_count）
   · offs      最近 30 s 的墙上时间偏差估计（用于把事件时间映射到时间轴）
   ========================================================================== */
import { EcgTimeline } from '../core/EcgTimeline'
import { TrendBuffer } from '../core/TrendBuffer'

const rts = new Map()

export function getRt(id) {
  let rt = rts.get(id)
  if (!rt) {
    rt = {
      id,
      timeline: new EcgTimeline({ windowSec: 35, capSec: 48 }),
      mini: new EcgTimeline({ windowSec: 12, capSec: 16, detect: false }),
      trend: new TrendBuffer(),
      rr: [],
      offs: [],
      bootId: null,
      refs: 0,
      stream: null,
      hrv: { sdnn: NaN, rmssd: NaN, meanRr: NaN, n: 0 },
      feed: [], // 演练/事件诊断（仅演示模式使用）
    }
    rts.set(id, rt)
  }
  return rt
}

export function resetRuntimes() {
  rts.clear()
}

/** 遍历所有床位运行时（供 1 Hz 维护任务使用） */
export function eachRuntime(fn) {
  for (const rt of rts.values()) fn(rt)
}

/** 记录一次“设备时间 → 墙上时间”的偏差样本；取近 30 s 最小到达延迟作为平滑偏差 */
export function noteWallOffset(rt, deviceSec, wallMs) {
  const off = wallMs - deviceSec * 1000
  const a = rt.offs
  a.push({ wall: wallMs, off })
  if (a.length > 200) a.splice(0, a.length - 200)
  return off
}

export function wallOffset(rt, nowMs = Date.now()) {
  const a = rt.offs
  let best = NaN
  for (let i = a.length - 1; i >= 0; i--) {
    if (nowMs - a[i].wall > 30000) break
    if (!(best <= a[i].off)) best = a[i].off
  }
  return best
}

/** 墙上时间(ms) → 设备时间轴(s) */
export function wallToDevice(rt, wallMs, nowMs = Date.now()) {
  const off = wallOffset(rt, nowMs)
  return Number.isFinite(off) ? (wallMs - off) / 1000 : NaN
}

/** R-R 间期统计：SDNN / RMSSD（5 分钟窗） */
export function hrvStats(rrs) {
  const a = []
  for (const x of rrs) if (x >= 300 && x <= 2500) a.push(x)
  const n = a.length
  if (n < 8) return { sdnn: NaN, rmssd: NaN, meanRr: NaN, n }
  let s = 0
  for (const x of a) s += x
  const mean = s / n
  let ss = 0
  let sd = 0
  for (let i = 0; i < n; i++) {
    const d = a[i] - mean
    ss += d * d
    if (i) {
      const e = a[i] - a[i - 1]
      sd += e * e
    }
  }
  return { sdnn: Math.sqrt(ss / (n - 1)), rmssd: Math.sqrt(sd / (n - 1)), meanRr: mean, n }
}
