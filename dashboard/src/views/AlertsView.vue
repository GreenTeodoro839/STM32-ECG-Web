<script setup>
/* 报警规则引擎 & 哪吒风格通用 HTTP 通知通道管理页（/#/alerts · API_CONTRACT v2 §4 & §5）
   Tab 1: 报警规则（按设备选择，manager+ 可编辑 / viewer 只读，支持 6 套临床预设一键添加或二次定制）
   Tab 2: 通用 HTTP 通知通道（渠道卡片、一键预设、发送测试 + 状态码/耗时/响应预览 + 最近推送日志表） */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import Icon from '../components/ui/Icon.vue'
import Modal from '../components/ui/Modal.vue'
import SeverityTag from '../components/ui/SeverityTag.vue'
import EmptyDeviceState from '../components/devices/EmptyDeviceState.vue'
import RuleEditorModal from '../components/alerts/RuleEditorModal.vue'
import ChannelEditorModal from '../components/alerts/ChannelEditorModal.vue'
import { api } from '../api/index'
import { state } from '../stores/registry'
import { canManage as checkManage, roleInfo, roleOf } from '../core/rbac'
import { DEFAULT_ALARM_PRESETS, DEFAULT_NOTIFY_PRESETS, formatCondition } from '../core/alerts'
import { toast, toastError } from '../stores/toast'
import { fmtDateTime } from '../core/format'

const route = useRoute()

const tab = ref('rules') // 'rules' | 'channels'
const selectedId = ref('')

watch(
  () => [state.order.slice(), route.query.device],
  ([order, qDev]) => {
    if (typeof qDev === 'string' && order.includes(qDev)) {
      selectedId.value = qDev
      return
    }
    if (!order.length) {
      selectedId.value = ''
      return
    }
    if (!selectedId.value || !order.includes(selectedId.value)) {
      selectedId.value = order[0]
    }
  },
  { immediate: true },
)

const canManage = computed(() => !!selectedId.value && checkManage(selectedId.value))
const myRole = computed(() => roleInfo(roleOf(selectedId.value)))

/* ------------------------------------------------------------ 数据状态 */
const rules = ref([])
const loadingRules = ref(false)
const alarmPresets = ref(DEFAULT_ALARM_PRESETS)

const channels = ref([])
const loadingChannels = ref(false)
const notifyPresets = ref(DEFAULT_NOTIFY_PRESETS)
const notifyPlaceholders = ref([])

const logs = ref([])
const loadingLogs = ref(false)
const logChannelFilter = ref('')

// 弹窗状态
const presetModalOpen = ref(false)
const ruleModal = reactive({ show: false, initial: null, busy: false })
const chModal = reactive({ show: false, initial: null, busy: false })
const testResult = ref(null) // { channelName, ok, status_code, latency_ms, response_preview, error }
const testingId = ref(null)

const channelMap = computed(() => Object.fromEntries(channels.value.map((c) => [c.id, c])))

/* ------------------------------------------------------------ 加载函数 */
async function loadPresets() {
  try {
    const ap = await api.alarmPresets()
    if (Array.isArray(ap) && ap.length) alarmPresets.value = ap
  } catch {
    /* 使用内置临床预设兜底 */
  }
  try {
    const np = await api.notifyPresets()
    if (Array.isArray(np)) {
      if (np.length) notifyPresets.value = np
    } else if (np && typeof np === 'object') {
      const list = np.presets ?? np.channels ?? np.items
      if (Array.isArray(list) && list.length) notifyPresets.value = list
      const ph = np.placeholders ?? np.variables
      if (Array.isArray(ph) && ph.length) notifyPlaceholders.value = ph
    }
  } catch {
    /* 使用内置渠道预设兜底 */
  }
}

async function loadRules(id = selectedId.value) {
  if (!id) {
    rules.value = []
    return
  }
  loadingRules.value = true
  try {
    const list = await api.rules(id)
    if (selectedId.value === id) rules.value = Array.isArray(list) ? list : []
  } catch (e) {
    toastError(e, '加载报警规则失败')
  } finally {
    if (selectedId.value === id) loadingRules.value = false
  }
}

async function loadChannels() {
  loadingChannels.value = true
  try {
    const list = await api.notifyChannels()
    channels.value = Array.isArray(list) ? list : []
  } catch (e) {
    toastError(e, '加载通知通道失败')
  } finally {
    loadingChannels.value = false
  }
}

