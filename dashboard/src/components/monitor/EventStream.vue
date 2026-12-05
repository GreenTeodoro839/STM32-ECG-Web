<script setup>
/* 实时事件流：按 全部/危急/心律/安全/环境/系统 筛选；点击任意事件打开双轨回放；支持一键确认 */
import { computed, ref } from 'vue'
import Icon from '../ui/Icon.vue'
import SeverityTag from '../ui/SeverityTag.vue'
import SourceTag from '../ui/SourceTag.vue'
import { state, isOn } from '../../stores/registry'
import { EVENT_FILTERS, fmtDateTime, fmtElapsed, inGroup, kindLabel } from '../../core/format'
import { openReplay } from '../../stores/ui'
import { ackEvent } from '../../composables/useAck'
import { canManage } from '../../core/rbac'

const props = defineProps({
  deviceId: { type: String, required: true },
  compact: { type: Boolean, default: false },
  readonly: { type: Boolean, default: false },
  shareToken: { type: String, default: '' },
})

const canAck = computed(() => !props.readonly && canManage(props.deviceId))

const filter = ref('all')
const ackingId = ref(null)

const counts = computed(() => {
  const c = {}
  for (const f of EVENT_FILTERS) c[f.key] = 0
  for (const e of state.events[props.deviceId] ?? []) {
    for (const f of EVENT_FILTERS) if (inGroup(e, f.key)) c[f.key]++
  }
  return c
})

const list = computed(() => {
  const out = []
  for (const e of state.events[props.deviceId] ?? []) {
    if (inGroup(e, filter.value)) out.push(e)
    if (out.length >= 80) break
  }
  return out
})

const replayable = (e) => !!(e.has_wave || e.has_acc)
/** 提示级事件（症状打标 / 链路切换等）不需要确认 */
const sevCanAck = (e) => e.severity !== 'info'

function open(e) {
  if (replayable(e)) openReplay(e, props.deviceId, { shareToken: props.shareToken || null, readonly: props.readonly })
}

async function ack(e) {
  if (ackingId.value != null) return
  ackingId.value = e.id
  try {
    await ackEvent(e)
  } finally {
    ackingId.value = null
  }
}
</script>

<template>
  <section class="card stream" :class="{ compact }">
    <header class="card-hd">
      <span class="card-title">实时事件流</span>
      <span class="card-sub">Events</span>
      <span class="grow" />
      <span class="tag tag--muted tnum">{{ state.active[deviceId]?.length ?? 0 }} 活跃</span>
    </header>

    <div class="filters">
      <button
        v-for="f in EVENT_FILTERS"
        :key="f.key"
        type="button"
        class="fbtn tnum"
        :class="{ 'is-on': filter === f.key, crit: f.key === 'critical' && counts[f.key] > 0 }"
        @click="filter = f.key"
      >
        {{ f.label }}<em v-if="counts[f.key]">{{ counts[f.key] > 99 ? '99+' : counts[f.key] }}</em>
      </button>
    </div>

    <div class="list">
      <div v-if="!list.length" class="empty">
        <Icon :name="filter === 'all' ? 'list' : 'filter'" :size="22" />
        {{ filter === 'all' ? '暂无事件记录' : '该分类下暂无事件' }}
      </div>
      <div
        v-for="e in list"
        :key="e.id"
        class="ev"
        :class="[e.severity, { on: isOn(e), go: replayable(e) }]"
        :role="replayable(e) ? 'button' : undefined"
        :tabindex="replayable(e) ? 0 : undefined"
        @click="open(e)"
        @keydown.enter="open(e)"
      >
        <i class="bar" />
        <div class="main">
          <div class="l1">
            <span class="time tnum">{{ fmtDateTime(e.t_start_ms) }}</span>
            <SeverityTag :severity="e.severity" :pulse="isOn(e) && e.severity === 'critical'" />
            <span class="kind">{{ kindLabel(e.kind) }}</span>
            <SourceTag v-if="e.source === 'backfill' || e.source === 'cloud' || e.source === 'rule'" :source="e.source" />
          </div>
          <div class="l2 ellipsis">{{ e.title }}</div>
        </div>
        <div class="side">
          <span v-if="isOn(e)" class="st live tnum">活跃 {{ fmtElapsed((state.now - e.t_start_ms) / 1000) }}</span>
          <span v-else-if="e.duration_s != null" class="st tnum">{{ e.duration_s < 1.5 ? '瞬时' : `持续 ${fmtElapsed(e.duration_s)}` }}</span>
          <span v-else class="st">已完结</span>
          <span v-if="e.ack_by" class="st ok" :title="`响应耗时 ${e.ack_latency_s ?? '--'} s`">{{ e.ack_by }} 已确认</span>
          <button
            v-if="isOn(e) && !e.ack_by && sevCanAck(e) && canAck"
            type="button"
            class="btn btn--sm ack"
            :class="e.severity === 'critical' ? 'btn--danger' : ''"
            :disabled="ackingId != null"
            @click.stop="ack(e)"
          >
            确认
          </button>
          <Icon v-if="replayable(e)" name="chevron-right" :size="16" class="chev" />
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.stream {
  min-height: 0;
}

