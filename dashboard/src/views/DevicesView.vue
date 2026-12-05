<script setup>
/* 设备管理、家人权限共享与临时只读链接管理页（/#/devices · API_CONTRACT v2 §3）
   · 左侧分组展示「我拥有的设备 (owner)」与「共享给我的设备 (manager/viewer)」
   · 右侧管理：基本信息、接入凭证/重置密钥/删除设备 (owner)、家人共享成员 (owner 增删改 / manager 只读 / 非 owner 可退出)、临时只读链接 (manager+) */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import Icon from '../components/ui/Icon.vue'
import Modal from '../components/ui/Modal.vue'
import EmptyDeviceState from '../components/devices/EmptyDeviceState.vue'
import ShareQrModal from '../components/devices/ShareQrModal.vue'
import { api } from '../api/index'
import { auth } from '../api/auth'
import { removeDeviceFromRegistry, state } from '../stores/registry'
import { refreshDevices } from '../stores/boot'
import { openAddDevice, openDrawer } from '../stores/ui'
import { roleInfo, roleOf } from '../core/rbac'
import { toast, toastError } from '../stores/toast'
import { fmtDateTime, fmtDur, relTime } from '../core/format'

const router = useRouter()

const loadingList = ref(false)
const selectedId = ref('')

const ownedIds = computed(() => state.order.filter((id) => roleOf(id) === 'owner'))
const sharedIds = computed(() => state.order.filter((id) => roleOf(id) !== 'owner'))

const selectedSnap = computed(() => (selectedId.value ? state.devices[selectedId.value] ?? null : null))
const myRole = computed(() => (selectedId.value ? roleOf(selectedId.value) : 'viewer'))
const canManage = computed(() => myRole.value === 'owner' || myRole.value === 'manager')
const isOwner = computed(() => myRole.value === 'owner')

watch(
  () => state.order.slice(),
  (order) => {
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

/* ------------------------------------------------------------ 选中设备详情状态 */
const creds = ref(null)
const showToken = ref(false)
const members = ref([])
const shares = ref([])
const loadingDetail = ref(false)

const editBed = reactive({ bed_name: '', patient_note: '', dirty: false, busy: false })
const memberForm = reactive({ username: '', role: 'viewer', busy: false, err: '' })
const shareForm = reactive({ label: '', ttl_hours: 24, busy: false })

const TTL_OPTIONS = [
  { v: 1, l: '1 小时' },
  { v: 24, l: '24 小时' },
  { v: 168, l: '7 天' },
  { v: 720, l: '30 天' },
  { v: null, l: '永久有效' },
]

// 弹窗状态：二次确认删除 / 重置密钥 / 临时链接二维码
const confirmModal = ref(null) // { kind: 'delete'|'rotate'|'leave'|'revoke', title, message, payload, busy }
const qrModal = reactive({ show: false, url: '', label: '', expiresText: '' })

async function reloadList() {
  loadingList.value = true
  try {
    await refreshDevices()
    if (selectedId.value) await loadDetail(selectedId.value)
  } catch (e) {
    toastError(e, '刷新设备列表失败')
  } finally {
    loadingList.value = false
  }
}

async function loadDetail(id) {
  if (!id) return
  loadingDetail.value = true
  creds.value = null
  showToken.value = false
  members.value = []
  shares.value = []
  memberForm.err = ''
  const s = state.devices[id]
  editBed.bed_name = s?.bed_name ?? ''
  editBed.patient_note = s?.patient_note ?? ''
  editBed.dirty = false

  const r = roleOf(id)
  const tasks = []
  if (r === 'owner') {
    tasks.push(
      api
        .deviceCredentials(id)
        .then((c) => {
          if (selectedId.value === id) creds.value = c
        })
        .catch(() => {}),
    )
  }
  if (r === 'owner' || r === 'manager') {
    tasks.push(
      api
        .members(id)
        .then((list) => {
          if (selectedId.value === id) members.value = Array.isArray(list) ? list : []
        })
        .catch(() => {}),
      api
        .shares(id)
        .then((list) => {
          if (selectedId.value === id) shares.value = Array.isArray(list) ? list : []
        })
        .catch(() => {}),
    )
  }
  await Promise.all(tasks)
  if (selectedId.value === id) loadingDetail.value = false
}

watch(selectedId, (id) => {
  if (id) loadDetail(id)
})

onMounted(() => {
  if (selectedId.value) loadDetail(selectedId.value)
})

/* ------------------------------------------------------------ 工具 */
async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text)
    toast(`${label}已复制`, { type: 'success' })
  } catch {
    toast('复制失败，请手动复制', { type: 'warn' })
  }
}