async function loadLogs() {
  loadingLogs.value = true
  try {
    const q = { limit: 50 }
    if (logChannelFilter.value) q.channel_id = logChannelFilter.value
    const list = await api.notifyLogs(q)
    logs.value = Array.isArray(list) ? list : []
  } catch (e) {
    toastError(e, '加载推送日志失败')
  } finally {
    loadingLogs.value = false
  }
}

watch(selectedId, (id) => {
  if (id) loadRules(id)
})

onMounted(async () => {
  await Promise.all([loadPresets(), loadChannels(), loadLogs()])
  if (selectedId.value) loadRules(selectedId.value)
})

/* ------------------------------------------------------------ 规则操作 */
function openNewRule() {
  ruleModal.initial = null
  ruleModal.show = true
}

function openEditRule(r) {
  ruleModal.initial = r
  ruleModal.show = true
}

async function quickAddPreset(p) {
  if (!selectedId.value || !canManage.value) return
  try {
    const payload = {
      name: p.name,
      preset_key: p.preset_key ?? p.key,
      enabled: true,
      severity: p.severity ?? 'high',
      logic: p.logic ?? 'AND',
      conditions: p.conditions ?? [],
      duration_s: p.duration_s ?? 10,
      cooldown_s: p.cooldown_s ?? 60,
      ignore_motion_artifact: p.ignore_motion_artifact !== false,
      notify_on_recover: p.notify_on_recover !== false,
      title_template: p.title_template,
      message_template: p.message_template,
      channel_ids: channels.value.filter((c) => c.enabled).map((c) => c.id),
    }
    const created = await api.createRule(selectedId.value, payload)
    rules.value = [created, ...rules.value]
    presetModalOpen.value = false
    toast(`已添加预设规则「${created.name}」`, { type: 'success' })
  } catch (e) {
    toastError(e, '添加预设规则失败')
  }
}

function customizePreset(p) {
  presetModalOpen.value = false
  ruleModal.initial = {
    ...p,
    id: undefined,
    preset_key: p.preset_key ?? p.key,
    channel_ids: channels.value.filter((c) => c.enabled).map((c) => c.id),
  }
  ruleModal.show = true
}

async function saveRule(payload) {
  if (!selectedId.value || ruleModal.busy) return
  ruleModal.busy = true
  try {
    if (payload.id != null) {
      const updated = await api.updateRule(selectedId.value, payload.id, payload)
      rules.value = rules.value.map((x) => (x.id === payload.id ? updated : x))
      toast('报警规则已更新', { type: 'success' })
    } else {
      const created = await api.createRule(selectedId.value, payload)
      rules.value = [created, ...rules.value]
      toast('报警规则已创建', { type: 'success' })
    }
    ruleModal.show = false
  } catch (e) {
    toastError(e, '保存报警规则失败')
  } finally {
    ruleModal.busy = false
  }
}

async function toggleRuleEnabled(r) {
  if (!selectedId.value || !canManage.value) return
  try {
    const updated = await api.updateRule(selectedId.value, r.id, { ...r, enabled: !r.enabled })
    rules.value = rules.value.map((x) => (x.id === r.id ? updated : x))
  } catch (e) {
    toastError(e, '切换规则状态失败')
  }
}

async function deleteRule(r) {
  if (!selectedId.value || !canManage.value) return
  try {
    await api.deleteRule(selectedId.value, r.id)
    rules.value = rules.value.filter((x) => x.id !== r.id)
    toast(`已删除规则「${r.name}」`, { type: 'info' })
  } catch (e) {
    toastError(e, '删除规则失败')
  }
}

/* ------------------------------------------------------------ 通知通道操作 */
function openNewChannel() {
  chModal.initial = null
  chModal.show = true
}

function openEditChannel(c) {
  chModal.initial = c
  chModal.show = true
}

async function saveChannel(payload) {
  if (chModal.busy) return
  chModal.busy = true
  try {
    if (payload.id != null) {
      const updated = await api.updateNotifyChannel(payload.id, payload)
      channels.value = channels.value.map((x) => (x.id === payload.id ? updated : x))
      toast('通知通道已更新', { type: 'success' })
    } else {
      const created = await api.createNotifyChannel(payload)
      channels.value = [created, ...channels.value]
      toast('通知通道已创建', { type: 'success' })
    }
    chModal.show = false
  } catch (e) {
    toastError(e, '保存通知通道失败')
  } finally {
    chModal.busy = false
  }
}

