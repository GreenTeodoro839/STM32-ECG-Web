<script setup>
/* 4G 链路状态：信号格、延迟与丢帧率 */
import { computed } from 'vue'
import Icon from '../ui/Icon.vue'
import SignalBars from '../ui/SignalBars.vue'
import { csqBars, csqToRssi, fmtCsq, fmtNum } from '../../core/format'

const props = defineProps({
  link: { type: Object, default: null },
  offline: { type: Boolean, default: false },
})

const status = computed(() => props.offline ? null : props.link)
const bars = computed(() => csqBars(status.value?.csq))
const tip = computed(() => {
  if (props.offline) return '4G 设备离线'
  const l = status.value
  if (!l) return '4G (L610)'
  const rssi = csqToRssi(l.csq)
  const signal = Number.isFinite(rssi) ? ` · 估算 ${rssi} dBm` : ''
  return `4G (L610)${signal} · 延迟 ${l.delay_ms ?? '--'} ms · 丢帧率 ${fmtNum(l.loss_pct, 1)}%`
})
</script>

<template>
  <div class="capsule link" :class="{ off: offline }" :title="tip">
    <Icon name="signal" :size="15" />
    <span class="net">4G</span>
    <SignalBars :bars="bars" :height="12" />
    <span class="sep" />
    <span class="val tnum">CSQ {{ fmtCsq(status?.csq) }}</span>
    <span class="sep" />
    <span class="val tnum">{{ status?.delay_ms ?? '--' }}<i>ms</i></span>
    <span class="sep opt" />
    <span class="val opt tnum">丢帧 <b>{{ fmtNum(status?.loss_pct, 1) }}</b><i>%</i></span>
  </div>
</template>

<style scoped>
.capsule {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: 14px;
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  white-space: nowrap;
  color: var(--ink-2);
}

.link {
  color: var(--blue);
}

.link.off {
  color: var(--ink-3);
}

.net {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-1);
}

.sep {
  width: 1px;
  height: 12px;
  background: var(--line-2);
}

.val {
  font-size: 12px;
  color: var(--ink-2);
}

.val b {
  font-weight: 600;
  color: var(--ink-1);
}

.val i {
  font-style: normal;
  margin-left: 2px;
  color: var(--ink-3);
}

@media (max-width: 1460px) {
  .opt {
    display: none;
  }
}
</style>
