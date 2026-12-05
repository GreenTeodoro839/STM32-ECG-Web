<script setup>
/* 双轨事件回放渲染器
   上轨：10 s 标准心电纸波形（缩放 / 拖动 / 卡尺测间期 / R 波标注 / 事件时刻标记）
   下轨：25 Hz × 4 s 三轴合加速度包络（g），与上轨共享时间轴；标注失重谷与撞击峰值
   时间约定：samples 覆盖事件前后各 5 s（PROTOCOL §4.5），事件时刻位于窗口中点；
            加速度窗口同样以事件时刻为中心。 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Icon from '../ui/Icon.vue'
import { PX_PER_MM, tracePath } from '../../core/EcgRenderer'
import { detectAll } from '../../core/RDetector'
import { C, FONT, SERIES } from '../../core/colors'

const props = defineProps({
  data: { type: Object, default: null },
  compact: { type: Boolean, default: false },
})
const emit = defineEmits(['measure'])

/** 触屏设备：没有滚轮，提示文案改为按钮缩放 */
const coarse = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches

const wrapEl = ref(null)
const ecgEl = ref(null)
const accEl = ref(null)
const axisEl = ref(null)
const zoom = ref(1)
const start = ref(0) // 视窗起点（秒）
const cal = ref(null) // 卡尺 { a, b }（秒，相对窗口起点）
const measure = ref(false) // 测量模式：拖动设置卡尺；关闭时拖动为平移
const hover = ref(null)

const PADL = 8
const PADR = 8
let tArr = null
let beats = []
let accT0 = 0
let accMarks = null
let geom = null
let ro = null
let drag = null
let yLo = 0
let yHi = 4095

const hasAcc = () => Array.isArray(props.data?.acc_mag_g) && props.data.acc_mag_g.length > 0
const dur = () => (tArr ? tArr.length / props.data.fs : 10)
const span = () => dur() / zoom.value
const pps = () => geom.plotW / span()
const xOf = (t) => PADL + (t - start.value) * pps()
const eventT = () => dur() / 2

function lowerBound(t) {
  let lo = 0
  let hi = tArr.length
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (tArr[m] < t) lo = m + 1
    else hi = m
  }
  return lo
}

/* ------------------------------------------------------------ 布局与绘制 */

function layout() {
  const wrap = wrapEl.value
  if (!wrap) return
  const w = wrap.clientWidth
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const rows = [
    [ecgEl.value, props.compact ? 132 : 232],
  ]
  if (hasAcc()) rows.push([accEl.value, props.compact ? 92 : 138])
  rows.push([axisEl.value, 22])
  for (const [el, h] of rows) {
    el.width = Math.max(1, Math.round(w * dpr))
    el.height = Math.round(h * dpr)
    el.style.height = `${h}px`
  }
  geom = { w, dpr, plotW: w - PADL - PADR }
  draw()
}

function grid(ctx, W, H, mid) {
  const p = pps()
  const step = 0.04 * p
  const mm = PX_PER_MM
  const bold = []
  ctx.lineWidth = 1 / geom.dpr
  ctx.strokeStyle = 'rgba(255,255,255,0.045)'
  ctx.beginPath()
  for (let k = Math.ceil(start.value / 0.04); k * 0.04 <= start.value + span(); k++) {
    if (k % 5 === 0) {
      bold.push(k)
      continue
    }
    const x = xOf(k * 0.04)
    ctx.moveTo(x, 0)
    ctx.lineTo(x, H)
  }
  const y0 = mid - Math.ceil((mid - 0) / mm) * mm
  for (let y = y0; y <= H; y += mm) {
    ctx.moveTo(PADL, y)
    ctx.lineTo(W, y)
  }
  ctx.stroke()
  ctx.strokeStyle = 'rgba(255,255,255,0.11)'
  ctx.beginPath()
  for (const k of bold) {
    const x = xOf(k * 0.04)
    ctx.moveTo(x, 0)
    ctx.lineTo(x, H)
  }
  for (let y = mid; y <= H; y += mm * 5) {
    ctx.moveTo(PADL, y)
    ctx.lineTo(W, y)
  }
  for (let y = mid - mm * 5; y >= 0; y -= mm * 5) {
    ctx.moveTo(PADL, y)
    ctx.lineTo(W, y)
  }
  ctx.stroke()
}