async function toggleChannelEnabled(c) {
  try {
    const updated = await api.updateNotifyChannel(c.id, { ...c, enabled: !c.enabled })
    channels.value = channels.value.map((x) => (x.id === c.id ? updated : x))
  } catch (e) {
    toastError(e, '切换通道状态失败')
  }
}

async function deleteChannel(c) {
  try {
    await api.deleteNotifyChannel(c.id)
    channels.value = channels.value.filter((x) => x.id !== c.id)
    // 同步清理本地规则引用
    rules.value = rules.value.map((r) => ({ ...r, channel_ids: (r.channel_ids ?? []).filter((id) => id !== c.id) }))
    toast(`已删除通知通道「${c.name}」`, { type: 'info' })
  } catch (e) {
    toastError(e, '删除通道失败')
  }
}

async function testChannel(c) {
  if (testingId.value != null) return
  testingId.value = c.id
  try {
    const body = selectedId.value ? { device_id: selectedId.value } : {}
    const res = await api.testNotifyChannel(c.id, body)
    testResult.value = { channelName: c.name, ...res }
    toast(res.ok ? `测试推送成功（HTTP ${res.status_code} · ${res.latency_ms} ms）` : `测试推送失败：${res.error || `HTTP ${res.status_code}`}`, {
      type: res.ok ? 'success' : 'error',
      title: c.name,
    })
    loadLogs()
  } catch (e) {
    toastError(e, '测试推送请求失败')
  } finally {
    testingId.value = null
  }
}

function goChannelsFromRule() {
  ruleModal.show = false
  tab.value = 'channels'
}
</script>