function buildShareUrl(token) {
  const u = new URL(location.href)
  if (state.mode === 'demo') u.searchParams.set('mode', 'demo')
  else u.searchParams.delete('mode')
  u.hash = `/share/${token}`
  return u.toString()
}

function shareStatus(s) {
  if (s.revoked) return { label: '已吊销', tone: 'muted', active: false }
  if (s.expires_at_ms != null && s.expires_at_ms <= state.now) return { label: '已过期', tone: 'warn', active: false }
  return { label: '生效中', tone: 'good', active: true }
}

function shareExpiresText(s) {
  if (s.revoked) return '已吊销'
  if (s.expires_at_ms == null) return '永久有效'
  const left = (s.expires_at_ms - state.now) / 1000
  if (left <= 0) return `已于 ${fmtDateTime(s.expires_at_ms)} 过期`
  if (left < 86400) return `剩余 ${fmtDur(left)}`
  return `有效期至 ${fmtDateTime(s.expires_at_ms, true)}`
}

const maskedToken = computed(() => {
  const t = creds.value?.device_token || ''
  if (!t) return '--'
  if (showToken.value) return t
  return t.length > 8 ? `${t.slice(0, 4)}••••••••••••••••${t.slice(-4)}` : '••••••••'
})

const mockCmd = computed(() => {
  if (!creds.value) return ''
  const host = location.hostname || '127.0.0.1'
  return `python tools/mock_device.py --host ${host} --port ${creds.value.tcp_port ?? 9000} --id ${creds.value.device_id} --token ${creds.value.device_token}`
})

/* ------------------------------------------------------------ 业务操作 */
async function saveBedInfo() {
  const id = selectedId.value
  if (!id || !canManage.value || editBed.busy) return
  if (!editBed.bed_name.trim()) {
    toast('床位名称不能为空', { type: 'warn' })
    return
  }
  editBed.busy = true
  try {
    const s = await api.patchDevice(id, {
      bed_name: editBed.bed_name.trim(),
      patient_note: editBed.patient_note.trim(),
    })
    if (s?.device_id) state.devices[id] = { ...(state.devices[id] ?? {}), ...s }
    editBed.dirty = false
    toast('床位信息已保存', { type: 'success' })
  } catch (e) {
    toastError(e, '保存失败')
  } finally {
    editBed.busy = false
  }
}

async function addMember() {
  const id = selectedId.value
  if (!id || !isOwner.value || memberForm.busy) return
  memberForm.err = ''
  const u = memberForm.username.trim()
  if (!u) {
    memberForm.err = '请输入家人的登录用户名'
    return
  }
  memberForm.busy = true
  try {
    const m = await api.addMember(id, { username: u, role: memberForm.role })
    members.value = [...members.value.filter((x) => x.user_id !== m.user_id), m]
    memberForm.username = ''
    toast(`已将设备共享给 ${m.display_name || m.username}`, { type: 'success' })
  } catch (e) {
    memberForm.err = e?.status === 404 ? '该用户名不存在，请确认家人已完成注册' : e?.status === 409 ? '该用户已是此设备的共享成员' : e?.message || '添加共享失败'
  } finally {
    memberForm.busy = false
  }
}