function label(ctx, x, y, text, fg, bg, align = 'left') {
  ctx.font = `600 11px ${FONT}`
  const w = ctx.measureText(text).width + 10
  const h = 17
  let x0 = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x
  x0 = Math.max(PADL, Math.min(geom.w - PADR - w, x0))
  ctx.fillStyle = bg
  ctx.beginPath()
  ctx.roundRect ? ctx.roundRect(x0, y, w, h, 3) : ctx.rect(x0, y, w, h)
  ctx.fill()
  ctx.fillStyle = fg
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, x0 + 5, y + h / 2 + 0.5)
}

function drawCalipers(ctx, H) {
  const c = cal.value
  if (!c) return
  const xa = xOf(Math.min(c.a, c.b))
  const xb = xOf(Math.max(c.a, c.b))
  ctx.fillStyle = 'rgba(39,211,242,0.14)'
  ctx.fillRect(xa, 0, xb - xa, H)
  ctx.strokeStyle = C.cyan
  ctx.lineWidth = 1.2
  for (const x of [xa, xb]) {
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, H)
    ctx.stroke()
    ctx.fillStyle = C.cyan
    ctx.beginPath()
    ctx.moveTo(x - 6, 0)
    ctx.lineTo(x + 6, 0)
    ctx.lineTo(x, 8)
    ctx.closePath()
    ctx.fill()
  }
}

