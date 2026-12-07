<script setup>
/* 设备运维诊断：下行指令审计日志与 SDRAM 补传记录 */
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

async function load() {
  const id = c.snap.value?.device_id
  if (!id) return
  loading.value = true
  try {
    const [cm, lk] = await Promise.all([api.cmds(id, 50), api.links(id, 50)])
    restCmds.value = Array.isArray(cm) ? cm : []
    links.value = Array.isArray(lk) ? lk.filter((r) => backfillLabel(r)) : []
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

const BACKFILL_LABEL = {
  backfill_start: '开始补传',
  backfill_complete: '补传完成',
  sdram_backfill: 'SDRAM 补传批次',
}
const backfillLabel = (row) => BACKFILL_LABEL[row?.event ?? row?.type]

function fields(row) {
  const m = row.detail
  const from = row.from_ms ?? m?.filled_from_ms ?? m?.first_wall_ms
  const to = row.to_ms ?? m?.filled_to_ms
  return [
    { label: '批次', value: row.batch_id },
    { label: '块数', value: row.blocks },
    { label: '待补块', value: row.pending_blocks },
    { label: '起点', value: isNum(from) ? fmtDateTime(from) : null },
    { label: '终点', value: isNum(to) ? fmtDateTime(to) : null },
    { label: '时段', value: isNum(from) && isNum(to) ? fmtDur((to - from) / 1000) : null },
    { label: '耗时', value: isNum(row.duration_ms) ? row.duration_ms + ' ms' : null },
    { label: '字节', value: isNum(row.bytes) ? row.bytes + ' B' : null },
  ].filter((f) => f.value != null)
}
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
      <h4 class="sec">SDRAM 补传记录</h4>
      <span class="dim mono">GET /api/devices/{{ c.snap.value?.device_id ?? '' }}/links</span>
    </div>
    <div class="links">
      <div v-if="!links.length" class="empty small">
        <Icon name="chip" :size="20" />
        暂无补传记录
      </div>
      <div v-for="(r, i) in links" :key="r.id ?? i" class="lk">
        <span class="lk-ico"><Icon name="chip" :size="16" /></span>
        <div class="lk-main">
          <div class="lk-l1">
            <b>{{ backfillLabel(r) }}</b>
            <span class="tnum time">{{ fmtDateTime(r.ts_ms ?? r.t_ms) }}</span>
          </div>
          <div class="lk-f">
            <span v-for="f in fields(r)" :key="f.label" class="kv"><i>{{ f.label }}</i>{{ f.value }}</span>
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
  border: 1px solid var(--cyan-a32);
  background: var(--cyan-a10);
}

.lk-ico {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  flex: 0 0 auto;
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
