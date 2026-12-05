<script setup>
/* 优先告警横幅：高度固定（--banner-h），报警只改变配色与内容，绝不挤压波形区
   状态优先级：设备离线 → 活跃报警 → 无数据（技术报警）→ 监护中
   没有数据 ≠ 安全：通讯中断时绝不显示「监护中 · 无活跃报警」 */
import { computed, ref } from 'vue'
import Icon from '../ui/Icon.vue'
import SeverityTag from '../ui/SeverityTag.vue'
import { state, topEventOf } from '../../stores/registry'
import { ackEvent } from '../../composables/useAck'
import { canManage } from '../../core/rbac'
import { NO_DATA_TEXT, useNoData } from '../../composables/useNoData'
import { FLAG, fmtClock, fmtElapsed, hasFlag, kindLabel } from '../../core/format'

const props = defineProps({
  deviceId: { type: String, required: true },
  readonly: { type: Boolean, default: false },
})

const canAck = computed(() => !props.readonly && canManage(props.deviceId))

const snap = computed(() => state.devices[props.deviceId] ?? null)
const top = computed(() => topEventOf(props.deviceId))
const count = computed(() => (state.active[props.deviceId] ?? []).length)
const critical = computed(() => !!top.value && (top.value.severity === 'critical' || top.value.kind === 'sos'))
const elapsed = computed(() => (top.value?.t_start_ms != null ? Math.max(0, (state.now - top.value.t_start_ms) / 1000) : NaN))
const offline = computed(() => !!snap.value && snap.value.online === false)
/* 技术报警（无数据 / 通讯中断）：设备离线与活跃报警优先 */
const nd = useNoData(() => props.deviceId)
const cause = computed(() => (offline.value || top.value ? null : nd.cause.value))
const wait = computed(() => cause.value === 'connecting' || cause.value === 'unknown')
const ageSec = computed(() => nd.ageMs.value / 1000)
const flags = computed(() => snap.value?.vitals?.ecg_flags ?? 0)
const cfg = computed(() => {
  const sh = snap.value?.config_shadow
  return sh?.reported ?? sh?.desired ?? {}
})
const busy = ref(false)

async function ack() {
  if (!top.value || busy.value) return
  busy.value = true
  try {
    await ackEvent(top.value)
  } finally {
    busy.value = false
  }
}

const chips = computed(() => {
  const s = snap.value
  const v = s?.vitals
  const out = []
  out.push({ k: '采样率', v: `${s?.fs ?? '--'}`, u: 'Hz' })
  out.push({ k: '50 Hz 陷波', v: hasFlag(flags.value, FLAG.NOTCH) ? '开' : '关', tone: hasFlag(flags.value, FLAG.NOTCH) ? 'good' : 'warn' })
  const sqi = v?.sqi
  // 未知（尚无数据）不着色：只有确有读数时才按区间给 good / warn / high
  out.push({ k: 'SQI', v: sqi ?? '--', tone: !(sqi >= 60) ? (Number.isFinite(sqi) ? 'high' : '') : sqi >= 80 ? 'good' : 'warn' })
  out.push({ k: '阈值', v: cfg.value.thr_low != null ? `${cfg.value.thr_low}–${cfg.value.thr_high}` : '--', u: 'bpm' })
  return out
})
const warnChips = computed(() => {
  const f = flags.value
  const out = []
  if (hasFlag(f, FLAG.DAC)) out.push({ t: 'DAC 自测波形', tone: 'cyan' })
  if (hasFlag(f, FLAG.ARTIFACT)) out.push({ t: '体动伪影 · 心率仅供参考', tone: 'warn' })
  if (hasFlag(f, FLAG.NO_HR) || snap.value?.vitals?.rhythm_code === 5) out.push({ t: '导联脱落 / 无信号', tone: 'high' })
  if (hasFlag(f, FLAG.LOCAL_ALARM)) out.push({ t: '设备本地报警中', tone: 'high' })
  return out
})
</script>

