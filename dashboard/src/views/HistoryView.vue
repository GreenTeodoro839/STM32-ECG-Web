<script setup>
/* 历史回溯与临床报告（/#/history/:id）
   工具条（床位 · 时间跨度 · 手动刷新 · 导出 CSV · 打印报告）
     → 统计摘要 → 三轨联动趋势（心率 / 温度·湿度 / 体动强度：共享时间轴、十字准星、同步缩放）
     → 完整事件记录表
   SDRAM 补传段：折线按点着色为青色 + 青色色带二次编码；统计补传点数、段数与数据完整率。
   演示模式与真实后端共用同一套逻辑（api 代理按模式切换实现）。 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import Icon from '../components/ui/Icon.vue'
import ChartCard from '../components/ui/ChartCard.vue'
import EventTable from '../components/history/EventTable.vue'
import PrintReport from '../components/history/PrintReport.vue'
import EmptyDeviceState from '../components/devices/EmptyDeviceState.vue'
import { useCurrentDevice } from '../composables/useCurrentDevice'
import { acquireDevice } from '../stores/streams'
import { getRt } from '../stores/runtime'
import { state, topSeverityOf } from '../stores/registry'
import { switchMode } from '../stores/boot'
import { setScope } from '../stores/alarm'
import { toast, toastError } from '../stores/toast'
import { useChart } from '../lib/echarts'
import { DARK, LIGHT, backfillAreas, buildHistoryOption } from '../lib/historyChart'
import { buildSeries, summarize } from '../core/TrendBuffer'
import { api, downloadBlob } from '../api/index'
import { fmtClock, fmtDateTime, fmtDur, fmtInt, fmtNum, isNum, postureLabel, rhythmInfo, sevRank } from '../core/format'

const RANGES = [
  { min: 15, label: '15 分钟' },
  { min: 60, label: '1 小时' },
  { min: 360, label: '6 小时' },
  { min: 1440, label: '24 小时' },
]
const SERIES_OPT = { maxPoints: 4000, gapMs: 2500 }
const SEV_KEYS = ['critical', 'high', 'warn']

const { id, snap, goto } = useCurrentDevice()
const noDevices = computed(() => state.booted && state.order.length === 0)

/* ------------------------------------------------------------ 实时流
   顶栏链路胶囊、报警声域与趋势图实时尾行都依赖单床流；离开页面时释放 */
let release = null
function attach(v) {
  release?.()
  release = null
  if (!v) {
    setScope([])
    return
  }
  release = acquireDevice(v)
  setScope([v])
}

/* ------------------------------------------------------------ 页面状态 */
const el = ref(null)
const chart = useChart(el)
const rows = shallowRef([])
const events = shallowRef([])
const stats = shallowRef(null)
const win = shallowRef({ from: NaN, to: NaN })
const range = ref(60)
const loading = ref(false)
const reloading = ref(false)
const asOf = ref(null)
const exporting = ref(false)
const showTable = ref(false)
const zoomed = ref(false)
const zoomSpan = ref('')
const hovering = ref(false)
const tableRows = shallowRef([])
const report = ref(null)
let lastBuilt = null
let seq = 0
let timer = 0
let bfTimer = 0
let relabelTimer = 0
let lastZoomAt = 0
const zoom = { start: 0, end: 100 }

/** 报警阈值（设备上报 Reported 优先） */
const thr = computed(() => {
  const sh = state.devices[id.value]?.config_shadow
  const c = sh?.reported ?? sh?.desired ?? {}
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : undefined)
  return { lo: Number(c.thr_low) || 50, hi: Number(c.thr_high) || 120, tempHigh: num(c.temp_high), humiHigh: num(c.humi_high) }
})

const rangeLabel = computed(() => RANGES.find((r) => r.min === range.value)?.label ?? '')
const online = computed(() => snap.value?.online !== false)
const demo = computed(() => state.mode === 'demo')
/** 最近一次加载失败的原因：'backend'（监护后端不可达）| 'error'（接口报错）| null（成功） */
const loadFail = ref(null)
const loadErrMsg = ref('')

