<script setup>
/* 端侧体位与运动卡片（MPU6050 处理结果）：姿态矢量图标、躯干倾角、体动强度、累计步数 */
import { computed } from 'vue'
import Icon from '../ui/Icon.vue'
import PostureGlyph from '../ui/PostureGlyph.vue'
import { getSnap } from '../../stores/registry'
import { fmtNum, postureLabel } from '../../core/format'

const props = defineProps({ deviceId: { type: String, required: true }, compact: { type: Boolean, default: false } })

const snap = computed(() => getSnap(props.deviceId))
const imu = computed(() => snap.value?.imu ?? {})
const posture = computed(() => imu.value.posture ?? 'unknown')
const tilt = computed(() => (Number.isFinite(imu.value.tilt_deg) ? imu.value.tilt_deg : null))
const motion = computed(() => Math.max(0, Math.min(100, Number.isFinite(imu.value.motion_score) ? imu.value.motion_score : 0)))
const steps = computed(() => (Number.isFinite(imu.value.steps) ? imu.value.steps.toLocaleString('en-US') : '--'))
const needle = computed(() => {
  const a = ((tilt.value ?? 0) * Math.PI) / 180
  return { x2: 32 + 23 * Math.sin(a), y2: 36 - 23 * Math.cos(a) }
})
const motionTone = computed(() => (imu.value.motion_artifact ? 'artifact' : motion.value > 60 ? 'high' : motion.value > 25 ? 'mid' : 'low'))
</script>

<template>
  <section class="card" :class="{ 'card--alarm': posture === 'fallen' }">
    <header class="card-hd">
      <span class="card-title">体位与运动</span>
      <span class="card-sub">Posture · MPU6050</span>
      <span class="grow" />
      <span v-if="posture === 'fallen'" class="tag tag--critical is-pulse"><Icon name="alert" :size="12" />疑似跌倒</span>
      <span v-else-if="imu.motion_artifact" class="tag tag--warn"><Icon name="zap" :size="12" />剧烈体动</span>
    </header>

    <div class="card-bd body">
      <div class="pose">
        <PostureGlyph :posture="posture" :width="compact ? 62 : 78" :class="{ fallen: posture === 'fallen' }" />
        <div class="pose-txt">
          <b>{{ imu.posture_label || postureLabel(posture) }}</b>
          <span class="label">端侧姿态解算</span>
        </div>
      </div>

      <div class="dial" title="躯干倾角（相对竖直方向）">
        <svg viewBox="0 0 64 40" width="72" height="45" aria-hidden="true">
          <path d="M6 36a26 26 0 0 1 52 0" class="arc" />
          <path d="M32 36V13" class="ref" />
          <line :x1="32" :y1="36" :x2="needle.x2" :y2="needle.y2" class="needle" />
          <circle cx="32" cy="36" r="2.6" class="hub" />
        </svg>
        <div class="dial-txt">
          <b class="tnum">{{ fmtNum(tilt, 0) }}<i>°</i></b>
          <span class="label">躯干倾角</span>
        </div>
      </div>

      <div class="bottom">
        <div class="meter">
          <div class="meter-hd">
            <span class="label">体动强度</span>
            <b class="tnum" :class="motionTone">{{ Math.round(motion) }}</b>
          </div>
          <div class="track">
            <i class="fill" :class="motionTone" :style="{ width: `${motion}%` }" />
            <s class="tick" style="left: 25%" />
            <s class="tick" style="left: 50%" />
            <s class="tick" style="left: 75%" />
          </div>
        </div>

        <div class="step">
          <Icon name="person" :size="18" />
          <div>
            <b class="tnum">{{ steps }}</b>
            <span class="label">累计步数</span>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.fallen {
  color: var(--red);
}

.body {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  grid-template-areas:
    'pose dial'
    'bottom bottom';
  gap: 10px 12px;
  align-items: center;
}

.bottom {
  grid-area: bottom;
  display: grid;
  grid-template-columns: minmax(0, 1.3fr) auto;
  gap: 14px;
  align-items: center;
  padding-top: 9px;
  border-top: 1px solid var(--line-1);
}

.pose {
  grid-area: pose;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  color: var(--ink-1);
}

.pose-txt {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.pose-txt b {
  font-size: 18px;
  font-weight: 700;
  white-space: nowrap;
}

.dial {
  grid-area: dial;
  display: flex;
  flex-direction: column;
  align-items: center;
}

.arc {
  fill: none;
  stroke: var(--bg-4);
  stroke-width: 4;
  stroke-linecap: round;
}

.ref {
  stroke: var(--line-3);
  stroke-width: 1;
  stroke-dasharray: 2 3;
}

.needle {
  stroke: var(--ecg);
  stroke-width: 2.4;
  stroke-linecap: round;
  transition: all 0.6s var(--ease);
}

.hub {
  fill: var(--ink-2);
}

.dial-txt {
  display: flex;
  flex-direction: column;
  align-items: center;
  line-height: 1.15;
}

.dial-txt b {
  font-size: 16px;
  font-weight: 600;
}

.dial-txt i {
  font-style: normal;
  font-size: 12px;
  color: var(--ink-3);
}

.meter {
  min-width: 0;
}

.meter-hd {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  margin-bottom: 5px;
}

.meter-hd b {
  font-size: 14px;
  font-weight: 600;
}

.track {
  position: relative;
  height: 8px;
  border-radius: 4px;
  background: var(--bg-3);
  overflow: hidden;
}

.fill {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  border-radius: 4px;
  background: #dfe6f0;
  transition: width 0.8s var(--ease);
}

.fill.mid {
  background: #b9c6d8;
}

.fill.high {
  background: var(--amber);
}

.fill.artifact {
  background: repeating-linear-gradient(135deg, var(--amber) 0 6px, #ffd98a 6px 12px);
}

.tick {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: var(--bg-1);
  opacity: 0.7;
}

.high,
.artifact {
  color: var(--amber);
}

.step {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--ink-2);
  white-space: nowrap;
}

.step > div {
  display: flex;
  flex-direction: column;
  line-height: 1.1;
}

.step b {
  font-size: 15px;
  font-weight: 600;
  color: var(--ink-1);
}
</style>