function drawEcg() {
  const el = ecgEl.value
  if (!el || !tArr || !geom) return
  const ctx = el.getContext('2d')
  const { dpr, w: W } = geom
  const H = el.height / dpr
  const fs = props.data.fs
  const V = props.data.samples
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = C.plot
  ctx.fillRect(0, 0, W, H)
  const top = 20
  const bot = H - 12
  const mid = (top + bot) / 2
  const range = yHi - yLo || 1
  const yOf = (v) => {
    const y = top + (1 - (v - yLo) / range) * (bot - top)
    return y < 2 ? 2 : y > H - 2 ? H - 2 : y
  }
  ctx.save()
  ctx.beginPath()
  ctx.rect(PADL, 0, geom.plotW, H)
  ctx.clip()
  grid(ctx, W, H, mid)

  // 事件时刻标记
  const xe = xOf(eventT())
  ctx.strokeStyle = 'rgba(245,181,69,0.85)'
  ctx.setLineDash([4, 4])
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(xe, 0)
  ctx.lineTo(xe, H)
  ctx.stroke()
  ctx.setLineDash([])

  const i0 = Math.max(1, lowerBound(start.value - 0.05))
  const i1 = lowerBound(start.value + span() + 0.05)
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  ctx.strokeStyle = 'rgba(46,230,107,0.18)'
  ctx.lineWidth = 5.5
  ctx.beginPath()
  tracePath(ctx, tArr, V, i0, i1, i0, xOf, yOf, PADL, dpr, pps(), fs, 0.01)
  ctx.stroke()
  ctx.strokeStyle = C.ecg
  ctx.lineWidth = 1.8
  ctx.beginPath()
  tracePath(ctx, tArr, V, i0, i1, i0, xOf, yOf, PADL, dpr, pps(), fs, 0.01)
  ctx.stroke()

  // R 波标注
  ctx.fillStyle = '#c3ffd6'
  for (const b of beats) {
    if (b < start.value || b > start.value + span()) continue
    const i = lowerBound(b)
    ctx.beginPath()
    ctx.arc(xOf(b), yOf(V[i]) - 7, 2.2, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()

  label(ctx, xe + 6, 4, '事件触发 0 s', '#0b0b0b', C.amber)
  ctx.fillStyle = C.ink3
  ctx.font = `600 11px ${FONT}`
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillText(`ECG · ${fs} Hz · 前后各 5 s`, PADL + 6, 12)

  drawCalipers(ctx, H)

  if (hover.value != null && drag?.kind !== 'new') {
    const x = xOf(hover.value)
    if (x >= PADL && x <= W - PADR) {
      ctx.strokeStyle = 'rgba(233,239,247,0.35)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, H)
      ctx.stroke()
    }
  }
}

function drawAcc() {
  const el = accEl.value
  if (!el || !geom) return
  const { dpr, w: W } = geom
  const ctx = el.getContext('2d')
  const H = el.height / dpr
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = C.plot
  ctx.fillRect(0, 0, W, H)
  if (!hasAcc()) return
  const acc = props.data.acc_mag_g
  const afs = props.data.acc_fs || 25
  const top = 22
  const bot = H - 12
  const yMax = Math.max(4, Math.max(...acc) * 1.15)
  const yOf = (g) => top + (1 - g / yMax) * (bot - top)

  ctx.save()
  ctx.beginPath()
  ctx.rect(PADL, 0, geom.plotW, H)
  ctx.clip()
  // 失重相（谷值 → 撞击）琥珀带；撞击后静止相灰带
  if (accMarks) {
    ctx.fillStyle = 'rgba(245,181,69,0.14)'
    ctx.fillRect(xOf(accMarks.tValley - 0.12), top, xOf(accMarks.tPeak) - xOf(accMarks.tValley - 0.12), bot - top)
    ctx.fillStyle = 'rgba(154,184,220,0.07)'
    ctx.fillRect(xOf(accMarks.tPeak + 0.25), top, xOf(accT0 + acc.length / afs) - xOf(accMarks.tPeak + 0.25), bot - top)
  }
  // 1 g 参考线
  ctx.strokeStyle = 'rgba(154,184,220,0.35)'
  ctx.setLineDash([4, 4])
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(PADL, yOf(1))
  ctx.lineTo(W - PADR, yOf(1))
  ctx.stroke()
  ctx.setLineDash([])

  // 包络折线
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  ctx.strokeStyle = SERIES.motion
  ctx.lineWidth = 2
  ctx.beginPath()
  for (let i = 0; i < acc.length; i++) {
    const x = xOf(accT0 + i / afs)
    const y = yOf(acc[i])
    if (i === 0) ctx.moveTo(x, y)
    else ctx.lineTo(x, y)
  }
  ctx.stroke()
  ctx.restore()

  ctx.fillStyle = C.ink3
  ctx.font = `600 11px ${FONT}`
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillText(`合加速度 |a| · ${afs} Hz · g`, PADL + 6, 12)

  if (accMarks) {
    const { iPeak, iValley } = accMarks
    // 失重谷（空心）；标签默认在点的下方，靠近轨道底部时改画在上方，避免被裁切
    const xv = xOf(accMarks.tValley)
    const yv = yOf(acc[iValley])
    ctx.strokeStyle = C.amber
    ctx.lineWidth = 2
    ctx.fillStyle = C.plot
    ctx.beginPath()
    ctx.arc(xv, yv, 4.5, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
    label(ctx, xv, yv + 27 > H ? yv - 27 : yv + 10, `失重谷 ${acc[iValley].toFixed(2)} g`, '#0b0b0b', C.amber, 'center')
    // 撞击峰（实心）
    const xp = xOf(accMarks.tPeak)
    ctx.fillStyle = C.red
    ctx.beginPath()
    ctx.arc(xp, yOf(acc[iPeak]), 4.5, 0, Math.PI * 2)
    ctx.fill()
    label(ctx, xp, 4, `撞击 ${acc[iPeak].toFixed(2)} g`, '#fff', C.red, 'center')
  }
  drawCalipers(ctx, H)
}

function drawAxis() {
  const el = axisEl.value
  if (!el || !geom) return
  const { dpr, w: W } = geom
  const ctx = el.getContext('2d')
  const H = el.height / dpr
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, W, H)
  const s = span()
  // 刻度步长随像素密度自适应：相邻刻度标签间距不小于约 52px（窄屏 / 缩放时刻度变稀）
  const step = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10].find((k) => k * pps() >= 52) ?? 10
  ctx.font = `600 11px ${FONT}`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  const e0 = eventT()
  for (let v = Math.ceil(start.value / step) * step; v <= start.value + s + 1e-9; v += step) {
    const rel = v - e0
    const x = xOf(v)
    const isEv = Math.abs(rel) < 1e-6
    ctx.fillStyle = isEv ? C.amber : C.ink3
    const txt = isEv ? '事件 0 s' : `${rel > 0 ? '+' : ''}${Math.round(rel * 100) / 100} s`
    ctx.fillText(txt, Math.max(PADL + 16, Math.min(W - PADR - 16, x)), H / 2)
  }
}

function draw() {
  drawEcg()
  drawAcc()
  drawAxis()
}

/* ------------------------------------------------------------ 交互 */

function tOf(e) {
  const el = e.currentTarget
  const r = el.getBoundingClientRect()
  return start.value + (e.clientX - r.left - PADL) / pps()
}

function setCal(c) {
  cal.value = c
  const d = props.data
  if (!c || !d) {
    emit('measure', null)
    return
  }
  const ms = Math.abs(c.b - c.a) * 1000
  emit('measure', { a: Math.min(c.a, c.b), b: Math.max(c.a, c.b), ms, bpm: ms > 120 ? Math.round(60000 / ms) : null })
}

function onDown(e) {
  if (!tArr) return
  const t = tOf(e)
  drag = null
  if (cal.value) {
    const r = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - r.left
    if (Math.abs(x - xOf(cal.value.a)) < 10) drag = { kind: 'a' }
    else if (Math.abs(x - xOf(cal.value.b)) < 10) drag = { kind: 'b' }
  }
  if (!drag) {
    if (measure.value) {
      drag = { kind: 'new' }
      const c = { a: t, b: t }
      cal.value = c
      drag.c = c
    } else drag = { kind: 'pan', x: e.clientX, start0: start.value }
  }
  e.currentTarget.setPointerCapture?.(e.pointerId)
  e.preventDefault()
}

function onMove(e) {
  if (!tArr) return
  const t = tOf(e)
  hover.value = t
  if (!drag) return
  if (drag.kind === 'pan') {
    const d = dur()
    const ns = span()
    start.value = Math.max(0, Math.min(d - ns, drag.start0 - ((e.clientX - drag.x) / geom.plotW) * ns))
  } else if (drag.kind === 'new') drag.c.b = t
  else if (drag.kind === 'a' || drag.kind === 'b') {
    cal.value = { ...cal.value, [drag.kind]: t }
    drag.c = cal.value
  }
  draw()
}

function onUp() {
  if (drag?.kind === 'new') {
    // 轻点：若几乎未拖动，则吸附到最近的 R 波作为第一卡尺
    const c = drag.c
    if (Math.abs(c.b - c.a) < 0.04) {
      const t = (c.a + c.b) / 2
      let best = null
      for (const b of beats) if (!best || Math.abs(b - t) < Math.abs(best - t)) best = b
      if (best != null) {
        cal.value = { a: best, b: best }
      }
    }
    setCal(cal.value)
  } else if (drag) setCal(cal.value)
  drag = null
}

function onLeave() {
  hover.value = null
  draw()
}

function onWheel(e) {
  if (!tArr) return
  const t = tOf(e)
  const d = dur()
  const s0 = span()
  const ns = Math.max(d / 16, Math.min(d, s0 * (e.deltaY > 0 ? 1.3 : 1 / 1.3)))
  start.value = Math.max(0, Math.min(d - ns, t - ((t - start.value) / s0) * ns))
  zoom.value = d / ns
  draw()
  e.preventDefault()
}

function zoomBtn(factor) {
  const d = dur()
  const s0 = span()
  const ns = Math.max(d / 16, Math.min(d, s0 / factor))
  const c = start.value + s0 / 2
  start.value = Math.max(0, Math.min(d - ns, c - ns / 2))
  zoom.value = d / ns
  draw()
}

function reset() {
  zoom.value = 1
  start.value = 0
  draw()
}

const clearCal = () => setCal(null)

/* ------------------------------------------------------------ 生命周期 */

function load() {
  const d = props.data
  zoom.value = 1
  start.value = 0
  drag = null
  setCal(null)
  if (!d || !Array.isArray(d.samples) || !d.samples.length) {
    tArr = null
    beats = []
    accMarks = null
    return
  }
  const n = d.samples.length
  tArr = new Float64Array(n)
  let mn = Infinity
  let mx = -Infinity
  for (let i = 0; i < n; i++) {
    tArr[i] = i / d.fs
    const v = d.samples[i]
    if (v < mn) mn = v
    if (v > mx) mx = v
  }
  const pad = Math.max(40, (mx - mn) * 0.14)
  yLo = mn - pad
  yHi = mx + pad
  try {
    beats = detectAll(tArr, d.samples, n, d.fs)
  } catch {
    beats = []
  }
  accMarks = null
  if (hasAcc()) {
    const acc = d.acc_mag_g
    const afs = d.acc_fs || 25
    accT0 = eventT() - acc.length / afs / 2
    let iPeak = 0
    for (let i = 1; i < acc.length; i++) if (acc[i] > acc[iPeak]) iPeak = i
    let iValley = iPeak
    for (let i = 0; i < iPeak; i++) if (acc[i] < acc[iValley]) iValley = i
    accMarks = { iPeak, iValley, tPeak: accT0 + iPeak / afs, tValley: accT0 + iValley / afs }
  }
  layout()
}

watch(() => props.data, load, { immediate: false })

onMounted(() => {
  load()
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => layout())
    ro.observe(wrapEl.value)
  }
})
onBeforeUnmount(() => ro?.disconnect())