<template>
  <section
    class="banner"
    :class="{ critical, high: top && !critical, offline, nodata: !!cause, wait, acked: !!top?.ack_by }"
    role="status"
    aria-live="polite"
  >
    <div class="stripe" aria-hidden="true" />

    <div class="left">
      <template v-if="offline">
        <Icon name="cloud-off" :size="18" class="lead-ico" />
        <b>设备离线</b>
        <span class="dim">
          最后在线帧 {{ fmtClock(snap?.link?.last_frame_ms) }} · 断网期间数据持续写入设备 SDRAM，重连后自动补传
        </span>
      </template>

      <template v-else-if="top">
        <SeverityTag :severity="top.severity" :pulse="critical" />
        <span class="kind">{{ kindLabel(top.kind) }}</span>
        <span class="title ellipsis">{{ top.title }}</span>
        <span class="elapsed tnum">已持续 <b>{{ fmtElapsed(elapsed) }}</b></span>
        <span v-if="count > 1" class="more tnum">另 {{ count - 1 }} 项活跃报警</span>
        <span v-if="top.ack_by" class="acked"><Icon name="check" :size="14" /> {{ top.ack_by }} 已确认</span>
      </template>

      <template v-else-if="cause">
        <Icon :name="wait ? 'refresh' : 'cloud-off'" :size="18" class="lead-ico" :class="{ spin: cause === 'connecting' }" />
        <b>{{ NO_DATA_TEXT[cause].title }}</b>
        <span class="dim tnum">
          {{ NO_DATA_TEXT[cause].sub }}
          <template v-if="cause === 'stream' || cause === 'nosignal'">· 已中断 {{ fmtElapsed(ageSec) }}</template>
        </span>
      </template>

      <template v-else>
        <Icon name="shield-check" :size="18" class="lead-ico ok-ico" />
        <b>监护中</b>
        <span class="dim">无活跃报警</span>
      </template>
    </div>

    <div class="right">
      <div v-if="!top && !offline && !cause" class="chips tnum">
        <span v-for="c in chips" :key="c.k" class="chip-x" :class="c.tone">{{ c.k }} <b>{{ c.v }}</b><i v-if="c.u">{{ c.u }}</i></span>
      </div>
      <div v-if="warnChips.length" class="chips">
        <span v-for="c in warnChips" :key="c.t" class="chip-x warn-chip" :class="c.tone">{{ c.t }}</span>
      </div>
      <button v-if="top && !top.ack_by && canAck" type="button" class="btn btn--danger ack-btn" :disabled="busy" @click="ack">
        <Icon v-if="busy" name="refresh" :size="16" class="spin" />
        <Icon v-else :name="critical ? 'bell-off' : 'check'" :size="16" />
        <span v-if="top.kind === 'sos'">确认并安抚</span>
        <span v-else-if="critical">确认危急报警</span>
        <span v-else>确认报警</span>
      </button>
      <span v-else-if="top && !top.ack_by && !canAck" class="tag tag--muted">只读视图</span>
      <span v-else-if="top && top.ack_by" class="ack-note ellipsis" :title="top.ack_note || ''">
        <Icon name="check" :size="14" /> 已确认 · 响应 {{ top.ack_latency_s ?? '--' }} s
      </span>
    </div>
  </section>
</template>

<style scoped>
.banner {
  height: var(--banner-h);
  flex: 0 0 var(--banner-h);
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 14px 0 18px;
  border-radius: var(--r-md);
  background: var(--bg-1);
  border: 1px solid var(--line-1);
  position: relative;
  overflow: hidden;
  min-width: 0;
  transition:
    background-color 0.25s var(--ease),
    border-color 0.25s var(--ease);
}

.stripe {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 4px;
  background: var(--ecg);
}

.left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 auto;
  font-size: 13.5px;
  white-space: nowrap;
}

.left b {
  font-size: 14.5px;
}

