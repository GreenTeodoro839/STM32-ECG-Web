<script setup>
/* 设备运维诊断：下行指令审计日志（cmd_id/op/status/rtt_ms/saved_eeprom/message）+
   双网切换与 SDRAM 补传批次记录。
   /links 的记录结构契约未给出字段表，这里按通用键名做防御式渲染。 */
import { computed, ref, watch } from 'vue'
import Icon from '../ui/Icon.vue'
import { api } from '../../api/index'
import { state } from '../../stores/registry'
import { toast } from '../../stores/toast'
import { fmtDateTime, fmtDur, isNum } from '../../core/format'

const props = defineProps({ ctl: { type: Object, required: true } })
const c = props.ctl

const restCmds = ref([])
const links = ref([])
const loading = ref(false)
const linkKind = ref('all')

async function load() {
  const id = c.snap.value?.device_id
  if (!id) return
  loading.value = true
  try {
    const [cm, lk] = await Promise.all([api.cmds(id, 50), api.links(id, 50)])
    restCmds.value = Array.isArray(cm) ? cm : []
    links.value = Array.isArray(lk) ? lk : []
  } catch (e) {
    toast(e?.message || '诊断数据加载失败', { type: 'error', title: '运维诊断' })
  } finally {
    loading.value = false
  }
}

watch(
  () => c.snap.value?.device_id,
  () => load(),
  { immediate: true },
)

/** REST 审计日志 + WS 实时回执（按 cmd_id 去重，WS 优先、新的在前） */
const cmds = computed(() => {
  const id = c.snap.value?.device_id
  const map = new Map()
  for (const x of restCmds.value) if (x?.cmd_id != null) map.set(x.cmd_id, x)
  for (const x of state.cmds[id] ?? []) if (x?.cmd_id != null) map.set(x.cmd_id, { ...map.get(x.cmd_id), ...x })
  return [...map.values()].sort((a, b) => (b.cmd_id ?? 0) - (a.cmd_id ?? 0))
})

/* ---- /links 通用渲染 ---- */
const TIME_KEYS = ['t_ms', 'ts_ms', 'at_ms', 'timestamp_ms', 'time', 't']
const SKIP = new Set([...TIME_KEYS, 'type', 'kind', 'event', 'device_id', 'id'])
const FIELD_LABEL = {
  from: '从',
  to: '至',
  reason: '原因',
  switch_ms: '切换耗时',
  blocks: '块数',
  batch_id: '批次',
  from_ms: '起点',
  to_ms: '终点',
  duration_ms: '耗时',
  bytes: '字节',
  net: '链路',
  pending: '待补块',
  synced: '已补块',
  policy: '策略',
}
const REASON = { pong_timeout: 'PONG 超时', wifi_recovered: 'WiFi 恢复', policy: '策略指定' }
const KIND_TXT = { backfill: ['SDRAM 补传批次', 'chip'], switch: ['双网链路切换', 'swap'], other: ['链路记录', 'link'] }

function classify(row) {
  const t = String(row?.type ?? row?.kind ?? row?.event ?? '').toLowerCase()
  if (/backfill|sdram|sync/.test(t) || row?.batch_id != null || row?.blocks != null) return 'backfill'
  if (/switch|net|link/.test(t) || row?.switch_ms != null) return 'switch'
  return 'other'
}
function rowTime(row) {
  for (const k of TIME_KEYS) {
    const v = row?.[k]
    if (isNum(v)) return v < 1e12 ? v * 1000 : v
    if (typeof v === 'string' && v) {
      const ms = Date.parse(v)
      if (Number.isFinite(ms)) return ms
    }
  }
  return NaN
}
function fields(row) {
  const out = []
  for (const [k, v] of Object.entries(row ?? {})) {
    if (SKIP.has(k) || v == null || typeof v === 'object') continue
    let text = v
    if (k === 'reason') text = REASON[v] ?? v
    else if (isNum(v) && v > 1e12) text = fmtDateTime(v) // 毫秒级 epoch 时间戳
    else if (k.endsWith('_ms') && isNum(v)) text = `${v} ms`
    else if (isNum(v) && (k === 'bytes' || k === 'size')) text = `${v} B`
    out.push({ k: FIELD_LABEL[k] ?? k, v: String(text) })
  }
  return out
}
const spanText = (row) => {
  const a = row?.from_ms
  const b = row?.to_ms
  return isNum(a) && isNum(b) ? `${fmtDateTime(a)} → ${fmtDateTime(b)}（${fmtDur((b - a) / 1000)}）` : ''
}
const shownLinks = computed(() => (linkKind.value === 'all' ? links.value : links.value.filter((r) => classify(r) === linkKind.value)))
const linkCounts = computed(() => {
  const n = { all: links.value.length, switch: 0, backfill: 0, other: 0 }
  for (const r of links.value) n[classify(r)]++
  return n
})
const stTag = (s) => (s === 'acked' ? 'tag--good' : s === 'sent' || s === 'queued' ? 'tag--warn' : s === 'failed' || s === 'timeout' ? 'tag--high' : 'tag--muted')
</script>

