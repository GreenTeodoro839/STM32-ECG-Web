<script setup>
/* 告警横幅：平时完全隐藏，仅在异常/告警/离线/通讯中断时出现
   状态优先级：设备离线 → 活跃报警 → 通讯中断（无数据） → 信号硬件提示 */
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

const nd = useNoData(() => props.deviceId)
/** 建连宽限期（connecting）不弹横幅，避免刚进入页面时闪烁 */
const cause = computed(() => {
  if (offline.value || top.value) return null
  const c = nd.cause.value
  return c && c !== 'connecting' ? c : null
})
const ageSec = computed(() => nd.ageMs.value / 1000)
const flags = computed(() => snap.value?.vitals?.ecg_flags ?? 0)
const busy = ref(false)

const warnChips = computed(() => {
  const f = flags.value
  const out = []
  if (hasFlag(f, FLAG.NO_HR) || snap.value?.vitals?.rhythm_code === 5) out.push({ t: '导联脱落 / 无信号', tone: 'high' })
  if (hasFlag(f, FLAG.LOCAL_ALARM)) out.push({ t: '设备本地报警中', tone: 'high' })
  if (hasFlag(f, FLAG.ARTIFACT)) out.push({ t: '体动干扰 · 心率仅供参考', tone: 'warn' })
  if (hasFlag(f, FLAG.DAC)) out.push({ t: 'DAC 自测波形', tone: 'cyan' })
  return out
})

const visible = computed(() => offline.value || !!top.value || !!cause.value || warnChips.value.length > 0)

async function ack() {
  if (!top.value || busy.value) return
  busy.value = true
  try {
    await ackEvent(top.value)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section
    v-if="visible"
    class="banner"
    :class="{ critical, high: top && !critical && top.severity === 'high', warn: top && top.severity === 'warn', offline, nodata: !!cause, acked: !!top?.ack_by }"
    role="status"
    aria-live="polite"
  >
    <div class="left">
      <template v-if="offline">
        <Icon name="cloud-off" :size="17" class="lead-ico" />
        <b>设备离线</b>
        <span class="dim">最后在线 {{ fmtClock(snap?.link?.last_frame_ms) }} · 断网数据已缓存至设备，重连后自动补传</span>
      </template>

      <template v-else-if="top">
        <SeverityTag :severity="top.severity" :pulse="critical" />
        <b class="kind">{{ kindLabel(top.kind) }}</b>
        <span class="title ellipsis">{{ top.title }}</span>
        <span class="elapsed tnum">{{ fmtElapsed(elapsed) }}</span>
        <span v-if="count > 1" class="more tnum">+{{ count - 1 }} 项</span>
      </template>

      <template v-else-if="cause">
        <Icon name="cloud-off" :size="17" class="lead-ico" />
        <b>{{ NO_DATA_TEXT[cause].title }}</b>
        <span class="dim tnum">
          {{ NO_DATA_TEXT[cause].sub }}
          <template v-if="cause === 'stream' || cause === 'nosignal'"> · 已中断 {{ fmtElapsed(ageSec) }}</template>
        </span>
      </template>

      <template v-else>
        <Icon name="alert" :size="16" class="lead-ico" />
        <span class="dim">信号状态提示</span>
      </template>
    </div>

    <div class="right">
      <div v-if="warnChips.length" class="chips">
        <span v-for="c in warnChips" :key="c.t" class="tag" :class="`tag--${c.tone}`">{{ c.t }}</span>
      </div>
      <button v-if="top && !top.ack_by && canAck" type="button" class="btn btn--sm btn--danger ack-btn" :disabled="busy" @click="ack">
        <Icon v-if="busy" name="refresh" :size="14" class="spin" />
        <Icon v-else name="check" :size="14" />
        {{ top.kind === 'sos' ? '确认并安抚' : '确认报警' }}
      </button>
      <span v-else-if="top && top.ack_by" class="ack-note ellipsis">
        <Icon name="check" :size="14" />{{ top.ack_by }} 已确认
      </span>
    </div>
  </section>
</template>

<style scoped>
.banner {
  min-height: var(--banner-h);
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 14px 6px 16px;
  border-radius: var(--r-md);
  background: var(--bg-1);
  border: 1px solid var(--line-2);
  border-left: 3px solid var(--amber);
  min-width: 0;
}

.left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 auto;
  font-size: 13px;
  white-space: nowrap;
}

.left b {
  font-size: 13.5px;
  font-weight: 600;
}

.dim {
  color: var(--ink-2);
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.lead-ico {
  color: var(--amber);
  flex: 0 0 auto;
}

.title {
  color: var(--ink-2);
  min-width: 0;
}

.elapsed {
  color: var(--ink-2);
  font-size: 12.5px;
  padding: 2px 8px;
  border-radius: 4px;
  background: var(--bg-3);
}

.more {
  color: var(--ink-3);
  font-size: 12px;
}

.right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}

.chips {
  display: flex;
  align-items: center;
  gap: 6px;
}

.ack-btn {
  --btn-h: 30px;
  padding: 0 14px;
  font-weight: 600;
}

.ack-note {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--ecg);
  font-size: 12.5px;
  font-weight: 600;
}

.banner.high,
.banner.critical {
  background: var(--red-a08);
  border-color: var(--red-a32);
  border-left-color: var(--red);
}

.banner.critical {
  animation: glow-red 1.4s ease-in-out infinite;
}

.banner.acked {
  animation: none;
  background: var(--bg-1);
  border-color: var(--line-2);
  border-left-color: var(--amber);
}

.banner.warn,
.banner.offline,
.banner.nodata {
  background: var(--amber-a08);
  border-color: var(--amber-a30);
  border-left-color: var(--amber);
}
</style>
