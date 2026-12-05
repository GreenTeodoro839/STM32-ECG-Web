<script setup>
/* SDRAM 断网补传进度胶囊：固定占位，状态切换不引起顶栏抖动 */
import { computed } from 'vue'
import Icon from '../ui/Icon.vue'
import { fmtKb } from '../../core/format'

const props = defineProps({
  snap: { type: Object, default: null },
  progress: { type: Object, default: null },
})

const syncing = computed(() => !!props.progress?.syncing)
const pending = computed(() => {
  if (syncing.value) return props.progress?.pending_blocks ?? 0
  return props.snap?.sdram?.pending_blocks ?? 0
})
const active = computed(() => syncing.value || pending.value > 0)
const pct = computed(() => {
  if (!active.value) return 100
  return syncing.value ? (props.progress?.sync_pct ?? 0) : (props.snap?.sdram?.sync_pct ?? 0)
})
const total = computed(() => (syncing.value ? props.progress?.total_blocks ?? 0 : pending.value))
const text = computed(() =>
  active.value ? `SDRAM 补传 ${Math.round(pct.value)}% · 剩余 ${pending.value} 块` : 'SDRAM 就绪',
)
const tip = computed(() =>
  active.value
    ? `断网期间缓存于 32 MB SDRAM 的历史数据块正在重连后低速补传（共 ${total.value} 块，已缝合 ${total.value - pending.value} 块）；补传块绝不写入实时播放游标`
    : `环形块缓存空闲：已用 ${fmtKb(props.snap?.sdram?.used_kb, '0')} / ${fmtKb(props.snap?.sdram?.total_kb ?? 32768)}（约可存 18 小时波形）`,
)
</script>

<template>
  <div class="capsule" :class="{ active }" :title="tip" role="status">
    <Icon name="chip" :size="15" class="ico" :class="{ spin: active }" />
    <span class="txt tnum">{{ text }}</span>
    <span class="bar" aria-hidden="true"><i :style="{ width: `${Math.max(3, Math.min(100, pct))}%` }" /></span>
  </div>
</template>

<style scoped>
.capsule {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 28px;
  min-width: 206px;
  padding: 0 10px 2px;
  border-radius: 14px;
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  white-space: nowrap;
  color: var(--ink-3);
  overflow: hidden;
  transition:
    color 0.3s var(--ease),
    border-color 0.3s var(--ease);
}

.capsule.active {
  color: var(--cyan);
  border-color: var(--cyan-a32);
  background: var(--cyan-a10);
}

.txt {
  font-size: 12px;
  font-weight: 600;
}

.ico.spin {
  animation: spin 1.6s linear infinite;
}

.bar {
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: 3px;
  height: 3px;
  border-radius: 2px;
  background: var(--bg-4);
  overflow: hidden;
  opacity: 0;
}

.active .bar {
  opacity: 1;
}

.bar i {
  display: block;
  height: 100%;
  border-radius: 2px;
  background: var(--cyan);
  background-image: repeating-linear-gradient(135deg, rgba(255, 255, 255, 0.35) 0 4px, transparent 4px 8px);
  transition: width 0.4s var(--ease);
}
</style>
