/* ==========================================================================
   TrendBuffer —— 1 Hz 时序趋势缓冲（普通 JS，不进入响应式）
   hist  ：来自 GET /api/devices/{id}/vitals 的历史行（含 source='backfill' 补传行）
   live  ：WS telemetry 实时追加的行
   merged：按时间归并，同一秒历史行优先（它可能已被补传数据覆盖为 backfill）
   ========================================================================== */
const isNum = (v) => typeof v === 'number' && Number.isFinite(v)

export class TrendBuffer {
  constructor({ cap = 4200 } = {}) {
    this.cap = cap
    this.live = []
    this.hist = []
    this.histKeys = new Set()
    this.histAt = 0
    this.histFrom = Infinity
    this.histTo = -Infinity
  }

  reset() {
    this.live = []
    this.hist = []
    this.histKeys = new Set()
    this.histAt = 0
    this.histFrom = Infinity
    this.histTo = -Infinity
  }

  pushLive(row) {
    if (!isNum(row?.t_ms)) return
    const L = this.live
    const last = L[L.length - 1]
    if (last && row.t_ms <= last.t_ms) {
      if (row.t_ms === last.t_ms) L[L.length - 1] = row
      return
    }
    L.push(row)
    if (L.length > this.cap) L.splice(0, L.length - this.cap)
  }

  setHistory(rows) {
    const h = (rows || []).filter((r) => isNum(r?.t_ms)).sort((a, b) => a.t_ms - b.t_ms)
    this.hist = h
    this.histKeys = new Set(h.map((r) => Math.floor(r.t_ms / 1000)))
    this.histAt = Date.now()
    if (h.length) {
      this.histFrom = h[0].t_ms
      this.histTo = h[h.length - 1].t_ms
    }
  }

  /** 历史行与实时行归并（升序） */
  merged() {
    const H = this.hist
    const L = this.live
    const out = []
    let i = 0
    let j = 0
    while (i < H.length && j < L.length) {
      const a = H[i]
      const b = L[j]
      if (b.t_ms < a.t_ms - 500) {
        if (!this.histKeys.has(Math.floor(b.t_ms / 1000))) out.push(b)
        j++
      } else if (b.t_ms <= a.t_ms + 500) {
        out.push(a)
        i++
        j++
      } else {
        out.push(a)
        i++
      }
    }
    while (i < H.length) out.push(H[i++])
    while (j < L.length) out.push(L[j++])
    return out
  }
}

const valOf = (r, key) => {
  const v = r?.[key]
  return isNum(v) ? v : null
}

/**
 * 把行数组拆成两条 ECharts 序列（live / backfill），供“补传段青色高亮”使用：
 *  · 来源切换处两条序列共享同一点，保证线段首尾相连
 *  · 时间间断（> gapMs）处插入 [t, null] 断线（ECharts 默认会跨缺口连线）
 *  · 点数过多时按桶保留 首/最小/最大/末 四个点（保尖峰、保来源边界）
 * @returns {{ live: [number,number][], backfill: [number,number][] }}
 */
