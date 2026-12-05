<script setup>
/* WiFi / 4G 双网链路胶囊：当前链路图标、信号格、延迟、丢帧率、切换次数 */
import { computed } from 'vue'
import Icon from '../ui/Icon.vue'
import SignalBars from '../ui/SignalBars.vue'
import { csqBars, csqToRssi, fmtNum, rssiBars } from '../../core/format'

const props = defineProps({
  link: { type: Object, default: null },
  offline: { type: Boolean, default: false },
})

const net = computed(() => props.link?.net ?? 'wifi')
const bars = computed(() => (net.value === 'wifi' ? rssiBars(props.link?.wifi_rssi) : csqBars(props.link?.csq)))
const label = computed(() => {
  const l = props.link
  if (!l) return '--'
  return net.value === 'wifi' ? `${l.wifi_rssi ?? '--'} dBm` : `CSQ ${l.csq ?? '--'}`
})
const tip = computed(() => {
  const l = props.link
  if (!l) return ''
  const extra = net.value === 'wifi' ? '' : ` · 估算 ${csqToRssi(l.csq)} dBm`
  return `${net.value === 'wifi' ? 'WiFi (HC-25)' : '4G (L610)'}${extra} · 延迟 ${l.delay_ms ?? '--'} ms · 丢帧率 ${fmtNum(l.loss_pct, 1)}% · 累计切换 ${l.switch_count ?? 0} 次`
})
</script>

<template>
  <div class="capsule link" :class="[`net-${net}`, { off: offline }]" :title="tip">
    <Icon :name="net === 'wifi' ? 'wifi' : 'signal'" :size="15" />
    <span class="net">{{ net === 'wifi' ? 'WiFi' : '4G' }}</span>
    <SignalBars :bars="bars" :height="12" />
    <span class="sep" />
    <span class="val tnum">{{ label }}</span>
    <span class="sep" />
    <span class="val tnum">{{ link?.delay_ms ?? '--' }}<i>ms</i></span>
    <span class="sep opt" />
    <span class="val opt tnum">丢帧 <b>{{ fmtNum(link?.loss_pct, 1) }}</b><i>%</i></span>
    <span class="sep opt" />
    <span class="val opt tnum">切换 <b>×{{ link?.switch_count ?? 0 }}</b></span>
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

.link.wifi {
  color: var(--ecg);
}

.link.net-4g {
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