.filters {
  display: flex;
  gap: 4px;
  padding: 8px 10px 6px;
  flex: 0 0 auto;
  overflow-x: auto;
  scrollbar-width: none;
}

.filters::-webkit-scrollbar {
  display: none;
}

.fbtn {
  height: 24px;
  padding: 0 9px;
  border-radius: 12px;
  font-size: 12px;
  color: var(--ink-3);
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  transition:
    background-color 0.15s var(--ease),
    color 0.15s var(--ease);
}

.fbtn:hover {
  color: var(--ink-1);
}

.fbtn.is-on {
  background: var(--bg-4);
  color: var(--ink-1);
}

.fbtn em {
  font-style: normal;
  font-size: 10.5px;
  font-weight: 600;
  padding: 0 4px;
  border-radius: 7px;
  background: var(--bg-3);
  color: var(--ink-2);
}

.fbtn.crit em {
  background: var(--red);
  color: #fff;
}

.list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 0 6px 8px;
}

.ev {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 7px 8px 7px 0;
  border-radius: var(--r-sm);
  position: relative;
  transition: background-color 0.12s var(--ease);
}

.ev + .ev {
  border-top: 1px solid var(--line-1);
}

.ev.go {
  cursor: pointer;
}

.ev.go:hover,
.ev.go:focus-visible {
  background: var(--bg-2);
}

.bar {
  position: absolute;
  left: 0;
  top: 8px;
  bottom: 8px;
  width: 3px;
  border-radius: 0 2px 2px 0;
  background: var(--bg-4);
}

.ev.critical .bar,
.ev.high .bar {
  background: var(--red);
}

.ev.critical.on .bar {
  animation: blink 0.8s steps(1) infinite;
}

.ev.warn .bar {
  background: var(--amber);
}

.ev.info .bar {
  background: var(--info);
  opacity: 0.6;
}

.ev {
  padding-left: 12px;
}

.main {
  flex: 1 1 auto;
  min-width: 0;
}

.l1 {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.time {
  font-size: 11.5px;
  color: var(--ink-3);
  white-space: nowrap;
}

.kind {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.l2 {
  font-size: 12px;
  color: var(--ink-2);
  margin-top: 2px;
}

.side {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  flex-wrap: wrap;
  justify-content: flex-end;
  max-width: 46%;
}

.st {
  font-size: 11px;
  color: var(--ink-3);
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: 8px;
  background: var(--bg-2);
}

.st.live {
  color: var(--red);
  background: var(--red-a08);
}

.ev.warn.on .st.live {
  color: var(--amber);
  background: var(--amber-a08);
}

.st.ok {
  color: var(--ecg);
  background: var(--ecg-a08);
}

.ack {
  --btn-h: 24px;
  padding: 0 8px;
  font-size: 12px;
}

.chev {
  color: var(--ink-4);
}

.ev.go:hover .chev {
  color: var(--ink-1);
}

.compact .l2 {
  display: none;
}
</style>
