<script setup>
/* 手机端「事件」页：倒序卡片流（按 全部 / 危急 / 心律 / 安全 / 环境 / 系统 筛选）
   点击卡片展开紧凑的双轨回放（上轨 ECG / 下轨 加速度包络）+ 处置备注 + 一键确认 */
import { computed, reactive, ref, watch } from 'vue'
import Icon from '../ui/Icon.vue'
import SeverityTag from '../ui/SeverityTag.vue'
import SourceTag from '../ui/SourceTag.vue'
import ReplayCanvas from '../monitor/ReplayCanvas.vue'
import { api } from '../../api/index'
import { isOn, state } from '../../stores/registry'
import { ackEvent } from '../../composables/useAck'
import { canManage } from '../../core/rbac'
import { EVENT_FILTERS, fmtDateTime, fmtDur, fmtElapsed, fmtNum, inGroup, kindLabel } from '../../core/format'

const props = defineProps({ deviceId: { type: String, required: true } })

const filter = ref('all')
const openId = ref(null)
const replay = reactive({}) // 事件 id → { loading } | { data } | { error }
const notes = reactive({}) // 事件 id → 处置备注
const ackingId = ref(null)
const limit = ref(60)
const loadingMore = ref(false)
const noMore = ref(false)

const all = computed(() => state.events[props.deviceId] ?? [])
/** 注册表只保留最近 200 条；更早的事件由「加载更早的事件」从 REST 拉取后暂存在此 */
const older = ref([])
const merged = computed(() => (older.value.length ? [...all.value, ...older.value] : all.value))

const counts = computed(() => {
  const c = {}
  for (const f of EVENT_FILTERS) c[f.key] = 0
  for (const e of merged.value) for (const f of EVENT_FILTERS) if (inGroup(e, f.key)) c[f.key]++
  return c
})

const list = computed(() => {
  const out = []
  for (const e of merged.value) {
    if (inGroup(e, filter.value)) out.push(e)
    if (out.length >= limit.value) break
  }
  return out
})

const canAck = computed(() => canManage(props.deviceId))
const replayable = (e) => !!(e.has_wave || e.has_acc)
const needAck = (e) => canAck.value && !e.ack_by && e.severity !== 'info'

async function toggle(e) {
  if (openId.value === e.id) {
    openId.value = null
    return
  }
  openId.value = e.id
  if (!replayable(e) || replay[e.id]) return
  replay[e.id] = { loading: true }
  const id = props.deviceId
  try {
    const data = await api.replay(e.id)
    if (id === props.deviceId) replay[e.id] = { data }
  } catch (err) {
    if (id === props.deviceId) replay[e.id] = { error: err?.message || '回放数据加载失败' }
  }
}

async function ack(e) {
  if (ackingId.value != null) return
  ackingId.value = e.id
  try {
    const ok = await ackEvent(e, { note: notes[e.id]?.trim() })
    if (ok) delete notes[e.id]
  } finally {
    ackingId.value = null
  }
}

/** 展示上限每次 +40；已合并的数据不够填满新上限时，向 REST 拉取更早的记录 */
async function loadMore() {
  if (loadingMore.value) return
  loadingMore.value = true
  try {
    limit.value += 40
    if (list.value.length < limit.value) {
      let oldest = Infinity
      for (const e of merged.value) if (e.t_start_ms < oldest) oldest = e.t_start_ms
      if (!Number.isFinite(oldest)) return
      const rows = await api.events(props.deviceId, { to: oldest - 1, limit: 100 })
      const seen = new Set(merged.value.map((e) => e.id))
      const add = (Array.isArray(rows) ? rows : []).filter((r) => r && !seen.has(r.id))
      if (!add.length) {
        noMore.value = true
        return
      }
      older.value = [...older.value, ...add].sort((a, b) => (b.t_start_ms ?? 0) - (a.t_start_ms ?? 0))
    }
  } catch {
    /* 拉取更早事件失败：保持当前列表 */
  } finally {
    loadingMore.value = false
  }
}

/** 还能继续加载：当前列表被展示上限截断，且后端仍能返回更早的记录 */
const canMore = computed(() => !noMore.value && list.value.length >= limit.value)

// 切换床位时重置展开状态与已拉取的更早事件
watch(
  () => props.deviceId,
  () => {
    openId.value = null
    limit.value = 60
    older.value = []
    noMore.value = false
  },
)

const fallChips = (m) =>
  m?.impact_g == null
    ? []
    : [
        { k: '撞击', v: `${fmtNum(m.impact_g, 2)} g` },
        { k: '倾角', v: `${m.tilt_before_deg ?? '--'}°→${m.tilt_after_deg ?? '--'}°` },
        { k: '静止', v: `${fmtNum(m.still_sec, 1)} s` },
        { k: '置信度', v: m.confidence != null ? `${Math.round(m.confidence * 100)}%` : '--' },
      ]