async function changeMemberRole(m, newRole) {
  const id = selectedId.value
  if (!id || !isOwner.value || m.role === newRole) return
  try {
    const updated = await api.updateMember(id, m.user_id, { role: newRole })
    members.value = members.value.map((x) => (x.user_id === m.user_id ? { ...x, ...(updated ?? {}), role: newRole } : x))
    toast(`已将 ${m.display_name || m.username} 权限切换为「${roleInfo(newRole).label}」`, { type: 'success' })
  } catch (e) {
    toastError(e, '修改成员角色失败')
  }
}

async function removeMember(m) {
  const id = selectedId.value
  if (!id) return
  try {
    await api.removeMember(id, m.user_id)
    members.value = members.value.filter((x) => x.user_id !== m.user_id)
    toast(`已移除成员 ${m.display_name || m.username}`, { type: 'info' })
  } catch (e) {
    toastError(e, '移除成员失败')
  }
}

async function createShareLink() {
  const id = selectedId.value
  if (!id || !canManage.value || shareForm.busy) return
  shareForm.busy = true
  try {
    const item = await api.createShare(id, {
      label: shareForm.label.trim() || `${selectedSnap.value?.bed_name || id} 只读分享`,
      ttl_hours: shareForm.ttl_hours,
    })
    shares.value = [item, ...shares.value]
    shareForm.label = ''
    const url = buildShareUrl(item.token)
    openShareQr(item)
    toast('临时只读分享链接已生成', { type: 'success' })
    try {
      await navigator.clipboard.writeText(url)
    } catch {
      /* 忽略自动复制失败 */
    }
  } catch (e) {
    toastError(e, '生成临时链接失败')
  } finally {
    shareForm.busy = false
  }
}

function openShareQr(item) {
  qrModal.url = buildShareUrl(item.token)
  qrModal.label = item.label
  qrModal.expiresText = shareExpiresText(item)
  qrModal.show = true
}

function askRotate() {
  confirmModal.value = {
    kind: 'rotate',
    title: '确认重置设备密钥？',
    message: `重置后，设备 ${selectedId.value} 的旧密钥将立即失效，STM32 终端必须更新为新密钥才能重新连入 TCP 网关。`,
    danger: true,
    busy: false,
  }
}

function askDelete() {
  confirmModal.value = {
    kind: 'delete',
    title: '确认删除 / 解绑设备？',
    message: `确定永久删除「${selectedSnap.value?.bed_name || selectedId.value}」？此操作会断开设备 TCP 连接，并清理该设备的全部家人共享成员与临时分享链接，不可撤销。`,
    danger: true,
    busy: false,
  }
}

function askLeave() {
  confirmModal.value = {
    kind: 'leave',
    title: '确认退出该设备共享？',
    message: `退出后，您将不再看到「${selectedSnap.value?.bed_name || selectedId.value}」的实时监护与历史数据，如需恢复需由拥有者重新共享。`,
    danger: true,
    busy: false,
  }
}

function askRevoke(item) {
  confirmModal.value = {
    kind: 'revoke',
    title: '确认吊销临时分享链接？',
    message: `吊销「${item.label || item.token}」后，正在查看该链接的访客将立即断开连接，无法再访问任何数据。`,
    payload: item,
    danger: true,
    busy: false,
  }
}