/** 取“更新”的事件版本（已确认 > 已结束 > 时间戳更晚） */
function fresher(a, b) {
  if (!a) return b
  if (!b) return a
  const ka = (a.ack_by ? 2 : 0) + (isNum(a.t_end_ms) ? 1 : 0)
  const kb = (b.ack_by ? 2 : 0) + (isNum(b.t_end_ms) ? 1 : 0)
  if (ka !== kb) return ka > kb ? a : b
  return (a.ack_at_ms ?? a.t_end_ms ?? 0) >= (b.ack_at_ms ?? b.t_end_ms ?? 0) ? a : b
}

/** 拉取的事件 + 实时流后续推送/更新的事件（限定在时间窗口内） */
const eventsAll = computed(() => {
  const base = events.value
  const reg = state.events[id.value]
  if (!reg?.length) return base
  const w = win.value
  const map = new Map()
  for (const e of base) map.set(e.id, e)
  let changed = false
  for (const e of reg) {
    const t = e?.t_start_ms
    if (!isNum(t) || t < w.from || t > w.to) continue
    const best = fresher(map.get(e.id), e)
    if (best !== map.get(e.id)) {
      map.set(e.id, best)
      changed = true
    }
  }
  return changed ? [...map.values()] : base
})

/* ------------------------------------------------------------ 数据加载 */
async function load({ silent = false } = {}) {
  const dev = id.value
  if (!dev) return
  const my = ++seq
  const min = range.value
  const to = Date.now()
  const from = to - min * 60000
  if (silent) reloading.value = true
  else loading.value = true
  try {
    const [v, e] = await Promise.all([api.vitals(dev, { from, to, limit: min * 60 + 120 }), api.events(dev, { from, to, limit: 1000 })])
    if (my !== seq) return
    rows.value = Array.isArray(v) ? v : []
    events.value = Array.isArray(e) ? e : []
    win.value = { from, to }
    asOf.value = Date.now()
    loadFail.value = null
    loadErrMsg.value = ''
    rebuild()
  } catch (err) {
    if (my !== seq) return
    // 区分「后端不可达」与「接口报错」：前者不该被误读成该时段没有数据
    loadFail.value = state.backend === 'down' ? 'backend' : 'error'
    loadErrMsg.value = err?.message || String(err ?? '未知错误')
    if (!silent) toastError(err, loadFail.value === 'backend' ? '监护后端不可达，历史数据未加载' : '历史数据加载失败')
  } finally {
    if (my === seq) {
      loading.value = false
      reloading.value = false
    }
  }
}

function setRange(min) {
  if (range.value === min) return
  range.value = min
  zoom.start = 0
  zoom.end = 100
  zoomed.value = false
  zoomSpan.value = ''
  lastZoomAt = 0
  load()
}

/** 历史行 + 实时流尾行（WS telemetry，晚于最后一次拉取的数据） */
function mergedRows() {
  const base = rows.value
  const tail = getRt(id.value).trend.live
  if (!tail.length) return base
  const last = base.length ? base[base.length - 1].t_ms : -Infinity
  const out = []
  for (const r of tail) if (r.t_ms > last) out.push(r)
  return out.length ? base.concat(out) : base
}

/** 在 summarize 基础上补充：完整率、越限占比、补传段数与时长 */
function enrich(s, rs) {
  const w = win.value
  const lo = Number.isFinite(s.firstMs) ? Math.max(s.firstMs, w.from) : NaN
  const hi = Number.isFinite(s.lastMs) ? (online.value ? Math.max(s.lastMs, Date.now()) : s.lastMs) : NaN
  s.expected = lo === lo && hi === hi ? Math.floor((hi - lo) / 1000) + 1 : 0
  s.complete = s.expected > 0 ? Math.min(1, s.n / s.expected) : NaN
  const tl = thr.value.lo
  const th = thr.value.hi
  let out = 0
  let segs = 0
  let segSec = 0
  let inSeg = false
  for (const r of rs) {
    const h = r.hr
    if (isNum(h) && h > 0 && (h < tl || h > th)) out++
    if (r.source === 'backfill') {
      if (!inSeg) segs++
      inSeg = true
      segSec++
    } else inSeg = false
  }
  s.outN = out
  s.outPct = s.hrN ? out / s.hrN : NaN
  s.segs = segs
  s.segSec = segSec
  s.backPct = s.n ? s.backfill / s.n : NaN
  return s
}

/* ------------------------------------------------------------ 图表 */
function eventMarks() {
  const out = []
  for (const e of eventsAll.value) {
    if (sevRank(e.severity) >= 2 && isNum(e.t_start_ms)) out.push({ t: e.t_start_ms, sev: e.severity })
  }
  return out
}