.dim {
  color: var(--ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.lead-ico {
  color: var(--ink-3);
}

.ok-ico {
  color: var(--ecg);
}

.kind {
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.title {
  color: var(--ink-2);
  min-width: 0;
  max-width: 46ch;
}

.elapsed {
  color: var(--ink-2);
  padding: 3px 9px;
  border-radius: 5px;
  background: var(--bg-3);
}

.elapsed b {
  font-size: 15px;
  color: var(--ink-1);
}

.more {
  color: var(--ink-3);
  font-size: 12px;
}

.acked {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--ecg);
  font-weight: 600;
}

.right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  min-width: 0;
}

.chips {
  display: flex;
  align-items: center;
  gap: 6px;
}

.chip-x {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  height: 26px;
  padding: 0 9px;
  border-radius: 13px;
  align-items: center;
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  color: var(--ink-3);
  font-size: 12px;
  white-space: nowrap;
}

.chip-x b {
  font-weight: 600;
  color: var(--ink-1);
}

.chip-x i {
  font-style: normal;
  color: var(--ink-3);
}

.chip-x.good b {
  color: var(--ecg);
}

.chip-x.warn {
  color: var(--amber);
  background: var(--amber-a08);
  border-color: var(--amber-a30);
}

.chip-x.high {
  color: var(--red);
  background: var(--red-a08);
  border-color: var(--red-a32);
}

.chip-x.cyan {
  color: var(--cyan);
  background: var(--cyan-a10);
  border-color: var(--cyan-a32);
}

.ack-btn {
  --btn-h: 38px;
  font-size: 14px;
  font-weight: 700;
  padding: 0 18px;
  animation: ack-pulse 1.2s ease-out infinite;
}

.ack-note {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--ink-2);
  font-size: 12.5px;
  max-width: 260px;
}

/* 状态配色：高危（鲜红常亮）/ 危急（鲜红脉冲应急条） */
.banner.high,
.banner.critical {
  border-color: var(--red-a32);
}

.banner.high .stripe,
.banner.critical .stripe {
  width: 10px;
  background: repeating-linear-gradient(
    -45deg,
    var(--red) 0 6px,
    rgba(255, 255, 255, 0.28) 6px 12px
  );
}

.banner.high .lead-ico,
.banner.critical .lead-ico {
  color: var(--red);
}

.banner.critical {
  background: linear-gradient(90deg, rgba(255, 77, 94, 0.26), rgba(255, 77, 94, 0.05) 46%),
    linear-gradient(var(--bg-1), var(--bg-1));
  animation: glow-red 1.2s ease-in-out infinite;
  border-color: var(--red);
  box-shadow: 0 0 0 1px var(--red-a16), 0 0 26px var(--red-a16) inset;
}

.banner.critical .stripe {
  animation: blink 0.7s steps(1) infinite;
}

.banner.acked {
  animation: none;
  background: var(--bg-1);
  box-shadow: none;
  border-color: var(--amber-a30);
}

.banner.offline {
  border-color: var(--amber-a30);
}

.banner.offline .stripe {
  width: 10px;
  background: repeating-linear-gradient(-45deg, var(--amber) 0 6px, rgba(0, 0, 0, 0.25) 6px 12px);
}

.banner.offline .lead-ico {
  color: var(--amber);
}

/* 技术报警（通讯中断 / 无数据）：琥珀斜纹 —— 区别于生理报警的红色与正常态的绿色 */
.banner.nodata {
  border-color: var(--amber-a30);
}

.banner.nodata .stripe {
  width: 10px;
  background: repeating-linear-gradient(-45deg, var(--amber) 0 6px, rgba(0, 0, 0, 0.25) 6px 12px);
}

.banner.nodata .lead-ico {
  color: var(--amber);
}

.banner.nodata b {
  color: var(--amber);
}

/* 建连宽限期 / 床位未接入：中性灰，不占用报警位的视觉权重 */
.banner.nodata.wait {
  border-color: var(--line-1);
}

.banner.nodata.wait .stripe {
  width: 4px;
  background: var(--ink-4);
}

.banner.nodata.wait .lead-ico,
.banner.nodata.wait b {
  color: var(--ink-2);
}

@keyframes ack-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 rgba(255, 77, 94, 0.5);
  }
  70% {
    box-shadow: 0 0 0 8px rgba(255, 77, 94, 0);
  }
}
</style>
