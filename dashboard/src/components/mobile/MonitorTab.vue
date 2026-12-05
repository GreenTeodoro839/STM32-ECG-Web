<script setup>
/* 手机端「监护」页：SOS / 危急置顶安抚卡片 → 醒目心率 → 4 秒滚动心电条 →
   在线 / WiFi-4G / SDRAM 状态条 → 紧凑姿态 / 温湿度卡片
   · 正常态与报警态共用同一条状态带的位置：报警只改变配色与内容，不横向挤压
   · 高频 ECG 采样始终留在非响应式 EcgTimeline，画布按 60 fps 共享循环绘制 */
import { computed, ref, watch } from 'vue'
import Icon from '../ui/Icon.vue'
import EcgStrip from '../monitor/EcgStrip.vue'
import LinkCapsule from '../layout/LinkCapsule.vue'
import SdramCapsule from '../layout/SdramCapsule.vue'
import PostureCard from '../monitor/PostureCard.vue'
import EnvCard from '../monitor/EnvCard.vue'
import SeverityTag from '../ui/SeverityTag.vue'
import { activeOf, getLive, state, topEventOf } from '../../stores/registry'
import { ackEvent } from '../../composables/useAck'
import { canManage } from '../../core/rbac'
import { FLAG, fmtClock, fmtElapsed, fmtNum, hasFlag, hrTone, kindLabel, rhythmInfo, sqiTone } from '../../core/format'
import { NO_DATA_TEXT, useNoData } from '../../composables/useNoData'

const props = defineProps({
  deviceId: { type: String, required: true },
  /** 是否位于最上层（被事件 / 控制页覆盖时暂停心电绘制） */
  active: { type: Boolean, default: true },
})
const emit = defineEmits(['go-events'])

const snap = computed(() => state.devices[props.deviceId] ?? null)
const L = computed(() => getLive(props.deviceId))
const online = computed(() => !!snap.value && snap.value.online !== false)

/* ------------------------------------------------------------ 报警 / 安抚 */
const top = computed(() => topEventOf(props.deviceId))
const actives = computed(() => activeOf(props.deviceId))
const count = computed(() => actives.value.length)
const critical = computed(() => !!top.value && (top.value.severity === 'critical' || top.value.kind === 'sos'))
const elapsed = computed(() => (top.value?.t_start_ms != null ? Math.max(0, (state.now - top.value.t_start_ms) / 1000) : NaN))
const busy = ref(false)
const canAck = computed(() => canManage(props.deviceId))

async function ack() {
  if (!top.value || busy.value) return
  busy.value = true
  try {
    await ackEvent(top.value)
  } finally {
    busy.value = false
  }
}

/* ------------------------------------------------------------ 无数据（技术报警）
   没有数据 ≠ 安全：通讯中断 / 设备停止供数时不显示「监护中 · 无活跃报警」，读数置为 -- */
const nd = useNoData(() => props.deviceId)
const stale = computed(() => nd.expired.value)
const cause = computed(() => (online.value && !top.value ? nd.cause.value : null))
const wait = computed(() => cause.value === 'connecting' || cause.value === 'unknown')
const ageSec = computed(() => nd.ageMs.value / 1000)

