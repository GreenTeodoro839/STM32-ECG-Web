<script setup>
/* 临床监测报告：屏幕上不可见，仅在 @media print 时以浅色医疗报告排版输出
   包含：床位信息、统计摘要、阈值设置、三轨趋势图、事件汇总表与事件明细 */
import { computed, ref } from 'vue'
import { echarts } from '../../lib/echarts'
import { LIGHT, buildHistoryOption } from '../../lib/historyChart'
import { FALL_SENS, KIND_LABEL, NET_POLICY, RHYTHM, SEVERITY, fmtDateTime, fmtNum, isNum, sevRank } from '../../core/format'
import { displayName } from '../../api/auth'
import '../../styles/print.css'

const props = defineProps({
  snap: { type: Object, default: null },
  rows: { type: Array, default: () => [] },
  events: { type: Array, default: () => [] },
  rangeLabel: { type: String, default: '' },
  stats: { type: Object, default: () => ({}) },
  thr: { type: Object, default: () => ({}) },
})

const chartEl = ref(null)
let chart = null
const generatedAt = Date.now()
/** A4 纵向、页边距 11mm 时的版心宽度（96 dpi）：(210 − 22) / 25.4 × 96 */
const PRINT_W = 710

function mountCharts(s, areas, evMarks) {
  const opt = buildHistoryOption({ s, areas, events: evMarks, thr: props.thr, theme: LIGHT, print: true })
  chart?.dispose()
  chart = echarts.init(chartEl.value, null, { renderer: 'canvas', width: PRINT_W, height: opt.height, devicePixelRatio: 2 })
  chart.setOption(opt)
}

function unmount() {
  chart?.dispose()
  chart = null
}

defineExpose({ mountCharts, unmount })

const cfg = computed(() => props.snap?.config_shadow?.reported ?? props.snap?.config_shadow?.desired ?? {})
const reportNo = `RPT-${new Date(generatedAt).toISOString().slice(0, 10).replace(/-/g, '')}-${String(generatedAt % 100000).padStart(5, '0')}`

const kpis = computed(() => {
  const s = props.stats
  return [
    { k: '平均心率', v: fmtNum(s.hrMean, 1), u: 'bpm' },
    { k: '心率区间', v: s.hrN ? `${Math.round(s.hrMin)}–${Math.round(s.hrMax)}` : '--', u: 'bpm' },
    { k: '平均 R-R', v: fmtNum(s.rrMean, 0), u: 'ms' },
    { k: '环境温度', v: s.n ? `${s.tempMin.toFixed(1)}–${s.tempMax.toFixed(1)}` : '--', u: '°C' },
    { k: '相对湿度', v: s.n ? `${s.humiMin.toFixed(0)}–${s.humiMax.toFixed(0)}` : '--', u: '%RH' },
    { k: 'SDRAM 补传点', v: String(s.backfill ?? 0), u: `完整率 ${isNum(s.complete) ? `${(s.complete * 100).toFixed(2)}%` : '--'}` },
  ]
})

const cfgRows = computed(() => {
  const c = cfg.value
  const flat = [
    ['心率报警下限 thr_low', `${c.thr_low ?? '--'} bpm`],
    ['心率报警上限 thr_high', `${c.thr_high ?? '--'} bpm`],
    ['50 Hz 陷波 notch_50hz', c.notch_50hz ? '开启' : '关闭'],
    ['采样率 fs', `${c.fs ?? '--'} Hz`],
    ['跌倒检测灵敏度 fall_sens', FALL_SENS[c.fall_sens] ?? c.fall_sens ?? '--'],
    ['温度报警上限 temp_high', `${c.temp_high ?? '--'} °C`],
    ['温度报警下限 temp_low', `${c.temp_low ?? '--'} °C`],
    ['湿度报警上限 humi_high', `${c.humi_high ?? '--'} %RH`],
    ['双网策略 net_policy', NET_POLICY[c.net_policy]?.label ?? c.net_policy ?? '--'],
    ['配置版本 cfg_ver', `v${c.cfg_ver ?? '--'}`],
  ]
  const rows = []
  for (let i = 0; i < flat.length; i += 2) rows.push([...flat[i], ...(flat[i + 1] ?? ['', ''])])
  return rows
})

