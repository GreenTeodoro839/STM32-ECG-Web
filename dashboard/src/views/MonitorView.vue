<script setup>
/* 单床实时监护主屏（/#/monitor/:id）
   精简双栏布局：
     上（按需出现）：告警横幅（正常时完全隐藏）
     左栏：完整宽度的实时心电波形 + 下方 [分析图表（趋势/散点/频谱标签切换）| 事件记录]
     右栏：心率核心体征 + 体位与活动 + 病房环境（一屏完整展示，无滚动条、无遮挡） */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Icon from '../components/ui/Icon.vue'
import AlarmBanner from '../components/monitor/AlarmBanner.vue'
import EcgStrip from '../components/monitor/EcgStrip.vue'
import VitalsPanel from '../components/monitor/VitalsPanel.vue'
import PostureCard from '../components/monitor/PostureCard.vue'
import EnvCard from '../components/monitor/EnvCard.vue'
import HrTrend from '../components/monitor/HrTrend.vue'
import PoincarePlot from '../components/monitor/PoincarePlot.vue'
import FftSpectrum from '../components/monitor/FftSpectrum.vue'
import EventStream from '../components/monitor/EventStream.vue'
import EmptyDeviceState from '../components/devices/EmptyDeviceState.vue'
import { useCurrentDevice } from '../composables/useCurrentDevice'
import { acquireDevice } from '../stores/streams'
import { setScope } from '../stores/alarm'
import { getLive, state } from '../stores/registry'
import { FLAG, fmtClock, fmtElapsed, fmtNum, hasFlag, sqiTone } from '../core/format'
import { NO_DATA_TEXT, useNoData } from '../composables/useNoData'

const { id, snap, goto } = useCurrentDevice()
const noDevices = computed(() => state.booted && state.order.length === 0)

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
onMounted(() => attach(id.value))
watch(id, (v, old) => {
  if (v !== old) attach(v)
})
onBeforeUnmount(() => {
  release?.()
  release = null
  setScope([])
})

/* 波形控制（仅保留临床最常用的走纸速度与冻结） */
const strip = ref(null)
const frozen = ref(false)
const speed = ref(25)
const toggleFreeze = () => strip.value?.toggleFreeze?.()

/* 分析区标签切换：同一时刻只展示一张宽裕图表，告别三图挤压与省略号 */
const CHART_TABS = [
  { key: 'trend', label: '心率趋势', comp: HrTrend },
  { key: 'poincare', label: 'R-R 散点', comp: PoincarePlot },
  { key: 'fft', label: '频谱', comp: FftSpectrum },
]
const chartTab = ref('trend')
const activeChart = computed(() => CHART_TABS.find((t) => t.key === chartTab.value)?.comp ?? HrTrend)

const L = computed(() => getLive(id.value))
const flags = computed(() => L.value?.ecgFlags ?? snap.value?.vitals?.ecg_flags ?? 0)
const leadOff = computed(() => snap.value?.vitals?.rhythm_code === 5 || hasFlag(flags.value, FLAG.NO_HR))
const sqi = computed(() => L.value?.sqi ?? snap.value?.vitals?.sqi ?? NaN)
const dac = computed(() => hasFlag(flags.value, FLAG.DAC))
const artifact = computed(() => hasFlag(flags.value, FLAG.ARTIFACT))
const offline = computed(() => !!snap.value && snap.value.online === false)
const unknown = computed(() => state.booted && !snap.value)

const nd = useNoData(() => id.value)
const noData = computed(() => {
  const c = nd.cause.value
  return offline.value || unknown.value || (c !== 'stream' && c !== 'nosignal' && c !== 'backend') ? null : c
})
const ageSec = computed(() => nd.ageMs.value / 1000)
</script>