defineExpose({ reset, beatCount: () => beats.length, accMarks: () => accMarks })
</script>

<template>
  <div class="rp" :class="{ compact }">
    <div v-if="!data || !data.samples?.length" class="rp-empty">
      <Icon name="activity" :size="22" />
      {{ data ? '该事件无波形数据' : '正在加载回放数据…' }}
    </div>
    <div v-else ref="wrapEl" class="rp-wrap">
      <canvas ref="ecgEl" class="rp-canvas ecg" @pointerdown="onDown" @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp" @pointerleave="onLeave" @wheel="onWheel" />
      <canvas v-if="hasAcc()" ref="accEl" class="rp-canvas acc" @pointerdown="onDown" @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp" @pointerleave="onLeave" @wheel="onWheel" />
      <canvas ref="axisEl" class="rp-canvas axis" />

      <div class="rp-tools">
        <button type="button" class="icon-btn" title="放大" aria-label="放大" @click="zoomBtn(1.5)"><Icon name="zoom-in" :size="16" /></button>
        <button type="button" class="icon-btn" title="缩小" aria-label="缩小" @click="zoomBtn(1 / 1.5)"><Icon name="zoom-out" :size="16" /></button>
        <button type="button" class="icon-btn" title="复位视图" aria-label="复位视图" @click="reset"><Icon name="scan" :size="16" /></button>
        <button type="button" class="icon-btn" :class="{ 'is-on': measure }" title="测量模式：在波形上拖动设置卡尺" :aria-pressed="measure" aria-label="测量模式" @click="measure = !measure">
          <Icon name="ruler" :size="16" />
        </button>
        <button v-if="cal" type="button" class="icon-btn" title="清除卡尺" aria-label="清除卡尺" @click="clearCal"><Icon name="trash" :size="16" /></button>
      </div>

      <div class="rp-hint tnum">
        <span v-if="zoom > 1.01">×{{ zoom.toFixed(1) }}</span>
        <span>{{ measure ? '测量模式 · 拖动设置卡尺' : coarse ? '拖动平移 · 按钮缩放' : '拖动平移 · 滚轮缩放' }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.rp {
  position: relative;
  min-width: 0;
}

.rp-wrap {
  position: relative;
  min-width: 0;
}

.rp-canvas {
  display: block;
  width: 100%;
  touch-action: none;
  cursor: crosshair;
}

.rp-canvas.acc {
  margin-top: 6px;
}

.rp-canvas.axis {
  cursor: default;
  touch-action: auto;
}

.rp-tools {
  position: absolute;
  top: 26px;
  right: 14px;
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--r-sm);
  background: rgba(21, 22, 26, 0.88);
  border: 1px solid var(--line-1);
}

.rp-tools .icon-btn {
  width: 26px;
  height: 26px;
}

.rp-tools :deep(.icon) {
  margin: 0 auto;
}

.rp-hint {
  position: absolute;
  top: 26px;
  left: 14px;
  display: flex;
  gap: 8px;
  font-size: 11px;
  color: var(--ink-3);
  pointer-events: none;
}

.rp-empty {
  height: 180px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--ink-3);
  font-size: 12.5px;
  border-radius: var(--r-sm);
  background: var(--plot);
}

/* 紧凑模式（手机端）：工具栏移到波形下方并放大到触控尺寸，不遮挡波形 */
.rp.compact .rp-tools {
  position: static;
  justify-content: flex-end;
  margin-top: 4px;
  padding: 0;
  background: none;
  border: 0;
  border-radius: 0;
}

.rp.compact .rp-tools .icon-btn {
  width: 44px;
  height: 44px;
  border: 1px solid var(--line-2);
  background: var(--bg-2);
  border-radius: var(--r-sm);
}

.rp.compact .rp-hint {
  position: static;
  align-self: center;
  margin-left: 2px;
  margin-right: auto;
}

.rp.compact .rp-wrap {
  display: flex;
  flex-direction: column;
}
</style>
