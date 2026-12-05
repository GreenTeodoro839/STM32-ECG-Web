<script setup>
/* 新建 / 编辑报警规则弹窗（API_CONTRACT v2 §4.1）
   · 规则名、启用开关、严重级别、逻辑组合 (AND/OR)
   · 动态增删条件行（数值/枚举指标 + 运算符 + 数值/单选/多选 in 值）
   · 持续时长 duration_s、冷却时间 cooldown_s、体动伪影抑制、恢复通知
   · 自定义 title_template / message_template + 可点击插入的 #TAG# 占位符胶囊
   · 勾选绑定的通知通道 channel_ids */
import { computed, reactive, ref, watch } from 'vue'
import Modal from '../ui/Modal.vue'
import Icon from '../ui/Icon.vue'
import { ENUM_OPS, METRIC_MAP, NUM_OPS, RULE_METRICS, RULE_PLACEHOLDERS } from '../../core/alerts'

const props = defineProps({
  show: { type: Boolean, default: false },
  initial: { type: Object, default: null },
  channels: { type: Array, default: () => [] },
  busy: { type: Boolean, default: false },
})
const emit = defineEmits(['close', 'save', 'goto-channels'])

const isEdit = computed(() => props.initial?.id != null)
const err = ref('')
const activeField = ref('message_template') // 'title_template' | 'message_template'
const titleEl = ref(null)
const msgEl = ref(null)

const form = reactive({
  name: '',
  preset_key: null,
  enabled: true,
  severity: 'high',
  logic: 'AND',
  conditions: [],
  duration_s: 10,
  cooldown_s: 60,
  ignore_motion_artifact: true,
  notify_on_recover: true,
  title_template: '【#BED_NAME#】#RULE_NAME#告警（#STATE#）',
  message_template: '#TIME# 检测到心率 #HR# bpm（体动 #MOTION#），当前姿态 #POSTURE#，室温 #TEMP#°C',
  channel_ids: [],
})

const metricGroups = computed(() => {
  const m = new Map()
  for (const item of RULE_METRICS) {
    if (!m.has(item.group)) m.set(item.group, [])
    m.get(item.group).push(item)
  }
  return [...m.entries()]
})

function cloneCondition(c) {
  const meta = METRIC_MAP[c?.metric] ?? RULE_METRICS[0]
  const op = c?.op ?? meta.defOp
  let value = c?.value
  if (op === 'in') {
    value = Array.isArray(value) ? value.slice() : value != null ? [value] : []
  } else if (meta.kind === 'num') {
    value = Number(value ?? meta.defVal ?? 0)
  } else if (Array.isArray(value)) {
    value = value[0] ?? meta.options?.[0]?.v ?? ''
  }
  return { metric: meta.key, op, value }
}

watch(
  () => [props.show, props.initial],
  ([open]) => {
    if (!open) return
    err.value = ''
    const src = props.initial
    form.name = src?.name ?? ''
    form.preset_key = src?.preset_key ?? null
    form.enabled = src?.enabled !== false
    form.severity = src?.severity ?? 'high'
    form.logic = src?.logic ?? 'AND'
    form.conditions =
      Array.isArray(src?.conditions) && src.conditions.length
        ? src.conditions.map(cloneCondition)
        : [cloneCondition({ metric: 'hr', op: '>', value: 120 })]
    form.duration_s = Number(src?.duration_s ?? 10)
    form.cooldown_s = Number(src?.cooldown_s ?? 60)
    form.ignore_motion_artifact = src?.ignore_motion_artifact !== false
    form.notify_on_recover = src?.notify_on_recover !== false
    form.title_template = src?.title_template ?? '【#BED_NAME#】#RULE_NAME#告警（#STATE#）'
    form.message_template = src?.message_template ?? '#TIME# 检测到心率 #HR# bpm（体动 #MOTION#），当前姿态 #POSTURE#，室温 #TEMP#°C'
    form.channel_ids = Array.isArray(src?.channel_ids) ? src.channel_ids.slice() : props.channels.filter((c) => c.enabled).map((c) => c.id)
  },
  { immediate: true },
)

