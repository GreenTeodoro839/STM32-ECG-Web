<script setup>
/* 完整事件记录表：kind / severity / 确认状态多维过滤、回放、确认状态与响应耗时 */
import { computed, ref } from 'vue'
import Icon from '../ui/Icon.vue'
import SeverityTag from '../ui/SeverityTag.vue'
import SourceTag from '../ui/SourceTag.vue'
import { state, isOn } from '../../stores/registry'
import { openReplay } from '../../stores/ui'
import { ackEvent } from '../../composables/useAck'
import { canManage } from '../../core/rbac'
import { KIND_LABEL, SEVERITY, fmtDateTime, fmtDur, fmtNum, sevRank } from '../../core/format'

const props = defineProps({
  deviceId: { type: String, required: true },
  items: { type: Array, default: () => [] },
})

const canAck = computed(() => canManage(props.deviceId))

const kind = ref('')
const sevs = ref([])
const ack = ref('all')
const q = ref('')
const ackingId = ref(null)

const SEV_ORDER = ['critical', 'high', 'warn', 'info']
const kinds = computed(() => [...new Set(props.items.map((e) => e.kind).filter(Boolean))])
const total = computed(() => props.items.length)

const rows = computed(() => {
  const s = new Set(sevs.value)
  const needle = q.value.trim()
  const out = []
  for (const e of props.items) {
    if (kind.value && e.kind !== kind.value) continue
    if (s.size && !s.has(e.severity)) continue
    if (ack.value === 'unacked' && e.ack_by) continue
    if (ack.value === 'acked' && !e.ack_by) continue
    if (ack.value === 'active' && !isOn(e)) continue
    if (needle && !(e.title ?? '').includes(needle) && !KIND_LABEL[e.kind]?.includes(needle)) continue
    out.push(e)
  }
  return out.sort((a, b) => (b.t_start_ms ?? 0) - (a.t_start_ms ?? 0))
})

const toggled = (v) => (sevs.value.includes(v) ? sevs.value.filter((x) => x !== v) : [...sevs.value, v])
const reset = () => {
  kind.value = ''
  sevs.value = []
  ack.value = 'all'
  q.value = ''
}
const dirty = computed(() => !!kind.value || sevs.value.length > 0 || ack.value !== 'all' || !!q.value.trim())
const replayable = (e) => !!(e.has_wave || e.has_acc)

