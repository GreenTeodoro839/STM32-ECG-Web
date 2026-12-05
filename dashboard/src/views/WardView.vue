<script setup>
/* 多床位中央监护站（/#/ward）：WS /ws/ward 单连接驱动全部床位
   2×2 / 1×2 / 单列 布局切换；critical / high 床位红框脉冲并置顶 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import Icon from '../components/ui/Icon.vue'
import WardTile from '../components/ward/WardTile.vue'
import EmptyDeviceState from '../components/devices/EmptyDeviceState.vue'
import { state } from '../stores/registry'
import { openAddDevice } from '../stores/ui'
import { acquireWard } from '../stores/streams'
import { setScope } from '../stores/alarm'
import { sevRank } from '../core/format'

const LAYOUTS = [
  { k: '2x2', icon: 'layout-2x2', label: '2×2 四宫格' },
  { k: '2x1', icon: 'layout-2x1', label: '1×2 横排' },
  { k: 'list', icon: 'layout-list', label: '单列' },
]
const KEY = 'ecg.ward_layout'
const layout = ref((() => {
  try {
    const v = localStorage.getItem(KEY)
    return LAYOUTS.some((l) => l.k === v) ? v : '2x2'
  } catch {
    return '2x2'
  }
})())
function setLayout(k) {
  layout.value = k
  try {
    localStorage.setItem(KEY, k)
  } catch {
    /* 忽略 */
  }
}

/** 报警越严重越靠前（critical → high → warn → 其它），同级保持床位顺序 */
const tiles = computed(() => {
  const rank = (id) => {
    const s = state.devices[id]
    let r = sevRank(s?.highest_severity)
    if (s?.sos_active) r = 4
    for (const e of state.active[id] ?? []) r = Math.max(r, sevRank(e.severity))
    return r
  }
  return state.order.map((id, i) => ({ id, i, r: rank(id) })).sort((a, b) => b.r - a.r || a.i - b.i).map((x) => x.id)
})

const summary = computed(() => {
  const ids = state.order
  let online = 0
  let alarm = 0
  let critical = 0
  let sync = 0
  for (const id of ids) {
    const s = state.devices[id]
    if (s && s.online !== false) online++
    const r = Math.max(sevRank(s?.highest_severity), ...(state.active[id] ?? []).map((e) => sevRank(e.severity)))
    if (r >= 2) alarm++
    if (r >= 4 || s?.sos_active) critical++
    if (state.backfill[id]?.syncing || (s?.sdram?.pending_blocks ?? 0) > 0) sync++
  }
  return { total: ids.length, online, alarm, critical, sync }
})

const wsText = computed(
  () => ({ idle: '未连接', connecting: '连接中', open: '实时流已连接', closed: '已断开 · 重连中', unknown: '未知' })[state.wardStatus] ?? '',
)

let release = null
onMounted(() => {
  release = acquireWard()
  setScope(state.order)
})
onBeforeUnmount(() => {
  release?.()
  release = null
  setScope([])
})
</script>

<template>
  <div class="ward">
    <header class="bar">
      <div class="title">
        <span class="t-ico"><Icon name="ward" :size="18" /></span>
        <div>
          <b>多床位中央监护站</b>
          <span class="sub">Central Station · WS /ws/ward</span>
        </div>
      </div>

      <div class="sum tnum">
        <span class="s"><i class="dot" :class="state.wardStatus === 'open' ? 'dot--good' : 'dot--warn'" />{{ wsText }}</span>
        <span class="s">在线 <b>{{ summary.online }}</b>/{{ summary.total }}</span>
        <span class="s" :class="{ alarm: summary.alarm > 0, pulse: summary.critical > 0 }">
          <Icon name="bell" :size="14" />报警 <b>{{ summary.alarm }}</b>
        </span>
        <span class="s" :class="{ sync: summary.sync > 0 }"><Icon name="chip" :size="14" />SDRAM 补传 <b>{{ summary.sync }}</b></span>
      </div>

      <span class="grow" />

      <button type="button" class="btn btn--sm btn--ecg" @click="openAddDevice">
        <Icon name="plus" :size="14" />添加设备
      </button>

      <div class="seg" role="group" aria-label="布局">
        <button v-for="l in LAYOUTS" :key="l.k" type="button" :class="{ 'is-on': layout === l.k }" :title="l.label" @click="setLayout(l.k)">
          <Icon :name="l.icon" :size="15" />
          <span class="lay-txt">{{ l.label }}</span>
        </button>
      </div>
    </header>

    <div class="tiles" :class="`lay-${layout}`">
      <WardTile v-for="id in tiles" :key="id" :device-id="id" :list="layout === 'list'" />
      <div v-if="!tiles.length && state.backend === 'down'" class="empty card">
        <Icon name="cloud-off" :size="26" />
        监护后端不可达，等待重连…
      </div>
      <div v-else-if="!tiles.length" class="empty empty-center">
        <EmptyDeviceState title="中央监护站暂无床位" subtitle="添加或认领您的第一台监护设备，或请家人共享设备给您后，所有床位将实时汇聚展示于此。" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.ward {
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  min-height: 0;
}

.bar {
  flex: 0 0 auto;
  height: 46px;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 0 8px 0 12px;
  border-radius: var(--r-md);
  background: var(--bg-1);
  border: 1px solid var(--line-1);
  min-width: 0;
}

.title {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.t-ico {
  width: 30px;
  height: 30px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  color: var(--ecg);
  background: var(--ecg-a08);
  border: 1px solid var(--ecg-a28);
}

.title b {
  display: block;
  font-size: 14px;
  line-height: 1.2;
  white-space: nowrap;
}

.sub {
  display: block;
  font-size: 10.5px;
  color: var(--ink-3);
  letter-spacing: 0.06em;
  white-space: nowrap;
}

.sum {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.s {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: 13px;
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  color: var(--ink-2);
  font-size: 12px;
  white-space: nowrap;
}

.s b {
  font-weight: 700;
  color: var(--ink-1);
}

.s.alarm {
  color: var(--red);
  background: var(--red-a08);
  border-color: var(--red-a32);
}

.s.alarm b {
  color: var(--red);
}

.s.alarm.pulse {
  animation: pulse-red 1.2s ease-out infinite;
}

.s.sync {
  color: var(--cyan);
  background: var(--cyan-a10);
  border-color: var(--cyan-a32);
}

.s.sync b {
  color: var(--cyan);
}

.lay-txt {
  margin-left: 2px;
}

.tiles {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  gap: 12px;
  overflow: auto;
  align-content: start;
}

.lay-2x2 {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  grid-auto-rows: minmax(310px, 1fr);
  overflow: hidden;
}

.lay-2x2:has(> :nth-child(n + 5)) {
  overflow: auto;
}

.lay-2x1 {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  grid-auto-rows: minmax(430px, 1fr);
}

.lay-list {
  grid-template-columns: minmax(0, 1fr);
  grid-auto-rows: minmax(140px, auto);
}

.empty {
  grid-column: 1 / -1;
}

.empty-center {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 0;
}

@media (max-width: 1460px) {
  .lay-txt,
  .sub {
    display: none;
  }
}
</style>
