<script setup>
/* 单床实时监护主屏（/#/monitor/:id）
   布局：告警横幅（固定高度） → [心电波形 | 核心体征/体位/环境] → [趋势 | 散点 | 频谱 | 事件流]
   窄屏（<1600px）时事件流并入波形栏右侧，保证 1366×768 一屏放下、不滚动 */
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
import { canManage } from '../core/rbac'
import { openDrawer } from '../stores/ui'
import { FLAG, fmtClock, fmtElapsed, fmtNum, hasFlag, sqiTone } from '../core/format'
import { NO_DATA_TEXT, useNoData } from '../composables/useNoData'

const { id, snap, goto } = useCurrentDevice()
const noDevices = computed(() => state.booted && state.order.length === 0)
const canCtrl = computed(() => !!id.value && canManage(id.value))

/* 实时流：进入页面建立单床 WS，切换床位或离开时释放 */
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

/* 波形栏工具 */
const strip = ref(null)
const frozen = ref(false)
const speed = ref(25)
const sweep = ref(true)
const gainLock = ref(false)
watch(gainLock, (v) => strip.value?.setGainLock?.(v))
const toggleFreeze = () => strip.value?.toggleFreeze?.()

const L = computed(() => getLive(id.value))
const flags = computed(() => L.value?.ecgFlags ?? snap.value?.vitals?.ecg_flags ?? 0)
const leadOff = computed(() => snap.value?.vitals?.rhythm_code === 5 || hasFlag(flags.value, FLAG.NO_HR))
const sqi = computed(() => L.value?.sqi ?? snap.value?.vitals?.sqi ?? NaN)
const notch = computed(() => hasFlag(flags.value, FLAG.NOTCH))
const dac = computed(() => hasFlag(flags.value, FLAG.DAC))
const artifact = computed(() => hasFlag(flags.value, FLAG.ARTIFACT))
const offline = computed(() => !!snap.value && snap.value.online === false)
const unknown = computed(() => state.booted && !snap.value)
/* 无数据（技术报警）：实时流中断 / 设备停止供数时，波形区叠加遮罩并显示已中断时长
   （冻结画面上的旧波形不能被当作实时信号） */
const nd = useNoData(() => id.value)
const noData = computed(() => {
  const c = nd.cause.value
  return offline.value || unknown.value || (c !== 'stream' && c !== 'nosignal' && c !== 'backend') ? null : c
})
const ageSec = computed(() => nd.ageMs.value / 1000)

/* 响应式布局开关：与 CSS 断点 1600px 保持一致 */
const mq = typeof window !== 'undefined' ? window.matchMedia('(max-width: 1599px)') : null
const narrow = ref(!!mq?.matches)
const onMq = (e) => (narrow.value = e.matches)
/* 手机宽度下从桌面外壳进入本页：波形区不再并入事件流（否则波形被挤没），事件流排到下方分析区 */
const mqPhone = typeof window !== 'undefined' ? window.matchMedia('(max-width: 767px)') : null
const phone = ref(!!mqPhone?.matches)
const onPhone = (e) => (phone.value = e.matches)
onMounted(() => {
  mq?.addEventListener('change', onMq)
  mqPhone?.addEventListener('change', onPhone)
})
onBeforeUnmount(() => {
  mq?.removeEventListener('change', onMq)
  mqPhone?.removeEventListener('change', onPhone)
})
</script>