async function runConfirm() {
  const c = confirmModal.value
  if (!c || c.busy) return
  c.busy = true
  const id = selectedId.value
  try {
    if (c.kind === 'rotate') {
      const res = await api.rotateDeviceToken(id)
      creds.value = { ...(creds.value ?? { device_id: id, tcp_port: 9000 }), ...res }
      showToken.value = true
      toast('设备接入密钥已重置，请同步更新硬件终端配置', { type: 'warn', title: '密钥已重置' })
    } else if (c.kind === 'delete') {
      await api.deleteDevice(id)
      removeDeviceFromRegistry(id)
      toast('设备已删除并解绑', { type: 'success' })
    } else if (c.kind === 'leave') {
      await api.removeMember(id, auth.user?.id)
      removeDeviceFromRegistry(id)
      toast('已退出该设备共享', { type: 'info' })
    } else if (c.kind === 'revoke') {
      const s = c.payload
      await api.revokeShare(id, s.id)
      shares.value = shares.value.map((x) => (x.id === s.id ? { ...x, revoked: true } : x))
      toast('临时分享链接已立即吊销', { type: 'success' })
    }
    confirmModal.value = null
  } catch (e) {
    toastError(e, '操作失败')
  } finally {
    if (confirmModal.value) confirmModal.value.busy = false
  }
}
</script>

