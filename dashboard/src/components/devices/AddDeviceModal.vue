<script setup>
/* 添加 / 绑定设备弹窗（API_CONTRACT v2 §3.1）
   Tab 1: 添加新设备 POST /api/devices → 创建成功后高亮展示 device_id / device_token 与联调命令
   Tab 2: 认领已有设备 POST /api/devices/bind → 输入 device_id + device_token + 床位名称 */
import { computed, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import Modal from '../ui/Modal.vue'
import Icon from '../ui/Icon.vue'
import { ui, closeAddDevice } from '../../stores/ui'
import { applySnapshot } from '../../stores/registry'
import { api } from '../../api/index'
import { toast } from '../../stores/toast'

const router = useRouter()

const tab = ref('create') // 'create' | 'bind'
const busy = ref(false)
const err = ref('')
const created = ref(null) // { device, device_token }

const createForm = reactive({
  bed_name: '',
  patient_note: '',
  device_id: '',
})

const bindForm = reactive({
  device_id: '',
  device_token: '',
  bed_name: '',
})

watch(
  () => ui.addDevice,
  (open) => {
    if (open) {
      tab.value = 'create'
      err.value = ''
      created.value = null
      createForm.bed_name = ''
      createForm.patient_note = ''
      createForm.device_id = ''
      bindForm.device_id = ''
      bindForm.device_token = ''
      bindForm.bed_name = ''
    }
  },
)

const mockCmd = computed(() => {
  if (!created.value) return ''
  const id = created.value.device?.device_id || ''
  const tok = created.value.device_token || ''
  const host = location.hostname || '127.0.0.1'
  return `python tools/mock_device.py --host ${host} --port 9000 --id ${id} --token ${tok}`
})

const helloJson = computed(() => {
  if (!created.value) return ''
  const id = created.value.device?.device_id || ''
  const tok = created.value.device_token || ''
  return JSON.stringify({ id, token: tok, fw: '2.0.0', fs: 250 })
})

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text)
    toast(`${label}已复制`, { type: 'success' })
  } catch {
    toast('复制失败，请手动选中复制', { type: 'warn' })
  }
}

async function submitCreate() {
  if (busy.value) return
  err.value = ''
  const bed = createForm.bed_name.trim()
  if (!bed) {
    err.value = '请填写床位名称（如：客厅监护 / 01床）'
    return
  }
  busy.value = true
  try {
    const body = { bed_name: bed, patient_note: createForm.patient_note.trim() }
    if (createForm.device_id.trim()) body.device_id = createForm.device_id.trim()
    const res = await api.createDevice(body)
    if (res?.device) applySnapshot(res.device, { withActive: true })
    created.value = res
    toast(`设备 ${res?.device?.device_id ?? ''} 创建成功`, { type: 'success', title: '已绑定为拥有者' })
  } catch (e) {
    err.value = e?.message || '创建设备失败'
  } finally {
    busy.value = false
  }
}

async function submitBind() {
  if (busy.value) return
  err.value = ''
  const id = bindForm.device_id.trim()
  const tok = bindForm.device_token.trim()
  if (!id || !tok) {
    err.value = '请完整输入设备 ID 与设备密钥（device_token）'
    return
  }
  busy.value = true
  try {
    const body = { device_id: id, device_token: tok }
    if (bindForm.bed_name.trim()) body.bed_name = bindForm.bed_name.trim()
    const res = await api.bindDevice(body)
    const dev = res?.device ?? res
    if (dev?.device_id) applySnapshot(dev, { withActive: true })
    toast(`已成功认领设备 ${dev?.bed_name || id}`, { type: 'success', title: '设备绑定成功' })
    closeAddDevice()
    if (dev?.device_id) router.push(`/monitor/${dev.device_id}`)
  } catch (e) {
    err.value =
      e?.status === 409
        ? '该设备已被其他账号认领，如需查看请让设备拥有者在「设备与共享」中添加您的账号'
        : e?.status === 403
          ? '设备密钥校验失败，请核对烧录在硬件中的 device_token'
          : e?.message || '认领设备失败'
  } finally {
    busy.value = false
  }
}

function gotoMonitor() {
  const id = created.value?.device?.device_id
  closeAddDevice()
  if (id) router.push(`/monitor/${id}`)
}

function gotoDevices() {
  closeAddDevice()
  router.push('/devices')
}
</script>