const rhythmChips = (m) =>
  m?.rr_curr_ms == null
    ? []
    : [
        { k: '前一搏', v: `${m.rr_prev_ms} ms` },
        { k: '当前搏', v: `${m.rr_curr_ms} ms` },
        { k: '突缩', v: `${fmtNum(m.delta_pct, 0)}%` },
      ]
</script>

<template>
  <div class="etab">
    <!-- 筛选 -->
    <div class="filters" role="group" aria-label="事件分类">
      <button
        v-for="f in EVENT_FILTERS"
        :key="f.key"
        type="button"
        class="fbtn tnum"
        :class="{ 'is-on': filter === f.key, crit: f.key === 'critical' && counts[f.key] > 0 }"
        :aria-pressed="filter === f.key"
        @click="filter = f.key"
      >
        {{ f.label }}<em v-if="counts[f.key]">{{ counts[f.key] > 99 ? '99+' : counts[f.key] }}</em>
      </button>
    </div>

    <div v-if="!merged.length" class="empty">
      <Icon name="list" :size="26" />
      <b>暂无事件记录</b>
      <span>设备上报的报警与操作事件会实时出现在这里</span>
    </div>
    <div v-else-if="!list.length" class="empty">
      <Icon name="filter" :size="26" />
      <b>该分类下暂无事件</b>
    </div>

    <!-- 倒序卡片流 -->
    <article
      v-for="e in list"
      :key="e.id"
      class="ev"
      :class="[e.severity, { on: isOn(e), open: openId === e.id, go: replayable(e) }]"
    >
      <button type="button" class="ev-main" :aria-expanded="openId === e.id" @click="toggle(e)">
        <i class="bar" aria-hidden="true" />
        <div class="ev-body">
          <div class="l1">
            <span class="time tnum">{{ fmtDateTime(e.t_start_ms) }}</span>
            <SeverityTag :severity="e.severity" :pulse="isOn(e) && e.severity === 'critical'" />
            <span class="grow" />
            <SourceTag v-if="e.source === 'backfill'" source="backfill" />
          </div>
          <div class="l2">
            <b>{{ kindLabel(e.kind) }}</b>
            <span class="ttl ellipsis">{{ e.title || '—' }}</span>
          </div>
          <div class="l3 tnum">
            <span v-if="isOn(e)" class="st live">活跃 {{ fmtElapsed((state.now - e.t_start_ms) / 1000) }}</span>
            <span v-else-if="e.duration_s != null" class="st">持续 {{ fmtDur(e.duration_s) }}</span>
            <span v-else class="st">已完结</span>
            <span v-if="e.ack_by" class="st ok">{{ e.ack_by }} 已确认</span>
            <span v-else-if="needAck(e)" class="st todo">未确认</span>
            <span class="grow" />
            <span v-if="replayable(e)" class="st rp">{{ openId === e.id ? '收起' : '回放' }}</span>
            <Icon :name="openId === e.id ? 'chevron-down' : 'chevron-right'" :size="16" class="chev" />
          </div>
        </div>
      </button>

      <!-- 展开区：紧凑双轨回放 + 备注 + 确认 -->
      <div v-if="openId === e.id" class="ev-more">
        <template v-if="replayable(e)">
          <div v-if="replay[e.id]?.loading" class="rp-load"><Icon name="refresh" :size="18" class="spin" /> 正在加载回放…</div>
          <div v-else-if="replay[e.id]?.error" class="m-err"><Icon name="alert" :size="16" /> {{ replay[e.id].error }}</div>
          <ReplayCanvas v-else-if="replay[e.id]?.data" :data="replay[e.id].data" compact />
          <div v-if="fallChips(e.meta).length" class="chips">
            <span v-for="c in fallChips(e.meta)" :key="c.k" class="chipx"><em>{{ c.k }}</em><b class="tnum">{{ c.v }}</b></span>
          </div>
          <div v-else-if="rhythmChips(e.meta).length" class="chips">
            <span v-for="c in rhythmChips(e.meta)" :key="c.k" class="chipx"><em>{{ c.k }}</em><b class="tnum">{{ c.v }}</b></span>
          </div>
        </template>
        <p v-else class="m-dim">该事件为瞬时 / 状态事件，没有可回放的波形片段。</p>

        <template v-if="needAck(e)">
          <textarea v-model="notes[e.id]" class="textarea" rows="2" maxlength="120" placeholder="处置备注（可选）：如已到床旁查看，患者意识清楚" />
          <button type="button" class="m-big" :class="e.severity === 'critical' ? 'danger pulse' : 'primary'" :disabled="ackingId != null" @click="ack(e)">
            <Icon v-if="ackingId === e.id" name="refresh" :size="19" class="spin" />
            <Icon v-else :name="e.kind === 'sos' && isOn(e) ? 'bell-off' : 'check'" :size="19" />
            {{ e.kind === 'sos' && isOn(e) ? '确认并安抚（下发 sos_ack）' : isOn(e) ? '确认报警' : '补录确认' }}
          </button>
        </template>
        <div v-else-if="e.ack_by" class="done">
          <Icon name="shield-check" :size="18" />
          <span><b>{{ e.ack_by }}</b> · {{ fmtDateTime(e.ack_at_ms) }} · 响应 {{ fmtNum(e.ack_latency_s, 1) }} s</span>
        </div>
      </div>
    </article>

    <button v-if="canMore" type="button" class="m-big ghost" :disabled="loadingMore" @click="loadMore">
      <Icon :name="loadingMore ? 'refresh' : 'chevron-down'" :size="18" :class="{ spin: loadingMore }" />
      {{ loadingMore ? '加载中…' : '加载更早的事件' }}
    </button>
  </div>
