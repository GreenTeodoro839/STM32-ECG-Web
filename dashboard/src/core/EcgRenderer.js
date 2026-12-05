/* ==========================================================================
   EcgRenderer —— 心电走纸 Canvas 2D 渲染器（60 fps）
   --------------------------------------------------------------------------
   · 标准心电纸网格：1 mm 细格 = 0.04 s，5 mm 粗格 = 0.2 s（25 mm/s）
   · 两种走纸模式：
      sweep  监护仪扫描：游标自左向右匀速书写，前方保留擦除间隙，网格静止
      scroll 走纸滚动：整幅波形与网格一起向左移动
   · 迹线：逐设备像素列 min/max 抽取（保留 R 波尖峰，无混叠）
   · 叠加：体动伪影琥珀阴影带、SOS 红色阴影带、丢帧/断网断笔缺口（斜纹）、
          症状打标蓝色旗标、事件刻度、R 波打点、冻结视图
   高频数组只读不拷贝；每帧零分配（除少量标量与闭包）。
   ========================================================================== */
import { C, FONT } from './colors'
import { FLAG } from './format'

export const PX_PER_MM = 96 / 25.4
const AMBER_BAND = 'rgba(245,181,69,0.14)'
const RED_BAND = 'rgba(255,77,94,0.16)'
const AMBER_EDGE = 'rgba(245,181,69,0.55)'
const RED_EDGE = 'rgba(255,77,94,0.6)'
const GRID_FINE = 'rgba(255,255,255,0.045)'
const GRID_BOLD = 'rgba(255,255,255,0.11)'
const GRID_FINE_MINI = 'rgba(255,255,255,0.03)'
const GRID_BOLD_MINI = 'rgba(255,255,255,0.065)'

let hatchCache = null
function hatchPattern(ctx, color) {
  if (!hatchCache) hatchCache = new Map()
  let p = hatchCache.get(color)
  if (p) return p
  const off = document.createElement('canvas')
  off.width = 8
  off.height = 8
  const c = off.getContext('2d')
  c.strokeStyle = color
  c.lineWidth = 1
  c.beginPath()
  c.moveTo(-2, 10)
  c.lineTo(10, -2)
  c.moveTo(-2, 2)
  c.lineTo(2, -2)
  c.moveTo(6, 10)
  c.lineTo(10, 6)
  c.stroke()
  p = ctx.createPattern(off, 'repeat')
  hatchCache.set(color, p)
  return p
}

/**
 * 迹线路径（实时与回放共用）：
 * 每设备像素 ≤1.3 个采样 → 折线；否则按像素列 min/max（抗混叠且保留尖峰）
 * @param iFrom 实际开始下标（调用方保证 > head，以便判断间断）
 */
export function tracePath(ctx, t, v, i0, i1, iFrom, xOf, yOf, left, dpr, pps, fs, gapTol) {
  const spp = fs / (pps * dpr)
  const from = Math.max(i0, iFrom)
  if (spp <= 1.3) {
    let prevX = -1e9
    let prevT = NaN
    let pen = false
    for (let i = from; i < i1; i++) {
      const ti = t[i]
      const x = xOf(ti)
      const y = yOf(v[i])
      if (!pen || x < prevX - 0.5 || ti - prevT > gapTol) {
        ctx.moveTo(x, y)
        ctx.lineTo(x, y)
      } else ctx.lineTo(x, y)
      pen = true
      prevX = x
      prevT = ti
    }
    return
  }
  let col = -1
  let yMin = 0
  let yMax = 0
  let count = 0
  let prevCol = -2
  let prevT = NaN
  const flush = () => {
    if (!count) return
    const cx = left + (col + 0.5) / dpr
    if (count === 1) {
      if (prevCol === col - 1) ctx.lineTo(cx, yMin)
      else {
        ctx.moveTo(cx, yMin)
        ctx.lineTo(cx, yMin)
      }
    } else {
      if (prevCol === col - 1) ctx.lineTo(cx, yMax)
      else ctx.moveTo(cx, yMax)
      ctx.lineTo(cx, yMin)
    }
    prevCol = col
    count = 0
  }
  for (let i = from; i < i1; i++) {
    const ti = t[i]
    const x = xOf(ti)
    const c = Math.floor((x - left) * dpr)
    if (count && (c !== col || ti - prevT > gapTol)) flush() // 换列 / 回绕 / 时间间断
    if (!count) {
      col = c
      yMin = yMax = yOf(v[i])
      count = 1
    } else {
      const y = yOf(v[i])
      if (y < yMin) yMin = y
      if (y > yMax) yMax = y
      count++
    }
    prevT = ti
  }
  flush()
}