const SEVS = ['critical', 'high', 'warn', 'info']
const eventSummary = computed(() => {
  const byKind = new Map()
  for (const e of props.events) {
    const k = e.kind ?? 'other'
    if (!byKind.has(k)) byKind.set(k, { kind: k, n: 0, acked: 0, latSum: 0, latN: 0, [SEVS[0]]: 0, [SEVS[1]]: 0, [SEVS[2]]: 0, [SEVS[3]]: 0 })
    const r = byKind.get(k)
    r.n++
    if (SEVS.includes(e.severity)) r[e.severity]++
    if (e.ack_by) r.acked++
    if (e.ack_latency_s != null) {
      r.latSum += e.ack_latency_s
      r.latN++
    }
  }
  const rows = [...byKind.values()].sort((a, b) => b.n - a.n)
  const total = rows.reduce((acc, r) => {
    SEVS.forEach((s) => (acc[s] += r[s]))
    acc.n += r.n
    acc.acked += r.acked
    acc.latSum += r.latSum
    acc.latN += r.latN
    return acc
  }, { n: 0, acked: 0, latSum: 0, latN: 0, [SEVS[0]]: 0, [SEVS[1]]: 0, [SEVS[2]]: 0, [SEVS[3]]: 0 })
  return { rows, total }
})

const detail = computed(() => [...props.events].sort((a, b) => sevRank(b.severity) - sevRank(a.severity) || (b.t_start_ms ?? 0) - (a.t_start_ms ?? 0)).slice(0, 80))
const sevTxt = (s) => SEVERITY[s]?.label ?? s
const rhythmTxt = (c) => RHYTHM[c]?.label ?? '--'
</script>