/* ------------------------------------------------------------ 心率 */
const flags = computed(() => L.value?.ecgFlags ?? snap.value?.vitals?.ecg_flags ?? 0)
const leadOff = computed(() => snap.value?.vitals?.rhythm_code === 5 || hasFlag(flags.value, FLAG.NO_HR))
const cfg = computed(() => {
  const sh = snap.value?.config_shadow
  return sh?.reported ?? sh?.desired ?? {}
})
const hr = computed(() => {
  if (stale.value) return null
  const v = L.value?.hr
  if (Number.isFinite(v) && v > 0) return v
  const s = snap.value?.vitals?.hr
  return Number.isFinite(s) && s > 0 ? s : null
})
const rr = computed(() => {
  if (stale.value) return null
  const v = L.value?.rrMs
  if (Number.isFinite(v) && v > 0) return v
  const s = snap.value?.vitals?.rr_ms
  return Number.isFinite(s) && s > 0 ? s : null
})
/** 读数着色：设备正处于心动过速 / 过缓报警时一律按高危着色，其次按阈值越限判定 */
const tone = computed(() => {
  if (stale.value || leadOff.value) return 'muted'
  const k = top.value?.kind
  if ((k === 'tachy' || k === 'brady') && top.value?.severity !== 'info') return 'high'
  return hrTone(hr.value, cfg.value.thr_low, cfg.value.thr_high)
})
const rhythm = computed(() => rhythmInfo(snap.value?.vitals?.rhythm_code ?? L.value?.rhythmCode ?? 0))
const sqi = computed(() => L.value?.sqi ?? snap.value?.vitals?.sqi ?? NaN)
const notch = computed(() => hasFlag(flags.value, FLAG.NOTCH))
const dac = computed(() => hasFlag(flags.value, FLAG.DAC))
const artifact = computed(() => hasFlag(flags.value, FLAG.ARTIFACT))

/* 心搏律动：beat_count 每变化一次播放一次缩放动画（与桌面主屏一致） */
const heartEl = ref(null)
watch(
  () => L.value?.beatTick,
  () => {
    const el = heartEl.value
    if (!el || typeof el.animate !== 'function') return
    el.getAnimations().forEach((a) => a.cancel())
    el.animate(
      [
        { transform: 'scale(1)', offset: 0 },
        { transform: 'scale(1.22)', offset: 0.22 },
        { transform: 'scale(1.04)', offset: 0.5 },
        { transform: 'scale(1.1)', offset: 0.62 },
        { transform: 'scale(1)', offset: 1 },
      ],
      { duration: 520, easing: 'cubic-bezier(.3,.7,.3,1)' },
    )
  },
)

/* ------------------------------------------------------------ 心电条 */
const strip = ref(null)
const frozen = ref(false)
</script>

