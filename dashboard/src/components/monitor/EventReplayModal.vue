<script setup>
/* 双轨事件回放弹窗：事件概要 + ECG/加速度回放 + 卡尺读数 + 确认报警 / 填写处置备注 */
import { computed, nextTick, ref, watch } from 'vue'
import Modal from '../ui/Modal.vue'
import Icon from '../ui/Icon.vue'
import SeverityTag from '../ui/SeverityTag.vue'
import SourceTag from '../ui/SourceTag.vue'
import ReplayCanvas from './ReplayCanvas.vue'
import { api } from '../../api/index'
import { state, isOn } from '../../stores/registry'
import { ui, closeReplay } from '../../stores/ui'
import { ackEvent } from '../../composables/useAck'
import { canManage } from '../../core/rbac'
import { fmtDateTime, fmtDur, fmtNum, kindLabel } from '../../core/format'

const props = defineProps({
  readonly: { type: Boolean, default: false },
})

const open = computed(() => !!ui.replay)
const ev = computed(() => {
  const r = ui.replay
  if (!r) return null
  return (state.events[r.device_id] ?? []).find((e) => e.id === r.id) ?? r.event ?? null
})
const canAck = computed(() => !props.readonly && !ui.replay?.readonly && !ui.replay?.shareToken && canManage(ev.value?.device_id))
const bed = computed(() => state.devices[ev.value?.device_id]?.bed_name ?? ev.value?.device_id ?? '')

const data = ref(null)
const loading = ref(false)
const error = ref('')
const measure = ref(null)
const beatCount = ref(0)
const note = ref('')
const busy = ref(false)
const replayEl = ref(null)
let seq = 0

watch(
  () => ui.replay?.id,
  async (id) => {
    const my = ++seq
    data.value = null
    error.value = ''
    note.value = ''
    measure.value = null
    beatCount.value = 0
    if (id == null) return
    loading.value = true
    try {
      const shareToken = ui.replay?.shareToken
      const d = shareToken ? await api.shareReplay(shareToken, id) : await api.replay(id)
      if (my !== seq) return
      data.value = d
      await nextTick()
      beatCount.value = replayEl.value?.beatCount?.() ?? 0
    } catch (e) {
      if (my === seq) error.value = e?.message || '回放数据加载失败'
    } finally {
      if (my === seq) loading.value = false
    }
  },
)

const meta = computed(() => data.value?.meta ?? ev.value?.meta ?? {})
const fallChips = computed(() => {
  const m = meta.value
  if (ev.value?.kind !== 'fall' || m?.impact_g == null) return []
  return [
    { k: '撞击峰值', v: `${fmtNum(m.impact_g, 2)} g` },
    { k: '倾角变化', v: `${m.tilt_before_deg ?? '--'}° → ${m.tilt_after_deg ?? '--'}°` },
    { k: '撞击后静止', v: `${fmtNum(m.still_sec, 1)} s` },
    { k: '置信度', v: m.confidence != null ? `${Math.round(m.confidence * 100)}%` : '--' },
  ]
})
const rhythmChips = computed(() => {
  const m = meta.value
  if (ev.value?.kind !== 'arrhythmia' || m?.rr_curr_ms == null) return []
  return [
    { k: '前一搏 R-R', v: `${m.rr_prev_ms} ms` },
    { k: '当前搏 R-R', v: `${m.rr_curr_ms} ms` },
    { k: '间期突缩', v: `${fmtNum(m.delta_pct, 0)}%` },
  ]
})

