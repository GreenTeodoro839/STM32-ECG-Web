<script setup>
import { computed } from 'vue'
import { SOURCE_LABEL } from '../../core/format'

const props = defineProps({
  /** 'edge' | 'cloud' | 'backfill' | 'rule' */
  source: { type: String, default: 'edge' },
})
const cls = computed(
  () => `tag--${props.source === 'backfill' ? 'cyan' : props.source === 'cloud' ? 'info' : props.source === 'rule' ? 'violet' : 'muted'}`,
)
</script>

<template>
  <span
    class="tag"
    :class="cls"
    :title="
      source === 'backfill'
        ? '断网期间缓存于 SDRAM，重连后补传恢复'
        : source === 'cloud'
          ? '云端复核补充'
          : source === 'rule'
            ? '由自定义报警规则引擎触发'
            : '设备端主动识别上报'
    "
  >
    {{ SOURCE_LABEL[source] ?? source }}
  </span>
</template>