function build(all) {
  return {
    all,
    series: {
      hr: buildSeries(all, 'hr', SERIES_OPT),
      temp: buildSeries(all, 'temp_c', SERIES_OPT),
      humi: buildSeries(all, 'humi_pct', SERIES_OPT),
      motion: buildSeries(all, 'motion_score', SERIES_OPT),
    },
    evMarks: eventMarks(),
  }
}

/** 补传色带：宽度达到「当前可见窗口」的 8% 以上时加文字标注（放大后较窄的段也会标注） */
function decorateAreas() {
  const all = lastBuilt.all
  if (!all?.length) return []
  const visible = Math.min(1, Math.max(0.001, (zoom.end - zoom.start) / 100))
  // 判定条件：段宽 / 可见窗口宽 ≥ 8%  ⇔  段宽 / 全量宽 ≥ 8% × 可见比例
  return backfillAreas(all, { minFrac: 0.08 * visible, labelColor: DARK.backfill })
}

function renderChart(force = false) {
  const c = chart.value
  if (!c || !lastBuilt || !stats.value) return
  // 用户正在缩放或悬停读数时暂不重绘，避免打断交互
  if (!force && (hovering.value || Date.now() - lastZoomAt < 4000)) return
  const opt = buildHistoryOption({
    s: lastBuilt.series,
    areas: decorateAreas(),
    events: lastBuilt.evMarks,
    thr: thr.value,
    theme: DARK,
    zoom,
  })
  if (el.value && el.value.style.height !== `${opt.height}px`) el.value.style.height = `${opt.height}px`
  c.resize()
  // 开发期调试钩子（与 main.js 的 window.__ecg 同源，生产构建不暴露）
  if (import.meta.env.DEV && window.__ecg) window.__ecg.histChart = c
  // 序列整体替换（避免 markArea 数组按下标合并残留旧段），dataZoom 等组件保留
  c.setOption(opt, { replaceMerge: ['series'] })
}

function updateTable(all) {
  if (!showTable.value) return
  let part = all
  if (zoomed.value) {
    const span = win.value.to - win.value.from
    const a = win.value.from + (span * zoom.start) / 100
    const b = win.value.from + (span * zoom.end) / 100
    part = all.filter((r) => r.t_ms >= a && r.t_ms <= b)
  }
  const stride = Math.max(1, Math.ceil(part.length / 200))
  const out = []
  for (let i = part.length - 1; i >= 0; i -= stride) out.push(part[i])
  tableRows.value = out
}

function rebuild(force = false) {
  const all = mergedRows()
  if (!all.length) {
    stats.value = null
    lastBuilt = null
    tableRows.value = []
    return
  }
  const s = enrich(summarize(all), all)
  s.rows = all
  stats.value = s
  lastBuilt = build(all)
  renderChart(force)
  updateTable(all)
}

function onZoom(p) {
  lastZoomAt = Date.now()
  const b = p?.batch?.[0]
  let st = b?.start ?? p?.start
  let en = b?.end ?? p?.end
  if (!isNum(st) || !isNum(en)) {
    const z = chart.value?.getOption?.()?.dataZoom?.[0]
    st = z?.start
    en = z?.end
  }
  if (isNum(st) && isNum(en)) {
    zoom.start = st
    zoom.end = en
  }
  zoomed.value = zoom.start > 0.05 || zoom.end < 99.95
  zoomSpan.value = fmtDur(((zoom.end - zoom.start) / 100) * range.value * 60)
  updateTable(mergedRows())
  // 缩放停止后按新的可见窗口重算补传段文字标注
  clearTimeout(relabelTimer)
  relabelTimer = setTimeout(() => renderChart(true), 180)
}

function resetZoom() {
  zoom.start = 0
  zoom.end = 100
  zoomed.value = false
  zoomSpan.value = ''
  lastZoomAt = 0
  chart.value?.dispatchAction({ type: 'dataZoom', start: 0, end: 100 })
  updateTable(mergedRows())
}