<template>
  <div class="alerts-page">
    <!-- 顶栏 + 双标签切换 -->
    <header class="bar card">
      <div class="title">
        <span class="t-ico"><Icon name="bell" :size="18" /></span>
        <div>
          <b>报警规则引擎与通用 HTTP 通知</b>
          <span class="sub">多指标组合条件 · 临床一键预设 · 哪吒风格 Webhook 推送</span>
        </div>
      </div>

      <div class="seg main-tabs" role="tablist">
        <button type="button" role="tab" :class="{ 'is-on': tab === 'rules' }" :aria-selected="tab === 'rules'" @click="tab = 'rules'">
          <Icon name="siren" :size="14" />报警规则
          <em class="cnt tnum">{{ rules.length }}</em>
        </button>
        <button type="button" role="tab" :class="{ 'is-on': tab === 'channels' }" :aria-selected="tab === 'channels'" @click="tab = 'channels'">
          <Icon name="radio" :size="14" />HTTP 通知通道
          <em class="cnt tnum">{{ channels.length }}</em>
        </button>
      </div>

      <span class="grow" />

      <template v-if="tab === 'rules' && selectedId && canManage">
        <button type="button" class="btn btn--ecg" @click="presetModalOpen = true">
          <Icon name="sparkle" :size="15" />从预设一键添加
        </button>
        <button type="button" class="btn btn--primary" @click="openNewRule">
          <Icon name="plus" :size="15" />新建自定义规则
        </button>
      </template>

      <template v-else-if="tab === 'channels'">
        <button type="button" class="btn" :disabled="loadingLogs" @click="loadChannels(), loadLogs()">
          <Icon name="refresh" :size="15" :class="{ spin: loadingChannels || loadingLogs }" />刷新
        </button>
        <button type="button" class="btn btn--primary" @click="openNewChannel">
          <Icon name="plus" :size="15" />新建通知通道
        </button>
      </template>
    </header>

    <!-- ======================== Tab 1: 报警规则 ======================== -->
    <template v-if="tab === 'rules'">
      <div v-if="!state.order.length" class="empty-stage">
        <EmptyDeviceState title="暂无可配置规则的设备" subtitle="添加或认领监护设备后，即可按床位灵活配置组合报警规则并绑定通知通道。" />
      </div>

      <template v-else>
        <!-- 设备选择条 -->
        <div class="dev-strip card">
          <span class="lbl">目标床位</span>
          <div class="chips grow">
            <button
              v-for="id in state.order"
              :key="id"
              type="button"
              class="chip"
              :class="{ 'is-on': selectedId === id }"
              @click="selectedId = id"
            >
              <i class="dot" :class="state.devices[id]?.online !== false ? 'dot--good' : ''" />
              {{ state.devices[id]?.bed_name || id }}
              <span class="mini-role">{{ roleInfo(roleOf(id)).label }}</span>
            </button>
          </div>
          <span class="tag" :class="`tag--${myRole.tone}`">
            {{ canManage ? `${myRole.label} · 可编辑规则` : '只读查看（viewer）' }}
          </span>
        </div>

        <!-- 规则列表 -->
        <div v-if="loadingRules" class="card empty-panel">
          <Icon name="refresh" :size="20" class="spin" /> 正在加载报警规则…
        </div>
        <div v-else-if="!rules.length" class="card empty-panel">
          <Icon name="siren" :size="28" class="muted" />
          <b>该设备尚未配置报警规则</b>
          <span>可点击右上角「从预设一键添加」导入 6 套临床常用规则，或「新建自定义规则」自由组合条件。</span>
          <div v-if="canManage" class="row center mt-8">
            <button type="button" class="btn btn--ecg" @click="presetModalOpen = true"><Icon name="sparkle" :size="14" />浏览 6 套临床预设</button>
            <button type="button" class="btn btn--primary" @click="openNewRule"><Icon name="plus" :size="14" />新建自定义规则</button>
          </div>
        </div>

        <div v-else class="rule-grid">
          <article v-for="r in rules" :key="r.id" class="card rule-card" :class="{ off: !r.enabled }">
            <header class="rc-hd">
              <button
                type="button"
                class="switch"
                :class="{ 'is-on': r.enabled }"
                role="switch"
                :aria-checked="r.enabled"
                :disabled="!canManage"
                title="启用 / 停用规则"
                @click="toggleRuleEnabled(r)"
              />
              <b class="ellipsis">{{ r.name }}</b>
              <SeverityTag :severity="r.severity" />
              <span class="tag tag--blue">{{ r.logic === 'OR' ? 'OR 任一满足' : 'AND 全部满足' }}</span>
              <span v-if="r.preset_key" class="tag tag--muted">预设</span>
              <span class="grow" />
              <template v-if="canManage">
                <button type="button" class="btn btn--sm" @click="openEditRule(r)"><Icon name="edit" :size="13" />编辑</button>
                <button type="button" class="btn btn--sm btn--ghost danger-txt" @click="deleteRule(r)"><Icon name="trash" :size="13" /></button>
              </template>
            </header>

            <div class="rc-bd">
              <div class="cond-pills">
                <template v-for="(c, i) in r.conditions || []" :key="i">
                  <span v-if="i > 0" class="logic-sep mono">{{ r.logic }}</span>
                  <span class="cond-pill tnum">{{ formatCondition(c) }}</span>
                </template>
              </div>

              <div class="meta-row tnum">
                <span><Icon name="clock" :size="12" />持续 <b>{{ r.duration_s ?? 0 }}s</b></span>
                <span>冷却 <b>{{ r.cooldown_s ?? 60 }}s</b></span>
                <span v-if="r.ignore_motion_artifact" class="tag tag--good">体动伪影抑制</span>
                <span v-if="r.notify_on_recover" class="tag tag--cyan">恢复通知</span>
              </div>

              <div class="tpl-preview">
                <div><em>标题：</em>{{ r.title_template }}</div>
                <div class="ellipsis" :title="r.message_template"><em>正文：</em>{{ r.message_template }}</div>
              </div>

              <div class="ch-row">
                <span class="lbl">推送通道：</span>
                <template v-if="(r.channel_ids || []).length">
                  <span v-for="cid in r.channel_ids" :key="cid" class="tag tag--cyan">
                    <Icon name="radio" :size="11" />{{ channelMap[cid]?.name ?? `通道 #${cid}` }}
                  </span>
                </template>
                <span v-else class="muted">仅记录系统事件（未绑定外部推送）</span>
              </div>
            </div>
          </article>
        </div>
      </template>
    </template>

    <!-- ======================== Tab 2: HTTP 通知通道 ======================== -->
    <template v-else>
      <!-- 测试结果横幅 -->
      <section v-if="testResult" class="card test-banner" :class="testResult.ok ? 'ok' : 'fail'">
        <div class="tb-top">
          <Icon :name="testResult.ok ? 'shield-check' : 'alert'" :size="18" />
          <b>测试结果 · {{ testResult.channelName }}</b>
          <span class="tag tnum" :class="testResult.ok ? 'tag--good' : 'tag--high'">
            HTTP {{ testResult.status_code ?? 'ERR' }} · {{ testResult.latency_ms ?? '--' }} ms
          </span>
          <span class="grow" />
          <button type="button" class="icon-btn" aria-label="关闭测试结果" @click="testResult = null"><Icon name="x" :size="16" /></button>
        </div>
        <div v-if="testResult.error" class="tb-err">{{ testResult.error }}</div>
        <pre v-if="testResult.response_preview" class="tb-pre mono">{{ testResult.response_preview }}</pre>
      </section>

      <!-- 通道卡片网格 -->
      <div v-if="loadingChannels" class="card empty-panel">
        <Icon name="refresh" :size="20" class="spin" /> 正在加载通知通道…
      </div>
      <div v-else-if="!channels.length" class="card empty-panel">
        <Icon name="radio" :size="28" class="muted" />
        <b>尚未配置任何通用 HTTP 通知通道</b>
        <span>支持 Bark、企业微信、飞书、钉钉、Telegram、PushPlus 及任意自定义 Webhook，配置一次即可被名下全部设备复用。</span>
        <button type="button" class="btn btn--primary mt-8" @click="openNewChannel">
          <Icon name="plus" :size="15" />新建第一个通知通道
        </button>
      </div>
      <div v-else class="ch-cards">
        <article v-for="c in channels" :key="c.id" class="card ch-card" :class="{ off: !c.enabled }">
          <header class="cc-hd">
            <button
              type="button"
              class="switch"
              :class="{ 'is-on': c.enabled }"
              role="switch"
              :aria-checked="c.enabled"
              @click="toggleChannelEnabled(c)"
            />
            <b class="ellipsis">{{ c.name }}</b>
            <span class="tag tag--blue mono">{{ c.request_method }}</span>
            <span class="tag tag--muted">{{ c.request_type?.toUpperCase() || 'JSON' }}</span>
            <span v-if="!c.verify_tls" class="tag tag--warn">跳过 TLS</span>
          </header>
          <div class="cc-bd">
            <code class="cc-url mono ellipsis" :title="c.url">{{ c.url }}</code>
            <div class="cc-acts">
              <span class="tag tag--cyan">{{ c.preset_key || 'webhook' }}</span>
              <span class="grow" />
              <button type="button" class="btn btn--sm btn--ecg" :disabled="testingId === c.id" @click="testChannel(c)">
                <Icon :name="testingId === c.id ? 'refresh' : 'send'" :size="13" :class="{ spin: testingId === c.id }" />
                发送测试
              </button>
              <button type="button" class="btn btn--sm" @click="openEditChannel(c)"><Icon name="edit" :size="13" />编辑</button>
              <button type="button" class="btn btn--sm btn--ghost danger-txt" @click="deleteChannel(c)"><Icon name="trash" :size="13" /></button>
            </div>
          </div>
        </article>
      </div>

      <!-- 最近推送日志表 -->
      <section class="card logs-card">
        <header class="card-hd">
          <Icon name="list" :size="16" class="muted" />
          <span class="card-title">最近推送日志</span>
          <span class="card-sub">GET /api/notify-logs</span>
          <span class="grow" />
          <select v-model="logChannelFilter" class="select log-sel" aria-label="按通道筛选" @change="loadLogs">
            <option value="">全部通道</option>
            <option v-for="c in channels" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
          <button type="button" class="btn btn--sm" :disabled="loadingLogs" @click="loadLogs">
            <Icon name="refresh" :size="13" :class="{ spin: loadingLogs }" />刷新日志
          </button>
        </header>

        <div class="tbl-scroll">
          <table class="tbl">
            <thead>
              <tr>
                <th>时间</th>
                <th>通道</th>
                <th>设备</th>
                <th>触发规则</th>
                <th>推送标题</th>
                <th>状态</th>
                <th class="num">耗时</th>
                <th>响应 / 错误详情</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!logs.length">
                <td colspan="8" class="empty-td">暂无推送记录 · 点击上方通道的「发送测试」即可立即验证连通性</td>
              </tr>
              <tr v-for="l in logs" :key="l.id">
                <td class="mono tnum nw">{{ fmtDateTime(l.created_at_ms) }}</td>
                <td class="nw"><b>{{ l.channel_name || `#${l.channel_id}` }}</b></td>
                <td class="mono nw">{{ l.device_id || '—' }}</td>
                <td class="nw">{{ l.rule_name || '手动测试' }}</td>
                <td class="ellipsis max-t" :title="l.title">{{ l.title || '—' }}</td>
                <td class="nw">
                  <span class="tag tnum" :class="l.ok ? 'tag--good' : 'tag--high'">
                    {{ l.ok ? '成功' : '失败' }} {{ l.status_code ?? '' }}
                  </span>
                </td>
                <td class="num tnum nw">{{ l.latency_ms != null ? `${l.latency_ms} ms` : '—' }}</td>
                <td class="ellipsis max-e mono" :class="{ 'err-txt': !l.ok }" :title="l.error || l.response_preview || ''">
                  {{ l.error || l.response_preview || '—' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <!-- 临床预设一键添加弹窗 -->
    <Modal :show="presetModalOpen" title="临床报警规则预设库" subtitle="选择内置常用临床监护场景，支持一键直接导入或带入编辑器二次定制" width="840px" @close="presetModalOpen = false">
      <template #icon>
        <span class="ps-ico"><Icon name="sparkle" :size="18" /></span>
      </template>
      <div class="preset-grid">
        <article v-for="p in alarmPresets" :key="p.preset_key ?? p.name" class="preset-card">
          <div class="pc-hd">
            <b>{{ p.name }}</b>
            <SeverityTag :severity="p.severity" />
            <span class="tag tag--blue">{{ p.logic }}</span>
          </div>
          <p class="pc-desc">{{ p.description || p.title_template }}</p>
          <div class="cond-pills">
            <span v-for="(c, i) in p.conditions || []" :key="i" class="cond-pill sm tnum">{{ formatCondition(c) }}</span>
          </div>
          <div class="pc-ft tnum">
            <span>持续 {{ p.duration_s ?? 0 }}s · 冷却 {{ p.cooldown_s ?? 60 }}s</span>
            <div class="row gap-4">
              <button type="button" class="btn btn--sm" @click="customizePreset(p)">定制后添加</button>
              <button type="button" class="btn btn--sm btn--primary" @click="quickAddPreset(p)">一键添加</button>
            </div>
          </div>
        </article>
      </div>
    </Modal>

    <!-- 规则编辑器弹窗 -->
    <RuleEditorModal
      :show="ruleModal.show"
      :initial="ruleModal.initial"
      :channels="channels"
      :busy="ruleModal.busy"
      @close="ruleModal.show = false"
      @save="saveRule"
      @goto-channels="goChannelsFromRule"
    />

    <!-- 通道编辑器弹窗 -->
    <ChannelEditorModal
      :show="chModal.show"
      :initial="chModal.initial"
      :presets="notifyPresets"
      :placeholders="notifyPlaceholders"
      :busy="chModal.busy"
      @close="chModal.show = false"
      @save="saveChannel"
    />
  </div>
</template>

<style scoped>
.alerts-page {
  min-height: 100%;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.bar {
  flex-direction: row;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  flex: 0 0 auto;
  flex-wrap: wrap;
}

.title {
  display: flex;
  align-items: center;
  gap: 10px;
}

.t-ico {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: var(--amber);
  background: var(--amber-a08);
  border: 1px solid var(--amber-a30);
}

.title b {
  display: block;
  font-size: 14.5px;
}

.sub {
  font-size: 11.5px;
  color: var(--ink-3);
}

.main-tabs > button {
  height: 30px;
  padding: 0 13px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
}

.cnt {
  font-style: normal;
  font-size: 11px;
  padding: 0 6px;
  border-radius: 8px;
  background: var(--bg-3);
  color: var(--ink-2);
}

.empty-stage {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
}

.dev-strip {
  flex-direction: row;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  flex-wrap: wrap;
}

.dev-strip .lbl {
  font-size: 12px;
  color: var(--ink-3);
  font-weight: 600;
}

.mini-role {
  font-size: 10.5px;
  color: var(--ink-3);
  padding-left: 4px;
  border-left: 1px solid var(--line-2);
}

.empty-panel {
  padding: 36px 20px;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 8px;
  color: var(--ink-3);
}

.empty-panel b {
  font-size: 15px;
  color: var(--ink-1);
}

.rule-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.rule-card {
  overflow: hidden;
  transition: opacity 0.16s var(--ease);
}

.rule-card.off,
.ch-card.off {
  opacity: 0.62;
}

.rc-hd {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--line-1);
  background: var(--bg-2);
}

.rc-hd b {
  font-size: 13.5px;
}

.rc-bd {
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cond-pills {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.logic-sep {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--cyan);
}

.cond-pill {
  padding: 3px 9px;
  border-radius: 5px;
  background: var(--bg-3);
  border: 1px solid var(--line-2);
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-1);
}

.cond-pill.sm {
  font-size: 11.5px;
  padding: 2px 7px;
}

.meta-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--ink-3);
}