<template>
  <div class="dev-page">
    <header class="bar card">
      <div class="title">
        <span class="t-ico"><Icon name="users" :size="18" /></span>
        <div>
          <b>设备管理、家人共享与临时只读链接</b>
          <span class="sub">我拥有 {{ ownedIds.length }} 台 · 共享给我 {{ sharedIds.length }} 台 · 按设备精细 RBAC 鉴权</span>
        </div>
      </div>
      <span class="grow" />
      <button type="button" class="btn" :disabled="loadingList" @click="reloadList">
        <Icon name="refresh" :size="15" :class="{ spin: loadingList }" />刷新
      </button>
      <button type="button" class="btn btn--primary" @click="openAddDevice">
        <Icon name="plus" :size="15" />添加 / 绑定设备
      </button>
    </header>

    <div v-if="!state.order.length" class="empty-stage">
      <EmptyDeviceState />
    </div>

    <div v-else class="split">
      <!-- 左侧设备列表 -->
      <aside class="list-col card">
        <div class="grp-hd">我拥有的设备（{{ ownedIds.length }}）</div>
        <div v-if="!ownedIds.length" class="grp-empty">暂无自有设备，点击右上角添加</div>
        <button
          v-for="id in ownedIds"
          :key="id"
          type="button"
          class="dev-item"
          :class="{ 'is-on': selectedId === id }"
          @click="selectedId = id"
        >
          <i class="dot" :class="state.devices[id]?.online !== false ? 'dot--good' : ''" />
          <div class="di-main">
            <div class="di-l1">
              <b class="ellipsis">{{ state.devices[id]?.bed_name || id }}</b>
              <span class="tag tag--good">拥有者</span>
            </div>
            <div class="di-l2">
              <span class="mono">{{ id }}</span>
              <span class="ellipsis">{{ state.devices[id]?.patient_note || '无患者备注' }}</span>
            </div>
          </div>
        </button>

        <div class="grp-hd mt">家人共享给我的（{{ sharedIds.length }}）</div>
        <div v-if="!sharedIds.length" class="grp-empty">暂无他人共享给您的设备</div>
        <button
          v-for="id in sharedIds"
          :key="id"
          type="button"
          class="dev-item"
          :class="{ 'is-on': selectedId === id }"
          @click="selectedId = id"
        >
          <i class="dot" :class="state.devices[id]?.online !== false ? 'dot--good' : ''" />
          <div class="di-main">
            <div class="di-l1">
              <b class="ellipsis">{{ state.devices[id]?.bed_name || id }}</b>
              <span class="tag" :class="`tag--${roleInfo(roleOf(id)).tone}`">{{ roleInfo(roleOf(id)).label }}</span>
            </div>
            <div class="di-l2">
              <span class="mono">{{ id }}</span>
              <span v-if="state.devices[id]?.owner_username">来自 @{{ state.devices[id].owner_username }}</span>
            </div>
          </div>
        </button>
      </aside>

      <!-- 右侧设备管理详情 -->
      <section v-if="selectedSnap" class="detail-col">
        <!-- 基本信息与快捷入口 -->
        <article class="card panel">
          <header class="card-hd">
            <i class="dot" :class="selectedSnap.online !== false ? 'dot--good' : ''" />
            <span class="card-title">{{ selectedSnap.bed_name || selectedId }}</span>
            <span class="mono tag tag--muted">{{ selectedId }}</span>
            <span class="tag" :class="`tag--${roleInfo(myRole).tone}`">{{ roleInfo(myRole).label }}</span>
            <span class="grow" />
            <button type="button" class="btn btn--sm btn--ecg" @click="router.push(`/monitor/${selectedId}`)">
              <Icon name="activity" :size="14" />实时监护
            </button>
            <button type="button" class="btn btn--sm" @click="openDrawer(canManage ? 'config' : 'ops', selectedId)">
              <Icon name="sliders" :size="14" />控制台
            </button>
            <button type="button" class="btn btn--sm" @click="router.push({ name: 'alerts', query: { device: selectedId } })">
              <Icon name="bell" :size="14" />报警规则
            </button>
            <button v-if="!isOwner" type="button" class="btn btn--sm btn--ghost danger-txt" @click="askLeave">
              <Icon name="logout" :size="14" />退出共享
            </button>
          </header>

          <div class="card-bd bed-form">
            <div class="field">
              <label>床位 / 监护名称</label>
              <input v-model="editBed.bed_name" class="input" type="text" maxlength="32" :disabled="!canManage" @input="editBed.dirty = true" />
            </div>
            <div class="field grow">
              <label>患者备注</label>
              <input v-model="editBed.patient_note" class="input" type="text" maxlength="80" :disabled="!canManage" placeholder="如：父亲 / 术后观察" @input="editBed.dirty = true" />
            </div>
            <button v-if="canManage" type="button" class="btn btn--primary save-btn" :disabled="!editBed.dirty || editBed.busy" @click="saveBedInfo">
              <Icon v-if="editBed.busy" name="refresh" :size="14" class="spin" />
              保存信息
            </button>
          </div>
        </article>

        <!-- ① 设备接入凭证与危险操作（仅 Owner） -->
        <article v-if="isOwner" class="card panel">
          <header class="card-hd">
            <Icon name="key" :size="16" class="sec-ico" />
            <span class="card-title">TCP 接入凭证与密钥</span>
            <span class="card-sub">Owner Only · TCP :{{ creds?.tcp_port ?? 9000 }}</span>
            <span class="grow" />
            <button type="button" class="btn btn--sm" @click="askRotate"><Icon name="refresh" :size="13" />重置密钥</button>
            <button type="button" class="btn btn--sm btn--ghost danger-txt" @click="askDelete"><Icon name="trash" :size="13" />删除 / 解绑设备</button>
          </header>
          <div class="card-bd col gap-12">
            <div class="cred-row">
              <span class="lbl">设备密钥</span>
              <code class="tok mono">{{ maskedToken }}</code>
              <button type="button" class="icon-btn" :title="showToken ? '隐藏密钥' : '明文显示密钥'" @click="showToken = !showToken">
                <Icon :name="showToken ? 'eye-off' : 'eye'" :size="16" />
              </button>
              <button type="button" class="btn btn--sm" :disabled="!creds?.device_token" @click="copyText(creds.device_token, '设备密钥')">
                <Icon name="copy" :size="13" />复制密钥
              </button>
              <button type="button" class="btn btn--sm" :disabled="!creds?.device_token" @click="copyText(mockCmd, 'mock_device.py 联调命令')">
                <Icon name="terminal" :size="13" />复制联调命令
              </button>
            </div>
            <p class="hint">STM32 端侧在 TCP {{ creds?.tcp_port ?? 9000 }} 端口发送 HELLO 帧时校验此密钥。若密钥泄露，可随时点击「重置密钥」。</p>
          </div>
        </article>

        <!-- ② 家人共享成员（manager+ 可见；owner 可增删改） -->
        <article v-if="canManage" class="card panel">
          <header class="card-hd">
            <Icon name="users" :size="16" class="sec-ico blue" />
            <span class="card-title">家人共享成员</span>
            <span class="card-sub">{{ isOwner ? '可增删成员并随时切换权限' : '只读查看成员名单' }}</span>
            <span class="grow" />
            <span class="tag tag--muted tnum">{{ members.length }} 位成员</span>
          </header>
          <div class="card-bd col gap-12">
            <form v-if="isOwner" class="add-row" @submit.prevent="addMember">
              <input v-model="memberForm.username" class="input grow" type="text" placeholder="输入家人账号用户名（如 bob）" />
              <select v-model="memberForm.role" class="select role-sel" aria-label="成员权限">
                <option value="viewer">只读查看（viewer）</option>
                <option value="manager">完全管理（manager）</option>
              </select>
              <button type="submit" class="btn btn--primary" :disabled="memberForm.busy">
                <Icon name="plus" :size="14" />添加共享
              </button>
            </form>
            <p v-if="memberForm.err" class="err-line"><Icon name="alert" :size="14" /> {{ memberForm.err }}</p>

            <div class="tbl-box">
              <table class="tbl">
                <thead>
                  <tr>
                    <th>成员</th>
                    <th>用户名</th>
                    <th>角色权限</th>
                    <th>加入时间</th>
                    <th v-if="isOwner" class="num">操作</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="!members.length">
                    <td :colspan="isOwner ? 5 : 4" class="empty-td">暂无共享成员</td>
                  </tr>
                  <tr v-for="m in members" :key="m.user_id">
                    <td><b>{{ m.display_name || m.username }}</b></td>
                    <td class="mono">@{{ m.username }}</td>
                    <td>
                      <span v-if="m.role === 'owner' || !isOwner" class="tag" :class="`tag--${roleInfo(m.role).tone}`">
                        {{ roleInfo(m.role).label }}
                      </span>
                      <select v-else class="select sm-sel" :value="m.role" aria-label="切换角色" @change="changeMemberRole(m, $event.target.value)">
                        <option value="viewer">只读查看 (viewer)</option>
                        <option value="manager">完全管理 (manager)</option>
                      </select>
                    </td>
                    <td class="tnum">{{ fmtDateTime(m.created_at_ms) }}</td>
                    <td v-if="isOwner" class="num">
                      <button v-if="m.role !== 'owner'" type="button" class="btn btn--sm btn--ghost danger-txt" @click="removeMember(m)">
                        <Icon name="trash" :size="13" />移除
                      </button>
                      <span v-else class="muted">—</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </article>

        <!-- ③ 临时只读分享链接（manager+） -->
        <article v-if="canManage" class="card panel">
          <header class="card-hd">
            <Icon name="share" :size="16" class="sec-ico cyan" />
            <span class="card-title">临时只读分享链接</span>
            <span class="card-sub">免登单床严格只读 · 支持二维码与随时吊销</span>
            <span class="grow" />
            <span class="tag tag--cyan tnum">{{ shares.filter((s) => shareStatus(s).active).length }} 条有效</span>
          </header>
          <div class="card-bd col gap-12">
            <form class="add-row" @submit.prevent="createShareLink">
              <input v-model="shareForm.label" class="input grow" type="text" maxlength="40" placeholder="填写分享备注（如：王医生复诊 / 护工值班临时查看）" />
              <select v-model="shareForm.ttl_hours" class="select ttl-sel" aria-label="有效期">
                <option v-for="o in TTL_OPTIONS" :key="String(o.v)" :value="o.v">{{ o.l }}</option>
              </select>
              <button type="submit" class="btn btn--ecg" :disabled="shareForm.busy">
                <Icon v-if="shareForm.busy" name="refresh" :size="14" class="spin" />
                <Icon v-else name="link" :size="14" />
                生成链接
              </button>
            </form>

            <div v-if="!shares.length" class="empty-box">暂无临时分享链接 · 生成后可发给医生或家人免登录只读查看实时波形与历史事件</div>
            <div v-else class="share-list">
              <div v-for="s in shares" :key="s.id" class="share-item" :class="{ dead: !shareStatus(s).active }">
                <div class="sh-top">
                  <b>{{ s.label || '未命名分享' }}</b>
                  <span class="tag" :class="`tag--${shareStatus(s).tone}`">{{ shareStatus(s).label }}</span>
                  <span class="sh-exp tnum">{{ shareExpiresText(s) }}</span>
                  <span class="grow" />
                  <span class="sh-stat tnum" :title="s.last_viewed_at_ms ? `最近访问 ${fmtDateTime(s.last_viewed_at_ms)}` : '尚未被访问'">
                    <Icon name="eye" :size="13" />访问 {{ s.view_count ?? 0 }} 次
                    <template v-if="s.last_viewed_at_ms"> · {{ relTime(s.last_viewed_at_ms, state.now) }}</template>
                  </span>
                </div>
                <div class="sh-bot">
                  <code class="sh-url mono ellipsis">{{ buildShareUrl(s.token) }}</code>
                  <div class="row gap-4 shrink">
                    <button type="button" class="btn btn--sm" :disabled="!shareStatus(s).active" @click="copyText(buildShareUrl(s.token), '分享链接')">
                      <Icon name="copy" :size="13" />复制
                    </button>
                    <button type="button" class="btn btn--sm" :disabled="!shareStatus(s).active" @click="openShareQr(s)">
                      <Icon name="qr" :size="13" />二维码
                    </button>
                    <a v-if="shareStatus(s).active" class="btn btn--sm" :href="buildShareUrl(s.token)" target="_blank" rel="noopener">
                      <Icon name="external" :size="13" />预览
                    </a>
                    <button v-if="shareStatus(s).active" type="button" class="btn btn--sm btn--ghost danger-txt" @click="askRevoke(s)">
                      吊销
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </article>

        <!-- viewer 只读说明 -->
        <article v-if="!canManage" class="card panel">
          <div class="card-bd viewer-note">
            <Icon name="eye" :size="20" />
            <div>
              <b>只读查看权限（viewer）</b>
              <p>该设备由 <code>@{{ selectedSnap.owner_username || 'owner' }}</code> 共享给您。您可实时监护、查看历史曲线、回放事件与导出 CSV；如需管理权限或生成临时链接，请联系设备拥有者升级为「完全管理」。</p>
            </div>
          </div>
        </article>
      </section>
    </div>

    <!-- 分享二维码弹窗 -->
    <ShareQrModal
      :show="qrModal.show"
      :url="qrModal.url"
      :label="qrModal.label"
      :expires-text="qrModal.expiresText"
      @close="qrModal.show = false"
    />

    <!-- 二次确认弹窗 -->
    <Modal :show="!!confirmModal" :title="confirmModal?.title || ''" width="440px" @close="confirmModal = null">
      <template #icon>
        <span class="cfm-ico"><Icon name="alert" :size="18" /></span>
      </template>
      <p class="cfm-msg">{{ confirmModal?.message }}</p>
      <template #footer>
        <button type="button" class="btn" @click="confirmModal = null">取消</button>
        <button type="button" class="btn btn--danger" :disabled="confirmModal?.busy" @click="runConfirm">
          <Icon v-if="confirmModal?.busy" name="refresh" :size="14" class="spin" />
          确认执行
        </button>
      </template>
    </Modal>
  </div>