function metricOf(key) {
  return METRIC_MAP[key] ?? RULE_METRICS[0]
}

function opsOf(key) {
  return metricOf(key).kind === 'num' ? NUM_OPS : ENUM_OPS
}

function onMetricChange(cond, newKey) {
  const m = metricOf(newKey)
  cond.metric = m.key
  cond.op = m.defOp
  cond.value = Array.isArray(m.defVal) ? m.defVal.slice() : m.defVal
}

function onOpChange(cond, newOp) {
  const m = metricOf(cond.metric)
  cond.op = newOp
  if (newOp === 'in') {
    if (!Array.isArray(cond.value)) {
      cond.value = cond.value != null && cond.value !== '' ? [cond.value] : m.options?.[0] ? [m.options[0].v] : []
    }
  } else if (Array.isArray(cond.value)) {
    cond.value = cond.value[0] ?? m.options?.[0]?.v ?? ''
  }
}

function toggleInVal(cond, v) {
  const arr = Array.isArray(cond.value) ? cond.value.slice() : []
  const idx = arr.findIndex((x) => String(x) === String(v))
  if (idx >= 0) arr.splice(idx, 1)
  else arr.push(v)
  cond.value = arr
}

function isInVal(cond, v) {
  return Array.isArray(cond.value) && cond.value.some((x) => String(x) === String(v))
}

function addCondition() {
  form.conditions.push(cloneCondition({ metric: 'hr', op: '>', value: 120 }))
}

function removeCondition(idx) {
  if (form.conditions.length <= 1) return
  form.conditions.splice(idx, 1)
}

function toggleChannel(cid) {
  const idx = form.channel_ids.indexOf(cid)
  if (idx >= 0) form.channel_ids.splice(idx, 1)
  else form.channel_ids.push(cid)
}

function insertTag(tag) {
  const key = activeField.value
  const el = key === 'title_template' ? titleEl.value : msgEl.value
  const cur = String(form[key] ?? '')
  if (el && typeof el.selectionStart === 'number') {
    const start = el.selectionStart
    const end = el.selectionEnd ?? start
    form[key] = cur.slice(0, start) + tag + cur.slice(end)
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(start + tag.length, start + tag.length)
    })
  } else {
    form[key] = cur + tag
  }
}

function submit() {
  err.value = ''
  if (!form.name.trim()) {
    err.value = '请填写规则名称'
    return
  }
  if (!form.conditions.length) {
    err.value = '请至少添加一条触发条件'
    return
  }
  const cleanConds = []
  for (const c of form.conditions) {
    const m = metricOf(c.metric)
    if (m.kind === 'num') {
      const n = Number(c.value)
      if (!Number.isFinite(n)) {
        err.value = `条件「${m.label}」请输入有效的数值阈值`
        return
      }
      cleanConds.push({ metric: c.metric, op: c.op, value: n })
    } else if (c.op === 'in') {
      if (!Array.isArray(c.value) || !c.value.length) {
        err.value = `条件「${m.label}」请至少勾选一个枚举值`
        return
      }
      cleanConds.push({ metric: c.metric, op: 'in', value: c.value.slice() })
    } else {
      const val = m.key === 'rhythm_code' ? Number(c.value) : c.value
      cleanConds.push({ metric: c.metric, op: c.op, value: val })
    }
  }

  emit('save', {
    id: props.initial?.id ?? undefined,
    name: form.name.trim(),
    preset_key: form.preset_key || undefined,
    enabled: !!form.enabled,
    severity: form.severity,
    logic: form.logic,
    conditions: cleanConds,
    duration_s: Math.max(0, Math.round(Number(form.duration_s) || 0)),
    cooldown_s: Math.max(0, Math.round(Number(form.cooldown_s) || 0)),
    ignore_motion_artifact: !!form.ignore_motion_artifact,
    notify_on_recover: !!form.notify_on_recover,
    title_template: form.title_template.trim() || '【#BED_NAME#】#RULE_NAME#告警',
    message_template: form.message_template.trim() || '#TIME# 触发 #RULE_NAME#，心率 #HR# bpm',
    channel_ids: form.channel_ids.slice(),
  })
}
</script>

