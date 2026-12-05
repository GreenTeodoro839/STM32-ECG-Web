/* ==========================================================================
   远程控制逻辑（桌面抽屉与手机端「控制」页共用 · API_CONTRACT v2 RBAC）
   · 权限控制：按当前设备 my_role（owner / manager 可写，viewer 只读）
   · 配置影子：desired（可编辑）vs reported（只读），提交后由 WS cmd_update /
     config_shadow 推送反馈（约 80 ms RTT → 设备写入 24C02 → synced）
   · 快捷指令：beep / mute / set_dac / set_net
   ========================================================================== */
import { computed, reactive, ref, watch } from 'vue'
import { api } from '../api/index'
import { auth } from '../api/auth'
import { canManage as checkManage, isOwner as checkOwner, roleOf } from '../core/rbac'
import { state } from '../stores/registry'
import { toast, toastError } from '../stores/toast'
import { playUi } from '../stores/alarm'

export const CONFIG_KEYS = [
  'thr_low',
  'thr_high',
  'notch_50hz',
  'fs',
  'fall_sens',
  'temp_high',
  'temp_low',
  'humi_high',
  'net_policy',
]

export const CONFIG_FIELDS = [
  { key: 'thr_low', type: 'number', label: '心率下限', unit: 'bpm', min: 20, max: 150, step: 1, hint: '低于该值触发心动过缓报警' },
  { key: 'thr_high', type: 'number', label: '心率上限', unit: 'bpm', min: 80, max: 240, step: 1, hint: '超过该值触发心动过速报警' },
  { key: 'notch_50hz', type: 'bool', label: '50 Hz 陷波', hint: 'IIR 数字陷波器，抑制工频干扰' },
  {
    key: 'fs',
    type: 'enum',
    label: '采样率',
    unit: 'Hz',
    options: [
      { v: 250, l: '250' },
      { v: 500, l: '500' },
    ],
    hint: '500 Hz 带宽占用约翻倍',
  },
  {
    key: 'fall_sens',
    type: 'enum',
    label: '跌倒灵敏度',
    options: [
      { v: 'low', l: '低' },
      { v: 'medium', l: '中' },
      { v: 'high', l: '高' },
    ],
    hint: '越高越容易触发跌倒告警',
  },
  { key: 'temp_high', type: 'number', label: '温度上限', unit: '°C', min: 26, max: 45, step: 0.5, hint: '环境温度超限 / 热应激预警' },
  { key: 'temp_low', type: 'number', label: '温度下限', unit: '°C', min: 0, max: 22, step: 0.5 },
  { key: 'humi_high', type: 'number', label: '湿度上限', unit: '%RH', min: 50, max: 100, step: 1 },
  {
    key: 'net_policy',
    type: 'enum',
    label: '双网策略',
    options: [
      { v: 'auto', l: '自动' },
      { v: 'wifi_only', l: '仅 WiFi' },
      { v: '4g_only', l: '仅 4G' },
    ],
    hint: '自动：WiFi 优先，断链自动切 4G',
  },
]

const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj[k]]))

/**
 * @param {() => string} getId 当前床位 id 取值函数
 */