<template>
  <div v-if="noDevices" class="mon empty-wrap">
    <EmptyDeviceState />
  </div>
  <div v-else class="mon">
    <AlarmBanner :device-id="id" />

    <div class="mon-grid">
      <!-- 主心电波形 -->
      <section class="card wave-card">
        <header class="card-hd wave-hd">
          <span class="card-title">心电波形</span>
          <span class="card-sub">ECG · {{ speed }} mm/s</span>
          <span class="grow" />
          <span class="badge" :class="{ on: notch }" :title="flags & FLAG.NOTCH ? '50 Hz IIR 数字陷波器已开启' : '陷波器已关闭'">
            <Icon name="zap" :size="13" />50 Hz 陷波 {{ notch ? 'ON' : 'OFF' }}
          </span>
          <span v-if="dac" class="badge cyan" title="DAC 自测波形模式（非真实 ADC 采集）"><Icon name="chip" :size="13" />DAC 自测</span>
          <span v-if="artifact" class="badge warn" title="MPU6050 检测到剧烈晃动，心率仅供参考"><Icon name="alert" :size="13" />体动伪影</span>
          <span v-if="leadOff" class="badge crit blink"><Icon name="alert" :size="13" />导联脱落</span>

          <span class="sqi" :class="sqiTone(sqi)" title="信号质量指数（端侧 SQI 0–100）">
            SQI
            <span class="sqi-bar"><i :style="{ width: `${Math.max(0, Math.min(100, sqi || 0))}%` }" /></span>
            <b class="tnum">{{ fmtNum(sqi, 0) }}</b>
          </span>

          <div class="seg" role="group" aria-label="走纸速度">
            <button v-for="s in [12.5, 25, 50]" :key="s" type="button" :class="{ 'is-on': speed === s }" @click="speed = s">{{ s }} mm/s</button>
          </div>
          <div class="seg" role="group" aria-label="走纸模式">
            <button type="button" :class="{ 'is-on': sweep }" title="监护仪扫描：游标书写" @click="sweep = true">扫描</button>
            <button type="button" :class="{ 'is-on': !sweep }" title="走纸滚动：整幅波形向左移动" @click="sweep = false">走纸</button>
          </div>
          <button type="button" class="icon-btn gain" :class="{ 'is-on': gainLock }" :aria-pressed="gainLock" title="锁定/自动增益" @click="gainLock = !gainLock">A</button>
          <button type="button" class="btn btn--sm freeze" :class="{ ecg: frozen }" @click="toggleFreeze">
            <Icon :name="frozen ? 'play' : 'pause'" :size="14" />
            {{ frozen ? '恢复' : '冻结' }}
          </button>
        </header>

        <div class="wave-body">
          <EcgStrip ref="strip" :device-id="id" :sweep="sweep" :mm-per-sec="speed" :lead-off="leadOff" @freeze-change="frozen = $event" />
          <EventStream v-if="narrow && !phone" class="wave-events" :device-id="id" compact />
        </div>

        <div v-if="offline" class="offline">
          <Icon name="cloud-off" :size="22" />
          <b>设备离线</b>
          <span>最后在线帧 {{ fmtClock(snap?.link?.last_frame_ms) }} · 断网期间数据持续写入 SDRAM，重连后自动补传</span>
        </div>
        <div v-if="noData" class="offline nodata" role="status">
          <Icon name="cloud-off" :size="22" />
          <b>{{ NO_DATA_TEXT[noData].title }}</b>
          <span class="tnum">{{ NO_DATA_TEXT[noData].sub }} · 已中断 {{ fmtElapsed(ageSec) }}</span>
        </div>
        <div v-if="unknown" class="offline unknown">
          <Icon name="alert" :size="22" />
          <b>未知床位 {{ id }}</b>
          <span>未在系统中注册，请从顶栏切换床位</span>
          <span class="row wrap center">
            <button v-for="d in state.order" :key="d" type="button" class="btn btn--sm" @click="goto(d)">{{ state.devices[d]?.bed_name ?? d }}</button>
          </span>
        </div>
      </section>

      <!-- 核心体征 / 端侧智能 -->
      <aside class="side">
        <VitalsPanel :device-id="id" />
        <PostureCard :device-id="id" />
        <EnvCard :device-id="id" />
        <button type="button" class="console-link" @click="openDrawer(canCtrl ? 'quick' : 'ops', id)">
          <Icon :name="canCtrl ? 'sliders' : 'link'" :size="15" />
          {{ canCtrl ? '远程控制与设备运维' : '查看设备配置与运维诊断（只读）' }}
          <Icon name="chevron-right" :size="15" />
        </button>
      </aside>

      <!-- 联动分析 -->
      <div class="analysis">
        <HrTrend :device-id="id" />
        <PoincarePlot :device-id="id" />
        <FftSpectrum :device-id="id" />
        <EventStream v-if="!narrow || phone" class="analysis-events" :device-id="id" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.mon {
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px;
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
  grid-template-columns: minmax(0, 1fr) 364px;
  grid-template-rows: minmax(270px, 46fr) minmax(310px, 54fr);
  grid-template-areas:
    'wave side'
    'analysis side';
  gap: 12px;
}

.wave-card {
  grid-area: wave;
  overflow: hidden;
}

.wave-hd {
  gap: 7px;
  flex-wrap: nowrap;
  overflow: hidden;
}

.wave-hd .card-sub {
  display: none;
}

.badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 8px;
  border-radius: 11px;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  color: var(--ink-3);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}

