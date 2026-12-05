<script setup>
/* 事件记录：按分类筛选；点击带波形/加速度的事件打开回放；活跃告警支持一键确认 */
import { computed, ref } from 'vue'
import Icon from '../ui/Icon.vue'
import SeverityTag from '../ui/SeverityTag.vue'
import { state, isOn } from '../../stores/registry'
import { EVENT_FILTERS, fmtClock, fmtDateTime, fmtElapsed, inGroup, kindLabel } from '../../core/format'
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

/** 精简筛选栏：去掉冗余的「系统」子类，保留全部与临床分类 */
const filters = EVENT_FILTERS.filter((f) => f.key !== 'system')

const activeCount = computed(() => state.active[props.deviceId]?.length ?? 0)
const critCount = computed(() => (state.events[props.deviceId] ?? []).filter((e) => inGroup(e, 'critical')).length)

const list = computed(() => {
  const out = []
  for (const e of state.events[props.deviceId] ?? []) {
    if (inGroup(e, filter.value)) out.push(e)
    if (out.length >= 80) break
  }
  return out
})

const replayable = (e) => !!(e.has_wave || e.has_acc)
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
      <span class="card-title">事件记录</span>
      <span class="grow" />
      <span v-if="activeCount > 0" class="tag tag--high tnum">{{ activeCount }} 活跃</span>
      <div class="filters" role="tablist" aria-label="事件筛选">
        <button
          v-for="f in filters"
          :key="f.key"
          type="button"
          class="fbtn"
          :class="{ 'is-on': filter === f.key, crit: f.key === 'critical' && critCount > 0 }"
          @click="filter = f.key"
        >
          {{ f.label }}
        </button>
      </div>
    </header>

    <div class="list">
      <div v-if="!list.length" class="empty">
        <Icon :name="filter === 'all' ? 'list' : 'filter'" :size="20" />
        {{ filter === 'all' ? '暂无事件记录' : '该分类下暂无事件' }}
      </div>
      <div
        v-for="e in list"
        :key="e.id"
        class="ev"
        :class="[e.severity, { on: isOn(e), go: replayable(e) }]"
        :role="replayable(e) ? 'button' : undefined"
        :tabindex="replayable(e) ? 0 : undefined"
        :title="fmtDateTime(e.t_start_ms, true)"
        @click="open(e)"
        @keydown.enter="open(e)"
      >
        <i class="bar" />
        <div class="main">
          <div class="l1">
            <SeverityTag v-if="e.severity !== 'info'" :severity="e.severity" :icon="false" :pulse="isOn(e) && e.severity === 'critical'" />
            <span class="kind">{{ kindLabel(e.kind) }}</span>
            <span class="time tnum">{{ fmtClock(e.t_start_ms) }}</span>
          </div>
          <div v-if="!compact && e.title && e.title !== kindLabel(e.kind)" class="l2 ellipsis">{{ e.title }}</div>
        </div>
        <div class="side">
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
          <span v-else-if="isOn(e)" class="st live tnum">{{ fmtElapsed((state.now - e.t_start_ms) / 1000) }}</span>
          <span v-else-if="e.ack_by" class="st ok">已确认</span>
          <Icon v-if="replayable(e)" name="chevron-right" :size="15" class="chev" />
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
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--r-sm);
  background: var(--bg-2);
}

.fbtn {
  height: 24px;
  padding: 0 8px;
  border-radius: 4px;
  font-size: 12px;
  color: var(--ink-3);
  white-space: nowrap;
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

.fbtn.crit:not(.is-on) {
  color: var(--red);
}

.list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 2px 8px 8px;
}

.ev {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 8px 8px 8px 12px;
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
  left: 2px;
  top: 9px;
  bottom: 9px;
  width: 3px;
  border-radius: 2px;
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

.kind {
  font-size: 13px;
  font-weight: 500;
  color: var(--ink-1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.time {
  font-size: 11.5px;
  color: var(--ink-3);
  white-space: nowrap;
  margin-left: auto;
}

.l2 {
  font-size: 12px;
  color: var(--ink-3);
  margin-top: 2px;
}

.side {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}

.st {
  font-size: 11.5px;
  color: var(--ink-3);
  white-space: nowrap;
}

.st.live {
  color: var(--red);
  font-weight: 600;
}

.ev.warn.on .st.live {
  color: var(--amber);
}

.st.ok {
  color: var(--ecg);
}

.ack {
  --btn-h: 24px;
  padding: 0 9px;
  font-size: 12px;
}

.chev {
  color: var(--ink-4);
}

.ev.go:hover .chev {
  color: var(--ink-1);
}
</style>
