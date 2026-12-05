<script setup>
import { computed } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({
  severity: { type: String, default: 'info' },
  /** 是否显示脉冲（活跃的危急事件） */
  pulse: { type: Boolean, default: false },
  icon: { type: Boolean, default: true },
})
const map = {
  critical: { tone: 'critical', label: '危急', icon: 'octagon' },
  high: { tone: 'high', label: '高危', icon: 'alert' },
  warn: { tone: 'warn', label: '预警', icon: 'alert' },
  info: { tone: 'info', label: '提示', icon: 'info' },
}
const s = computed(() => map[props.severity] ?? { tone: 'muted', label: props.severity || '正常', icon: 'info' })
</script>

<template>
  <span class="tag" :class="[`tag--${s.tone}`, { 'is-pulse': pulse }]">
    <Icon v-if="icon" :name="s.icon" :size="12" />
    {{ s.label }}
  </span>
</template>

<style scoped>
.is-pulse {
  animation: tag-pulse 1.1s ease-out infinite;
}

@keyframes tag-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 rgba(255, 77, 94, 0.6);
  }
  70% {
    box-shadow: 0 0 0 5px rgba(255, 77, 94, 0);
  }
}
</style>