<template>
  <Modal :show="show" :title="isEdit ? '编辑报警规则' : '新建报警规则'" subtitle="支持多指标 AND/OR 组合条件、体动抑制与自定义推送文案模板" width="760px" @close="emit('close')">
    <template #icon>
      <span class="re-ico"><Icon name="siren" :size="19" /></span>
    </template>

    <div class="col gap-12">
      <!-- 基础信息 -->
      <div class="grid-base">
        <div class="field grow">
          <label>规则名称 <em class="req">*</em></label>
          <input v-model="form.name" class="input" type="text" maxlength="48" placeholder="如：静息心动过速守护" />
        </div>
        <div class="field">
          <label>严重级别</label>
          <select v-model="form.severity" class="select">
            <option value="critical">危急 (critical)</option>
            <option value="high">高危 (high)</option>
            <option value="warn">预警 (warn)</option>
            <option value="info">提示 (info)</option>
          </select>
        </div>
        <div class="field">
          <label>启用状态</label>
          <div class="sw-box">
            <button type="button" class="switch" :class="{ 'is-on': form.enabled }" role="switch" :aria-checked="form.enabled" @click="form.enabled = !form.enabled" />
            <span>{{ form.enabled ? '已启用' : '已停用' }}</span>
          </div>
        </div>
      </div>

      <!-- 触发条件构建器 -->
      <div class="sec-box">
        <div class="sec-hd">
          <b>触发条件组合</b>
          <div class="seg" role="group" aria-label="逻辑组合">
            <button type="button" :class="{ 'is-on': form.logic === 'AND' }" @click="form.logic = 'AND'">AND 全部满足</button>
            <button type="button" :class="{ 'is-on': form.logic === 'OR' }" @click="form.logic = 'OR'">OR 任一满足</button>
          </div>
          <span class="grow" />
          <button type="button" class="btn btn--sm btn--ecg" @click="addCondition"><Icon name="plus" :size="13" />添加条件</button>
        </div>

        <div class="cond-list">
          <div v-for="(c, idx) in form.conditions" :key="idx" class="cond-row">
            <span class="cond-idx mono">{{ idx === 0 ? 'IF' : form.logic }}</span>

            <select class="select c-metric" :value="c.metric" aria-label="指标" @change="onMetricChange(c, $event.target.value)">
              <optgroup v-for="[grp, items] in metricGroups" :key="grp" :label="grp">
                <option v-for="m in items" :key="m.key" :value="m.key">{{ m.label }}{{ m.unit ? ` (${m.unit})` : '' }}</option>
              </optgroup>
            </select>

            <select class="select c-op" :value="c.op" aria-label="运算符" @change="onOpChange(c, $event.target.value)">
              <option v-for="o in opsOf(c.metric)" :key="o.v" :value="o.v">{{ o.l }}</option>
            </select>

            <!-- 数值输入 -->
            <div v-if="metricOf(c.metric).kind === 'num'" class="c-val num-wrap">
              <input v-model.number="c.value" class="input tnum" type="number" step="any" />
              <span v-if="metricOf(c.metric).unit" class="u">{{ metricOf(c.metric).unit }}</span>
            </div>

            <!-- 枚举多选 (in) -->
            <div v-else-if="c.op === 'in'" class="c-val chips-in">
              <button
                v-for="o in metricOf(c.metric).options"
                :key="String(o.v)"
                type="button"
                class="chip sm-chip"
                :class="{ 'is-on': isInVal(c, o.v) }"
                @click="toggleInVal(c, o.v)"
              >
                {{ o.l }}
              </button>
            </div>

            <!-- 枚举单选 -->
            <select v-else v-model="c.value" class="select c-val">
              <option v-for="o in metricOf(c.metric).options" :key="String(o.v)" :value="o.v">{{ o.l }}</option>
            </select>

            <button type="button" class="icon-btn del-btn" :disabled="form.conditions.length <= 1" title="删除条件" @click="removeCondition(idx)">
              <Icon name="trash" :size="15" />
            </button>
          </div>
        </div>
      </div>

      <!-- 时序与抑噪策略 -->
      <div class="grid-time">
        <div class="field">
          <label>持续时长 duration_s（秒，事件型可填 0）</label>
          <input v-model.number="form.duration_s" class="input tnum" type="number" min="0" max="3600" />
        </div>
        <div class="field">
          <label>冷却时间 cooldown_s（秒，避免重复轰炸）</label>
          <input v-model.number="form.cooldown_s" class="input tnum" type="number" min="0" max="86400" />
        </div>
        <label class="chk-card">
          <button
            type="button"
            class="switch"
            :class="{ 'is-on': form.ignore_motion_artifact }"
            role="switch"
            :aria-checked="form.ignore_motion_artifact"
            @click="form.ignore_motion_artifact = !form.ignore_motion_artifact"
          />
          <div>
            <b>体动伪影抑制</b>
            <small>剧烈晃动干扰心电时暂缓误报</small>
          </div>
        </label>
        <label class="chk-card">
          <button
            type="button"
            class="switch"
            :class="{ 'is-on': form.notify_on_recover }"
            role="switch"
            :aria-checked="form.notify_on_recover"
            @click="form.notify_on_recover = !form.notify_on_recover"
          />
          <div>
            <b>异常恢复通知</b>
            <small>条件解除后推送 #STATE#=恢复</small>
          </div>
        </label>
      </div>

      <!-- 自定义模板与占位符胶囊 -->
      <div class="sec-box">
        <div class="sec-hd">
          <b>通知标题与正文模板</b>
          <span class="hint">点击下方保留字胶囊可快速插入到当前光标处（当前焦点：{{ activeField === 'title_template' ? '标题' : '正文' }}）</span>
        </div>

        <div class="tag-bar">
          <button v-for="p in RULE_PLACEHOLDERS" :key="p.tag" type="button" class="tag-pill mono" :title="p.label" @click="insertTag(p.tag)">
            {{ p.tag }} <em>{{ p.label }}</em>
          </button>
        </div>

        <div class="field">
          <label>标题模板（title_template）</label>
          <input ref="titleEl" v-model="form.title_template" class="input" type="text" maxlength="120" @focus="activeField = 'title_template'" />
        </div>
        <div class="field">
          <label>正文模板（message_template）</label>
          <textarea ref="msgEl" v-model="form.message_template" class="textarea" rows="3" maxlength="500" @focus="activeField = 'message_template'" />
        </div>
      </div>

      <!-- 关联通知通道 -->
      <div class="sec-box">
        <div class="sec-hd">
          <b>绑定 HTTP 通知通道</b>
          <span class="hint">触发与恢复通知将异步推送到已勾选的通道</span>
          <span class="grow" />
          <button type="button" class="btn btn--sm btn--ghost" @click="emit('goto-channels')">管理通知通道 →</button>
        </div>
        <div v-if="!channels.length" class="empty-ch">
          暂未配置任何通知通道（规则仍会写入系统事件记录；可前往「HTTP 通知通道」标签添加 Bark / 飞书 / 企业微信等推送）。
        </div>
        <div v-else class="ch-grid">
          <button
            v-for="ch in channels"
            :key="ch.id"
            type="button"
            class="ch-item"
            :class="{ 'is-on': form.channel_ids.includes(ch.id), off: !ch.enabled }"
            @click="toggleChannel(ch.id)"
          >
            <Icon :name="form.channel_ids.includes(ch.id) ? 'check' : 'radio'" :size="14" />
            <b class="ellipsis">{{ ch.name }}</b>
            <span class="tag tag--muted">{{ ch.request_method }}</span>
          </button>
        </div>
      </div>

      <p v-if="err" class="err-box"><Icon name="alert" :size="15" /> {{ err }}</p>
    </div>

    <template #footer>
      <button type="button" class="btn" @click="emit('close')">取消</button>
      <button type="button" class="btn btn--primary" :disabled="busy" @click="submit">
        <Icon v-if="busy" name="refresh" :size="15" class="spin" />
        <Icon v-else name="check" :size="15" />
        {{ isEdit ? '保存规则修改' : '创建报警规则' }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.re-ico {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: var(--amber);
  background: var(--amber-a08);
  border: 1px solid var(--amber-a30);
}

.req {
  font-style: normal;
  color: var(--red);
}

.grid-base {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 160px 124px;
  gap: 10px;
  align-items: end;
}

.sw-box {
  height: 34px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  border-radius: var(--r-sm);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  font-size: 12.5px;
  color: var(--ink-2);
}

.sec-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: var(--r-md);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}