<template>
  <div class="mtab">
    <!-- ① 报警 / 安抚 -->
    <section v-if="!online" class="alert offline">
      <Icon name="cloud-off" :size="20" />
      <div class="grow">
        <b>设备离线</b>
        <div class="al-sub">
          最后在线帧 {{ fmtClock(snap?.link?.last_frame_ms) }} · 断网期间数据持续写入 SDRAM，重连后自动补传
        </div>
      </div>
    </section>

    <section v-else-if="top" class="alert" :class="{ critical, high: !critical, acked: !!top.ack_by }" role="alert" aria-live="assertive">
      <div class="al-hd">
        <SeverityTag :severity="top.severity" :pulse="critical" />
        <b class="kind">{{ kindLabel(top.kind) }}</b>
        <span class="grow" />
        <span class="elapsed tnum">已持续 <b>{{ fmtElapsed(elapsed) }}</b></span>
      </div>
      <p class="al-title">{{ top.title || kindLabel(top.kind) }}</p>
      <div v-if="top.ack_by" class="al-done">
        <Icon name="shield-check" :size="18" />
        <span><b>{{ top.ack_by }}</b> 已确认 · 响应 {{ fmtNum(top.ack_latency_s, 1) }} s</span>
      </div>
      <button v-else-if="canAck" type="button" class="m-big danger pulse" :disabled="busy" @click="ack">
        <Icon v-if="busy" name="refresh" :size="20" class="spin" />
        <Icon v-else :name="top.kind === 'sos' ? 'bell-off' : 'hand'" :size="20" />
        {{ top.kind === 'sos' ? '确认并安抚' : critical ? '确认危急报警' : '确认报警' }}
      </button>
      <button v-if="count > 1" type="button" class="more" @click="emit('go-events')">
        另 {{ count - 1 }} 项活跃报警 · 查看全部
        <Icon name="chevron-right" :size="15" />
      </button>
    </section>

    <section v-else-if="cause" class="alert offline" :class="{ wait }" role="status">
      <Icon :name="wait ? 'refresh' : 'cloud-off'" :size="20" :class="{ spin: cause === 'connecting' }" />
      <div class="grow">
        <b>{{ NO_DATA_TEXT[cause].title }}</b>
        <div class="al-sub tnum">
          {{ NO_DATA_TEXT[cause].sub }}
          <template v-if="cause === 'stream' || cause === 'nosignal'"> · 已中断 {{ fmtElapsed(ageSec) }}</template>
        </div>
      </div>
    </section>

    <section v-else class="alert none">
      <Icon name="shield-check" :size="20" />
      <b>监护中</b>
      <span class="dim">无活跃报警</span>
      <span class="grow" />
      <button type="button" class="hist" @click="emit('go-events')">事件记录<Icon name="chevron-right" :size="14" /></button>
    </section>

    <!-- ② 心率 -->
    <section class="vitals" :class="`tone-${tone}`">
      <div class="hr-row">
        <span ref="heartEl" class="heart" :class="{ flat: leadOff || stale }" aria-hidden="true"><Icon name="heart" :size="38" /></span>
        <div class="hr-num tnum">{{ hr ?? '--' }}<i>bpm</i></div>
      </div>
      <div class="v-side">
        <span class="tag" :class="`tag--${rhythm.tone}`">
          <i class="dot" :class="rhythm.tone === 'muted' ? '' : `dot--${rhythm.tone}`" />
          {{ rhythm.label }}
        </span>
        <div class="kv tnum">R-R <b>{{ fmtNum(rr, 0) }}</b><i>ms</i> · 阈值 <b>{{ cfg.thr_low ?? 50 }}</b>–<b>{{ cfg.thr_high ?? 120 }}</b></div>
        <div class="sqi" :class="sqiTone(sqi)">
          SQI
          <span class="sqi-bar"><i :style="{ width: `${Math.max(0, Math.min(100, sqi || 0))}%` }" /></span>
          <b class="tnum">{{ fmtNum(sqi, 0) }}</b>
        </div>
      </div>
    </section>

    <!-- ③ 心电条 -->
    <section class="m-card ecg">
      <header class="ecg-hd">
        <span class="m-h4">心电<span class="sub">ECG · 25 mm/s · 4 s</span></span>
        <span class="grow" />
        <span class="badge" :class="{ on: notch }">陷波 {{ notch ? 'ON' : 'OFF' }}</span>
        <button type="button" class="frz" :class="{ on: frozen }" :aria-pressed="frozen" @click="strip?.toggleFreeze()">
          <Icon :name="frozen ? 'play' : 'pause'" :size="17" />
          {{ frozen ? '恢复' : '冻结' }}
        </button>
      </header>
      <div class="ecg-body">
        <EcgStrip ref="strip" :device-id="deviceId" :sweep="false" :window-sec="4" :active="active" :lead-off="leadOff" @freeze-change="frozen = $event" />
        <span v-if="artifact" class="flag warn"><Icon name="alert" :size="13" />体动伪影干扰</span>
        <span v-else-if="dac" class="flag cyan"><Icon name="chip" :size="13" />DAC 自测</span>
      </div>
    </section>

    <!-- ④ 链路与存储状态 -->
    <div class="status">
      <span class="pill tnum" :class="online ? 'on' : 'off'"><i class="dot" :class="online ? 'dot--good' : ''" />{{ online ? '在线' : '离线' }}</span>
      <LinkCapsule :link="snap?.link" :offline="!online" />
      <SdramCapsule :snap="snap" :progress="state.backfill[deviceId] ?? null" />
    </div>

    <!-- ⑤ 端侧智能与环境 -->
    <PostureCard :device-id="deviceId" compact />
    <EnvCard :device-id="deviceId" compact />
  </div>
