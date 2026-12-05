<script setup>
/* 图表卡片外壳：标题 + 图例/工具插槽 + 自适应绘图区 + 统计页脚 */
defineProps({
  title: { type: String, default: '' },
  sub: { type: String, default: '' },
})
</script>

<template>
  <section class="card chart-card">
    <header class="card-hd">
      <span class="card-title">{{ title }}</span>
      <span v-if="sub" class="card-sub">{{ sub }}</span>
      <span class="grow" />
      <slot name="tools" />
    </header>
    <div class="card-bd plot">
      <slot />
    </div>
    <footer v-if="$slots.foot" class="card-ft">
      <slot name="foot" />
    </footer>
  </section>
</template>

<style scoped>
.plot {
  padding: 6px 6px 4px;
  display: flex;
  flex-direction: column;
}

.plot > :deep(*) {
  flex: 1 1 auto;
  min-height: 0;
}

.card-ft {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px 12px;
  padding: 5px 12px 7px;
  border-top: 1px solid var(--line-1);
  font-size: 12px;
  color: var(--ink-3);
  font-variant-numeric: tabular-nums;
  min-height: 28px;
}

.card-ft :deep(b) {
  font-weight: 600;
  color: var(--ink-1);
  margin-left: 3px;
}

.card-ft :deep(i) {
  font-style: normal;
  margin-left: 1px;
}
</style>