async function doAck() {
  if (!ev.value || busy.value || !canAck.value) return
  busy.value = true
  try {
    const ok = await ackEvent(ev.value, { note: note.value.trim() })
    if (ok) note.value = ''
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal
    :show="open"
    wide
    title="双轨事件回放"
    :subtitle="`${bed} · ${ev ? fmtDateTime(ev.t_start_ms, true) : ''}`"
    @close="closeReplay"
  >
    <template #icon>
      <span class="rp-ico" :class="ev?.severity"><Icon name="activity" :size="20" /></span>
    </template>
    <template #actions>
      <span v-if="ev" class="row gap-4 ev-state">
        <SeverityTag :severity="ev.severity" :pulse="isOn(ev) && ev.severity === 'critical'" />
        <span class="tag" :class="isOn(ev) ? 'tag--high' : 'tag--muted'">{{ isOn(ev) ? '活跃中' : '已解除' }}</span>
        <SourceTag v-if="ev.source === 'backfill'" source="backfill" />
      </span>
    </template>

    <div v-if="open && ev" class="body">
      <div class="summary">
        <b class="kind">{{ kindLabel(ev.kind) }}</b>
        <span class="title">{{ ev.title }}</span>
        <span class="grow" />
        <span v-if="ev.hr_trigger" class="tag tag--muted tnum">触发时心率 {{ ev.hr_trigger }} bpm</span>
        <span v-if="ev.duration_s != null" class="tag tag--muted tnum">持续 {{ fmtDur(ev.duration_s) }}</span>
      </div>

      <div v-if="loading" class="loading"><Icon name="refresh" :size="18" class="spin" /> 加载回放数据…</div>
      <div v-else-if="error" class="err"><Icon name="alert" :size="16" /> {{ error }}</div>
      <ReplayCanvas v-else ref="replayEl" :data="data" @measure="measure = $event" />

      <div class="readout">
        <span v-if="beatCount" class="tag tag--muted tnum">检出 {{ beatCount }} 次心搏</span>
        <span v-if="measure" class="tag tag--cyan tnum">
          <Icon name="ruler" :size="12" />
          Δ {{ Math.round(measure.ms) }} ms{{ measure.bpm ? ` · 折合 ${measure.bpm} bpm` : '' }}
        </span>
        <span v-else class="dim tip">{{ data?.samples?.length ? '拖动平移 · 滚轮缩放 · 开启测量模式后拖动设置卡尺测间期' : '' }}</span>
      </div>

      <div v-if="fallChips.length" class="chips-wrap">
        <span class="label">跌倒摘要 · MPU6050 三阶段跌倒状态机</span>
        <div class="chips-row">
          <span v-for="c in fallChips" :key="c.k" class="stat"><em>{{ c.k }}</em><b class="tnum">{{ c.v }}</b></span>
        </div>
      </div>
      <div v-else-if="rhythmChips.length" class="chips-wrap">
        <span class="label">间期摘要 · 端侧 R-R 突缩初筛</span>
        <div class="chips-row">
          <span v-for="c in rhythmChips" :key="c.k" class="stat"><em>{{ c.k }}</em><b class="tnum">{{ c.v }}</b></span>
        </div>
      </div>

      <!-- 确认 / 处置备注 -->
      <div v-if="ev.ack_by || canAck" class="ack" :class="{ done: ev.ack_by }">
        <template v-if="ev.ack_by">
          <Icon name="shield-check" :size="18" class="ok-ico" />
          <div class="grow">
            <div>
              <b>{{ ev.ack_by }}</b> 已确认 · {{ fmtDateTime(ev.ack_at_ms) }} · 响应耗时
              <b class="tnum">{{ fmtNum(ev.ack_latency_s, 1) }} s</b>
            </div>
            <div v-if="ev.ack_note" class="dim">处置备注：{{ ev.ack_note }}</div>
          </div>
        </template>
        <template v-else-if="canAck">
          <div class="grow">
            <div class="label">{{ isOn(ev) ? '处置备注（可选，随确认一并提交）' : '该报警已解除但尚未确认，可补录处置备注' }}</div>
            <textarea
              v-model="note"
              class="textarea"
              rows="2"
              maxlength="120"
              :placeholder="ev.kind === 'sos' ? '如：已到床旁，患者意识清楚，予以安抚' : '如：已到床旁评估，患者生命体征平稳'"
            />
          </div>
          <button type="button" class="btn btn--danger btn--lg ack-btn" :disabled="busy" @click="doAck">
            <Icon v-if="busy" name="refresh" :size="16" class="spin" />
            <Icon v-else :name="ev.kind === 'sos' ? 'bell-off' : 'check'" :size="16" />
            {{ ev.kind === 'sos' && isOn(ev) ? '确认并安抚' : isOn(ev) ? '确认报警' : '补录确认' }}
          </button>
        </template>
      </div>
    </div>
  </Modal>
</template>

<style scoped>
.rp-ico {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: var(--blue);
  background: var(--blue-a10);
  border: 1px solid var(--blue-a18);
}

.rp-ico.warn {
  color: var(--amber);
  background: var(--amber-a08);
  border-color: var(--amber-a30);
}

.rp-ico.high,
.rp-ico.critical {
  color: var(--red);
  background: var(--red-a08);
  border-color: var(--red-a32);
}

.ev-state {
  margin-right: 4px;
}

.body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.summary {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex-wrap: wrap;
}

.kind {
  font-size: 15px;
  font-weight: 700;
}

.title {
  color: var(--ink-2);
  min-width: 0;
}

.loading,
.err {
  height: 200px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  border-radius: var(--r-sm);
  background: var(--plot);
  color: var(--ink-3);
  font-size: 13px;
}

.err {
  color: var(--red);
}

.readout {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 20px;
}

.tip {
  font-size: 12px;
}

.chips-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.chips-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.stat {
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 12px;
  border-radius: var(--r-sm);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}

.stat em {
  font-style: normal;
  font-size: 12px;
  color: var(--ink-3);
}

.stat b {
  font-size: 15px;
  font-weight: 600;
  color: var(--ink-1);
}

.ack {
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 12px;
  border-radius: var(--r-md);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}

.ack.done {
  border-color: var(--ecg-a28);
  background: var(--ecg-a08);
}

.ack.done b {
  color: var(--ecg);
}

.ok-ico {
  color: var(--ecg);
  flex: 0 0 auto;
}

.ack-btn {
  flex: 0 0 auto;
}
</style>