.sec-hd {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.sec-hd b {
  font-size: 13px;
}

.hint {
  font-size: 11.5px;
  color: var(--ink-3);
}

.cond-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cond-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px;
  border-radius: var(--r-sm);
  background: var(--bg-1);
  border: 1px solid var(--line-1);
}

.cond-idx {
  height: 34px;
  min-width: 38px;
  display: grid;
  place-items: center;
  font-size: 11px;
  font-weight: 700;
  color: var(--cyan);
  background: var(--cyan-a10);
  border-radius: 4px;
}

.c-metric {
  width: 175px;
}

.c-op {
  width: 135px;
}

.c-val {
  flex: 1 1 160px;
  min-width: 120px;
}

.num-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
}

.num-wrap .input {
  width: 100%;
}

.num-wrap .u {
  font-size: 12px;
  color: var(--ink-3);
  white-space: nowrap;
}

.chips-in {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.sm-chip {
  height: 26px;
  padding: 0 9px;
  font-size: 11.5px;
}

.del-btn {
  color: var(--ink-3);
}

.del-btn:hover:not(:disabled) {
  color: var(--red);
  background: var(--red-a08);
}

.del-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.grid-time {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.chk-card {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--r-sm);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  cursor: pointer;
}

.chk-card b {
  display: block;
  font-size: 12.5px;
}

.chk-card small {
  font-size: 11.5px;
  color: var(--ink-3);
}

.tag-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.tag-pill {
  height: 24px;
  padding: 0 8px;
  border-radius: 12px;
  font-size: 11px;
  background: var(--bg-1);
  border: 1px solid var(--line-2);
  color: #9cc7ff;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  transition: all 0.12s var(--ease);
}

.tag-pill em {
  font-family: var(--font);
  font-style: normal;
  color: var(--ink-3);
  font-size: 10.5px;
}

.tag-pill:hover {
  border-color: var(--blue);
  background: var(--blue-a10);
  color: #d6e9ff;
}

.empty-ch {
  font-size: 12px;
  color: var(--ink-3);
  line-height: 1.5;
}

.ch-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.ch-item {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 11px;
  border-radius: var(--r-sm);
  background: var(--bg-1);
  border: 1px solid var(--line-2);
  color: var(--ink-2);
  font-size: 12.5px;
  max-width: 240px;
}

.ch-item.is-on {
  border-color: var(--ecg);
  background: var(--ecg-a08);
  color: var(--ecg);
}

.ch-item.off {
  opacity: 0.6;
}

.err-box {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--r-sm);
  background: var(--red-a08);
  border: 1px solid var(--red-a32);
  color: var(--red);
  font-size: 12.5px;
}

@media (max-width: 680px) {
  .grid-base,
  .grid-time {
    grid-template-columns: 1fr;
  }
}
</style>
