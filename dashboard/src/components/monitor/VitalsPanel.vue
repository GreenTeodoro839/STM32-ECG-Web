<script setup>
/* 核心体征：超大心率读数（心搏图标随 beat_count 律动）、端侧心律判定、上下限阈值、R-R / HRV */
import { computed, ref, watch } from 'vue'
import Icon from '../ui/Icon.vue'
import { getLive, getSnap } from '../../stores/registry'
import { fmtNum, hasFlag, hrTone, rhythmInfo, FLAG } from '../../core/format'
import { useNoData } from '../../composables/useNoData'

const props = defineProps({ deviceId: { type: String, required: true } })

const snap = computed(() => getSnap(props.deviceId))
const L = computed(() => getLive(props.deviceId))
const leadOff = computed(() => snap.value?.vitals?.rhythm_code === 5 || hasFlag(L.value?.ecgFlags ?? snap.value?.vitals?.ecg_flags, FLAG.NO_HR))
/** 读数过期：实时流中断 / 设备离线后超过阈值仍无新数据块 —— 旧值不得继续显示为当前值 */
const nd = useNoData(() => props.deviceId)
const stale = computed(() => nd.expired.value)

/** 心率优先取逐块（200 ms）刷新的实时值，其次取 1 Hz 快照 */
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
/** 读数过期时不保留旧的心律判定 */
const rhythmShown = computed(() => (stale.value ? { label: '无数据', tone: 'muted' } : rhythm.value))
const hrv = computed(() => L.value?.hrv ?? {})

/* 阈值标尺：下限/上限刻度 + 当前心率游标 */
const scale = computed(() => {
  const lo = Number(cfg.value.thr_low) || 50
  const hi = Number(cfg.value.thr_high) || 120
  return { lo, hi, min: Math.max(20, Math.floor(lo * 0.6)), max: Math.ceil(hi * 1.35) }
})
const pct = (v) => `${Math.max(0, Math.min(100, ((v - scale.value.min) / (scale.value.max - scale.value.min)) * 100))}%`
const cursor = computed(() => (hr.value ? pct(hr.value) : null))

/* 心搏律动：beat_count 每变化一次播放一次缩放动画 */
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
        { transform: 'scale(1.24)', offset: 0.22 },
        { transform: 'scale(1.04)', offset: 0.5 },
        { transform: 'scale(1.12)', offset: 0.62 },
        { transform: 'scale(1)', offset: 1 },
      ],
      { duration: 520, easing: 'cubic-bezier(.3,.7,.3,1)' },
    )
  },
)
</script>

<template>
  <section class="card vitals" :class="[`tone-${tone}`]">
    <header class="card-hd">
      <span class="card-title">核心体征</span>
      <span class="card-sub">Vitals · Edge</span>
      <span class="grow" />
      <span class="tag" :class="`tag--${rhythmShown.tone}`" :title="stale ? '实时数据已中断，无当前心律判定' : `端侧心律判定（rhythm_code ${snap?.vitals?.rhythm_code ?? 0}）`">
        <i class="dot" :class="`dot--${rhythmShown.tone === 'muted' ? '' : rhythmShown.tone}`" />
        {{ rhythmShown.label }}
      </span>
    </header>

    <div class="card-bd">
      <div class="hr-row">
        <span ref="heartEl" class="heart" :class="leadOff || stale ? 'flat' : ''" aria-hidden="true">
          <Icon name="heart" :size="46" />
        </span>
        <div
          class="hr-num tnum"
          :title="stale ? '实时数据已中断，读数过期（不显示旧值）' : leadOff ? '无有效心率 / 尚未锁定 R 波' : `${hr ?? '--'} 次每分钟`"
        >
          {{ hr ?? '--' }}<i class="units">bpm</i>
        </div>
      </div>
      <div class="hr-cap">心率 <span>HEART RATE</span> · 端侧 R 波检测</div>

      <div class="scale" :title="`报警阈值 ${scale.lo} – ${scale.hi} bpm`">
        <div class="scale-track">
          <span class="scale-ok" :style="{ left: pct(scale.lo), width: `calc(${pct(scale.hi)} - ${pct(scale.lo)})` }" />
          <i class="scale-mark low" :style="{ left: pct(scale.lo) }" />
          <i class="scale-mark high" :style="{ left: pct(scale.hi) }" />
          <i v-if="cursor" class="scale-cursor" :style="{ left: cursor }" />
        </div>
        <div class="scale-labels tnum">
          <span>下限 <b>{{ scale.lo }}</b></span>
          <span>上限 <b>{{ scale.hi }}</b></span>
        </div>
      </div>

      <div class="cells">
        <div class="cell">
          <span class="label">R-R 间期</span>
          <b class="tnum">{{ fmtNum(rr, 0) }}<i>ms</i></b>
        </div>
        <div class="cell" title="5 分钟 R-R 间期标准差（SDNN）">
          <span class="label">SDNN <em>5min</em></span>
          <b class="tnum">{{ fmtNum(hrv.sdnn, 0) }}<i>ms</i></b>
        </div>
        <div class="cell" title="5 分钟相邻 R-R 间期差值均方根（RMSSD）">
          <span class="label">RMSSD <em>5min</em></span>
          <b class="tnum">{{ fmtNum(hrv.rmssd, 0) }}<i>ms</i></b>
        </div>
      </div>
      <div v-if="hrv.n && hrv.n < 30" class="hrv-note">HRV 统计积累中（{{ hrv.n }}/30 搏）</div>
    </div>
  </section>
