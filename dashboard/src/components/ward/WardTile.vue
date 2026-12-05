<script setup>
/* 床位卡片：实时缩略心电 + 大号心率 + SQI + 姿态 + 温湿度 + 双网链路 + SDRAM 补传徽章
   存在 critical / high 报警时红框脉冲高亮（由父级置顶） */
import { computed, ref, watch } from 'vue'
import Icon from '../ui/Icon.vue'
import SignalBars from '../ui/SignalBars.vue'
import SeverityTag from '../ui/SeverityTag.vue'
import EcgStrip from '../monitor/EcgStrip.vue'
import { state } from '../../stores/registry'
import { csqBars, fmtNum, hasFlag, postureLabel, rhythmInfo, rssiBars, sevRank } from '../../core/format'
import { NO_DATA_MS } from '../../composables/useNoData'
import { openReplay } from '../../stores/ui'

const props = defineProps({
  deviceId: { type: String, required: true },
  list: { type: Boolean, default: false },
})

const bornAt = Date.now()

const snap = computed(() => state.devices[props.deviceId] ?? null)
const online = computed(() => !!snap.value && snap.value.online !== false)
/* 无数据（技术报警）：中央站流断开，或该床位超过阈值没有新快照 ——
   旧读数不能当作实时值：心率置为 --、缩略图叠加「无数据」、不再显示「无报警」 */
const stale = computed(() => {
  if (!snap.value || !online.value) return false
  const at = state.snapAt[props.deviceId] ?? 0
  return state.wardStatus !== 'open' ? at > 0 || state.now - bornAt > 4000 : state.now - (at || bornAt) > NO_DATA_MS
})
const hr = computed(() => {
  if (stale.value) return null
  const v = snap.value?.vitals?.hr
  return Number.isFinite(v) && v > 0 ? v : null
})
const rhythm = computed(() => rhythmInfo(snap.value?.vitals?.rhythm_code ?? 0))
const sqi = computed(() => snap.value?.vitals?.sqi ?? NaN)
const imu = computed(() => snap.value?.imu ?? {})
const env = computed(() => snap.value?.env ?? {})
const link = computed(() => snap.value?.link ?? {})
const flags = computed(() => snap.value?.vitals?.ecg_flags ?? 0)
const leadOff = computed(() => snap.value?.vitals?.rhythm_code === 5 || hasFlag(flags.value, 0x01))

const top = computed(() => {
  let best = null
  for (const e of state.active[props.deviceId] ?? []) {
    if (!best || sevRank(e.severity) > sevRank(best.severity)) best = e
  }
  return best
})
const level = computed(() => {
  const r = Math.max(sevRank(top.value?.severity), sevRank(snap.value?.highest_severity))
  if (snap.value?.sos_active) return 'critical'
  return r >= 3 ? (r === 4 || top.value?.severity === 'critical' ? 'critical' : 'high') : r === 2 ? 'warn' : 'none'
})
const thr = computed(() => {
  const sh = snap.value?.config_shadow
  const c = sh?.reported ?? sh?.desired ?? {}
  return { lo: Number(c.thr_low) || 50, hi: Number(c.thr_high) || 120 }
})
const hrTone = computed(() => {
  if (!online.value || stale.value || !hr.value || leadOff.value) return 'muted'
  if (thr.value && (hr.value > thr.value.hi || hr.value < thr.value.lo)) return 'high'
  return 'good'
})
const syncActive = computed(() => !!state.backfill[props.deviceId]?.syncing || (snap.value?.sdram?.pending_blocks ?? 0) > 0)
const syncPct = computed(() => (state.backfill[props.deviceId]?.syncing ? state.backfill[props.deviceId]?.sync_pct ?? 0 : snap.value?.sdram?.sync_pct ?? 100))
const bars = computed(() => (link.value.net === 'wifi' ? rssiBars(link.value.wifi_rssi) : csqBars(link.value.csq)))

/* 心搏律动（1 Hz 快照中的 beat_count 变化） */
const heartEl = ref(null)
watch(
  () => snap.value?.vitals?.beat_count,
  () => {
    const el = heartEl.value
    if (!el || !online.value) return
    el.getAnimations().forEach((a) => a.cancel())
    el.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.22)' }, { transform: 'scale(1)' }], { duration: 520, easing: 'cubic-bezier(.3,.7,.3,1)' })
  },
)

function openTop(e) {
  e.stopPropagation()
  if (top.value) openReplay(top.value, props.deviceId)
}
</script>