/* ------------------------------------------------------------ 统计摘要 */
const kpis = computed(() => {
  const s = stats.value
  if (!s?.n) return []
  const t = thr.value
  const outPct = isNum(s.outPct) ? s.outPct * 100 : NaN
  const sev = { critical: 0, high: 0, warn: 0 }
  let unacked = 0
  for (const e of eventsAll.value) {
    if (!SEV_KEYS.includes(e.severity)) continue
    sev[e.severity]++
    if (!e.ack_by) unacked++
  }
  const alarms = sev.critical + sev.high + sev.warn
  const span = (a, b, d = 1) => (isNum(a) && isNum(b) ? `${a.toFixed(d)}–${b.toFixed(d)}` : '--')
  return [
    {
      key: 'hr',
      label: '平均心率',
      v: fmtNum(s.hrMean, 1),
      u: 'bpm',
      foot: `区间 ${span(s.hrMin, s.hrMax, 0)} bpm`,
      tone: isNum(outPct) && outPct >= 1 ? 'warn' : '',
    },
    {
      key: 'out',
      label: '心率越限占比',
      v: isNum(outPct) ? `${outPct.toFixed(1)}%` : '--',
      u: '',
      foot: `累计约 ${fmtDur(s.outN)} · 阈值 ${t.lo}–${t.hi} bpm`,
      tone: isNum(outPct) && outPct >= 10 ? 'high' : isNum(outPct) && outPct >= 1 ? 'warn' : '',
    },
    {
      key: 'rr',
      label: '平均 R-R 间期',
      v: fmtNum(s.rrMean, 0),
      u: 'ms',
      foot: `${s.hrN} 个心搏样本`,
      tone: '',
    },
    {
      key: 'temp',
      label: '环境温度',
      v: fmtNum(s.tempMean, 1),
      u: '°C',
      foot: `区间 ${span(s.tempMin, s.tempMax)} °C`,
      tone: (isNum(t.tempHigh) && s.tempMax > t.tempHigh) || s.tempMax >= 37.5 ? 'warn' : '',
    },
    {
      key: 'humi',
      label: '相对湿度',
      v: fmtNum(s.humiMean, 0),
      u: '%RH',
      foot: `区间 ${span(s.humiMin, s.humiMax, 0)} %RH`,
      tone: isNum(t.humiHigh) && s.humiMax > t.humiHigh ? 'warn' : '',
    },
    {
      key: 'motion',
      label: '体动强度峰值',
      v: fmtInt(s.motionMax),
      u: '/100',
      foot: `均值 ${fmtNum(s.motionMean, 1)} · 姿态 ${postureMode(s.rows)}`,
      tone: '',
    },
    {
      key: 'bf',
      label: 'SDRAM 补传',
      v: fmtInt(s.backfill),
      u: '点',
      foot: s.backfill ? `${s.segs} 段 · 约 ${s.segSec < 60 ? `${s.segSec} s` : fmtDur(s.segSec)} 数据已缝合` : '时间范围内无断网缺口',
      tone: s.backfill ? 'cyan' : '',
    },
    {
      key: 'ev',
      label: '报警事件',
      v: String(alarms),
      u: '起',
      foot: `危急 ${sev.critical} · 高危 ${sev.high} · 预警 ${sev.warn}`,
      tone: sev.critical + sev.high ? 'high' : sev.warn ? 'warn' : '',
      more: !alarms ? '' : unacked ? `${unacked} 起未确认` : '全部已确认',
    },
  ]
})

function postureMode(rs) {
  const c = {}
  for (let i = rs.length - 1, k = 0; i >= 0 && k < 600; i--, k++) {
    const p = rs[i].posture
    if (p) c[p] = (c[p] || 0) + 1
  }
  let best = null
  for (const k of Object.keys(c)) if (!best || c[k] > c[best]) best = k
  return postureLabel(best)
}

const incomplete = computed(() => isNum(stats.value?.complete) && stats.value.complete < 0.999)
const completePct = computed(() => {
  const c = stats.value?.complete
  if (!isNum(c)) return '--'
  return c >= 0.99995 ? '100.00%' : `${(c * 100).toFixed(2)}%`
})

/** 服务端返回条数达到上限且未覆盖整个时间窗 */
const truncated = computed(() => {
  const r = rows.value
  return r.length >= range.value * 60 + 120 && r[0].t_ms - win.value.from > 60000
})

const beds = computed(() =>
  state.order.map((d) => {
    const s = state.devices[d]
    const off = !s || s.online === false
    const r = off ? 0 : sevRank(topSeverityOf([d]))
    return { id: d, name: s?.bed_name ?? d, off, dot: off ? '' : r >= 3 ? 'dot--high' : r === 2 ? 'dot--warn' : 'dot--good', pulse: !off && r >= 4 }
  }),
)

