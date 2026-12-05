<script setup>
/* 核心体征：大字心率读数、心律判定、报警阈值区间、R-R 与 HRV 指标 */
import { computed, ref, watch } from 'vue'
import Icon from '../ui/Icon.vue'
import { getLive, getSnap } from '../../stores/registry'
import { fmtNum, hasFlag, hrTone, rhythmInfo, FLAG } from '../../core/format'
import { useNoData } from '../../composables/useNoData'

const props = defineProps({ deviceId: { type: String, required: true } })

const snap = computed(() => getSnap(props.deviceId))
const L = computed(() => getLive(props.deviceId))
const leadOff = computed(() => snap.value?.vitals?.rhythm_code === 5 || hasFlag(L.value?.ecgFlags ?? snap.value?.vitals?.ecg_flags, FLAG.NO_HR))
const nd = useNoData(() => props.deviceId)
const stale = computed(() => nd.expired.value)

const hr = computed(() => {
  if (stale.value) return null
  const v = L.value?.hr
  if (Number.isFinite(v) && v > 0) return v
  const s = snap.value?.vitals?.hr
  return Number.isFinite(s) && s > 0 ? s : null
})
const rr = computed(() => {
  if (stale.value) return null
  const v = L.value?.rrMs
  if (Number.isFinite(v) && v > 0) return v
  const s = snap.value?.vitals?.rr_ms
  return Number.isFinite(s) && s > 0 ? s : null
})
const cfg = computed(() => {
  const sh = snap.value?.config_shadow
  return sh?.reported ?? sh?.desired ?? {}
})
const tone = computed(() => (stale.value || leadOff.value ? 'muted' : hrTone(hr.value, cfg.value.thr_low, cfg.value.thr_high)))
const rhythm = computed(() => rhythmInfo(snap.value?.vitals?.rhythm_code ?? L.value?.rhythmCode ?? 0))
const rhythmShown = computed(() => (stale.value ? { label: '无数据', tone: 'muted' } : rhythm.value))
const hrv = computed(() => L.value?.hrv ?? {})

const scale = computed(() => {
  const lo = Number(cfg.value.thr_low) || 50
  const hi = Number(cfg.value.thr_high) || 120
  return { lo, hi, min: Math.max(20, Math.floor(lo * 0.6)), max: Math.ceil(hi * 1.35) }
})
const pct = (v) => `${Math.max(0, Math.min(100, ((v - scale.value.min) / (scale.value.max - scale.value.min)) * 100))}%`
const cursor = computed(() => (hr.value ? pct(hr.value) : null))

const heartEl = ref(null)
watch(
  () => L.value?.beatTick,
  () => {
    const el = heartEl.value
    if (!el) return
    el.getAnimations().forEach((a) => a.cancel())
    el.animate(
      [
        { transform: 'scale(1)', offset: 0 },
        { transform: 'scale(1.2)', offset: 0.22 },
        { transform: 'scale(1.03)', offset: 0.5 },
        { transform: 'scale(1)', offset: 1 },
      ],
      { duration: 480, easing: 'cubic-bezier(.3,.7,.3,1)' },
    )
  },
)
</script>

<template>
  <section class="card vitals" :class="[`tone-${tone}`]">
    <header class="card-hd">
      <span class="card-title">心率</span>
      <span class="grow" />
      <span class="tag" :class="`tag--${rhythmShown.tone}`">
        <i class="dot" :class="`dot--${rhythmShown.tone === 'muted' ? '' : rhythmShown.tone}`" />
        {{ rhythmShown.label }}
      </span>
    </header>

    <div class="card-bd">
      <div class="hr-row">
        <span ref="heartEl" class="heart" :class="leadOff || stale ? 'flat' : ''" aria-hidden="true">
          <Icon name="heart" :size="32" />
        </span>
        <div class="hr-num tnum">
          {{ hr ?? '--' }}<i class="units">bpm</i>
        </div>
      </div>

      <div class="scale" :title="`心率报警阈值 ${scale.lo}–${scale.hi} bpm`">
        <div class="scale-track">
          <span class="scale-ok" :style="{ left: pct(scale.lo), width: `calc(${pct(scale.hi)} - ${pct(scale.lo)})` }" />
          <i v-if="cursor" class="scale-cursor" :style="{ left: cursor }" />
        </div>
        <div class="scale-labels tnum">
          <span>下限 {{ scale.lo }}</span>
          <span>上限 {{ scale.hi }}</span>
        </div>
      </div>

      <div class="cells" :title="hrv.n && hrv.n < 30 ? `5 分钟 HRV 统计积累中（${hrv.n}/30 搏）` : '5 分钟心率变异性统计'">
        <div class="cell">
          <span class="label">R-R 间期</span>
          <b class="tnum">{{ fmtNum(rr, 0) }}<i>ms</i></b>
        </div>
        <div class="cell">
          <span class="label">SDNN</span>
          <b class="tnum">{{ fmtNum(hrv.sdnn, 0) }}<i>ms</i></b>
        </div>
        <div class="cell">
          <span class="label">RMSSD</span>
          <b class="tnum">{{ fmtNum(hrv.rmssd, 0) }}<i>ms</i></b>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.vitals {
  flex: 0 0 auto;
}

.hr-row {
  display: flex;
  align-items: baseline;
  gap: 12px;
  padding: 2px 0 6px;
}

.heart {
  color: var(--ecg);
  display: inline-flex;
  align-self: center;
  transform-origin: 50% 60%;
}

.heart.flat {
  color: var(--ink-4);
}

.hr-num {
  font-size: 76px;
  line-height: 0.96;
  font-weight: 700;
  letter-spacing: -0.025em;
  color: var(--ecg);
  min-width: 3ch;
  transition: color 0.3s var(--ease);
}

.hr-num .units {
  font-size: 18px;
  font-weight: 500;
  margin-left: 6px;
  letter-spacing: 0;
}

.tone-warn .hr-num,
.tone-warn .heart {
  color: var(--amber);
}

.tone-high .hr-num,
.tone-high .heart {
  color: var(--red);
}

.tone-muted .hr-num {
  color: var(--ink-3);
}

.scale {
  margin-top: 6px;
}

.scale-track {
  position: relative;
  height: 6px;
  border-radius: 3px;
  background: var(--bg-3);
}

.scale-ok {
  position: absolute;
  top: 0;
  bottom: 0;
  background: var(--ecg-a14);
  border-radius: 3px;
}

.scale-cursor {
  position: absolute;
  top: 50%;
  width: 10px;
  height: 10px;
  margin: -5px 0 0 -5px;
  border-radius: 50%;
  background: var(--ecg);
  border: 2px solid var(--bg-1);
  transition: left 0.6s var(--ease);
}

.tone-warn .scale-cursor {
  background: var(--amber);
}

.tone-high .scale-cursor {
  background: var(--red);
}

.scale-labels {
  display: flex;
  justify-content: space-between;
  margin-top: 4px;
  font-size: 11.5px;
  color: var(--ink-3);
}

.cells {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  margin-top: 12px;
  border-top: 1px solid var(--line-1);
  padding-top: 10px;
  gap: 6px;
}

.cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.cell b {
  font-size: 17px;
  font-weight: 600;
  color: var(--ink-1);
  line-height: 1.2;
}

.cell b i {
  font-style: normal;
  font-size: 11.5px;
  font-weight: 400;
  color: var(--ink-3);
  margin-left: 2px;
}

@media (max-height: 820px) {
  .hr-num {
    font-size: 62px;
  }

  .cells {
    margin-top: 9px;
    padding-top: 8px;
  }

  .cell b {
    font-size: 15.5px;
  }
}
</style>