</template>

<style scoped>
.dev-page {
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
  color: var(--ecg);
  background: var(--ecg-a08);
  border: 1px solid var(--ecg-a28);
}

.title b {
  display: block;
  font-size: 14.5px;
}

.sub {
  font-size: 11.5px;
  color: var(--ink-3);
}

.empty-stage {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 0;
}

.split {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: 300px minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}

.list-col {
  padding: 10px;
  gap: 6px;
  max-height: calc(100vh - 134px);
  overflow-y: auto;
}

.grp-hd {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--ink-3);
  letter-spacing: 0.04em;
  padding: 4px 6px;
}

.grp-hd.mt {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line-1);
}

.grp-empty {
  font-size: 12px;
  color: var(--ink-4);
  padding: 8px 10px;
}

.dev-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px;
  border-radius: var(--r-sm);
  border: 1px solid transparent;
  background: var(--bg-2);
  text-align: left;
  transition: all 0.14s var(--ease);
}

.dev-item:hover {
  border-color: var(--line-2);
  background: var(--bg-3);
}

.dev-item.is-on {
  border-color: var(--ecg-a28);
  background: var(--ecg-a08);
}

.di-main {
  flex: 1 1 auto;
  min-width: 0;
}

.di-l1 {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.di-l1 b {
  font-size: 13px;
  color: var(--ink-1);
}

.di-l2 {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 3px;
  font-size: 11.5px;
  color: var(--ink-3);
}

.detail-col {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.panel {
  overflow: hidden;
}

.sec-ico {
  color: var(--ecg);
}

.sec-ico.blue {
  color: var(--blue);
}

.sec-ico.cyan {
  color: var(--cyan);
}

.bed-form {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  flex-wrap: wrap;
}

.bed-form .field {
  min-width: 190px;
}

.save-btn {
  height: 34px;
}

.cred-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: var(--r-sm);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}

.cred-row .lbl {
  font-size: 12px;
  color: var(--ink-3);
}

.tok {
  flex: 1 1 200px;
  font-size: 13px;
  color: var(--ecg);
  word-break: break-all;
  user-select: all;
}

.hint {
  font-size: 12px;
  color: var(--ink-3);
  font-weight: 400;
}

.add-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.role-sel {
  width: 175px;
}

.ttl-sel {
  width: 120px;
}

.sm-sel {
  height: 26px;
  font-size: 12px;
  padding: 0 24px 0 8px;
}

.err-line {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--red);
}