.badge.on {
  color: var(--ecg);
  background: var(--ecg-a08);
  border-color: var(--ecg-a28);
}

.badge.cyan {
  color: var(--cyan);
  background: var(--cyan-a10);
  border-color: var(--cyan-a32);
}

.badge.warn {
  color: var(--amber);
  background: var(--amber-a08);
  border-color: var(--amber-a30);
}

.badge.crit {
  color: var(--red);
  background: var(--red-a08);
  border-color: var(--red-a32);
}

.blink {
  animation: blink 1s steps(1) infinite;
}

.sqi {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 22px;
  padding: 0 8px;
  border-radius: 11px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ink-3);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  white-space: nowrap;
}

.sqi-bar {
  width: 46px;
  height: 5px;
  border-radius: 3px;
  background: var(--bg-4);
  overflow: hidden;
}

.sqi-bar i {
  display: block;
  height: 100%;
  border-radius: 3px;
  background: var(--ecg);
  transition: width 0.5s var(--ease);
}

.sqi b {
  font-weight: 600;
  color: var(--ink-1);
  min-width: 2ch;
  text-align: right;
}

.sqi.warn .sqi-bar i {
  background: var(--amber);
}

.sqi.high .sqi-bar i {
  background: var(--red);
}

.gain {
  width: 28px;
  height: 26px;
  font-size: 13px;
  font-weight: 700;
  border: 1px solid var(--line-1);
}

.freeze.ecg {
  color: var(--ecg);
  border-color: var(--ecg-a28);
  background: var(--ecg-a08);
}

.wave-body {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  border-radius: 0 0 var(--r-md) var(--r-md);
  overflow: hidden;
}

.wave-events {
  flex: 0 0 304px;
  border-left: 1px solid var(--line-1);
  border-radius: 0;
}

.offline {
  position: absolute;
  inset: 38px 0 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  background: rgba(9, 12, 16, 0.72);
  backdrop-filter: blur(1px);
  color: var(--ink-3);
  font-size: 12.5px;
  text-align: center;
  padding: 16px;
}

.offline b {
  font-size: 15px;
  color: var(--amber);
}

.offline.unknown b {
  color: var(--red);
}

.offline.unknown {
  inset: 0;
  border-radius: var(--r-md);
}

.side {
  grid-area: side;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
}

.side > .card {
  flex: 0 0 auto;
}

.console-link {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 38px;
  padding: 0 12px;
  flex: 0 0 auto;
  border-radius: var(--r-md);
  border: 1px dashed var(--line-2);
  color: var(--ink-3);
  font-size: 12.5px;
  font-weight: 500;
  /* 右栏内容超出高度（如 1366×768）时自身滚动：控制台入口吸附在底部，始终可见 */
  position: sticky;
  bottom: 0;
  z-index: 1;
  background: var(--bg-1);
  box-shadow: 0 -10px 12px -10px rgba(0, 0, 0, 0.6);
  transition:
    color 0.15s var(--ease),
    border-color 0.15s var(--ease);
}

.console-link:hover {
  color: var(--ink-1);
  border-color: var(--line-3);
}

.console-link :deep(.icon:last-child) {
  margin-left: auto;
}

.analysis {
  grid-area: analysis;
  display: grid;
  grid-template-columns: 1.5fr 1fr 1.3fr 1.15fr;
  gap: 12px;
  min-height: 0;
  min-width: 0;
}

.analysis-events {
  min-height: 0;
}

/* 中等宽度：事件流并入波形栏，分析区 3 图并排 */
@media (max-width: 1599px) {
  .mon-grid {
    grid-template-columns: minmax(0, 1fr) 340px;
  }

  .analysis {
    grid-template-columns: 1.45fr 1fr 1.25fr;
  }
}

@media (max-width: 1500px) {
  .wave-hd .badge.on {
    display: none;
  }
}

/* 小桌面：上下堆叠，页面可滚动 */
@media (max-width: 1180px) {
  .mon {
    height: auto;
    min-height: 100%;
  }

  .mon-grid {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(340px, auto) auto auto;
    grid-template-areas:
      'wave'
      'side'
      'analysis';
  }

  .wave-events {
    flex-basis: 260px;
  }

  .side {
    flex-direction: row;
    flex-wrap: wrap;
    overflow: visible;
  }

  .side > * {
    flex: 1 1 300px;
  }

  .analysis {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-auto-rows: 300px;
  }

  .analysis-events {
    grid-column: 1 / -1;
  }
}
</style>