.meta-row span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.meta-row b {
  color: var(--ink-1);
}

.tpl-preview {
  padding: 8px 10px;
  border-radius: var(--r-sm);
  background: var(--plot);
  border: 1px solid var(--line-1);
  font-size: 12px;
  color: var(--ink-2);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.tpl-preview em {
  font-style: normal;
  color: var(--ink-4);
}

.ch-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 12px;
}

.ch-row .lbl {
  color: var(--ink-3);
}

/* 通道卡片 */
.test-banner {
  padding: 12px 14px;
  gap: 8px;
}

.test-banner.ok {
  border-color: var(--ecg-a28);
  background: linear-gradient(90deg, var(--ecg-a08), var(--bg-1));
}

.test-banner.fail {
  border-color: var(--red-a32);
  background: linear-gradient(90deg, var(--red-a08), var(--bg-1));
}

.tb-top {
  display: flex;
  align-items: center;
  gap: 8px;
}

.test-banner.ok .tb-top > :first-child {
  color: var(--ecg);
}

.test-banner.fail .tb-top > :first-child {
  color: var(--red);
}

.tb-err {
  font-size: 12.5px;
  color: var(--red);
}

.tb-pre {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--r-sm);
  background: var(--plot);
  border: 1px solid var(--line-1);
  font-size: 11.5px;
  color: var(--ink-2);
  max-height: 120px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
}