export function buildSeries(rows, key, { maxPoints = 4000, gapMs = 2500 } = {}) {
  const n = rows.length
  const live = []
  const back = []
  const stride = Math.max(1, Math.ceil(n / Math.max(4, maxPoints / 4)))
  let curIsBack = false
  let bStart = -1
  let minI = -1
  let maxI = -1
  let prev = null

  const flush = (endIdx) => {
    if (bStart < 0) return
    const arr = curIsBack ? back : live
    const pts = [bStart]
    if (minI !== bStart && minI !== endIdx) pts.push(minI)
    if (maxI !== bStart && maxI !== endIdx && maxI !== minI) pts.push(maxI)
    if (endIdx !== bStart) pts.push(endIdx)
    pts.sort((a, b) => a - b)
    for (const i of pts) arr.push([rows[i].t_ms, valOf(rows[i], key)])
    bStart = -1
  }

  for (let i = 0; i < n; i++) {
    const r = rows[i]
    const isBack = r.source === 'backfill'
    const gap = !!prev && r.t_ms - prev.t_ms > gapMs
    if (bStart >= 0 && (isBack !== curIsBack || gap || i - bStart >= stride)) {
      const srcChanged = isBack !== curIsBack
      flush(i - 1)
      if (gap) {
        if (live.length) live.push([r.t_ms, null])
        if (back.length) back.push([r.t_ms, null])
      } else if (srcChanged) {
        // 来源切换：前一点作为新段的起点
        ;(isBack ? back : live).push([prev.t_ms, valOf(prev, key)])
        // 旧来源的线段到此为止：追加断点，否则同一来源被另一来源隔开的两段会被连成一条长直线
        ;(curIsBack ? back : live).push([r.t_ms, null])
      }
    }
    if (bStart < 0) {
      bStart = i
      minI = i
      maxI = i
      curIsBack = isBack
    } else {
      const v = valOf(r, key)
      if (v != null) {
        const vmin = valOf(rows[minI], key)
        const vmax = valOf(rows[maxI], key)
        if (vmin == null || v < vmin) minI = i
        if (vmax == null || v > vmax) maxI = i
      }
    }
    prev = r
  }
  if (n) flush(n - 1)
  return { live, backfill: back }
}

/** 统计摘要（历史报告用） */
export function summarize(rows) {
  const s = {
    n: 0,
    backfill: 0,
    hrMin: NaN,
    hrMax: NaN,
    hrSum: 0,
    hrN: 0,
    rrN: 0,
    rrSum: 0,
    tempMin: NaN,
    tempMax: NaN,
    tempSum: 0,
    tempN: 0,
    humiMin: NaN,
    humiMax: NaN,
    humiSum: 0,
    humiN: 0,
    motionSum: 0,
    motionN: 0,
    motionMax: NaN,
    alarmRows: 0,
    firstMs: NaN,
    lastMs: NaN,
    hrHist: {},
  }
  for (const r of rows) {
    s.n++
    if (r.source === 'backfill') s.backfill++
    if (s.n === 1) s.firstMs = r.t_ms
    s.lastMs = r.t_ms
    const hr = r.hr
    if (isNum(hr) && hr > 0) {
      s.hrN++
      s.hrSum += hr
      if (!(s.hrMin <= hr)) s.hrMin = hr
      if (!(s.hrMax >= hr)) s.hrMax = hr
      const b = Math.min(23, Math.floor(hr / 10))
      s.hrHist[b] = (s.hrHist[b] || 0) + 1
    }
    if (isNum(r.rr_ms) && r.rr_ms > 0) {
      s.rrN++
      s.rrSum += r.rr_ms
    }
    const t = r.temp_c
    if (isNum(t)) {
      s.tempN++
      s.tempSum += t
      if (!(s.tempMin <= t)) s.tempMin = t
      if (!(s.tempMax >= t)) s.tempMax = t
    }
    const h = r.humi_pct
    if (isNum(h)) {
      s.humiN++
      s.humiSum += h
      if (!(s.humiMin <= h)) s.humiMin = h
      if (!(s.humiMax >= h)) s.humiMax = h
    }
    if (isNum(r.motion_score)) {
      s.motionN++
      s.motionSum += r.motion_score
      if (!(s.motionMax >= r.motion_score)) s.motionMax = r.motion_score
    }
    if (r.env_level && r.env_level !== 'comfort') s.alarmRows++
  }
  s.hrMean = s.hrN ? s.hrSum / s.hrN : NaN
  s.rrMean = s.rrN ? s.rrSum / s.rrN : NaN
  s.tempMean = s.tempN ? s.tempSum / s.tempN : NaN
  s.humiMean = s.humiN ? s.humiSum / s.humiN : NaN
  s.motionMean = s.motionN ? s.motionSum / s.motionN : NaN
  return s
}