export function useControl(getId) {
  const snap = computed(() => (getId() ? state.devices[getId()] ?? null : null))
  const shadow = computed(() => snap.value?.config_shadow ?? null)
  const role = computed(() => roleOf(getId()))
  const canManage = computed(() => !!getId() && checkManage(getId()))
  const isOwner = computed(() => !!getId() && checkOwner(getId()))
  // 保持向后兼容字段名（指向当前设备是否有管理写权限）
  const authed = canManage
  const form = reactive({})
  const touched = reactive({})
  const bed = reactive({ bed_name: '', patient_note: '', touched: false })
  const busy = ref('')
  const lastCmdId = ref(null)

  watch(
    shadow,
    (sh) => {
      if (!sh) return
      for (const k of CONFIG_KEYS) {
        if (!touched[k] && form[k] !== sh.desired?.[k]) form[k] = sh.desired?.[k]
      }
    },
    { immediate: true },
  )
  watch(
    () => [snap.value?.bed_name, snap.value?.patient_note],
    ([n, p]) => {
      if (bed.touched) return
      bed.bed_name = n ?? ''
      bed.patient_note = p ?? ''
    },
    { immediate: true },
  )
  watch(getId, () => {
    for (const k of CONFIG_KEYS) touched[k] = false
    bed.touched = false
  })

  const changed = computed(() => CONFIG_KEYS.filter((k) => form[k] !== undefined && form[k] !== shadow.value?.desired?.[k]))
  const validation = computed(() => {
    const e = {}
    if (!(Number(form.thr_low) < Number(form.thr_high))) e.thr = '心率下限必须小于上限'
    if (!(Number(form.temp_low) < Number(form.temp_high))) e.temp = '温度下限必须小于上限'
    return e
  })
  const invalid = computed(() => Object.keys(validation.value).length > 0)
  const pendingKeys = computed(() => CONFIG_KEYS.filter((k) => shadow.value && !same(shadow.value.desired?.[k], shadow.value.reported?.[k])))

  function reset() {
    const d = shadow.value?.desired
    if (!d) return
    for (const k of CONFIG_KEYS) {
      form[k] = d[k]
      touched[k] = false
    }
  }

  function applyShadow(sh) {
    const s = snap.value
    if (s && sh) state.devices[getId()] = { ...s, config_shadow: sh }
  }

  function guardWrite() {
    if (!canManage.value) {
      toast('当前设备为只读权限（viewer），无法修改配置或下发指令', { type: 'warn', title: '权限不足' })
      return false
    }
    return true
  }

  /** 提交期望配置：仅下发改动字段，服务端自增 cfg_ver 并立即下发 CMD(set_cfg) */
  async function submit() {
    const id = getId()
    if (!id || !changed.value.length || invalid.value) return false
    if (!guardWrite()) return false
    busy.value = 'config'
    try {
      const res = await api.putConfig(id, pick(form, changed.value))
      if (res?.config_shadow) applyShadow(res.config_shadow)
      if (res?.cmd?.cmd_id != null) lastCmdId.value = res.cmd.cmd_id
      for (const k of CONFIG_KEYS) touched[k] = false
      playUi('cmd')
      const st = res?.config_shadow?.sync_state
      toast(
        st === 'offline'
          ? `期望配置 v${res.config_shadow.desired.cfg_ver} 已保存，设备离线待重连后自动同步`
          : `期望配置 v${res.config_shadow?.desired?.cfg_ver ?? ''} 已下发（${changed.value.length} 项），等待设备写入 24C02 后回执`,
        { type: st === 'offline' ? 'warn' : 'success', title: '配置已提交' },
      )
      return true
    } catch (e) {
      playUi('error')
      toastError(e, '配置下发失败')
      return false
    } finally {
      busy.value = ''
    }
  }

  /** 等待某条指令的终态回执（WS cmd_update），超时提示 */
  function awaitCmd(cmdId, label) {
    const id = getId()
    const done = (c) => {
      if (c?.status === 'acked') {
        playUi('ok')
        toast(`${label}执行成功${c.rtt_ms != null ? ` · RTT ${c.rtt_ms} ms` : ''}${c.saved_eeprom ? ' · 已写入 24C02' : ''}`, {
          type: 'success',
          title: `设备已确认${c.message ? ` · ${c.message}` : ''}`,
        })
      } else {
        playUi('error')
        toast(`${label}未成功：${c?.message || c?.status || '设备无响应'}`, { type: 'error', title: '指令失败' })
      }
    }
    const cur = (state.cmds[id] ?? []).find((c) => c.cmd_id === cmdId)
    if (cur && cur.status !== 'sent') return done(cur)
    const un = watch(
      () => state.cmds[id],
      (list) => {
        const c = (list ?? []).find((x) => x.cmd_id === cmdId)
        if (c && c.status !== 'sent') {
          un()
          clearTimeout(timer)
          done(c)
        }
      },
      { deep: false },
    )
    const timer = setTimeout(() => {
      un()
      toast('设备未在 8 秒内回执，请检查链路状态', { type: 'warn', title: `${label} · 等待回执超时` })
    }, 8000)
  }

  /** 下发即时远程指令 */
  async function run(op, params, label) {
    if (busy.value) return false
    if (!guardWrite()) return false
    busy.value = op
    try {
      const cmd = await api.cmd(getId(), op, params)
      playUi('cmd')
      lastCmdId.value = cmd?.cmd_id ?? null
      toast(`${label}指令已发出`, { type: 'info', ttl: 2500 })
      if (cmd?.cmd_id != null) awaitCmd(cmd.cmd_id, label)
      return true
    } catch (e) {
      playUi('error')
      toastError(e, `${label}失败`)
      return false
    } finally {
      busy.value = ''
    }
  }

  /** 修改床位名称与患者备注 */
  async function saveBed() {
    const id = getId()
    if (!id || !guardWrite()) return false
    busy.value = 'bed'
    try {
      const body = {}
      if (bed.bed_name.trim()) body.bed_name = bed.bed_name.trim()
      body.patient_note = bed.patient_note.trim()
      const s = await api.patchDevice(id, body)
      if (s?.device_id) {
        const { active_events, ...rest } = s
        state.devices[id] = { ...(state.devices[id] ?? {}), ...rest }
      }
      bed.touched = false
      playUi('ok')
      toast('床位名称与患者备注已更新', { type: 'success' })
      return true
    } catch (e) {
      playUi('error')
      toastError(e, '保存失败')
      return false
    } finally {
      busy.value = ''
    }
  }

  return {
    snap,
    shadow,
    role,
    canManage,
    isOwner,
    authed,
    auth,
    form,
    touched,
    bed,
    busy,
    lastCmdId,
    changed,
    validation,
    invalid,
    pendingKeys,
    reset,
    submit,
    run,
    saveBed,
  }
}

function same(a, b) {
  return a === b || (a == null && b == null)
}
