<script setup>
/* 病房微环境卡片：温度 + 热应激体感、湿度、气压 + 1 小时趋势、照度 + 昼夜、综合舒适度
   （AHT10 + BMP280 + AP3216C，全部为 STM32 端侧解算后的物理量） */
import { computed } from 'vue'
import Icon from '../ui/Icon.vue'
import { getSnap } from '../../stores/registry'
import { ENV_TONE, LIGHT_ICON, LIGHT_STATE, PRESS_TREND, envLevelLabel, fmtNum } from '../../core/format'

const props = defineProps({ deviceId: { type: String, required: true }, compact: { type: Boolean, default: false } })

const snap = computed(() => getSnap(props.deviceId))
const env = computed(() => snap.value?.env ?? {})
const level = computed(() => env.value.env_level ?? 'comfort')
const tone = computed(() => ENV_TONE[level.value] ?? 'good')

const tiles = computed(() => {
  const e = env.value
  const cfg = snap.value?.config_shadow?.reported ?? {}
  const hot = e.temp_c != null && cfg.temp_high != null && e.temp_c > cfg.temp_high
  const cold = e.temp_c != null && cfg.temp_low != null && e.temp_c < cfg.temp_low
  const humid = e.humi_pct != null && cfg.humi_high != null && e.humi_pct > cfg.humi_high
  return [
    { k: 'temp', icon: 'thermometer', v: fmtNum(e.temp_c, 1), u: '°C', label: '温度', sub: `热应激体感 ${fmtNum(e.heat_index_c, 1)}°C`, tone: hot || cold ? 'critical' : '' },
    { k: 'humi', icon: 'droplet', v: fmtNum(e.humi_pct, 1), u: '%RH', label: '湿度', sub: humid ? `超出上限 ${fmtNum(cfg.humi_high, 0)}%` : '相对湿度', tone: humid ? 'warn' : '' },
    { k: 'press', icon: 'gauge', v: fmtNum(e.press_hpa, 1), u: 'hPa', label: '气压', sub: `1 小时${PRESS_TREND[e.press_trend] ?? '平稳'}`, trend: e.press_trend ?? 'stable' },
    { k: 'lux', icon: LIGHT_ICON[e.light_state] ?? 'sun', v: fmtNum(e.lux, 0), u: 'lx', label: '照度', sub: LIGHT_STATE[e.light_state] ?? '--', light: e.light_state ?? 'day' },
  ]
})
</script>

<template>
  <section class="card" :class="{ 'card--warn': level === 'warn', 'card--alarm': level === 'danger' }">
    <header class="card-hd">
      <span class="card-title">病房微环境</span>
      <span class="card-sub">Env · AHT10 / BMP280 / AP3216C</span>
      <span class="grow" />
      <span class="tag" :class="`tag--${tone}`"><i class="dot" :class="`dot--${tone}`" />{{ envLevelLabel(level) }}</span>
    </header>

    <div class="card-bd grid" :class="{ compact }">
      <div v-for="t in tiles" :key="t.k" class="tile" :class="t.tone">
        <span class="t-ico"><Icon :name="t.icon" :size="18" /></span>
        <div class="t-body">
          <div class="t-val tnum">
            {{ t.v }}<i>{{ t.u }}</i>
            <Icon v-if="t.trend === 'rising'" name="arrow-up" :size="14" class="trend" />
            <Icon v-else-if="t.trend === 'falling'" name="arrow-down" :size="14" class="trend down" />
            <Icon v-else-if="t.trend" name="arrow-flat" :size="14" class="trend flat" />
          </div>
          <div class="t-label">{{ t.label }}<span v-if="!compact"> · {{ t.sub }}</span></div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.grid.compact {
  gap: 6px;
}

.tile {
  display: flex;
  gap: 9px;
  align-items: center;
  padding: 9px 10px;
  min-width: 0;
  border-radius: var(--r-sm);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  transition:
    border-color 0.3s var(--ease),
    background-color 0.3s var(--ease);
}

.compact .tile {
  padding: 7px 9px;
}

.t-ico {
  color: var(--violet);
  display: inline-flex;
  flex: 0 0 auto;
}

.t-body {
  min-width: 0;
}

.t-val {
  font-size: 19px;
  font-weight: 600;
  color: var(--ink-1);
  line-height: 1.15;
  display: flex;
  align-items: center;
  gap: 2px;
  white-space: nowrap;
}

.compact .t-val {
  font-size: 16px;
}

.t-val i {
  font-style: normal;
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-3);
  margin-left: 2px;
}

.t-label {
  font-size: 11.5px;
  color: var(--ink-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: 2px;
}

.t-label span {
  color: var(--ink-4);
}

.trend {
  color: var(--ecg);
  margin-left: 3px;
}

.trend.down {
  transform: rotate(180deg);
  color: var(--amber);
}

.trend.flat {
  color: var(--ink-3);
}

.tile.warn {
  border-color: var(--amber-a30);
  background: var(--amber-a08);
}

.tile.warn .t-ico {
  color: var(--amber);
}

.tile.critical {
  border-color: var(--red-a32);
  background: var(--red-a08);
  animation: tile-pulse 1.4s ease-out infinite;
}

.tile.critical .t-ico {
  color: var(--red);
}

@keyframes tile-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 rgba(255, 77, 94, 0.35);
  }
  70% {
    box-shadow: 0 0 0 6px rgba(255, 77, 94, 0);
  }
}
</style>
