<script setup>
/* 0–100 Hz 实时 FFT 频谱：标注 50 Hz 频点，直观体现陷波器开关前后的差异 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ChartCard from '../ui/ChartCard.vue'
import { C } from '../../core/colors'
import { getFFT } from '../../core/fft'
import { TOOLTIP, tipEl, useChart, valAxis } from '../../lib/echarts'
import { getRt } from '../../stores/runtime'
import { state } from '../../stores/registry'
import { FLAG, hasFlag } from '../../core/format'

const props = defineProps({ deviceId: { type: String, required: true } })

const el = ref(null)
const chart = useChart(el)
const rt = computed(() => getRt(props.deviceId))
const info = ref({ fs: 250, n: 512, ok: false, peak50: NaN, peakMain: NaN })
const notch = computed(() => {
  const s = state.devices[props.deviceId]
  return !!(s?.config_shadow?.reported?.notch_50hz ?? hasFlag(s?.vitals?.ecg_flags, FLAG.NOTCH))
})
let timer = 0

function render() {
  const c = chart.value
  const tl = rt.value.timeline
  if (!c || tl.size < 64) return
  const fs = tl.fs || 250
  const N = fs >= 500 ? 1024 : 512
  if (tl.size < N) return
  const fft = getFFT(N)
  const i0 = tl.write - N
  const V = tl.v
  const mag = fft.spectrum((i) => V[i], i0)
  const kMax = Math.floor((100 * N) / fs)
  const data = new Array(kMax + 1)
  let peakMain = -Infinity
  let mainF = 0
  for (let k = 1; k <= kMax; k++) {
    const f = (k * fs) / N
    const db = Math.max(-95, mag[k])
    data[k] = [Math.round(f * 100) / 100, db]
    if (f < 40 && db > peakMain) {
      peakMain = db
      mainF = f
    }
  }
  const k50 = Math.round((50 * N) / fs)
  const on = notch.value
  info.value = { fs, n: N, ok: true, peak50: mag[k50], peakMain, mainF: Math.round(mainF * 10) / 10 }
  // 纵轴自适应：顶部留 8 dB 余量，向下 70 dB
  let peakAll = -Infinity
  for (let k = 1; k <= kMax; k++) if (mag[k] > peakAll) peakAll = mag[k]
  const yMax = Math.min(0, Math.ceil((peakAll + 8) / 10) * 10)
  const yMin = Math.max(-95, yMax - 70)
  c.setOption({
    animation: false,
    grid: { left: 40, right: 12, top: 18, bottom: 24 },
    tooltip: {
      ...TOOLTIP,
      formatter: (ps) => {
        const p = ps?.[0]
        if (!p) return ''
        return tipEl(`${p.value[0].toFixed(2)} Hz`, [{ color: C.ecg, value: `${p.value[1].toFixed(1)} dB`, label: '幅度（相对满量程）' }])
      },
    },
    xAxis: {
      ...valAxis({ min: 0, max: 100, splitNumber: 5, splitLine: { show: false } }),
      axisLine: { show: true, lineStyle: { color: C.line2 } },
    },
    yAxis: valAxis({ min: yMin, max: yMax }),
    series: [
      {
        name: '幅度谱',
        type: 'line',
        data,
        showSymbol: false,
        symbol: 'none',
        sampling: 'lttb',
        lineStyle: { width: 2, color: C.ecg },
        itemStyle: { color: C.ecg },
        emphasis: { disabled: true },
        markLine: {
          silent: true,
          symbol: ['none', 'none'],
          label: { show: false },
          lineStyle: { color: on ? C.amber : C.ink3, type: 'dashed', width: 1 },
          data: [{ xAxis: 50 }],
        },
      },
    ],
  })
}

onMounted(() => {
  render()
  timer = setInterval(render, 160) // ≈6 Hz 刷新，足以观察陷波切换
})
onBeforeUnmount(() => clearInterval(timer))
watch(() => props.deviceId, render)
</script>

<template>
  <ChartCard title="实时频谱" sub="FFT · 0–100 Hz">
    <template #tools>
      <span class="legend"><i class="k" :style="{ background: C.ecg }" />幅度谱</span>
      <span class="legend"><i class="k thr" :style="notch ? { background: C.amber } : {}" />50 Hz 频点</span>
    </template>
    <div ref="el" class="chart" />
    <!-- 50 Hz 频点标注：x 轴固定 0–100 Hz，网格 left 40 / right 12，50 Hz 恰在绘图区中点 -->
    <span v-if="info.ok" class="hz50 tnum" :class="{ notch }">{{ notch ? '50 Hz · 已陷波' : '50 Hz 工频' }}</span>
    <div v-if="!info.ok" class="chart-empty">信号积累中…</div>
    <template #foot>
      <template v-if="info.ok">
        <span>窗长<b>{{ (info.n / info.fs).toFixed(1) }}</b><i>s</i></span>
        <span>分辨率<b>{{ (info.fs / info.n).toFixed(2) }}</b><i>Hz</i></span>
        <span>主峰<b>{{ info.mainF }}</b><i>Hz</i></span>
        <span class="p50" :class="{ notch }">50 Hz 频点<b>{{ info.peak50.toFixed(1) }}</b><i>dB</i></span>
      </template>
    </template>
  </ChartCard>
</template>

<style scoped>
.chart {
  width: 100%;
  height: 100%;
  min-height: 120px;
}

.hz50 {
  position: absolute;
  top: 20px;
  left: calc(40px + (100% - 52px) * 0.5);
  transform: translateX(-50%);
  font-size: 11px;
  font-weight: 600;
  color: var(--ink-2);
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--bg-1);
  border: 1px solid var(--line-2);
  pointer-events: none;
  white-space: nowrap;
}

.hz50.notch {
  color: var(--amber);
  border-color: var(--amber-a30);
  background: var(--amber-a08);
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

.p50,
.p50 :deep(b) {
  color: var(--ink-2);
}

.p50.notch,
.p50.notch :deep(b) {
  color: var(--amber);
}
</style>
