<script setup>
/* 信号格：0..4 格 */
const props = defineProps({
  bars: { type: Number, default: 0 },
  height: { type: Number, default: 14 },
})
</script>

<template>
  <span class="bars" :style="{ height: `${height}px` }" aria-hidden="true">
    <i v-for="i in 4" :key="i" :style="{ height: `${3 + (i - 1) * ((height - 3) / 3)}px` }" :class="{ on: i <= props.bars }" />
  </span>
</template>

<style scoped>
.bars {
  display: inline-flex;
  align-items: flex-end;
  gap: 2px;
}

.bars i {
  width: 3px;
  border-radius: 1px;
  background: var(--bg-4);
  display: block;
}

.bars i.on {
  background: currentColor;
}
</style>
