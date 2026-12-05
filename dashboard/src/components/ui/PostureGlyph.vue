<script setup>
/* 端侧体位矢量图标（MPU6050 处理结果）：平躺 / 静坐 / 站立 / 行走 / 跌倒 */
defineProps({
  posture: { type: String, default: 'unknown' },
  width: { type: Number, default: 76 },
})
</script>

<template>
  <svg
    :width="width"
    :height="Math.round(width * 0.75)"
    viewBox="0 0 64 48"
    fill="none"
    stroke="currentColor"
    stroke-width="2.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    class="glyph"
  >
    <path d="M5 43h54" class="ground" />
    <template v-if="posture === 'supine'">
      <circle cx="13.5" cy="34.5" r="4.3" />
      <path d="M18.2 35.2h21.3M39.5 35.2l9.5-4.6M39.5 35.2l12 1.2M25.5 35.2l8.5-6.4" />
    </template>
    <template v-else-if="posture === 'sitting'">
      <circle cx="29.5" cy="9.6" r="4.3" />
      <path d="M29.5 14v16M29.5 30h14.5v13M29.5 18.5l10.5 7.6" />
      <path d="M21.5 30.6h23.5" class="aux" />
    </template>
    <template v-else-if="posture === 'standing'">
      <circle cx="32" cy="7.6" r="4.3" />
      <path d="M32 12v17M32 29l-4.2 14M32 29l4.2 14M32 16l-6.2 12M32 16l6.2 12" />
    </template>
    <template v-else-if="posture === 'walking'">
      <circle cx="29" cy="7.6" r="4.3" />
      <path d="M29 12v16.5M29 28.5l-8.5 7.6-2.2 7M29 28.5l9.2 5.6 1 7M29 15.5l-8.2 8.2M29 15.5l8.6 6" />
      <path d="M44.5 12.5c2 2 2 4.8 0 6.8M47.8 9.6c3.3 3.3 3.3 8.6 0 11.9" class="aux" />
    </template>
    <template v-else-if="posture === 'fallen'">
      <circle cx="11" cy="35" r="4.3" />
      <path d="M15.6 35.6l17 2.6M32.6 38.2l13.6-5.8M32.6 38.2l15.6 3.2M23 36.6l6.4-8.2" />
      <path d="M36.5 22.5l1.8 3.6M45.5 21l-1.6 3.8M41 19v4" class="alert" />
    </template>
    <template v-else>
      <circle cx="32" cy="9" r="4.3" stroke-dasharray="3 3" />
      <path d="M32 15.5V30M32 30l-4 13M32 30l4 13M32 18l-5 9M32 18l5 9" stroke-dasharray="3 3" opacity="0.55" />
    </template>
  </svg>
</template>

<style scoped>
.glyph {
  color: var(--ink-1);
  flex: 0 0 auto;
}

.ground {
  stroke: var(--line-3);
  stroke-width: 2;
}

.aux {
  opacity: 0.45;
  stroke-width: 2;
}

.alert {
  stroke: var(--red);
  stroke-width: 2.4;
}
</style>