async function doAck(e) {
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
  <section class="card">
    <header class="card-hd wrap-hd">
      <span class="card-title">事件记录</span>
      <span class="card-sub">Events</span>
      <span class="grow" />
      <input v-model="q" class="input q" type="search" placeholder="搜索标题 / 类型" aria-label="搜索事件" />
      <select v-model="kind" class="input sel" aria-label="事件类型">
        <option value="">全部类型</option>
        <option v-for="k in kinds" :key="k" :value="k">{{ KIND_LABEL[k] ?? k }}</option>
      </select>
      <select v-model="ack" class="input sel" aria-label="确认状态">
        <option value="all">全部状态</option>
        <option value="active">仅活跃</option>
        <option value="unacked">未确认</option>
        <option value="acked">已确认</option>
      </select>
      <div class="chips" role="group" aria-label="级别">
        <button
          v-for="s in SEV_ORDER"
          :key="s"
          type="button"
          class="chip"
          :class="{ 'is-on': sevs.includes(s) }"
          :aria-pressed="sevs.includes(s)"
          @click="sevs = toggled(s)"
        >
          <i class="dot" :class="`dot--${SEVERITY[s].tone === 'critical' ? 'high' : SEVERITY[s].tone}`" />
          {{ SEVERITY[s].label }}
        </button>
      </div>
      <button v-if="dirty" type="button" class="btn btn--sm btn--ghost" @click="reset">清除过滤</button>
      <span class="tag tag--muted tnum">{{ rows.length }} / {{ total }}</span>
    </header>

    <div class="tbl-scroll">
      <table class="tbl">
        <thead>
          <tr>
            <th>时间</th>
            <th>类型</th>
            <th>级别</th>
            <th>摘要</th>
            <th class="num">触发心率</th>
            <th class="num">持续</th>
            <th>来源</th>
            <th>状态</th>
            <th>确认 / 响应耗时</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <tr v-if="!rows.length">
            <td colspan="10" class="none">
              <Icon :name="total ? 'filter' : 'list'" :size="18" />
              {{ total ? '当前筛选条件下没有事件' : '该时间范围内没有事件记录' }}
            </td>
          </tr>
          <tr v-for="e in rows" :key="e.id" :class="[{ alarm: isOn(e) && sevRank(e.severity) >= 3 }, e.severity, { go: replayable(e) }]" @click="replayable(e) && openReplay(e, deviceId)">
            <td class="mono tnum nw">{{ fmtDateTime(e.t_start_ms) }}</td>
            <td class="nw">{{ KIND_LABEL[e.kind] ?? e.kind }}</td>
            <td class="nw"><SeverityTag :severity="e.severity" :pulse="isOn(e) && e.severity === 'critical'" /></td>
            <td class="title-cell">
              <div class="ellipsis" :title="e.title">{{ e.title || '—' }}</div>
              <div v-if="e.kind === 'fall' && e.meta?.impact_g != null" class="meta tnum">撞击 {{ fmtNum(e.meta.impact_g, 2) }} g · 置信度 {{ Math.round((e.meta.confidence ?? 0) * 100) }}%</div>
              <div v-else-if="e.kind === 'arrhythmia' && e.meta?.rr_curr_ms != null" class="meta tnum">R-R {{ e.meta.rr_prev_ms }} → {{ e.meta.rr_curr_ms }} ms（{{ fmtNum(e.meta.delta_pct, 0) }}%）</div>
            </td>
            <td class="num nw">{{ e.hr_trigger != null ? `${e.hr_trigger} bpm` : '—' }}</td>
            <td class="num nw">{{ e.duration_s != null ? fmtDur(e.duration_s) : isOn(e) ? '进行中' : '—' }}</td>
            <td class="nw"><SourceTag :source="e.source ?? 'edge'" /></td>
            <td class="nw">
              <span v-if="isOn(e)" class="tag tag--high"><i class="dot dot--high blink" />活跃</span>
              <span v-else class="tag tag--muted">已解除</span>
            </td>
            <td class="nw tnum">
              <template v-if="e.ack_by">
                <b class="ok">{{ e.ack_by }}</b>
                <div class="meta">{{ fmtDateTime(e.ack_at_ms) }} · 响应 {{ fmtNum(e.ack_latency_s, 1) }} s</div>
                <div v-if="e.ack_note" class="meta" :title="e.ack_note">备注：{{ e.ack_note }}</div>
              </template>
              <span v-else class="dim2">{{ e.severity === 'info' ? '无需确认' : '未确认' }}</span>
            </td>
            <td class="acts nw" @click.stop>
              <button v-if="replayable(e)" type="button" class="btn btn--sm" @click="openReplay(e, deviceId)"><Icon name="activity" :size="13" />回放</button>
              <button
                v-if="!e.ack_by && e.severity !== 'info' && canAck"
                type="button"
                class="btn btn--sm"
                :class="e.severity === 'critical' ? 'btn--danger' : ''"
                :disabled="ackingId != null"
                @click="doAck(e)"
              >
                确认
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<style scoped>
.wrap-hd {
  flex-wrap: wrap;
  height: auto;
  min-height: 46px;
  padding-top: 7px;
  padding-bottom: 7px;
}

.q {
  height: 28px;
  width: 160px;
  font-size: 12px;
}

.sel {
  height: 28px;
  font-size: 12px;
  width: 112px;
  padding: 0 26px 0 8px;
  background-position: right 7px center;
}

.chips .chip {
  height: 26px;
  font-size: 12px;
}

.tbl-scroll {
  overflow: auto;
  max-height: var(--tbl-h, 420px);
}

.tbl td {
  white-space: nowrap;
}

.tbl tr.go {
  cursor: pointer;
}

.tbl tr.alarm td {
  background: var(--red-a08);
}

.nw {
  white-space: nowrap;
}

.title-cell {
  max-width: 360px;
  white-space: normal !important;
  min-width: 200px;
}

.meta {
  font-size: 11.5px;
  color: var(--ink-3);
  margin-top: 1px;
}

.ok {
  color: var(--ecg);
  font-weight: 600;
}

.dim2 {
  color: var(--ink-4);
}

.none {
  text-align: center;
  color: var(--ink-3);
  padding: 22px;
}

.acts {
  text-align: right;
}

.acts .btn {
  margin-left: 4px;
}

.blink {
  margin-right: 4px;
  animation: blink 1s steps(1) infinite;
}
</style>