<template>
  <div class="print-root">
    <header class="pr-head">
      <div>
        <div class="pr-title">临床监测报告</div>
        <div class="pr-sub">ECG-IoT 多模态远程监护系统 · 单床时序与事件汇总</div>
      </div>
      <div class="pr-meta">
        <div>报告编号 <b>{{ reportNo }}</b></div>
        <div>生成时间 <b>{{ fmtDateTime(generatedAt, true) }}</b></div>
        <div>操作员 <b>{{ displayName() }}</b></div>
      </div>
    </header>

    <!-- 1. 床位与设备信息 -->
    <h3 class="pr-sec">一、床位与设备信息</h3>
    <div class="pr-grid">
      <div><i>床位名称</i><b>{{ snap?.bed_name ?? '--' }}</b></div>
      <div><i>患者备注</i>{{ snap?.patient_note || '—' }}</div>
      <div><i>设备编号</i><span class="pr-mono">{{ snap?.device_id ?? '--' }}</span></div>
      <div><i>固件版本</i>{{ snap?.fw ?? '--' }}</div>
      <div><i>开机标识 boot_id</i><span class="pr-mono">{{ snap?.boot_id ?? '--' }}</span></div>
      <div><i>设备状态</i>{{ snap?.online === false ? '离线' : '在线' }}</div>
      <div><i>监测时段</i>{{ rangeLabel }}</div>
      <div><i>有效数据点</i>{{ stats.n ?? 0 }} 点（1 Hz）</div>
      <div><i>采集设置</i>{{ snap?.fs ?? cfg.fs ?? '--' }} Hz · 50 Hz 陷波{{ cfg.notch_50hz ? '开启' : '关闭' }}</div>
      <div><i>当前心律</i>{{ rhythmTxt(snap?.vitals?.rhythm_code) }}（{{ snap?.vitals?.hr ?? '--' }} bpm）</div>
    </div>

    <!-- 2. 统计摘要 -->
    <h3 class="pr-sec">二、统计摘要</h3>
    <div class="pr-kpi">
      <div v-for="k in kpis" :key="k.k">
        <i>{{ k.k }}</i>
        <b>{{ k.v }}<em>{{ k.u }}</em></b>
      </div>
    </div>

    <!-- 3. 阈值设置 -->
    <h3 class="pr-sec">三、设备阈值与配置（设备上报 Reported）</h3>
    <table class="pr-tbl pr-cfg">
      <tbody>
        <tr v-for="(r, i) in cfgRows" :key="r[0]" :class="{ alt: i % 2 === 1 }">
          <td class="pr-k">{{ r[0] }}</td>
          <td class="pr-v">{{ r[1] }}</td>
          <td class="pr-k">{{ r[2] }}</td>
          <td class="pr-v">{{ r[3] }}</td>
        </tr>
      </tbody>
    </table>

    <!-- 4. 趋势图（整块不跨页拆分） -->
    <section class="pr-trend">
      <h3 class="pr-sec">四、多模态趋势（心率 / 温度·湿度 / 体动强度）</h3>
      <div class="pr-legend">
        <span><i class="ln" :style="{ background: LIGHT.hr }" />心率</span>
        <span><i class="ln" :style="{ background: LIGHT.temp }" />温度</span>
        <span><i class="ln dash" :style="{ background: LIGHT.humi }" />湿度</span>
        <span><i class="ln" :style="{ background: LIGHT.motion }" />体动强度</span>
        <span><i class="ln" :style="{ background: LIGHT.backfill }" />SDRAM 断网补传段</span>
        <span><i class="ln dash" :style="{ background: LIGHT.amber }" />报警阈值</span>
        <span><i class="tri" :style="{ borderTopColor: LIGHT.red }" />报警事件</span>
      </div>
      <div ref="chartEl" class="pr-chart" />
    </section>

    <!-- 5. 事件汇总（标题与汇总表不拆开；通常另起第 2 页） -->
    <section class="pr-sumblk">
      <h3 class="pr-sec">五、事件汇总</h3>
      <table class="pr-tbl pr-sum">
      <thead>
        <tr>
          <th>事件类型</th>
          <th class="pr-num">危急</th>
          <th class="pr-num">高危</th>
          <th class="pr-num">预警</th>
          <th class="pr-num">提示</th>
          <th class="pr-num">合计</th>
          <th class="pr-num">已确认</th>
          <th class="pr-num">平均响应</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="r in eventSummary.rows" :key="r.kind">
          <td>{{ KIND_LABEL[r.kind] ?? r.kind }}</td>
          <td v-for="s in SEVS" :key="s" class="pr-num" :class="r[s] ? `pr-sev-${s}` : ''">{{ r[s] || '' }}</td>
          <td class="pr-num"><b>{{ r.n }}</b></td>
          <td class="pr-num">{{ r.acked }}</td>
          <td class="pr-num">{{ r.latN ? `${(r.latSum / r.latN).toFixed(1)} s` : '—' }}</td>
        </tr>
        <tr v-if="!eventSummary.rows.length">
          <td colspan="8" class="pr-empty">该时段内无事件记录</td>
        </tr>
        <tr v-else class="pr-total">
          <td>合计</td>
          <td v-for="s in SEVS" :key="s" class="pr-num">{{ eventSummary.total[s] || '' }}</td>
          <td class="pr-num"><b>{{ eventSummary.total.n }}</b></td>
          <td class="pr-num">{{ eventSummary.total.acked }}</td>
          <td class="pr-num">{{ eventSummary.total.latN ? `${(eventSummary.total.latSum / eventSummary.total.latN).toFixed(1)} s` : '—' }}</td>
        </tr>
      </tbody>
    </table>
    </section>

    <h3 class="pr-sec">六、事件明细（按严重度排序，最多 80 条）</h3>
    <table class="pr-tbl pr-det">
      <colgroup>
        <col class="c-t" />
        <col class="c-k" />
        <col class="c-s" />
        <col />
        <col class="c-hr" />
        <col class="c-d" />
        <col class="c-src" />
        <col class="c-ack" />
        <col class="c-lat" />
      </colgroup>
      <thead>
        <tr>
          <th>时间</th>
          <th>类型</th>
          <th>级别</th>
          <th>摘要</th>
          <th class="pr-num">心率</th>
          <th>持续</th>
          <th>来源</th>
          <th>确认</th>
          <th class="pr-num">响应耗时</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="e in detail" :key="e.id">
          <td class="pr-nw">{{ fmtDateTime(e.t_start_ms) }}</td>
          <td>{{ KIND_LABEL[e.kind] ?? e.kind }}</td>
          <td :class="`pr-sev-${e.severity}`">{{ sevTxt(e.severity) }}</td>
          <td>{{ e.title || '—' }}</td>
          <td class="pr-num">{{ e.hr_trigger != null ? `${e.hr_trigger} bpm` : '—' }}</td>
          <td class="pr-nw">{{ e.duration_s != null ? `${e.duration_s} s` : e.state === 'on' ? '进行中' : '—' }}</td>
          <td>{{ e.source === 'backfill' ? '断网补传' : e.source === 'cloud' ? '云端' : '端侧' }}</td>
          <td>{{ e.ack_by ?? (e.severity === 'info' ? '无需' : '未确认') }}</td>
          <td class="pr-num">{{ e.ack_latency_s != null ? `${e.ack_latency_s} s` : '—' }}</td>
        </tr>
        <tr v-if="!detail.length">
          <td colspan="9" class="pr-empty">该时段内无事件记录</td>
        </tr>
      </tbody>
    </table>

    <footer class="pr-foot">
      <span>本报告由 ECG-IoT 多模态远程监护系统依据设备端上报数据自动生成，仅供临床参考，不作为诊断依据。</span>
      <span>{{ snap?.device_id ?? '' }} · {{ reportNo }}</span>
    </footer>
  </div>
</template>