<template>
  <Modal
    :show="ui.addDevice"
    :title="created ? '设备创建成功 · 接入凭证' : '添加 / 绑定监护设备'"
    :subtitle="created ? '请妥善保存设备密钥，STM32 上电后通过 TCP :9000 发送 HELLO 即可实时接入' : '新增设备并自动生成接入密钥，或凭密钥认领已预烧录的硬件终端'"
    width="580px"
    @close="closeAddDevice"
  >
    <template #icon>
      <span class="add-ico" :class="{ ok: !!created }">
        <Icon :name="created ? 'shield-check' : 'plus'" :size="19" />
      </span>
    </template>

    <!-- 创建成功凭证展示 -->
    <div v-if="created" class="created">
      <div class="ok-banner">
        <Icon name="check" :size="16" />
        <span>
          已创建 <b>{{ created.device?.bed_name }}</b> 并绑定当前账号为拥有者（Owner），TCP 网关已即时生效，无需重启服务。
        </span>
      </div>

      <div class="cred-grid">
        <div class="cred-box">
          <div class="cred-lbl">设备 ID（device_id）</div>
          <div class="cred-val">
            <code class="mono">{{ created.device?.device_id }}</code>
            <button type="button" class="btn btn--sm" @click="copyText(created.device?.device_id, '设备 ID')">
              <Icon name="copy" :size="13" />复制
            </button>
          </div>
        </div>

        <div class="cred-box hi">
          <div class="cred-lbl">设备密钥（device_token）</div>
          <div class="cred-val">
            <code class="mono token">{{ created.device_token }}</code>
            <button type="button" class="btn btn--sm btn--ecg" @click="copyText(created.device_token, '设备密钥')">
              <Icon name="copy" :size="13" />复制密钥
            </button>
          </div>
        </div>
      </div>

      <div class="cmd-box">
        <div class="cmd-hd">
          <span class="row gap-4"><Icon name="terminal" :size="14" />模拟终端联调命令（mock_device.py）</span>
          <button type="button" class="btn btn--sm btn--ghost" @click="copyText(mockCmd, '联调命令')">
            <Icon name="copy" :size="13" />复制命令
          </button>
        </div>
        <pre class="code mono">{{ mockCmd }}</pre>
      </div>

      <div class="cmd-box">
        <div class="cmd-hd">
          <span class="row gap-4"><Icon name="chip" :size="14" />STM32 端侧 HELLO 鉴权字段（TCP :9000）</span>
          <button type="button" class="btn btn--sm btn--ghost" @click="copyText(helloJson, 'HELLO 载荷')">
            <Icon name="copy" :size="13" />复制
          </button>
        </div>
        <pre class="code mono">{{ helloJson }}</pre>
      </div>

      <div class="row" style="justify-content: flex-end; margin-top: 6px">
        <button type="button" class="btn" @click="gotoDevices">前往设备管理</button>
        <button type="button" class="btn btn--primary" @click="gotoMonitor">
          <Icon name="activity" :size="15" />进入实时监护
        </button>
      </div>
    </div>

    <!-- 添加 / 认领表单 -->
    <div v-else class="col gap-12">
      <div class="tabs" role="tablist">
        <button type="button" role="tab" :class="{ 'is-on': tab === 'create' }" :aria-selected="tab === 'create'" @click="(tab = 'create'), (err = '')">
          <Icon name="plus" :size="15" />添加新设备
        </button>
        <button type="button" role="tab" :class="{ 'is-on': tab === 'bind' }" :aria-selected="tab === 'bind'" @click="(tab = 'bind'), (err = '')">
          <Icon name="key" :size="15" />认领已有设备
        </button>
      </div>

      <form v-if="tab === 'create'" class="col gap-12" @submit.prevent="submitCreate">
        <div class="field">
          <label for="add-bed">床位 / 监护名称 <em class="req">*</em></label>
          <input id="add-bed" v-model="createForm.bed_name" class="input" type="text" maxlength="32" placeholder="如：客厅监护、01床 · 心内监护" />
        </div>
        <div class="field">
          <label for="add-note">患者备注（可选）</label>
          <input id="add-note" v-model="createForm.patient_note" class="input" type="text" maxlength="80" placeholder="如：父亲 / 高血压术后观察 / 无药物过敏" />
        </div>
        <div class="field">
          <label for="add-id">自定义设备 ID（可选，留空自动生成）</label>
          <input id="add-id" v-model="createForm.device_id" class="input mono" type="text" maxlength="32" placeholder="例如 ecg-01（仅字母、数字、连字符与下划线）" />
        </div>

        <p v-if="err" class="err-box"><Icon name="alert" :size="15" /> {{ err }}</p>

        <div class="row" style="justify-content: flex-end; margin-top: 4px">
          <button type="button" class="btn" @click="closeAddDevice">取消</button>
          <button type="submit" class="btn btn--primary" :disabled="busy">
            <Icon v-if="busy" name="refresh" :size="15" class="spin" />
            <Icon v-else name="plus" :size="15" />
            创建并生成密钥
          </button>
        </div>
      </form>

      <form v-else class="col gap-12" @submit.prevent="submitBind">
        <p class="tip">适用于已在 STM32 固件或服务端预配置好的未认领设备，输入设备 ID 与密钥即可认领并成为设备拥有者。</p>
        <div class="field">
          <label for="bind-id">设备 ID（device_id）<em class="req">*</em></label>
          <input id="bind-id" v-model="bindForm.device_id" class="input mono" type="text" maxlength="32" placeholder="如：ecg-01" />
        </div>
        <div class="field">
          <label for="bind-tok">设备密钥（device_token）<em class="req">*</em></label>
          <input id="bind-tok" v-model="bindForm.device_token" class="input mono" type="text" maxlength="128" placeholder="请输入 32 位设备接入密钥" />
        </div>
        <div class="field">
          <label for="bind-bed">床位名称（可选）</label>
          <input id="bind-bed" v-model="bindForm.bed_name" class="input" type="text" maxlength="32" placeholder="如：主卧监护" />
        </div>

        <p v-if="err" class="err-box"><Icon name="alert" :size="15" /> {{ err }}</p>

        <div class="row" style="justify-content: flex-end; margin-top: 4px">
          <button type="button" class="btn" @click="closeAddDevice">取消</button>
          <button type="submit" class="btn btn--primary" :disabled="busy">
            <Icon v-if="busy" name="refresh" :size="15" class="spin" />
            <Icon v-else name="key" :size="15" />
            立即认领绑定
          </button>
        </div>
      </form>
    </div>
  </Modal>