<template>
  <div class="ops" :class="{ 'is-refreshing': loading }">
    <div class="row">
      <h4 class="sec">下行指令审计日志</h4>
      <span class="dim mono">GET /api/devices/{{ c.snap.value?.device_id ?? '' }}/cmds</span>
      <span class="grow" />
      <button type="button" class="icon-btn" title="刷新" aria-label="刷新诊断数据" @click="load"><Icon name="refresh" :size="15" :class="{ spin: loading }" /></button>
    </div>
    <div class="tbl-wrap">
      <table class="tbl ops-tbl">
        <thead>
          <tr>
            <th>#</th>
            <th>op</th>
            <th>状态</th>
            <th class="num">RTT</th>
            <th>24C02</th>
            <th>操作员 / 时间</th>
            <th>message</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!cmds.length">
            <td colspan="7" class="dim-c">暂无下行指令</td>
          </tr>
          <tr v-for="m in cmds" :key="m.cmd_id">
            <td class="mono tnum">{{ m.cmd_id }}</td>
            <td class="mono op">{{ m.op }}</td>
            <td><span class="tag" :class="stTag(m.status)">{{ m.status ?? '--' }}</span></td>
            <td class="num tnum">{{ m.rtt_ms != null ? `${m.rtt_ms} ms` : '--' }}</td>
            <td>
              <Icon v-if="m.saved_eeprom === true" name="check" :size="15" class="ok" />
              <Icon v-else-if="m.saved_eeprom === false" name="x" :size="15" class="no" />
              <span v-else class="dim">—</span>
            </td>
            <td class="tnum dim2">{{ m.operator ?? '—' }}<br />{{ fmtDateTime(m.acked_at_ms ?? m.sent_at_ms) }}</td>
            <td class="ellipsis msg" :title="m.message">{{ m.message ?? '' }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="row mt-12">
      <h4 class="sec">链路切换与 SDRAM 补传记录</h4>
      <span class="dim mono">GET /api/devices/{{ c.snap.value?.device_id ?? '' }}/links</span>
    </div>
    <div class="chips">
      <button v-for="k in ['all', 'switch', 'backfill']" :key="k" type="button" class="chip" :class="{ 'is-on': linkKind === k }" @click="linkKind = k">
        {{ k === 'all' ? '全部' : KIND_TXT[k][0] }}
        <em class="tnum">{{ linkCounts[k] }}</em>
      </button>
    </div>
    <div class="links">
      <div v-if="!shownLinks.length" class="empty small">
        <Icon name="link" :size="20" />
        暂无链路记录
      </div>
      <!-- 修饰类带 k- 前缀：避免与全局控件类名（如 .switch 开关）同名冲突 -->
      <div v-for="(r, i) in shownLinks" :key="i" class="lk" :class="`k-${classify(r)}`">
        <span class="lk-ico"><Icon :name="KIND_TXT[classify(r)][1]" :size="16" /></span>
        <div class="lk-main">
          <div class="lk-l1">
            <b>{{ KIND_TXT[classify(r)][0] }}</b>
            <span class="tnum time">{{ Number.isFinite(rowTime(r)) ? fmtDateTime(rowTime(r)) : '' }}</span>
            <span v-if="r?.from && r?.to" class="tag tag--muted">{{ r.from }} → {{ r.to }}</span>
          </div>
          <div v-if="spanText(r)" class="dim2">{{ spanText(r) }}</div>
          <div v-if="fields(r).length" class="lk-f">
            <span v-for="f in fields(r)" :key="f.k" class="kv"><i>{{ f.k }}</i>{{ f.v }}</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ops {
  display: flex;
  flex-direction: column;
  gap: 10px;
  transition: opacity 0.2s var(--ease);
}

.sec {
  font-size: 13px;
}

.dim {
  font-size: 11px;
  color: var(--ink-4);
}

.dim2 {
  font-size: 11.5px;
  color: var(--ink-3);
}

.tbl-wrap {
  border: 1px solid var(--line-1);
  border-radius: var(--r-md);
  overflow: auto;
  max-height: 280px;
}

.ops-tbl th {
  position: sticky;
  top: 0;
}

.ops-tbl td {
  white-space: nowrap;
}

.ops-tbl .op {
  color: #9cc7ff;
}

.dim-c {
  text-align: center;
  color: var(--ink-3);
  padding: 16px;
}

.ok {
  color: var(--ecg);
}

.no {
  color: var(--ink-4);
}

.msg {
  max-width: 150px;
  color: var(--ink-2);
}

.chips {
  display: flex;
  gap: 6px;
}

.chip em {
  font-style: normal;
  font-size: 11px;
  color: var(--ink-3);
}

.links {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.small {
  min-height: 44px;
  padding: 10px;
  font-size: 12px;
}

.lk {
  display: flex;
  gap: 10px;
  padding: 9px 11px;
  border-radius: var(--r-md);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}

.lk.k-backfill {
  border-color: var(--cyan-a32);
  background: var(--cyan-a10);
}

.lk.k-switch {
  border-color: var(--blue-a18);
}

.lk-ico {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  color: var(--blue);
  background: var(--blue-a10);
}

.lk.k-backfill .lk-ico {
  color: var(--cyan);
  background: var(--cyan-a18);
}

.lk-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.lk-l1 {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.lk-l1 b {
  font-size: 12.5px;
}

.time {
  font-size: 11.5px;
  color: var(--ink-3);
}

.lk-f {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
}

.kv {
  font-size: 12px;
  color: var(--ink-1);
  font-variant-numeric: tabular-nums;
}

.kv i {
  font-style: normal;
  color: var(--ink-4);
  margin-right: 4px;
}
</style>