</template>

<style scoped>
.vitals {
  flex: 0 0 auto;
}

.hr-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 2px 2px 0 4px;
}

.heart {
  color: var(--ecg);
  filter: drop-shadow(0 0 10px var(--ecg-a28));
  display: inline-flex;
  transform-origin: 50% 60%;
}

.heart.flat {
  color: var(--ink-4);
  filter: none;
  animation: none;
}

.hr-num {
  font-size: 108px;
  line-height: 0.94;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--ecg);
  text-shadow: 0 0 28px var(--ecg-a28);
  min-width: 3ch;
  transition: color 0.3s var(--ease);
}

.hr-num .units {
  font-size: 22px;
  font-weight: 600;
  margin-left: 8px;
  letter-spacing: 0;
}

.tone-warn .hr-num {
  color: var(--amber);
  text-shadow: 0 0 28px var(--amber-a30);
}

.tone-warn .heart {
  color: var(--amber);
  filter: drop-shadow(0 0 10px var(--amber-a30));
}

.tone-high .hr-num {
  color: var(--red);
  text-shadow: 0 0 30px var(--red-a32);
}

.tone-high .heart {
  color: var(--red);
  filter: drop-shadow(0 0 10px var(--red-a32));
}

.tone-muted .hr-num {
  color: var(--ink-3);
  text-shadow: none;
}

.hr-cap {
  margin: 6px 0 12px 4px;
  font-size: 12px;
  color: var(--ink-3);
  letter-spacing: 0.06em;
}

.hr-cap span {
  font-size: 11px;
  letter-spacing: 0.14em;
  opacity: 0.8;
}

.scale-track {
  position: relative;
  height: 10px;
  border-radius: 5px;
  background: var(--bg-3);
  margin: 0 2px;
}

.scale-ok {
  position: absolute;
  top: 0;
  bottom: 0;
  background: var(--ecg-a14);
  border: 1px solid var(--ecg-a28);
  border-radius: 3px;
}

.scale-mark {
  position: absolute;
  top: -3px;
  bottom: -3px;
  width: 2px;
  margin-left: -1px;
  border-radius: 1px;
  background: var(--ink-2);
}

.scale-cursor {
  position: absolute;
  top: 50%;
  width: 12px;
  height: 12px;
  margin: -6px 0 0 -6px;
  border-radius: 50%;
  background: var(--ecg);
  border: 2px solid var(--bg-1);
  box-shadow: 0 0 10px var(--ecg-a28);
  transition: left 0.6s var(--ease);
}

.tone-warn .scale-cursor {
  background: var(--amber);
  box-shadow: 0 0 10px var(--amber-a30);
}

.tone-high .scale-cursor {
  background: var(--red);
  box-shadow: 0 0 10px var(--red-a32);
}

.scale-labels {
  display: flex;
  justify-content: space-between;
  margin-top: 5px;
  font-size: 12px;
  color: var(--ink-3);
}

.scale-labels b {
  color: var(--ink-1);
  font-weight: 600;
}

.cells {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  margin-top: 14px;
  border-top: 1px solid var(--line-1);
  padding-top: 12px;
  gap: 4px;
}

.cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.cell .label {
  white-space: nowrap;
}

.cell em {
  font-style: normal;
  font-size: 10.5px;
  color: var(--ink-4);
}

.cell b {
  font-size: 20px;
  font-weight: 600;
  color: var(--ink-1);
  line-height: 1.15;
}

.cell b i {
  font-style: normal;
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-3);
  margin-left: 2px;
}

.hrv-note {
  margin-top: 8px;
  font-size: 11.5px;
  color: var(--ink-4);
}

/* 低高度屏幕（如 1366×768）：压缩主屏右栏，保证一屏放下 */
@media (max-height: 840px) {
  .vitals .card-bd {
    padding: 8px 12px 10px;
  }

  .hr-num {
    font-size: 84px;
  }

  .hr-num .units {
    font-size: 19px;
  }

  .hr-row :deep(.icon) {
    width: 38px;
    height: 38px;
  }

  .hr-cap {
    display: none;
  }

  .scale {
    margin-top: 8px;
  }

  .cells {
    margin-top: 10px;
    padding-top: 9px;
  }

  .cell b {
    font-size: 17px;
  }
}
</style>
