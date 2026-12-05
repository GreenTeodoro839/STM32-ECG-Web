<script setup>
/* 病房环境卡片：温度、湿度、气压、照度（不出现任何截断副标题） */
import { computed } from 'vue'
import Icon from '../ui/Icon.vue'
import { getSnap } from '../../stores/registry'
import { ENV_TONE, LIGHT_STATE, PRESS_TREND, envLevelLabel, fmtNum } from '../../core/format'

const props = defineProps({ deviceId: { type: String, required: true }, compact: { type: Boolean, default: false } })

const snap = computed(() => getSnap(props.deviceId))
const env = computed(() => snap.value?.env ?? {})
const level = computed(() => env.value.env_level ?? 'comfort')
const tone = computed(() => ENV_TONE[level.value] ?? 'good')

const items = computed(() => {
  const e = env.value
  const cfg = snap.value?.config_shadow?.reported ?? {}
  const hot = e.temp_c != null && cfg.temp_high != null && e.temp_c > cfg.temp_high
  const cold = e.temp_c != null && cfg.temp_low != null && e.temp_c < cfg.temp_low
  const humid = e.humi_pct != null && cfg.humi_high != null && e.humi_pct > cfg.humi_high
  return [
    {
      k: 'temp',
      label: '温度',
      v: fmtNum(e.temp_c, 1),
      u: '°C',
      tip: e.heat_index_c != null ? `体感温度 ${fmtNum(e.heat_index_c, 1)} °C` : '',
      tone: hot || cold ? 'critical' : '',
    },
    {
      k: 'humi',
      label: '湿度',
      v: fmtNum(e.humi_pct, 0),
      u: '%',
      tip: humid ? `超出上限 ${fmtNum(cfg.humi_high, 0)}%` : '相对湿度',
      tone: humid ? 'warn' : '',
    },
    {
      k: 'press',
      label: '气压',
      v: fmtNum(e.press_hpa, 0),
      u: 'hPa',
      trend: e.press_trend ?? 'stable',
      tip: `近 1 小时${PRESS_TREND[e.press_trend] ?? '平稳'}`,
    },
    {
      k: 'lux',
      label: LIGHT_STATE[e.light_state] ? `照度 · ${LIGHT_STATE[e.light_state]}` : '照度',
      v: fmtNum(e.lux, 0),
      u: 'lx',
    },
  ]
})
</script>

<template>
  <section class="card" :class="{ 'card--warn': level === 'warn', 'card--alarm': level === 'danger' }">
    <header class="card-hd">
      <span class="card-title">病房环境</span>
      <span class="grow" />
      <span class="tag" :class="`tag--${tone}`"><i class="dot" :class="`dot--${tone}`" />{{ envLevelLabel(level) }}</span>
    </header>

    <div class="card-bd grid" :class="{ compact }">
      <div v-for="t in items" :key="t.k" class="cell" :class="t.tone" :title="t.tip || undefined">
        <span class="label">{{ t.label }}</span>
        <div class="val tnum">
          {{ t.v }}<i>{{ t.u }}</i>
          <Icon v-if="t.trend === 'rising'" name="arrow-up" :size="13" class="trend" />
          <Icon v-else-if="t.trend === 'falling'" name="arrow-down" :size="13" class="trend down" />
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
  padding-top: 4px;
}

.cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  min-width: 0;
  border-radius: var(--r-sm);
  background: var(--bg-2);
}

.compact .cell {
  padding: 7px 9px;
}

.val {
  font-size: 17px;
  font-weight: 600;
  color: var(--ink-1);
  line-height: 1.2;
  display: flex;
  align-items: baseline;
  gap: 2px;
  white-space: nowrap;
}

.val i {
  font-style: normal;
  font-size: 11.5px;
  font-weight: 400;
  color: var(--ink-3);
  margin-left: 2px;
}

.trend {
  color: var(--ecg);
  margin-left: 3px;
  align-self: center;
}

.trend.down {
  transform: rotate(180deg);
  color: var(--amber);
}

.cell.warn {
  background: var(--amber-a08);
}

.cell.warn .val {
  color: var(--amber);
}

.cell.critical {
  background: var(--red-a08);
}

.cell.critical .val {
  color: var(--red);
}
</style>