<template>
  <article
    class="tile"
    :class="[`lv-${level}`, { off: !online, list }]"
    :title="snap ? `${snap.bed_name} · 点击进入单床监护` : '设备未注册'"
    tabindex="0"
    role="link"
    @click="$router.push({ name: 'monitor', params: { id: deviceId } })"
    @keydown.enter="$router.push({ name: 'monitor', params: { id: deviceId } })"
  >
    <header class="hd">
      <div class="bed">
        <i class="dot" :class="online ? 'dot--good' : ''" />
        <b class="ellipsis">{{ snap?.bed_name ?? deviceId }}</b>
        <span class="note ellipsis">{{ snap?.patient_note ?? '未注册设备' }}</span>
      </div>
      <div class="hd-r">
        <template v-if="list">
          <span v-if="syncActive" class="tag tag--cyan tnum"><Icon name="chip" :size="12" class="spin" />补传 {{ Math.round(syncPct) }}%</span>
          <span class="mini tnum"><Icon :name="imu.posture === 'fallen' ? 'alert' : 'person'" :size="13" />{{ postureLabel(imu.posture) }}</span>
          <span class="mini tnum"><Icon name="thermometer" :size="13" />{{ fmtNum(env.temp_c, 1) }}°C {{ fmtNum(env.humi_pct, 0) }}%</span>
        </template>
        <span v-if="stale" class="tag tag--warn tnum" :title="state.wardStatus === 'open' ? '该床位已停止上报，读数过期' : '中央站实时流已断开，显示的是最后收到的数据'">
          <Icon name="cloud-off" :size="12" />无数据
        </span>
        <SeverityTag v-if="top" :severity="top.severity" :pulse="level === 'critical'" class="sev" @click="openTop" />
        <span v-else-if="!stale" class="tag tag--muted">{{ online ? '无报警' : '离线' }}</span>
      </div>
    </header>

    <div class="ecg">
      <EcgStrip
        :device-id="deviceId"
        source="mini"
        :sweep="false"
        :mm-per-sec="25"
        grid="mini"
        :markers="false"
        :beats="false"
        :glow="false"
        :lead-off="leadOff"
        :show-frozen-badge="false"
        :pad-top="0"
        :pad-bottom="0"
      />
      <div v-if="!online" class="off"><Icon name="cloud-off" :size="18" /> 设备离线</div>
      <div v-else-if="stale" class="off nodata"><Icon name="cloud-off" :size="18" /> 无数据</div>
      <span v-if="hasFlag(flags, 0x10)" class="art tag tag--warn"><Icon name="alert" :size="12" />体动伪影</span>
    </div>

    <div class="hrblk">
      <div class="hr-row">
        <span ref="heartEl" class="heart" :class="hrTone"><Icon name="heart" :size="26" /></span>
        <span class="hr tnum" :class="hrTone">{{ hr ?? '--' }}<i>bpm</i></span>
      </div>
      <div class="rhythm ellipsis" :class="rhythm.tone">{{ rhythm.label }}</div>
      <div class="sqi">
        <span class="sqi-bar"><i :style="{ width: `${Math.max(0, Math.min(100, sqi || 0))}%` }" :class="sqi >= 80 ? '' : sqi >= 60 ? 'warn' : 'bad'" /></span>
        <span class="tnum">SQI {{ fmtNum(sqi, 0) }}</span>
      </div>
    </div>

    <footer v-if="!list" class="ft">
      <span class="mini" :class="{ fallen: imu.posture === 'fallen' }"><Icon :name="imu.posture === 'fallen' ? 'alert' : 'person'" :size="13" />{{ postureLabel(imu.posture) }}</span>
      <span class="mini tnum"><Icon name="thermometer" :size="13" />{{ fmtNum(env.temp_c, 1) }}<i>°C</i></span>
      <span class="mini tnum"><Icon name="droplet" :size="13" />{{ fmtNum(env.humi_pct, 0) }}<i>%</i></span>
      <span class="grow" />
      <span v-if="syncActive" class="tag tag--cyan tnum"><Icon name="chip" :size="12" class="spin" />SDRAM 补传 {{ Math.round(syncPct) }}%</span>
      <span class="mini link" :class="link.net === 'wifi' ? 'wifi' : 'four'">
        <Icon :name="link.net === 'wifi' ? 'wifi' : 'signal'" :size="13" />
        <SignalBars :bars="bars" :height="11" />
        <span class="tnum">{{ link.net === 'wifi' ? `${link.wifi_rssi ?? '--'} dBm` : `CSQ ${link.csq ?? '--'}` }} · {{ link.delay_ms ?? '--' }} ms</span>
      </span>
    </footer>
  </article>
</template>