</template>

<style scoped>
.add-ico {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: var(--blue);
  background: var(--blue-a10);
  border: 1px solid var(--blue-a18);
}

.add-ico.ok {
  color: var(--ecg);
  background: var(--ecg-a08);
  border-color: var(--ecg-a28);
}

.tabs {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 6px;
  padding: 4px;
  border-radius: var(--r-md);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}

.tabs button {
  height: 34px;
  border-radius: var(--r-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-3);
  transition: all 0.15s var(--ease);
}

.tabs button:hover {
  color: var(--ink-1);
}

.tabs button.is-on {
  background: var(--bg-4);
  color: var(--ink-1);
  box-shadow: 0 1px 0 rgba(255, 255, 255, 0.06) inset;
}

.req {
  font-style: normal;
  color: var(--red);
}

.tip {
  font-size: 12.5px;
  color: var(--ink-3);
  line-height: 1.55;
  padding: 8px 10px;
  border-radius: var(--r-sm);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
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

.created {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ok-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--r-md);
  color: var(--ecg);
  background: var(--ecg-a08);
  border: 1px solid var(--ecg-a28);
  font-size: 12.5px;
  line-height: 1.5;
}

.cred-grid {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cred-box {
  padding: 10px 12px;
  border-radius: var(--r-md);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}

.cred-box.hi {
  border-color: var(--ecg-a28);
  background: linear-gradient(90deg, var(--ecg-a08), var(--bg-2));
}

.cred-lbl {
  font-size: 11.5px;
  color: var(--ink-3);
  margin-bottom: 5px;
}

.cred-val {
  display: flex;
  align-items: center;
  gap: 8px;
}

.cred-val code {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 13px;
  color: var(--ink-1);
  word-break: break-all;
  user-select: all;
}

.cred-val code.token {
  color: var(--ecg);
  font-weight: 600;
}

.cmd-box {
  border-radius: var(--r-md);
  background: var(--plot);
  border: 1px solid var(--line-1);
  overflow: hidden;
}

.cmd-hd {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  background: var(--bg-2);
  border-bottom: 1px solid var(--line-1);
  font-size: 12px;
  color: var(--ink-2);
}

.code {
  margin: 0;
  padding: 10px 12px;
  font-size: 12px;
  color: #b7d8ff;
  white-space: pre-wrap;
  word-break: break-all;
  user-select: all;
  line-height: 1.5;
}
</style>