.tbl-box {
  border: 1px solid var(--line-1);
  border-radius: var(--r-sm);
  overflow: auto;
}

.empty-td {
  text-align: center;
  color: var(--ink-4);
  padding: 16px;
}

.empty-box {
  padding: 16px;
  text-align: center;
  font-size: 12.5px;
  color: var(--ink-3);
  background: var(--bg-2);
  border: 1px dashed var(--line-2);
  border-radius: var(--r-sm);
}

.share-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.share-item {
  padding: 10px 12px;
  border-radius: var(--r-sm);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.share-item.dead {
  opacity: 0.58;
}

.sh-top {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.sh-top b {
  font-size: 13px;
}

.sh-exp {
  font-size: 12px;
  color: var(--ink-3);
}

.sh-stat {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--ink-2);
}

.sh-bot {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.sh-url {
  flex: 1 1 220px;
  min-width: 0;
  padding: 5px 8px;
  border-radius: 4px;
  background: var(--plot);
  border: 1px solid var(--line-1);
  color: var(--ink-2);
  font-size: 11.5px;
  user-select: all;
}

a.btn {
  text-decoration: none;
}

.danger-txt {
  color: var(--red) !important;
}

.danger-txt:hover {
  background: var(--red-a08) !important;
}

.viewer-note {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  color: var(--ink-2);
}

.viewer-note :deep(.icon) {
  color: var(--info);
  margin-top: 2px;
}

.viewer-note p {
  font-size: 12.5px;
  font-weight: 400;
  color: var(--ink-3);
  margin-top: 4px;
  line-height: 1.6;
}

.cfm-ico {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: var(--red);
  background: var(--red-a08);
  border: 1px solid var(--red-a32);
}

.cfm-msg {
  font-size: 13px;
  font-weight: 400;
  color: var(--ink-2);
  line-height: 1.65;
}

@media (max-width: 960px) {
  .split {
    grid-template-columns: 1fr;
  }

  .list-col {
    max-height: none;
  }
}
</style>