/* ------------------------------------------------------------ 导出 / 打印 */
function stamp(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`
}

async function exportCsv() {
  if (exporting.value) return
  exporting.value = true
  try {
    const w = win.value
    const blob = await api.exportCsv(id.value, { from: w.from, to: w.to })
    downloadBlob(blob, `${id.value}_vitals_${rangeLabel.value}_${stamp(w.to)}.csv`)
    toast(`已导出 ${rangeLabel.value}多模态时序（UTF-8 BOM，可直接用 Excel 打开）`, { type: 'success', title: 'CSV 导出成功' })
  } catch (e) {
    toastError(e, 'CSV 导出失败')
  } finally {
    exporting.value = false
  }
}

async function printReport() {
  if (!lastBuilt || !stats.value?.n) {
    toast('当前时间范围内没有可打印的数据，请切换床位或时间跨度', { type: 'warn' })
    return
  }
  const all = lastBuilt.all
  const p = build(all)
  const payload = {
    series: p.series,
    evMarks: p.evMarks,
    areas: backfillAreas(all, { minFrac: 0.05, labelColor: LIGHT.backfill }),
  }
  await nextTick()
  try {
    report.value?.mountCharts(payload.series, payload.areas, payload.evMarks)
  } catch (e) {
    toastError(e, '报告图表生成失败')
    return
  }
  // 等待画布完成绘制后再唤起系统打印对话框
  await new Promise((r) => setTimeout(r, 120))
  window.print()
}

const onAfterPrint = () => report.value?.unmount()

const reportRange = computed(() => {
  const w = win.value
  if (!isNum(w.from)) return '—'
  return `${fmtDateTime(w.from, true)} — ${fmtDateTime(w.to, true)}（${rangeLabel.value}）`
})

/* ------------------------------------------------------------ 生命周期 */
onMounted(() => {
  attach(id.value)
  chart.value?.on('datazoom', onZoom)
  window.addEventListener('afterprint', onAfterPrint)
  load()
  // 实时尾行并入趋势：每 3 秒重算一次（页面隐藏时暂停）
  timer = setInterval(() => {
    if (!document.hidden) rebuild()
  }, 3000)
})

watch(id, (v, old) => {
  if (v === old) return
  seq++
  rows.value = []
  events.value = []
  stats.value = null
  lastBuilt = null
  zoom.start = 0
  zoom.end = 100
  zoomed.value = false
  zoomSpan.value = ''
  lastZoomAt = 0
  attach(v)
  load()
})

watch(showTable, () => {
  if (showTable.value) updateTable(mergedRows())
  else nextTick(() => rebuild(true))
})

watch(thr, () => rebuild())

// SDRAM 补传：进行中渐进刷新，完成后把青色补传段缝合进历史曲线
watch(
  () => state.backfill[id.value],
  (b) => {
    if (!b) return
    clearTimeout(bfTimer)
    bfTimer = setTimeout(() => load({ silent: true }), b.done ? 1200 : 4000)
  },
)

onBeforeUnmount(() => {
  seq++
  clearInterval(timer)
  clearTimeout(bfTimer)
  clearTimeout(relabelTimer)
  release?.()
  release = null
  setScope([])
  window.removeEventListener('afterprint', onAfterPrint)
  report.value?.unmount()
})
</script>

<template>
  <div v-if="noDevices" class="hist" style="height: 100%; justify-content: center; align-items: center">
    <EmptyDeviceState title="暂无可查询的历史监护设备" subtitle="添加或绑定设备后，可在此回溯 15 分钟至 24 小时的心率、微环境与体动三轨趋势，并导出 CSV 或打印 A4 临床报告。" />
  </div>
  <div v-else class="hist">
    <!-- 工具条 -->
    <div class="bar card">
      <div class="beds" role="group" aria-label="选择床位">
        <button
          v-for="b in beds"
          :key="b.id"
          type="button"
          class="chip bed"
          :class="{ 'is-on': b.id === id, off: b.off }"
          :aria-pressed="b.id === id"
          @click="goto(b.id)"
        >
          <i class="dot" :class="b.dot" :style="b.pulse ? { animation: 'pulse-red 1.2s var(--ease) infinite' } : null" />
          {{ b.name }}
        </button>
      </div>

      <div class="seg" role="group" aria-label="时间跨度">
        <button v-for="r in RANGES" :key="r.min" type="button" :class="{ 'is-on': range === r.min }" @click="setRange(r.min)">{{ r.label }}</button>
      </div>

      <div class="asof">
        <span>数据截至</span>
        <b class="tnum asof-full">{{ fmtDateTime(asOf) }}</b>
        <b class="tnum asof-time">{{ fmtClock(asOf) }}</b>
        <i class="sep" />
        <span class="tnum">{{ fmtInt(stats?.n) }} 点</span>
        <span v-if="truncated" class="tag tag--warn" title="服务端单次返回条数已达上限，统计与曲线仅覆盖返回的数据段">返回已达上限</span>
      </div>

      <span class="grow" />

      <button type="button" class="btn" :disabled="loading" @click="load()">
        <Icon name="refresh" :size="15" :class="{ spin: loading || reloading }" />
        刷新
      </button>
      <button type="button" class="btn" :disabled="exporting" @click="exportCsv">
        <Icon name="download" :size="15" :class="{ spin: exporting }" />
        导出 CSV
      </button>
      <button type="button" class="btn btn--primary" title="打印临床报告（A4）" @click="printReport">
        <Icon name="printer" :size="15" />
        <span class="lg-lbl">打印临床报告</span>
        <span class="sm-lbl">打印报告</span>
      </button>
    </div>

    <!-- 统计摘要 -->
    <div v-if="kpis.length" class="kpis">
      <div v-for="k in kpis" :key="k.key" class="kpi card" :class="k.tone">
        <div class="kpi-hd">
          {{ k.label }}
          <span v-if="k.more" class="kpi-more">{{ k.more }}</span>
        </div>
        <div class="kpi-v tnum">
          {{ k.v }}<em v-if="k.u">{{ k.u }}</em>
        </div>
        <div class="kpi-f tnum ellipsis" :title="k.foot">{{ k.foot }}</div>
      </div>
    </div>

    <!-- 三轨联动趋势 -->
    <ChartCard class="trend" title="多模态趋势" sub="Multimodal trend" :class="{ 'is-loading': loading }">
      <template #tools>
        <span v-if="zoomed && !showTable" class="tag tag--blue tnum">已缩放 · 窗口 {{ zoomSpan }}</span>
        <button v-if="zoomed && !showTable" type="button" class="btn btn--sm btn--ghost" @click="resetZoom">
          <Icon name="refresh" :size="13" />
          重置缩放
        </button>
        <div class="seg" role="group" aria-label="视图">
          <button type="button" :class="{ 'is-on': !showTable }" @click="showTable = false"><Icon name="activity" :size="13" />图表</button>
          <button type="button" :class="{ 'is-on': showTable }" @click="showTable = true"><Icon name="table" :size="13" />数据表</button>
        </div>
      </template>

      <div v-show="!showTable" class="hist-legend legend-bar">
        <span class="legend"><i class="k" :style="{ background: DARK.hr }" />心率</span>
        <span class="legend"><i class="k" :style="{ background: DARK.temp }" />温度</span>
        <span class="legend"><i class="k dash" :style="{ color: DARK.humi }" />湿度</span>
        <span class="legend"><i class="k" :style="{ background: DARK.motion }" />体动强度</span>
        <span class="legend"><i class="k back" :style="{ background: DARK.backfill }" />SDRAM 补传段</span>
        <span class="legend"><i class="k thr" />报警阈值</span>
        <span class="legend"><i class="k tri" />报警事件</span>
        <span class="hint">滚轮缩放 · 拖动查看 · 悬停读数</span>
      </div>

      <div v-show="!showTable" ref="el" class="chart" @mouseenter="hovering = true" @mouseleave="hovering = false" />

      <div v-show="showTable" class="tbl-scroll">
        <table class="tbl">
          <thead>
            <tr>
              <th>时间</th>
              <th class="num">心率 bpm</th>
              <th class="num">R-R ms</th>
              <th class="num">SQI</th>
              <th>心律</th>
              <th>姿态</th>
              <th class="num">体动</th>
              <th class="num">温度 °C</th>
              <th class="num">湿度 %RH</th>
              <th class="num">气压 hPa</th>
              <th class="num">照度 lx</th>
              <th>网络</th>
              <th>来源</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in tableRows" :key="r.t_ms" :class="{ bf: r.source === 'backfill' }">
              <td class="mono nw">{{ fmtDateTime(r.t_ms) }}</td>
              <td class="num nw">{{ fmtInt(r.hr) }}</td>
              <td class="num nw">{{ fmtInt(r.rr_ms) }}</td>
              <td class="num nw">{{ fmtInt(r.sqi) }}</td>
              <td class="nw">{{ rhythmInfo(r.rhythm_code).label }}</td>
              <td class="nw">{{ postureLabel(r.posture) }}</td>
              <td class="num nw">{{ fmtInt(r.motion_score) }}</td>
              <td class="num nw">{{ fmtNum(r.temp_c, 1) }}</td>
              <td class="num nw">{{ fmtInt(r.humi_pct) }}</td>
              <td class="num nw">{{ fmtNum(r.press_hpa, 1) }}</td>
              <td class="num nw">{{ fmtInt(r.lux) }}</td>
              <td class="nw">{{ r.net === '4g' ? '4G' : 'WiFi' }}</td>
              <td class="nw">
                <span v-if="r.source === 'backfill'" class="tag tag--cyan">补传</span>
                <span v-else class="tag tag--muted">实时</span>
              </td>
            </tr>
            <tr v-if="!tableRows.length">
              <td colspan="13" class="none">当前缩放区间内没有数据点</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="loading" class="state">
        <Icon name="refresh" :size="22" class="spin" />
        <span>正在加载历史数据…</span>
      </div>
      <div v-else-if="!stats?.n && loadFail === 'backend'" class="state is-fail">
        <Icon name="cloud-off" :size="26" />
        <b>监护后端不可达，无法读取历史数据</b>
        <span>正在自动重试。请确认后端服务已启动（/api · /ws），或切换到内置演示模式查看完整功能。</span>
        <div class="state-act">
          <button type="button" class="btn" @click="load()"><Icon name="refresh" :size="14" />重试</button>
          <button v-if="!demo" type="button" class="btn btn--primary" @click="switchMode('demo')"><Icon name="flask" :size="14" />切换到演示模式</button>
        </div>
      </div>
      <div v-else-if="!stats?.n && loadFail === 'error'" class="state is-fail">
        <Icon name="alert" :size="26" />
        <b>历史数据加载失败</b>
        <span class="ellipsis" :title="loadErrMsg">{{ loadErrMsg }}</span>
        <div class="state-act">
          <button type="button" class="btn" @click="load()"><Icon name="refresh" :size="14" />重试</button>
        </div>
      </div>
      <div v-else-if="!stats?.n" class="state">
        <Icon :name="online ? 'clock' : 'cloud-off'" :size="24" />
        <b>{{ online ? '该时间范围内没有数据' : '设备离线，暂无历史数据' }}</b>
        <span>{{ online ? '尝试切换到更长的时间跨度，或点击刷新' : '设备重连后 SDRAM 缓存数据将自动补传' }}</span>
      </div>

      <template v-if="stats?.n" #foot>
        <span>数据点 <b>{{ fmtInt(stats.n) }}</b></span>
        <span>完整率 <b>{{ completePct }}</b></span>
        <span>应采 <b>{{ fmtInt(stats.expected) }}</b> 点 · 1 Hz</span>
        <span>SDRAM 补传 <b>{{ fmtInt(stats.backfill) }}</b> 点 · <b>{{ stats.segs }}</b> 段</span>
        <span v-if="stats.outN">心率越限 <b>{{ (stats.outPct * 100).toFixed(1) }}%</b></span>
        <span class="grow" />
        <span v-if="incomplete" class="tag tag--warn">
          <i class="dot dot--warn" />
          {{ online ? `存在约 ${fmtDur(stats.expected - stats.n)} 数据缺口` : '设备离线 · 断网数据待补传' }}
        </span>
        <span v-else class="tag tag--good"><i class="dot dot--good" />数据完整</span>
      </template>
    </ChartCard>

    <!-- 完整事件记录 -->
    <EventTable :device-id="id" :items="eventsAll" style="--tbl-h: 360px" />

    <!-- 临床监测报告（传送到 body，仅在打印时可见） -->
    <Teleport to="body">
      <PrintReport ref="report" :snap="snap" :events="eventsAll" :range-label="reportRange" :stats="stats ?? {}" :thr="thr" />
    </Teleport>
  </div>
</template>

<style scoped>
.hist {
  min-height: 100%;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* ---- 工具条 ---- */
.bar {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
  padding: 8px 12px;
  flex: 0 0 auto;
}

.beds {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-width: 44%;
  max-height: 62px;
  overflow: auto;
}

.bed {
  height: 28px;
  max-width: 190px;
}

.bed.off {
  opacity: 0.6;
}

.bar .seg > button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.asof {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--ink-3);
  white-space: nowrap;
}

.asof b {
  color: var(--ink-1);
  font-weight: 600;
}

.sep {
  width: 1px;
  height: 12px;
  background: var(--line-2);
}

/* ---- 统计摘要 ---- */
.kpis {
  display: grid;
  grid-template-columns: repeat(8, minmax(0, 1fr));
  gap: 10px;
  flex: 0 0 auto;
}

.kpi {
  padding: 10px 12px 9px;
  overflow: hidden;
}

.kpi::before {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  height: 2px;
  background: var(--bg-4);
}

/* 状态色只出现在顶部细条上（配文字标签），数值始终使用墨色 */
.kpi.warn::before {
  background: var(--amber);
}

.kpi.high::before {
  background: var(--red);
}

.kpi.cyan::before {
  background: var(--cyan);
}

.kpi-hd {
  font-size: 12px;
  color: var(--ink-3);
  display: flex;
  justify-content: space-between;
  gap: 6px;
}

/* 状态文字与顶部细条同色，并始终配有文字（不只靠颜色传达） */
.kpi-more {
  font-weight: 600;
}

.kpi.warn .kpi-more {
  color: var(--amber);
}

.kpi.high .kpi-more {
  color: var(--red);
}

.kpi-v {
  font-size: 26px;
  font-weight: 700;
  line-height: 1.2;
  color: var(--ink-1);
  letter-spacing: -0.01em;
  margin-top: 1px;
}

.kpi-v em {
  font-style: normal;
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-3);
  margin-left: 5px;
  letter-spacing: 0;
}

.kpi-f {
  font-size: 11.5px;
  color: var(--ink-3);
  margin-top: 1px;
}

/* ---- 趋势图 ---- */
.trend {
  flex: 0 0 auto;
  transition: opacity 0.2s var(--ease);
}

.trend.is-loading {
  opacity: 0.6;
}

.hist .legend-bar {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 14px;
  padding: 2px 8px 0;
  font-size: 11.5px;
  color: var(--ink-2);
}

.hist .legend-bar .hint {
  margin-left: auto;
  font-size: 11px;
  color: var(--ink-4);
}

.hist .chart {
  width: 100%;
  height: 412px; /* 与 buildHistoryOption().height 一致，避免初始化时高度为 0 */
  min-height: 0;
}

.hist .tbl-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  max-height: 328px;
}

.state {
  position: absolute;
  inset: 38px 0 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: var(--ink-3);
  font-size: 12.5px;
  text-align: center;
  padding: 16px;
  pointer-events: none;
}

.state b {
  font-size: 14.5px;
  color: var(--ink-1);
}

/* 后端不可达 / 加载失败：带操作按钮，需要可点按 */
.state.is-fail {
  pointer-events: auto;
  gap: 8px;
  color: var(--amber);
}

.state.is-fail span {
  max-width: 520px;
  color: var(--ink-3);
}

.state-act {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}

.bf td {
  background: var(--cyan-a06, rgba(39, 211, 242, 0.06));
}

.nw {
  white-space: nowrap;
}

.none {
  text-align: center;
  color: var(--ink-3);
  padding: 28px;
}

/* 中等宽度（如 1366×768）：工具条保持单行、KPI 保持单行 8 列，
   让趋势图尽量留在首屏内；更窄时才折行 */
.sm-lbl,
.asof-time {
  display: none;
}

@media (max-width: 1500px) {
  .bar {
    gap: 8px 10px;
  }

  .lg-lbl {
    display: none;
  }

  .sm-lbl,
  .asof-time {
    display: inline;
  }

  .asof-full {
    display: none;
  }

  .beds {
    max-width: 100%;
  }

  .hist .legend-bar .hint {
    display: none;
  }
}

@media (max-width: 1279px) {
  .kpis {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}
</style>
