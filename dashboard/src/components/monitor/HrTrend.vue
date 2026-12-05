<script setup>
/* 实时心率趋势（5 min / 1 h）：阈值参考带 + SDRAM 补传段青色高亮 + 报警事件刻度 */
import { computed, reactive, ref, watch } from 'vue'
import ChartCard from '../ui/ChartCard.vue'
import { C, SERIES } from '../../core/colors'
import { TOOLTIP, fmtTipTime, timeAxis, tipEl, useChart, valAxis } from '../../lib/echarts'
import { buildSeries } from '../../core/TrendBuffer'
import { getRt } from '../../stores/runtime'
import { NO_DATA_MS } from '../../composables/useNoData'
import { state } from '../../stores/registry'
import { SEVERITY, kindLabel, sevRank } from '../../core/format'

const props = defineProps({ deviceId: { type: String, required: true } })

const el = ref(null)
const chart = useChart(el)
const range = ref(300)
const rt = computed(() => getRt(props.deviceId))
const thr = computed(() => {
  const sh = state.devices[props.deviceId]?.config_shadow
  const c = sh?.reported ?? sh?.desired ?? {}
  return { lo: Number(c.thr_low) || 50, hi: Number(c.thr_high) || 120 }
})
const count = ref(0)
const hasBackfill = ref(false)
const stat = reactive({ cur: '--', lo: '--', hi: '--', back: 0, stale: false })

function render() {
  const c = chart.value
  if (!c) return
  const now = Date.now()
  const from = now - range.value * 1000 - 6000
  let rows = rt.value.trend.merged()
  let lo = 0
  while (lo < rows.length && rows[lo].t_ms < from) lo++
  if (lo) rows = rows.slice(lo)
  count.value = rows.length
  const s = buildSeries(rows, 'hr', { maxPoints: 2400, gapMs: 2800 })
  hasBackfill.value = s.backfill.length > 0

  // 纵轴范围：覆盖数据与阈值，按 10 取整，避免逐秒跳动
  let mn = Math.min(thr.value.lo, 60)
  let mx = Math.max(thr.value.hi, 100)
  for (let i = 0; i < rows.length; i++) {
    const v = rows[i].hr
    if (typeof v === 'number' && v > 0) {
      if (v < mn) mn = v
      if (v > mx) mx = v
    }
  }
  const yMin = Math.max(20, Math.floor((mn - 12) / 10) * 10)
  const yMax = Math.ceil((mx + 16) / 10) * 10
  // 页脚摘要：当前 / 区间 / 补传点数
  let cur = null
  let back = 0
  let curAt = 0
  for (let i = rows.length - 1; i >= 0; i--) {
    if (typeof rows[i].hr === 'number' && rows[i].hr > 0) {
      cur = rows[i].hr
      curAt = rows[i].t_ms
      break
    }
  }
  for (const r of rows) if (r.source === 'backfill') back++
  // 读数过期：最新一点超过阈值未更新 → 不再把旧值当作「当前」
  stat.stale = cur != null && now - curAt > NO_DATA_MS
  stat.cur = cur != null && !stat.stale ? Math.round(cur) : '--'
  stat.lo = Number.isFinite(mn) && rows.length ? Math.round(mn) : '--'
  stat.hi = Number.isFinite(mx) && rows.length ? Math.round(mx) : '--'
  stat.back = back

  // 补传区间（青色色带 = 二次编码）
  const areas = []
  let a = null
  for (const r of rows) {
    if (r.source === 'backfill') {
      if (!a) a = [r.t_ms, r.t_ms]
      else a[1] = r.t_ms
    } else if (a) {
      areas.push([{ xAxis: a[0] }, { xAxis: a[1] + 1000 }])
      a = null
    }
  }
  if (a) areas.push([{ xAxis: a[0] }, { xAxis: a[1] + 1000 }])

  // 报警事件刻度（三角形：危急/高危 红、预警 琥珀）
  const marks = []
  for (const e of state.events[props.deviceId] ?? []) {
    if (e.t_start_ms < from) continue
    if (sevRank(e.severity) < 2) continue
    marks.push({
      coord: [e.t_start_ms, yMax],
      symbol: 'triangle',
      symbolSize: 9,
      symbolOffset: [0, '60%'],
      itemStyle: { color: SEVERITY[e.severity]?.tone === 'warn' ? C.amber : C.red },
      value: kindLabel(e.kind),
    })
    if (marks.length >= 60) break
  }

  c.setOption({
    animation: false,
    grid: { left: 42, right: 12, top: 16, bottom: 24 },
    tooltip: {
      ...TOOLTIP,
      formatter: (ps) => {
        if (!ps?.length) return ''
        const p = ps.find((x) => Array.isArray(x.value) && x.value[1] != null)
        if (!p) return ''
        const v = p.value[1]
        const back = p.seriesName === 'SDRAM 补传'
        return tipEl(fmtTipTime(p.value[0]), [
          { color: back ? SERIES.backfill : SERIES.hr, value: `${v} bpm`, label: back ? '心率（SDRAM 补传）' : '心率' },
        ])
      },
    },
    xAxis: timeAxis(),
    yAxis: valAxis({ min: yMin, max: yMax }),
    series: [
      {
        name: '实时心率',
        type: 'line',
        data: s.live,
        showSymbol: false,
        symbol: 'none',
        connectNulls: false,
        lineStyle: { width: 2, color: SERIES.hr },
        itemStyle: { color: SERIES.hr },
        emphasis: { disabled: true },
        markArea: { silent: true, itemStyle: { color: 'rgba(39,211,242,0.12)' }, data: areas },
        markLine: {
          silent: true,
          symbol: 'none',
          lineStyle: { color: C.amber, type: 'dashed', width: 1 },
          label: { color: C.ink2, fontSize: 10.5, position: 'insideEndTop', distance: 3 },
          data: [
            { yAxis: thr.value.lo, label: { formatter: `下限 ${thr.value.lo}` } },
            { yAxis: thr.value.hi, label: { formatter: `上限 ${thr.value.hi}` } },
          ],
        },
        markPoint: { silent: true, data: marks },
      },
      {
        name: 'SDRAM 补传',
        type: 'line',
        data: s.backfill,
        showSymbol: false,
        symbol: 'none',
        connectNulls: false,
        lineStyle: { width: 3, color: SERIES.backfill },
        itemStyle: { color: SERIES.backfill },
        emphasis: { disabled: true },
        z: 3,
      },
    ],
  })
}