.ch-cards {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.ch-card {
  overflow: hidden;
}

.cc-hd {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--line-1);
  background: var(--bg-2);
}

.cc-hd b {
  font-size: 13.5px;
  min-width: 0;
  flex: 1 1 auto;
}

.cc-bd {
  padding: 11px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cc-url {
  display: block;
  padding: 6px 8px;
  border-radius: 4px;
  background: var(--plot);
  border: 1px solid var(--line-1);
  font-size: 11.5px;
  color: var(--ink-2);
}

.cc-acts {
  display: flex;
  align-items: center;
  gap: 6px;
}

.logs-card {
  overflow: hidden;
}

.log-sel {
  height: 28px;
  font-size: 12px;
  width: 150px;
}

.tbl-scroll {
  overflow: auto;
  max-height: 360px;
}

.nw {
  white-space: nowrap;
}

.max-t {
  max-width: 240px;
}

.max-e {
  max-width: 260px;
  font-size: 11.5px;
}

.err-txt {
  color: var(--red);
}

.empty-td {
  text-align: center;
  color: var(--ink-4);
  padding: 20px;
}

/* 预设弹窗 */
.ps-ico {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: var(--ecg);
  background: var(--ecg-a08);
  border: 1px solid var(--ecg-a28);
}

.preset-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.preset-card {
  padding: 12px;
  border-radius: var(--r-md);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pc-hd {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.pc-hd b {
  font-size: 13.5px;
}

.pc-desc {
  font-size: 12px;
  font-weight: 400;
  color: var(--ink-3);
  line-height: 1.55;
}

.pc-ft {
  margin-top: auto;
  padding-top: 8px;
  border-top: 1px solid var(--line-1);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--ink-3);
}

.danger-txt {
  color: var(--red) !important;
}

.danger-txt:hover {
  background: var(--red-a08) !important;
}

@media (max-width: 1180px) {
  .ch-cards {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 860px) {
  .rule-grid,
  .ch-cards,
  .preset-grid {
    grid-template-columns: 1fr;
  }
}
</style>