<style scoped>
.tile {
  position: relative;
  background: var(--bg-1);
  border: 1px solid var(--line-1);
  border-radius: var(--r-md);
  display: grid;
  grid-template-columns: minmax(0, 1fr) 196px;
  grid-template-rows: auto minmax(0, 1fr) auto;
  grid-template-areas:
    'hd hd'
    'ecg hr'
    'ft ft';
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  cursor: pointer;
  transition:
    border-color 0.2s var(--ease),
    background-color 0.2s var(--ease),
    transform 0.12s var(--ease);
}

.tile:hover {
  border-color: var(--line-3);
}

.tile:focus-visible {
  outline: 2px solid var(--blue);
  outline-offset: 2px;
}

.tile.lv-warn {
  border-color: var(--amber-a30);
}

/* 高危：红框常亮；危急：红框脉冲 + 内发光 */
.tile.lv-high {
  border-color: var(--red);
}

.tile.lv-critical {
  border-color: var(--red);
  animation: pulse-red 1.2s ease-out infinite;
  box-shadow: 0 0 28px var(--red-a16) inset;
}

.tile.off {
  opacity: 0.78;
}

.hd {
  grid-area: hd;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line-1);
  min-width: 0;
  background: var(--bg-2);
}

.bed {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1 1 auto;
}

.bed b {
  font-size: 14px;
  font-weight: 700;
  white-space: nowrap;
}

.note {
  font-size: 12px;
  color: var(--ink-3);
  min-width: 0;
}

.hd-r {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.sev {
  cursor: pointer;
}

.ecg {
  grid-area: ecg;
  position: relative;
  min-width: 0;
  min-height: 0;
  display: flex;
  margin: 8px 0 8px 8px;
  border-radius: var(--r-sm);
  overflow: hidden;
  border: 1px solid var(--line-1);
}

.off {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  background: rgba(9, 12, 16, 0.72);
  color: var(--ink-3);
  font-size: 12.5px;
  font-weight: 600;
}

.off.nodata {
  color: var(--amber);
}

.art {
  position: absolute;
  left: 8px;
  top: 8px;
  pointer-events: none;
}

.hrblk {
  grid-area: hr;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
  padding: 6px 14px 6px 12px;
  min-width: 0;
}

.hr-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.heart {
  color: var(--ecg);
  display: inline-flex;
  transform-origin: 50% 60%;
  flex: 0 0 auto;
}

.heart.high {
  color: var(--red);
}

.heart.muted {
  color: var(--ink-4);
}

.hr {
  font-size: clamp(44px, 4.6vw, 82px);
  line-height: 0.92;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--ecg);
  white-space: nowrap;
}

.hr i {
  font-style: normal;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0;
  color: var(--ink-3);
  margin-left: 6px;
}

.hr.high {
  color: var(--red);
}

.hr.muted {
  color: var(--ink-3);
}

.rhythm {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-2);
}

.rhythm.good {
  color: var(--ecg);
}

.rhythm.high,
.rhythm.critical {
  color: var(--red);
}

.rhythm.warn {
  color: var(--amber);
}

.sqi {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11.5px;
  color: var(--ink-3);
  white-space: nowrap;
}

.sqi-bar {
  width: 64px;
  height: 5px;
  border-radius: 3px;
  background: var(--bg-4);
  overflow: hidden;
  flex: 0 0 auto;
}

.sqi-bar i {
  display: block;
  height: 100%;
  border-radius: 3px;
  background: var(--ecg);
  transition: width 0.6s var(--ease);
}

.sqi-bar i.warn {
  background: var(--amber);
}

.sqi-bar i.bad {
  background: var(--red);
}

.ft {
  grid-area: ft;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 7px 12px;
  border-top: 1px solid var(--line-1);
  font-size: 12px;
  min-width: 0;
  overflow: hidden;
}

.mini {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--ink-2);
  white-space: nowrap;
}

.mini i {
  font-style: normal;
  color: var(--ink-3);
}

.mini.fallen {
  color: var(--red);
}

.mini.link {
  color: var(--ecg);
}

.mini.link.four {
  color: var(--blue);
}

/* 单列布局：横向条带 */
.tile.list {
  grid-template-columns: minmax(260px, 1.1fr) minmax(0, 2fr) 250px;
  grid-template-rows: minmax(132px, auto);
  grid-template-areas: 'hd ecg hr';
}

.tile.list .hd {
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 6px;
  border-bottom: 0;
  border-right: 1px solid var(--line-1);
}

.tile.list .hd-r {
  justify-content: flex-start;
}

.tile.list .ecg {
  margin: 8px;
}

.tile.list .hrblk {
  border-left: 1px solid var(--line-1);
}

.tile.list .hr {
  font-size: 46px;
}
</style>
