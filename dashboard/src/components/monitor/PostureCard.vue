<script setup>
/* 体位与活动：姿态示意图、躯干倾角、体动强度、累计步数 */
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
const motionTone = computed(() => (imu.value.motion_artifact ? 'warn' : motion.value > 60 ? 'warn' : 'normal'))
</script>

<template>
  <section class="card" :class="{ 'card--alarm': posture === 'fallen' }">
    <header class="card-hd">
      <span class="card-title">体位与活动</span>
      <span class="grow" />
      <span v-if="posture === 'fallen'" class="tag tag--critical is-pulse"><Icon name="alert" :size="12" />疑似跌倒</span>
      <span v-else-if="imu.motion_artifact" class="tag tag--warn"><Icon name="zap" :size="12" />剧烈体动</span>
    </header>

    <div class="card-bd body">
      <div class="pose">
        <PostureGlyph :posture="posture" :width="compact ? 48 : 54" :class="{ fallen: posture === 'fallen' }" />
        <div class="pose-txt">
          <b>{{ imu.posture_label || postureLabel(posture) }}</b>
          <span class="sub tnum">倾角 {{ fmtNum(tilt, 0) }}°</span>
        </div>
      </div>

      <div class="stats">
        <div class="stat">
          <div class="stat-hd">
            <span class="label">体动</span>
            <b class="tnum" :class="motionTone">{{ Math.round(motion) }}</b>
          </div>
          <div class="track">
            <i class="fill" :class="motionTone" :style="{ width: `${motion}%` }" />
          </div>
        </div>
        <div class="stat step">
          <span class="label">步数</span>
          <b class="tnum">{{ steps }}</b>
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
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding-top: 4px;
}

.pose {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  color: var(--ink-1);
}

.pose-txt {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.pose-txt b {
  font-size: 17px;
  font-weight: 600;
  white-space: nowrap;
}

.sub {
  font-size: 12px;
  color: var(--ink-3);
  white-space: nowrap;
}

.stats {
  display: flex;
  align-items: center;
  gap: 16px;
  flex: 0 0 auto;
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 68px;
}

.stat-hd {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
}

.stat b {
  font-size: 15px;
  font-weight: 600;
  color: var(--ink-1);
}

.stat b.warn {
  color: var(--amber);
}

.step {
  gap: 2px;
  min-width: 54px;
}

.track {
  position: relative;
  height: 5px;
  border-radius: 3px;
  background: var(--bg-3);
  overflow: hidden;
}

.fill {
  position: absolute;
  inset: 0 auto 0 0;
  border-radius: 3px;
  background: var(--ink-2);
  transition: width 0.6s var(--ease);
}

.fill.warn {
  background: var(--amber);
}
</style>
