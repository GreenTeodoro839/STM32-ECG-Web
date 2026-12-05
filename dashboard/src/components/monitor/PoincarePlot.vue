<script setup>
/* Poincaré R-R 散点图：RR(n) vs RR(n+1)。近 1 分钟（亮）与 1–5 分钟（暗）同色双阶强调 */
import { computed, ref, watch } from 'vue'
import ChartCard from '../ui/ChartCard.vue'
import { C, SERIES } from '../../core/colors'
import { useChart, valAxis, tipEl } from '../../lib/echarts'
import { getRt } from '../../stores/runtime'
import { state } from '../../stores/registry'
import { fmtNum } from '../../core/format'

const props = defineProps({ deviceId: { type: String, required: true } })

const el = ref(null)
const chart = useChart(el)
const rt = computed(() => getRt(props.deviceId))
const stats = ref({ n: 0, sd1: NaN, sd2: NaN })

function render() {
  const c = chart.value
  if (!c) return
  const now = Date.now()
  const rrs = rt.value.rr
  const recent = []
  const older = []
  const all = []
  const diffs = []
  let n = 0
  for (let i = 1; i < rrs.length; i++) {
    const a = rrs[i - 1].rr
    const b = rrs[i].rr
    if (!(a >= 300 && a <= 2500 && b >= 300 && b <= 2500)) continue
    ;(now - rrs[i].wall < 60000 ? recent : older).push([a, b])
    all.push(a, b)
    diffs.push(b - a)
    n++
  }
  stats.value = { n: recent.length + older.length, sd1: sd(diffs) / Math.SQRT2, sd2: NaN }
  let lo = 400
  let hi = 1200
  if (all.length) {
    lo = Math.min(...all)
    hi = Math.max(...all)
  }
  const pad = Math.max(50, (hi - lo) * 0.18)
  lo = Math.floor((lo - pad) / 50) * 50
  hi = Math.ceil((hi + pad) / 50) * 50
  if (stats.value.n >= 8) {
    const sdrr = sd(all)
    const sd1 = stats.value.sd1
    stats.value.sd2 = Math.sqrt(Math.max(0, 2 * sdrr * sdrr - (sd1 * sd1) / 2))
  }
  c.setOption({
    animation: false,
    grid: { left: 48, right: 14, top: 18, bottom: 40 },
    tooltip: {
      trigger: 'item',
      backgroundColor: 'rgba(17,22,29,0.96)',
      borderColor: C.line2,
      borderWidth: 1,
      padding: 0,
      extraCssText: 'box-shadow:0 10px 30px rgba(0,0,0,.5);border-radius:8px;padding:8px 10px;',
      confine: true,
      formatter: (p) => {
        const [a, b] = p.value
        return tipEl(`${Math.round(a)} → ${Math.round(b)} ms`, [
          { color: SERIES.hr, value: `${Math.round(b - a)} ms`, label: p.seriesName === '近 1 分钟' ? '逐搏间期差' : '逐搏间期差（1–5 分钟）' },
        ])
      },
    },
    xAxis: { ...valAxis({ min: lo, max: hi, name: 'RR(n) ms', nameGap: 22, splitLine: { lineStyle: { color: C.line1 } } }), axisPointer: { show: false } },
    yAxis: { ...valAxis({ min: lo, max: hi, name: 'RR(n+1) ms' }), axisPointer: { show: false } },
    series: [
      {
        name: '等值线',
        type: 'line',
        silent: true,
        data: [
          [lo, lo],
          [hi, hi],
        ],
        showSymbol: false,
        symbol: 'none',
        lineStyle: { color: C.ink4, type: 'dashed', width: 1 },
        tooltip: { show: false },
        z: 1,
      },
      {
        name: '1–5 分钟',
        type: 'scatter',
        data: older,
        symbolSize: 6,
        itemStyle: { color: SERIES.hr, opacity: 0.38, borderColor: C.bg1, borderWidth: 1 },
        emphasis: { itemStyle: { opacity: 0.9 } },
        z: 2,
      },
      {
        name: '近 1 分钟',
        type: 'scatter',
        data: recent,
        symbolSize: 7.5,
        itemStyle: { color: SERIES.hr, opacity: 0.95, borderColor: C.bg1, borderWidth: 1.5 },
        emphasis: { scale: 1.5 },
        z: 3,
      },
    ],
  })
}

function sd(arr) {
  const n = arr.length
  if (n < 2) return NaN
  let s = 0
  for (const x of arr) s += x
  const m = s / n
  let ss = 0
  for (const x of arr) ss += (x - m) ** 2
  return Math.sqrt(ss / (n - 1))
}

watch(
  () => state.tick,
  () => render(),
)
watch(() => props.deviceId, render)
</script>

<template>
  <ChartCard title="R-R 散点">
    <template v-if="$slots.head" #head><slot name="head" /></template>
    <template #tools>
      <span class="legend"><i class="k dot" :style="{ background: SERIES.hr }" />近 1 分钟</span>
      <span class="legend"><i class="k dot dim" :style="{ background: SERIES.hr }" />1–5 分钟</span>
    </template>
    <div ref="el" class="chart" />
    <div v-if="stats.n < 8" class="chart-empty">R-R 间期积累中（{{ stats.n }}/8 搏）</div>
    <template #foot>
      <span>样本<b>{{ stats.n }}</b></span>
      <span title="短轴 SD1 反映逐搏快变异">SD1<b>{{ fmtNum(stats.sd1, 0) }}</b><i>ms</i></span>
      <span title="长轴 SD2 反映慢变异">SD2<b>{{ fmtNum(stats.sd2, 0) }}</b><i>ms</i></span>
    </template>
  </ChartCard>
</template>

<style scoped>
.chart {
  width: 100%;
  height: 100%;
  min-height: 120px;
}

.dim-txt {
  color: var(--ink-4);
  font-size: 11.5px;
}

.chart-empty {
  position: absolute;
  inset: 44px 0 8px;
  display: grid;
  place-items: center;
  color: var(--ink-3);
  font-size: 12.5px;
  pointer-events: none;
}
</style>