export class EcgRenderer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d', { alpha: false })
    this.o = {
      sweep: false,
      grid: 'full', // full | mini | none
      glow: true,
      markers: true,
      beats: true,
      mmPerSec: 25,
      windowSec: null, // scroll 模式下固定时间窗（如手机端 4 s）
      padL: 0,
      padR: 0,
      padT: 6,
      padB: 6,
      lineWidth: 1.8,
    }
    Object.assign(this.o, opts)
    this.dpr = 1
    this.w = 0
    this.h = 0
    this.base = 2048
    this.gain = 1 / 60
    this.lockGain = false
    this._hist = new Int32Array(96)
    this._lastMeasure = 0
    this._firstMeasure = true
    this.frozenView = null
  }

  resize(cssW, cssH, dpr = Math.min(3, window.devicePixelRatio || 1)) {
    const W = Math.max(1, Math.round(cssW * dpr))
    const H = Math.max(1, Math.round(cssH * dpr))
    this.dpr = dpr
    this.w = cssW
    this.h = cssH
    if (this.canvas.width !== W || this.canvas.height !== H) {
      this.canvas.width = W
      this.canvas.height = H
    }
  }

  freeze(tl) {
    this.frozenView = tl.snapshotView()
  }

  unfreeze() {
    this.frozenView = null
  }

  get frozen() {
    return !!this.frozenView
  }

  /** 基线与增益自适应（约 6 Hz 测量，指数平滑避免呼吸感） */
  _measure(view, i0, i1) {
    const { v } = view
    if (i1 - i0 < 16) return
    let mn = Infinity
    let mx = -Infinity
    for (let i = i0; i < i1; i++) {
      const x = v[i]
      if (x < mn) mn = x
      if (x > mx) mx = x
    }
    if (!Number.isFinite(mn)) return
    const range = mx - mn
    const k = this._firstMeasure ? 1 : 0.2
    if (range < 4) {
      const flat = (mn + mx) / 2
      this.base = this._firstMeasure ? flat : this.base + (flat - this.base) * k
      this._firstMeasure = false
      return
    }
    const B = 96
    const hist = this._hist
    const n = i1 - i0
    hist.fill(0, 0, B)
    const sc = (B - 1) / range
    for (let i = i0; i < i1; i++) hist[((v[i] - mn) * sc) | 0]++
    // 中位数 → 基线
    const half = n >> 1
    let acc = 0
    let mb = 0
    for (let b = 0; b < B; b++) {
      acc += hist[b]
      if (acc >= half) {
        mb = b
        break
      }
    }
    const base = mn + (mb + 0.5) / sc
    // |v-base| 的 98.5 分位 → R 波幅值
    const maxDev = Math.max(mx - base, base - mn, 1)
    hist.fill(0, 0, B)
    for (let i = i0; i < i1; i++) hist[((Math.abs(v[i] - base) / maxDev) * (B - 1)) | 0]++
    const q = n * 0.985
    acc = 0
    let qb = B - 1
    for (let b = 0; b < B; b++) {
      acc += hist[b]
      if (acc >= q) {
        qb = b
        break
      }
    }
    const amp = Math.max(((qb + 1) / (B - 1)) * maxDev, 6)
    this.base = this._firstMeasure ? base : this.base + (base - this.base) * k
    if (!this.lockGain) {
      // 目标 R 波高度随条带高度自适应（下限 24px，上限 120px）
      const targetPx = Math.max(24, Math.min(120, (this._H || 200) * 0.3))
      const target = targetPx / amp
      this.gain = this._firstMeasure ? target : this.gain + (target - this.gain) * k
    }
    this._firstMeasure = false
  }

  /** 时间区间 [t0,t1] 的屏幕横向跨度；sweep 模式跨回绕点时拆为两段，scroll 模式裁剪到 [left,right] */
  _spans(t0, t1, xOf, pps, left, right, W, sweep) {
    const x0 = xOf(t0)
    const x1 = x0 + (t1 - t0) * pps
    if (!sweep) {
      const a = Math.max(left, x0)
      const b = Math.min(right, x1)
      return b > a ? [[a, b]] : []
    }
    if (x1 <= right + 0.5) return [[x0, Math.min(x1, right)]]
    return [
      [x0, right],
      [left, x1 - W],
    ]
  }

  _lowerBound(view, ts) {
    const { t, head, write } = view
    let lo = head
    let hi = write
    while (lo < hi) {
      const m = (lo + hi) >> 1
      if (t[m] < ts) lo = m + 1
      else hi = m
    }
    return lo
  }

  /**
   * 绘制一帧
   * @param tl    EcgTimeline（未冻结时推进其播放时钟）
   * @param nowMs performance.now()
   * @param st    { leadOff }
   */
  draw(tl, nowMs, st = {}) {
    const ctx = this.ctx
    const o = this.o
    const { w, h, dpr } = this
    if (w < 8 || h < 8) return
    const view = this.frozenView || tl
    if (!this.frozenView) tl.advance(nowMs)
    const { head, write, playT } = view
    const left = o.padL
    const right = w - o.padR
    const top = o.padT
    const bottom = h - o.padB
    const W = right - left
    const H = bottom - top
    // 等电位线置于 62% 高度：R 波向上占主要空间，充分利用条带
    const mid = top + H * 0.62
    this._H = H
    if (W < 8 || H < 8) return
    const sweep = o.sweep
    const pps = !sweep && o.windowSec > 0 ? W / o.windowSec : o.mmPerSec * PX_PER_MM
    const Wsec = W / pps
    const gapPx = sweep ? Math.max(14, pps * 0.16) : 0
    const tStart = playT - Wsec + gapPx / pps
    const valid = Number.isFinite(playT) && write > head

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = C.plot
    ctx.fillRect(0, 0, w, h)
    // 走纸模式的滚动网格依赖播放时钟：首帧数据未到时 playT 可能非有限值，退回 0（静止网格）
    if (o.grid !== 'none') this._grid(ctx, Number.isFinite(playT) ? playT : 0, pps, left, right, top, bottom, mid, sweep)

    if (!valid) {
      this._text(ctx, 'center', 'middle', `600 13px ${FONT}`, C.ink3, left + W / 2, mid, '等待心电数据…')
      return
    }

    let cursorX = left
    if (sweep) cursorX = left + ((((playT % Wsec) + Wsec) % Wsec) / Wsec) * W
    const xOf = (ts) => {
      let x = sweep ? cursorX - (playT - ts) * pps : right - (playT - ts) * pps
      if (sweep && x < left) x += W
      return x
    }
    const gain = this.gain
    const base = this.base
    const yTop = top - 3
    const yBot = bottom + 3
    const yOf = (val) => {
      const y = mid - (val - base) * gain
      return y < yTop ? yTop : y > yBot ? yBot : y
    }
    const fs = view.fs || 250
    const gapTol = 1.6 / fs
    const iStart = this._lowerBound(view, tStart)
    const iTraceStart = !sweep && iStart > head ? iStart - 1 : iStart

    // ---- 自适应增益 ----
    if (!this.frozenView && nowMs - this._lastMeasure > 160) {
      this._lastMeasure = nowMs
      this._measure(view, iStart, write)
    }

    // ---- 阴影带（体动伪影 / SOS） ----
    for (const b of view.bands) {
      if (b.t1 < tStart || b.t0 > playT) continue
      const art = b.bit === FLAG.ARTIFACT
      const spans = this._spans(Math.max(b.t0, tStart), Math.min(b.t1, playT), xOf, pps, left, right, W, sweep)
      if (!spans.length) continue
      for (const [x0, x1] of spans) {
        if (x1 - x0 < 1) continue
        ctx.fillStyle = art ? AMBER_BAND : RED_BAND
        ctx.fillRect(x0, top, x1 - x0, H)
        ctx.fillStyle = art ? AMBER_EDGE : RED_EDGE
        ctx.fillRect(x0, top, 1, H)
        if (x1 - x0 > 3) ctx.fillRect(x1 - 1, top, 1, H)
      }
      const s0 = spans[0]
      this._tag(ctx, s0[0] + 6, top + 6, art ? '体动伪影干扰' : 'SOS 紧急呼叫', art ? '#0b0b0b' : '#fff', art ? C.amber : C.red, right)
    }

    // ---- 断笔缺口（丢帧 / 断网 / 断流）：斜纹带，绝不插值 ----
    const drawGap = (g0, g1, text, color) => {
      if (g1 < tStart || g0 > playT) return
      for (const [x0, x1] of this._spans(Math.max(g0, tStart), Math.min(g1, playT), xOf, pps, left, right, W, sweep)) {
        const wd = x1 - x0
        if (wd < 1) continue
        ctx.fillStyle = hatchPattern(ctx, color)
        ctx.fillRect(x0, top, Math.max(wd, 1.5), H)
        if (text && wd > 150) this._tag(ctx, x0 + 6, bottom - 26, text, C.ink1, 'rgba(20,26,34,0.92)', x1 - 6)
      }
    }
    for (const g of view.gaps) {
      const sec = g.t1 - g.t0
      if (sec < 0.12 && !g.blocks) continue // 微小抖动不标注
      const text =
        sec >= 2 ? `断网缺口 ${sec.toFixed(0)} s` : g.blocks > 0 ? `丢帧 ${g.blocks} 块 · ${(sec * 1000).toFixed(0)} ms` : `信号中断 ${(sec * 1000).toFixed(0)} ms`
      drawGap(g.t0, g.t1, text, 'rgba(255,120,134,0.42)')
    }
    if (!this.frozenView && view.starved && Number.isFinite(view.newestT)) {
      drawGap(view.newestT, playT, '等待信号 · 链路中断', 'rgba(245,181,69,0.45)')
    }

    // ---- 迹线（先辉光层再主线层） ----
    const leadOff = !!st.leadOff
    const traceColor = leadOff ? '#71839a' : C.ecg
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    if (o.glow) {
      ctx.strokeStyle = leadOff ? 'rgba(113,131,154,0.16)' : C.ecgA18
      ctx.lineWidth = o.lineWidth * 3.2
      ctx.beginPath()
      this._trace(ctx, view, iTraceStart, write, xOf, yOf, left, dpr, pps, gapTol)
      ctx.stroke()
    }
    ctx.strokeStyle = traceColor
    ctx.lineWidth = o.lineWidth
    ctx.beginPath()
    this._trace(ctx, view, iTraceStart, write, xOf, yOf, left, dpr, pps, gapTol)
    ctx.stroke()

    // ---- R 波打点 ----
    if (o.beats && view.beats.length && !leadOff) {
      ctx.fillStyle = '#c3ffd6'
      const { beats } = view
      let bi = this._beatStart(beats, tStart)
      for (; bi < beats.length; bi++) {
        const tb = beats[bi]
        if (tb > playT) break
        const idx = this._lowerBound(view, tb)
        if (idx >= write) continue
        ctx.beginPath()
        ctx.arc(xOf(view.t[idx]), yOf(view.v[idx]) - 7, 2.1, 0, Math.PI * 2)
        ctx.fill()
      }
    }

    // ---- 事件标记 ----
    if (o.markers && view.markers.length) {
      for (const m of view.markers) {
        if (m.t < tStart || m.t > playT) continue
        const x = xOf(m.t)
        if (m.kind === 'symptom') {
          ctx.strokeStyle = '#9cc7ff'
          ctx.lineWidth = 1.5
          ctx.beginPath()
          ctx.moveTo(x, top)
          ctx.lineTo(x, top + 34)
          ctx.stroke()
          ctx.fillStyle = '#338ced'
          ctx.beginPath()
          ctx.moveTo(x, top + 3)
          ctx.lineTo(x + 30, top + 10)
          ctx.lineTo(x, top + 17)
          ctx.closePath()
          ctx.fill()
          this._text(ctx, 'left', 'middle', `600 11px ${FONT}`, '#cfe4ff', x + 34, top + 11, '症状打标')
        } else {
          ctx.fillStyle =
            m.severity === 'critical' || m.severity === 'high' ? C.red : m.severity === 'warn' ? C.amber : C.info
          ctx.beginPath()
          ctx.moveTo(x, top + 2)
          ctx.lineTo(x - 5, top + 11)
          ctx.lineTo(x + 5, top + 11)
          ctx.closePath()
          ctx.fill()
        }
      }
    }

    // ---- 扫描游标 ----
    if (sweep && !this.frozenView) {
      ctx.fillStyle = 'rgba(233,239,247,0.7)'
      ctx.fillRect(cursorX - 0.5, top, 1, H)
      ctx.fillStyle = C.ink1
      ctx.beginPath()
      ctx.moveTo(cursorX - 5, top)
      ctx.lineTo(cursorX + 5, top)
      ctx.lineTo(cursorX, top + 6)
      ctx.closePath()
      ctx.fill()
    }

    if (leadOff && this.o.grid === 'full' && Math.floor(nowMs / 600) % 2 === 0) {
      this._tag(ctx, left + W / 2 - 58, mid - 26, '导联脱落 / 无信号', '#fff', C.red, right)
    }
  }

  _beatStart(beats, tStart) {
    let lo = 0
    let hi = beats.length
    while (lo < hi) {
      const m = (lo + hi) >> 1
      if (beats[m] < tStart) lo = m + 1
      else hi = m
    }
    return lo
  }

  /** 迹线路径（委托给独立的 tracePath，回放渲染器复用同一算法） */
  _trace(ctx, view, i0, i1, xOf, yOf, left, dpr, pps, gapTol) {
    const { t, v } = view
    tracePath(ctx, t, v, i0, i1, i0 > view.head ? i0 : view.head + 1, xOf, yOf, left, dpr, pps, view.fs || 250, gapTol)
  }

  _grid(ctx, playT, pps, left, right, top, bottom, mid, sweep) {
    const mm = PX_PER_MM
    const full = this.o.grid === 'full'
    const stepX = 0.04 * pps
    // 步长非法（宽度为 0 / NaN）时不画竖线，并给所有循环加上迭代上界，杜绝死循环
    const okX = Number.isFinite(stepX) && stepX > 0
    const maxN = okX ? Math.ceil((right - left) / stepX) + 6 : 0
    ctx.lineWidth = 1 / this.dpr
    const vline = (x) => {
      ctx.moveTo(x, top)
      ctx.lineTo(x, bottom)
    }

    // 滚动模式：以 0.04 s 为格距单位 u = playT/0.04，q = 整数部分，f = 小数部分（相位）
    let q = 0
    let f = 0
    if (!sweep) {
      const u = playT / 0.04
      q = Math.floor(u)
      f = u - q
    }

    // 细线
    ctx.strokeStyle = full ? GRID_FINE : GRID_FINE_MINI
    ctx.beginPath()
    if (sweep) {
      for (let x = left; x <= right && okX; x += stepX) vline(x)
      if (full) {
        const y0 = mid - Math.ceil((mid - top) / mm) * mm
        for (let y = y0; y <= bottom; y += mm) {
          ctx.moveTo(left, y)
          ctx.lineTo(right, y)
        }
      }
    } else {
      // 第 n 条细线位于 x = right − (f + n)·stepX，其中 n ≡ q (mod 5) 的为粗线
      for (let n = 0; n <= maxN; n++) {
        const x = right - (f + n) * stepX
        if (x < left) break
        if (((n - q) % 5 + 5) % 5 !== 0) vline(x)
      }
      if (full) {
        const y0 = mid - Math.ceil((mid - top) / mm) * mm
        for (let y = y0; y <= bottom; y += mm) {
          ctx.moveTo(left, y)
          ctx.lineTo(right, y)
        }
      }
    }
    ctx.stroke()

    // 粗线
    ctx.strokeStyle = full ? GRID_BOLD : GRID_BOLD_MINI
    ctx.beginPath()
    if (sweep) {
      for (let x = left; x <= right && okX; x += stepX * 5) vline(x)
    } else {
      for (let n = ((q % 5) + 5) % 5; n <= maxN; n += 5) {
        const x = right - (f + n) * stepX
        if (x < left) break
        vline(x)
      }
    }
    if (full) {
      for (let y = mid; y <= bottom; y += mm * 5) {
        ctx.moveTo(left, y)
        ctx.lineTo(right, y)
      }
      for (let y = mid - mm * 5; y >= top; y -= mm * 5) {
        ctx.moveTo(left, y)
        ctx.lineTo(right, y)
      }
    }
    ctx.stroke()
  }

  _text(ctx, align, baseline, font, color, x, y, text) {
    ctx.font = font
    ctx.textAlign = align
    ctx.textBaseline = baseline
    ctx.fillStyle = color
    ctx.fillText(text, x, y)
  }

  _tag(ctx, x, y, text, fg, bg, limitRight) {
    ctx.font = `600 11px ${FONT}`
    const w = ctx.measureText(text).width + 12
    const h = 18
    let x0 = x
    if (limitRight != null && x0 + w > limitRight) x0 = Math.max(0, limitRight - w)
    ctx.fillStyle = bg
    ctx.beginPath()
    ctx.moveTo(x0 + 3, y)
    ctx.lineTo(x0 + w - 3, y)
    ctx.quadraticCurveTo(x0 + w, y, x0 + w, y + 3)
    ctx.lineTo(x0 + w, y + h - 3)
    ctx.quadraticCurveTo(x0 + w, y + h, x0 + w - 3, y + h)
    ctx.lineTo(x0 + 3, y + h)
    ctx.quadraticCurveTo(x0, y + h, x0, y + h - 3)
    ctx.lineTo(x0, y + 3)
    ctx.quadraticCurveTo(x0, y, x0 + 3, y)
    ctx.closePath()
    ctx.fill()
    ctx.fillStyle = fg
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillText(text, x0 + 6, y + h / 2 + 0.5)
  }
}