</template>

<style scoped>
.mtab {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px var(--m-pad) 16px;
}

/* ---- 报警 / 安抚 ---- */
.alert {
  border-radius: var(--r-md);
  border: 1px solid var(--line-1);
  background: var(--bg-1);
  padding: 0 12px;
  min-height: 48px;
  display: flex;
  align-items: center;
  gap: 10px;
  position: relative;
  overflow: hidden;
  flex-wrap: wrap;
  transition:
    background-color 0.25s var(--ease),
    border-color 0.25s var(--ease);
}

.alert::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 4px;
  background: var(--ecg);
}

.alert.none {
  color: var(--ink-2);
}

.alert.none b {
  font-size: 14.5px;
  color: var(--ink-1);
}

.alert.none > :first-child {
  color: var(--ecg);
}

.hist {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 44px;
  margin-right: -6px;
  padding: 0 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-2);
}

.alert.offline {
  border-color: var(--amber-a30);
  padding-top: 8px;
  padding-bottom: 8px;
}

.alert.offline::before {
  width: 8px;
  background: repeating-linear-gradient(-45deg, var(--amber) 0 6px, rgba(0, 0, 0, 0.25) 6px 12px);
}

.alert.offline > :first-child {
  color: var(--amber);
}

.alert.offline b {
  font-size: 14.5px;
}

/* 建连宽限期 / 床位未接入：中性灰 */
.alert.offline.wait {
  border-color: var(--line-1);
}

.alert.offline.wait::before {
  width: 4px;
  background: var(--ink-4);
}

.alert.offline.wait > :first-child {
  color: var(--ink-3);
}

.al-sub {
  font-size: 12px;
  color: var(--ink-3);
  line-height: 1.45;
  margin-top: 2px;
}

/* 高危 / 危急：报警态（红色斜纹应急条，卡片展开为安抚操作区） */
.alert.high,
.alert.critical {
  border-color: var(--red-a32);
  align-items: stretch;
  padding: 10px 12px 10px 16px;
  flex-direction: column;
  gap: 6px;
}

.alert.high::before,
.alert.critical::before {
  width: 8px;
  background: repeating-linear-gradient(-45deg, var(--red) 0 6px, rgba(255, 255, 255, 0.28) 6px 12px);
}

.alert.critical {
  border-color: var(--red);
  background: linear-gradient(90deg, rgba(255, 77, 94, 0.24), rgba(255, 77, 94, 0.04) 60%), linear-gradient(var(--bg-1), var(--bg-1));
  animation: glow-red 1.2s ease-in-out infinite;
  box-shadow: 0 0 0 1px var(--red-a16);
}

.alert.acked {
  animation: none;
  background: var(--bg-1);
  box-shadow: none;
  border-color: var(--amber-a30);
}

.al-hd {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.kind {
  font-size: 16px;
  font-weight: 700;
}

.elapsed {
  font-size: 12.5px;
  color: var(--ink-2);
  padding: 3px 9px;
  border-radius: 5px;
  background: var(--bg-3);
  white-space: nowrap;
}

.elapsed b {
  font-size: 15px;
  color: var(--ink-1);
}

.al-title {
  font-size: 14px;
  color: var(--ink-2);
  line-height: 1.45;
}

.al-done {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  font-size: 13.5px;
  color: var(--ink-2);
}

.al-done :first-child {
  color: var(--ecg);
}

.al-done b {
  color: var(--ecg);
}

.more {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  height: 40px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-2);
}

/* ---- 心率 ---- */
.vitals {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 8px 14px 8px 12px;
  border-radius: var(--r-md);
  background: var(--bg-1);
  border: 1px solid var(--line-1);
}

.hr-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}

.heart {
  display: inline-flex;
  color: var(--ecg);
  filter: drop-shadow(0 0 10px var(--ecg-a28));
  transform-origin: 50% 60%;
}