<template>
  <div v-if="noDevices" class="mon empty-wrap">
    <EmptyDeviceState />
  </div>
  <div v-else class="mon">
    <AlarmBanner :device-id="id" />

    <div class="mon-grid">
      <!-- 主心电波形（独占左栏全宽，绝不切分塞侧栏） -->
      <section class="card wave-card">
        <header class="card-hd wave-hd">
          <span class="card-title">心电波形</span>
          <span v-if="leadOff" class="tag tag--high">导联脱落</span>
          <span v-else-if="artifact" class="tag tag--warn">体动干扰</span>
          <span v-if="dac" class="tag tag--cyan">DAC 自测</span>

          <span class="grow" />

          <span v-if="Number.isFinite(sqi)" class="sqi tnum" :class="sqiTone(sqi)" title="信号质量指数（0–100）">
            信号质量 <b>{{ fmtNum(sqi, 0) }}</b>
          </span>

          <div class="seg" role="group" aria-label="走纸速度">
            <button v-for="s in [12.5, 25, 50]" :key="s" type="button" :class="{ 'is-on': speed === s }" @click="speed = s">
              {{ s }}
            </button>
          </div>
          <span class="unit-lbl">mm/s</span>

          <button type="button" class="btn btn--sm freeze" :class="{ ecg: frozen }" @click="toggleFreeze">
            <Icon :name="frozen ? 'play' : 'pause'" :size="13" />
            {{ frozen ? '恢复' : '冻结' }}
          </button>
        </header>

        <div class="wave-body">
          <EcgStrip ref="strip" :device-id="id" :mm-per-sec="speed" :lead-off="leadOff" @freeze-change="frozen = $event" />
          <div v-if="offline" class="wave-overlay">
            <Icon name="cloud-off" :size="22" />
            <b>设备离线</b>
            <span>最后在线 {{ fmtClock(snap?.link?.last_frame_ms) }} · 断网期间数据持续缓存，重连后自动补传</span>
          </div>
          <div v-else-if="noData" class="wave-overlay" role="status">
            <Icon name="cloud-off" :size="22" />
            <b>{{ NO_DATA_TEXT[noData].title }}</b>
            <span class="tnum">{{ NO_DATA_TEXT[noData].sub }} · 已中断 {{ fmtElapsed(ageSec) }}</span>
          </div>
        </div>

        <div v-if="unknown" class="wave-overlay unknown">
          <Icon name="alert" :size="22" />
          <b>未知床位 {{ id }}</b>
          <span>未在系统中注册，请从顶栏切换床位</span>
          <span class="row wrap center">
            <button v-for="d in state.order" :key="d" type="button" class="btn btn--sm" @click="goto(d)">{{ state.devices[d]?.bed_name ?? d }}</button>
          </span>
        </div>
      </section>

      <!-- 左下：分析图表（标签切换） + 事件记录 -->
      <div class="bottom-grid">
        <component :is="activeChart" :device-id="id" class="analysis-chart">
          <template #head>
            <div class="chart-tabs" role="tablist" aria-label="分析视图">
              <button
                v-for="t in CHART_TABS"
                :key="t.key"
                type="button"
                role="tab"
                class="ctab"
                :aria-selected="chartTab === t.key"
                :class="{ 'is-on': chartTab === t.key }"
                @click="chartTab = t.key"
              >
                {{ t.label }}
              </button>
            </div>
          </template>
        </component>

        <EventStream class="analysis-events" :device-id="id" />
      </div>

      <!-- 右栏：心率 + 体位 + 环境（紧凑一屏，无悬浮按钮遮挡） -->
      <aside class="side">
        <VitalsPanel :device-id="id" />
        <PostureCard :device-id="id" />
        <EnvCard :device-id="id" />
      </aside>
    </div>
  </div>
</template>

<style scoped>
.mon {
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  min-height: 0;
}

.empty-wrap {
  justify-content: center;
  align-items: center;
}

.mon-grid {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 320px;
  grid-template-rows: minmax(250px, 53fr) minmax(240px, 47fr);
  grid-template-areas:
    'wave side'
    'bottom side';
  gap: 12px;
}

.wave-card {
  grid-area: wave;
  isolation: isolate;
  overflow: hidden;
}

.wave-hd {
  gap: 8px;
  flex-wrap: nowrap;
}

.sqi {
  font-size: 12px;
  color: var(--ink-3);
  white-space: nowrap;
  margin-right: 4px;
}

.sqi b {
  font-weight: 600;
  color: var(--ecg);
  margin-left: 2px;
}

.sqi.warn b {
  color: var(--amber);
}

.sqi.high b {
  color: var(--red);
}

.unit-lbl {
  font-size: 11.5px;
  color: var(--ink-3);
  margin-left: -3px;
  margin-right: 2px;
  white-space: nowrap;
}

.freeze.ecg {
  color: var(--ecg);
  border-color: var(--ecg-a28);
  background: var(--ecg-a08);
}

.wave-body {
  position: relative;
  z-index: 0;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  margin: 0 1px 1px;
  border-radius: 0 0 calc(var(--r-md) - 1px) calc(var(--r-md) - 1px);
  overflow: hidden;
}

.wave-overlay {
  position: absolute;
  inset: 0;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  background: rgba(13, 14, 16, 0.78);
  backdrop-filter: blur(2px);
  color: var(--ink-3);
  font-size: 12.5px;
  text-align: center;
  padding: 16px;
}

.wave-overlay b {
  font-size: 15px;
  color: var(--amber);
}

.wave-overlay.unknown b {
  color: var(--red);
}

.wave-overlay.unknown {
  border-radius: var(--r-md);
}

/* 左下双栏 */
.bottom-grid {
  grid-area: bottom;
  display: grid;
  grid-template-columns: minmax(0, 1.28fr) minmax(300px, 1fr);
  gap: 12px;
  min-height: 0;
  min-width: 0;
}

.analysis-chart,
.analysis-events {
  min-height: 0;
  min-width: 0;
}

.chart-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--r-sm);
  background: var(--bg-2);
}

.ctab {
  height: 24px;
  padding: 0 10px;
  border-radius: 4px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-3);
  white-space: nowrap;
  transition:
    background-color 0.15s var(--ease),
    color 0.15s var(--ease);
}

.ctab:hover {
  color: var(--ink-1);
}

.ctab.is-on {
  background: var(--bg-4);
  color: var(--ink-1);
  font-weight: 600;
}

/* 右栏 */
.side {
  grid-area: side;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
  overflow-y: auto;
}

/* 小桌面 / 平板：上下堆叠 */
@media (max-width: 1120px) {
  .mon {
    height: auto;
    min-height: 100%;
  }

  .mon-grid {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: 320px auto auto;
    grid-template-areas:
      'wave'
      'side'
      'bottom';
  }

  .side {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    overflow: visible;
  }

  .bottom-grid {
    grid-template-columns: minmax(0, 1fr);
    grid-auto-rows: 300px;
  }
}
</style>
