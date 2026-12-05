<script setup>
/* 实时心电条带：Canvas 2D + 60 fps 渲染循环（数据来自非响应式 EcgTimeline） */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { EcgRenderer } from '../../core/EcgRenderer'
import { observeSize, rafLoop } from '../../core/rafLoop'
import { getRt } from '../../stores/runtime'
import Icon from '../ui/Icon.vue'

const props = defineProps({
  deviceId: { type: String, required: true },
  /** true：监护仪扫描（游标书写 + 擦除间隙）；false：走纸滚动（默认） */
  sweep: { type: Boolean, default: false },
  mmPerSec: { type: Number, default: 25 },
  /** 滚动模式下固定时间窗（秒），为空则按走纸速度 */
  windowSec: { type: Number, default: null },
  grid: { type: String, default: 'full' },
  glow: { type: Boolean, default: true },
  markers: { type: Boolean, default: true },
  beats: { type: Boolean, default: true },
  leadOff: { type: Boolean, default: false },
  showFrozenBadge: { type: Boolean, default: true },
  /** main：35 s 主时间轴；mini：中央站缩略缓冲（ward_ecg，可为 125 Hz） */
  source: { type: String, default: 'main' },
  padTop: { type: Number, default: 6 },
  padBottom: { type: Number, default: 6 },
  /** false：暂停绘制（如手机端被其它页覆盖时），数据仍持续写入时间轴缓冲 */
  active: { type: Boolean, default: true },
})
const emit = defineEmits(['freeze-change'])
const canvasEl = ref(null)
const wrapEl = ref(null)
const frozen = ref(false)
let renderer = null
let stopRaf = null
let stopObs = null
const tlOf = () => getRt(props.deviceId)[props.source === 'mini' ? 'mini' : 'timeline']

/** 按需订阅共享的 60 fps 渲染循环（不可见时不占用 CPU） */
function syncRaf() {
  const want = props.active && renderer
  if (want && !stopRaf) stopRaf = rafLoop.add((ts) => renderer.draw(tlOf(), ts, { leadOff: props.leadOff }))
  else if (!want && stopRaf) {
    stopRaf()
    stopRaf = null
  }
}
watch(() => props.active, syncRaf)

function syncOpts() {
  if (!renderer) return
  Object.assign(renderer.o, {
    sweep: props.sweep,
    mmPerSec: props.mmPerSec,
    windowSec: props.windowSec,
    grid: props.grid,
    glow: props.glow,
    markers: props.markers,
    beats: props.beats,
    padT: props.padTop,
    padB: props.padBottom,
  })
}

function setFreeze(on) {
  if (!renderer) return
  const tl = tlOf()
  if (on && !renderer.frozen) renderer.freeze(tl)
  else if (!on && renderer.frozen) {
    renderer.unfreeze()
    tl.resync()
  }
  if (frozen.value !== renderer.frozen) {
    frozen.value = renderer.frozen
    emit('freeze-change', frozen.value)
  }
}

const toggleFreeze = () => setFreeze(!frozen.value)

watch(
  () => [props.sweep, props.mmPerSec, props.windowSec, props.grid, props.glow, props.markers, props.beats, props.padTop, props.padBottom],
  syncOpts,
)
watch(
  () => props.deviceId,
  () => setFreeze(false),
)

onMounted(() => {
  renderer = new EcgRenderer(canvasEl.value)
  syncOpts()
  const r0 = wrapEl.value.getBoundingClientRect()
  renderer.resize(r0.width, r0.height)
  stopObs = observeSize(wrapEl.value, (w, h) => renderer.resize(w, h))
  syncRaf()
})

onBeforeUnmount(() => {
  stopRaf?.()
  stopObs?.()
  stopRaf = stopObs = null
})

defineExpose({ toggleFreeze, setFreeze, frozen, setGainLock: (v) => renderer && (renderer.lockGain = !!v) })
</script>

<template>
  <div ref="wrapEl" class="ecg-strip" :class="{ 'is-frozen': frozen }">
    <canvas ref="canvasEl" class="ecg-canvas" />
    <div v-if="frozen && showFrozenBadge" class="frozen-badge tnum">
      <Icon name="pause" :size="14" />
      已冻结 FROZEN
    </div>
    <slot />
  </div>
</template>

<style scoped>
.ecg-strip {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  background: var(--plot);
}

.ecg-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
}

.frozen-badge {
  position: absolute;
  top: 10px;
  right: 12px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 9px;
  border-radius: 5px;
  background: rgba(51, 140, 237, 0.2);
  border: 1px solid var(--blue);
  color: #cfe4ff;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
  pointer-events: none;
}
</style>