.heart.flat {
  color: var(--ink-4);
  filter: none;
}

.hr-num {
  font-size: 76px;
  line-height: 1;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--ecg);
  text-shadow: 0 0 24px var(--ecg-a28);
  min-width: 2.6ch;
  transition: color 0.3s var(--ease);
}

.hr-num i {
  font-style: normal;
  font-size: 15px;
  font-weight: 600;
  margin-left: 6px;
  letter-spacing: 0;
}

.tone-warn .hr-num,
.tone-warn .heart {
  color: var(--amber);
  text-shadow: 0 0 24px var(--amber-a30);
}

.tone-warn .heart {
  filter: drop-shadow(0 0 10px var(--amber-a30));
}

.tone-high .hr-num,
.tone-high .heart {
  color: var(--red);
  text-shadow: 0 0 26px var(--red-a32);
}

.tone-high .heart {
  filter: drop-shadow(0 0 10px var(--red-a32));
}

.tone-muted .hr-num {
  color: var(--ink-3);
  text-shadow: none;
}

.v-side {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  min-width: 0;
}

.kv {
  font-size: 12.5px;
  color: var(--ink-3);
  white-space: nowrap;
}

.kv b {
  font-weight: 600;
  color: var(--ink-1);
}

.kv i {
  font-style: normal;
  margin-right: 2px;
}

.sqi {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-3);
}

.sqi-bar {
  width: 62px;
  height: 6px;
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

.sqi.warn .sqi-bar i {
  background: var(--amber);
}

.sqi.high .sqi-bar i {
  background: var(--red);
}

.sqi b {
  font-weight: 600;
  color: var(--ink-1);
  min-width: 2ch;
  text-align: right;
}

/* ---- 心电条 ---- */
.ecg {
  padding: 0;
  overflow: hidden;
}

.ecg-hd {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 0 0 12px;
  min-height: 48px;
  white-space: nowrap;
}

.ecg-hd .sub {
  overflow: hidden;
  text-overflow: ellipsis;
}

.badge {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-3);
  padding: 3px 9px;
  border-radius: 11px;
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  white-space: nowrap;
}

.badge.on {
  color: var(--ecg);
  background: var(--ecg-a08);
  border-color: var(--ecg-a28);
}

.frz {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 44px;
  padding: 0 10px 0 6px;
  font-size: 14px;
  font-weight: 600;
  white-space: nowrap;
  color: var(--ink-2);
  transition: color 0.15s var(--ease);
}

.frz.on {
  color: var(--blue);
}

.ecg-body {
  position: relative;
  height: 132px;
  display: flex;
  border-top: 1px solid var(--line-1);
}

/* 伪影 / 自测提示浮在画布上，不改变布局 */
.flag {
  position: absolute;
  left: 8px;
  bottom: 8px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 9px;
  border-radius: 12px;
  font-size: 12px;
  font-weight: 600;
  pointer-events: none;
}

.flag.warn {
  color: var(--amber);
  background: var(--amber-a08);
  border: 1px solid var(--amber-a30);
}

.flag.cyan {
  color: var(--cyan);
  background: var(--cyan-a10);
  border: 1px solid var(--cyan-a32);
}

/* ---- 状态条 ---- */
.status {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.status :deep(.capsule) {
  height: 32px;
  font-size: 12.5px;
}

.status :deep(.capsule .opt) {
  display: none;
}

.status :deep(.capsule.link) {
  flex: 1 1 auto;
  justify-content: center;
  min-width: 0;
}

.status :deep(.capsule:last-child) {
  flex: 1 1 100%;
  min-width: 0;
  justify-content: center;
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 11px;
  border-radius: 16px;
  font-size: 12.5px;
  font-weight: 600;
  border: 1px solid var(--line-1);
  background: var(--bg-2);
  white-space: nowrap;
}

.pill.on {
  color: var(--ecg);
}

.pill.off {
  color: var(--ink-2);
}
</style>