watch(
  () => state.tick,
  () => render(),
)
watch([range, () => props.deviceId], () => {
  count.value = 0
  render()
})
</script>

<template>
  <ChartCard title="心率趋势" sub="HR Trend">
    <template #tools>
      <span class="legend"><i class="k" :style="{ background: SERIES.hr }" />实时心率</span>
      <span v-if="hasBackfill" class="legend"><i class="k back" :style="{ background: SERIES.backfill }" />SDRAM 补传</span>
      <span class="legend"><i class="k thr" />阈值 {{ thr.lo }}–{{ thr.hi }}</span>
      <span class="legend"><i class="k tri" />报警事件</span>
      <div class="seg">
        <button v-for="r in [300, 3600]" :key="r" type="button" :class="{ 'is-on': range === r }" @click="range = r">
          {{ r === 300 ? '5 分钟' : '1 小时' }}
        </button>
      </div>
    </template>
    <div ref="el" class="chart" />
    <div v-if="count < 3" class="chart-empty">{{ state.booted ? '趋势数据积累中…' : '正在连接…' }}</div>
    <template #foot>
      <span>当前<b>{{ stat.cur }}</b><i>bpm</i></span>
      <span>区间<b>{{ stat.lo }}–{{ stat.hi }}</b><i>bpm</i></span>
      <span v-if="stat.back" class="backfill-txt">补传点<b>{{ stat.back }}</b></span>
      <span v-else-if="stat.stale" class="dim-txt">实时数据已中断 · 图中为最后收到的趋势</span>
      <span v-else class="dim-txt">{{ range === 300 ? '每秒 1 点 · 断网期间数据重连后由 SDRAM 补传填平' : '近 1 小时，每秒 1 点' }}</span>
    </template>
  </ChartCard>
</template>

<style scoped>
.chart {
  width: 100%;
  height: 100%;
  min-height: 120px;
}

.chart-empty {
  position: absolute;
  inset: 44px 0 36px;
  display: grid;
  place-items: center;
  color: var(--ink-3);
  font-size: 12.5px;
  pointer-events: none;
}

.backfill-txt,
.backfill-txt :deep(b) {
  color: var(--cyan);
}

.dim-txt {
  color: var(--ink-4);
  font-size: 11.5px;
}
</style>