</template>

<style scoped>
.etab {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 0 0 16px;
}

.filters {
  position: sticky;
  top: 0;
  z-index: 3;
  display: flex;
  gap: 6px;
  padding: 6px 12px;
  background: var(--bg-0);
  border-bottom: 1px solid var(--line-1);
  overflow-x: auto;
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
}

.filters::-webkit-scrollbar {
  display: none;
}

.fbtn {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 44px;
  padding: 0 15px;
  border-radius: 22px;
  font-size: 14px;
  font-weight: 600;
  color: var(--ink-2);
  border: 1px solid transparent;
  transition:
    background-color 0.15s var(--ease),
    color 0.15s var(--ease);
}

.fbtn.is-on {
  color: var(--ink-1);
  background: var(--bg-3);
  border-color: var(--line-2);
}

.fbtn em {
  font-style: normal;
  font-size: 12px;
  font-weight: 700;
  padding: 0 6px;
  border-radius: 9px;
  background: var(--bg-3);
  color: var(--ink-2);
  line-height: 18px;
}

.fbtn.is-on em {
  background: var(--bg-1);
}

.fbtn.crit em {
  background: var(--red);
  color: #fff;
}

.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 48px 24px;
  text-align: center;
  color: var(--ink-3);
  font-size: 13px;
}

.empty :first-child {
  color: var(--ink-4);
}

.empty b {
  font-size: 15px;
  color: var(--ink-1);
}

/* ---- 事件卡片 ---- */
.ev {
  margin: 0 12px;
  border-radius: var(--r-md);
  background: var(--bg-1);
  border: 1px solid var(--line-1);
  position: relative;
  overflow: hidden;
  transition: border-color 0.2s var(--ease);
}

.ev.critical.on,
.ev.high.on {
  border-color: var(--red-a32);
}

.ev.open {
  border-color: var(--line-3);
}

.bar {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 4px;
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

.ev-main {
  display: flex;
  width: 100%;
  text-align: left;
  color: inherit;
  padding: 0 10px 0 14px;
  min-height: 76px;
  align-items: center;
}

.ev-main:active {
  background: var(--bg-2);
}

.ev.go .ev-main {
  cursor: pointer;
}

.ev-body {
  flex: 1 1 auto;
  min-width: 0;
  padding: 8px 0;
}

.l1 {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.time {
  font-size: 12.5px;
  color: var(--ink-3);
  white-space: nowrap;
}

.l2 {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  margin-top: 4px;
  font-size: 14px;
}

.l2 b {
  font-weight: 700;
  color: var(--ink-1);
  white-space: nowrap;
}

.ttl {
  color: var(--ink-2);
  min-width: 0;
  flex: 1 1 auto;
}

.l3 {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 5px;
  min-width: 0;
}

.st {
  font-size: 12px;
  color: var(--ink-3);
  padding: 2px 8px;
  border-radius: 9px;
  background: var(--bg-2);
  white-space: nowrap;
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

.st.todo {
  color: var(--amber);
  background: var(--amber-a08);
}

.st.rp {
  color: var(--blue);
  background: var(--blue-a10);
}

.chev {
  color: var(--ink-4);
  flex: 0 0 auto;
}

/* ---- 展开区 ---- */
.ev-more {
  padding: 10px 12px 12px;
  border-top: 1px solid var(--line-1);
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--bg-2);
  border-radius: 0;
}

.rp-load {
  min-height: 120px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--ink-3);
  font-size: 13px;
  border-radius: var(--r-sm);
  background: var(--plot);
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.chipx {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  padding: 6px 10px;
  border-radius: var(--r-sm);
  background: var(--bg-1);
  border: 1px solid var(--line-1);
}

.chipx em {
  font-style: normal;
  font-size: 12px;
  color: var(--ink-3);
}

.chipx b {
  font-size: 14px;
  font-weight: 600;
  color: var(--ink-1);
}

.done {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 12px;
  border-radius: var(--r-md);
  font-size: 13px;
  color: var(--ink-2);
  background: var(--ecg-a08);
  border: 1px solid var(--ecg-a28);
}

.done :first-child {
  color: var(--ecg);
}

.done b {
  color: var(--ecg);
}

.etab > .m-big {
  width: auto;
  margin: 4px 12px 0;
}
</style>
