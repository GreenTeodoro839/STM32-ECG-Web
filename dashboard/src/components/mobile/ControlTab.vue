<script setup>
/* 手机端「控制」页：按当前设备 my_role 权限分级（owner / manager 可写，viewer 只读）
   · 心率阈值步进器 / 50 Hz 陷波开关 → 下发期望配置（CMD(set_cfg) → 24C02 → Reported → 已落盘同步）
   · 远程蜂鸣寻呼（可带语音播报）/ 远程静音 60 s / DAC 自测 ↔ 实采 / 双网链路策略
   · 复用 useControl：与桌面控制抽屉同一套表单、校验与指令回执逻辑 */
import { computed, reactive } from 'vue'
import Icon from '../ui/Icon.vue'
import { useControl } from '../../composables/useControl'
import { roleInfo } from '../../core/rbac'
import { state } from '../../stores/registry'
import { toast } from '../../stores/toast'
import { NET_POLICY, SYNC_LABEL, SYNC_TONE, fmtClock } from '../../core/format'

const props = defineProps({ deviceId: { type: String, required: true } })

const ctl = useControl(() => props.deviceId)
const { snap, shadow, canManage, role, busy, changed, invalid, validation, pendingKeys, form, touched } = ctl
const roleMeta = computed(() => roleInfo(role.value))

function gate(_reason, fn) {
  if (busy.value) return
  if (!canManage.value) {
    toast('当前设备为只读查看权限（viewer），无法进行远程控制', { type: 'warn' })
    return
  }
  fn()
}

/* ------------------------------------------------------------ 配置 */
const BOUNDS = { thr_low: [20, 150], thr_high: [80, 240] }
const STEP = 5

function nudge(key, d) {
  gate('修改心率报警阈值需要医护口令解锁', () => {
    const [min, max] = BOUNDS[key]
    const v = Math.max(min, Math.min(max, (Number(form[key]) || 0) + d))
    form[key] = v
    touched[key] = true
  })
}

const isCh = (k) => form[k] !== undefined && form[k] !== shadow.value?.desired?.[k]
const cfgChanged = computed(() => changed.value.length > 0)

function toggleNotch() {
  gate('开关 50 Hz 陷波需要医护口令解锁', () => {
    form.notch_50hz = !form.notch_50hz
    touched.notch_50hz = true
  })
}

/* ------------------------------------------------------------ 快捷指令 */
const page = reactive({ pattern: 'page', duration_ms: 1500, tts: '' })
const PATTERNS = [
  { v: 'page', l: '寻呼' },
  { v: 'alert', l: '告警' },
  { v: 'short', l: '短鸣' },
]
const TTS = ['请按时服药', '请卧床休息', '请注意休息', '护士马上到']
const policies = Object.entries(NET_POLICY)

const flags = computed(() => snap.value?.vitals?.ecg_flags ?? 0)
const dacOn = computed(() => (flags.value & 0x08) !== 0)
const policy = computed(() => shadow.value?.reported?.net_policy ?? 'auto')
const offline = computed(() => snap.value?.online === false)
const recent = computed(() => (state.cmds[props.deviceId] ?? []).slice(0, 4))
const syncIcon = { synced: 'shield-check', pending: 'refresh', offline: 'cloud-off' }

function setTts(t) {
  page.tts = page.tts === t ? '' : t
}

const sendBeep = () =>
  gate('远程寻呼为远程控制操作，需要医护口令解锁', () =>
    ctl.run('beep', { pattern: page.pattern, duration_ms: page.duration_ms, ...(page.tts.trim() ? { tts: page.tts.trim() } : {}) }, '蜂鸣寻呼'),
  )
const mute = () => gate('远程静音为远程控制操作，需要医护口令解锁', () => ctl.run('mute', { duration_s: 60 }, '远程静音'))
const dac = () => gate('切换 DAC 自测为远程控制操作，需要医护口令解锁', () => ctl.run('set_dac', { enabled: !dacOn.value }, dacOn.value ? '切回实采' : 'DAC 自测'))
const setPolicy = (k) => gate('切换双网策略为远程控制操作，需要医护口令解锁', () => ctl.run('set_net', { policy: k }, `切换策略「${NET_POLICY[k]?.label ?? k}」`))
</script>

<template>
  <div class="ctab" :class="{ locked: !canManage }">
    <!-- 设备权限状态 -->
    <div class="lock" :class="{ authed: canManage }">
      <Icon :name="canManage ? 'shield-check' : 'eye'" :size="18" />
      <template v-if="canManage">
        <span>当前设备权限：<b>{{ roleMeta.label }}</b>（可直接操控）</span>
      </template>
      <template v-else>
        <span class="grow">只读查看权限（viewer）· 无法修改配置或下发指令</span>
      </template>
    </div>

    <div v-if="offline" class="notice"><Icon name="cloud-off" :size="16" /> 设备离线：指令将进入队列，待设备重连后下发</div>

    <!-- 配置影子同步状态 -->
    <div v-if="shadow" class="sync" :class="shadow.sync_state">
      <Icon :name="syncIcon[shadow.sync_state] ?? 'info'" :size="20" :class="{ spin: shadow.sync_state === 'pending' }" />
      <div class="grow">
        <b>{{ SYNC_LABEL[shadow.sync_state] ?? shadow.sync_state }}</b>
        <div class="sync-sub tnum">
          期望 <b>v{{ shadow.desired?.cfg_ver ?? '--' }}</b>
          <Icon name="chevron-right" :size="13" />
          设备上报 <b>v{{ shadow.reported?.cfg_ver ?? '--' }}</b>
        </div>
      </div>
      <span class="tag" :class="`tag--${SYNC_TONE[shadow.sync_state] ?? 'muted'}`">{{ pendingKeys.length ? `${pendingKeys.length} 项待同步` : '已落盘一致' }}</span>
    </div>
    <div v-else class="sync"><span class="m-dim">配置影子加载中…</span></div>

    <!-- 报警与滤波配置 -->
    <section class="m-card sec">
      <h4 class="m-h4">报警与滤波配置<span class="sub">心率单位 bpm</span></h4>

      <div class="stps">
        <div class="stp" :class="{ ch: isCh('thr_low') }">
          <span class="lbl">心率下限</span>
          <div class="ctl">
            <button type="button" aria-label="心率下限减 5" @click="nudge('thr_low', -STEP)">−</button>
            <b class="tnum">{{ form.thr_low ?? '--' }}</b>
            <button type="button" aria-label="心率下限加 5" @click="nudge('thr_low', STEP)">＋</button>
          </div>
          <span class="sub">低于触发心动过缓</span>
        </div>
        <div class="stp" :class="{ ch: isCh('thr_high') }">
          <span class="lbl">心率上限</span>
          <div class="ctl">
            <button type="button" aria-label="心率上限减 5" @click="nudge('thr_high', -STEP)">−</button>
            <b class="tnum">{{ form.thr_high ?? '--' }}</b>
            <button type="button" aria-label="心率上限加 5" @click="nudge('thr_high', STEP)">＋</button>
          </div>
          <span class="sub">超过触发心动过速</span>
        </div>
      </div>
      <p v-if="validation.thr" class="m-err"><Icon name="alert" :size="14" /> {{ validation.thr }}</p>

      <button type="button" class="rowbtn" role="switch" :aria-checked="!!form.notch_50hz" :aria-label="'50 Hz 陷波'" @click="toggleNotch">
        <Icon name="zap" :size="19" />
        <span class="rb-txt"><b>50 Hz 陷波</b><small>IIR 数字陷波器，抑制工频干扰</small></span>
        <i class="bigswitch" :class="{ on: !!form.notch_50hz }" aria-hidden="true" />
      </button>

      <div class="acts">
        <button v-if="cfgChanged" type="button" class="m-big ghost half" @click="ctl.reset()">放弃修改</button>
        <button type="button" class="m-big primary" :class="{ half: cfgChanged }" :disabled="!cfgChanged || invalid || !!busy" @click="ctl.submit()">
          <Icon v-if="busy === 'config'" name="refresh" :size="18" class="spin" />
          <Icon v-else name="zap" :size="18" />
          {{ cfgChanged ? `下发 ${changed.length} 项修改` : '与期望配置一致' }}
        </button>
      </div>
      <p class="m-dim">提示：修改的是期望配置（desired），设备回执并写入 24C02 后状态变为「已落盘同步」。</p>
    </section>

    <!-- 远程寻呼 -->
    <section class="m-card sec">
      <h4 class="m-h4">远程蜂鸣寻呼<span class="sub">CMD beep</span></h4>
      <div class="segm" role="group" aria-label="蜂鸣模式">
        <button v-for="p in PATTERNS" :key="p.v" type="button" :class="{ 'is-on': page.pattern === p.v }" @click="gate('请先解锁医护口令', () => (page.pattern = p.v))">
          {{ p.l }}
        </button>
        <select v-model.number="page.duration_ms" class="input dur" aria-label="蜂鸣时长">
          <option :value="600">0.6 s</option>
          <option :value="1000">1 s</option>
          <option :value="1500">1.5 s</option>
          <option :value="3000">3 s</option>
        </select>
      </div>
      <div class="tts">
        <span class="lbl">语音播报（可选）</span>
        <div class="chips">
          <button v-for="t in TTS" :key="t" type="button" class="tchip" :class="{ 'is-on': page.tts === t }" @click="gate('请先解锁医护口令', () => setTts(t))">{{ t }}</button>
        </div>
        <input v-model="page.tts" class="input" type="text" maxlength="24" placeholder="或自定义播报内容（≤24 字）" />
      </div>
      <button type="button" class="m-big primary" :disabled="!!busy" @click="sendBeep">
        <Icon name="bell" :size="19" />
        发出寻呼
      </button>
    </section>

    <!-- 一键指令 -->
    <section class="m-card sec">
      <h4 class="m-h4">一键指令<span class="sub">设备回执 CMD_ACK</span></h4>
      <button type="button" class="m-big" :disabled="!!busy" @click="mute">
        <Icon name="bell-off" :size="19" />
        远程静音 60 s
      </button>
      <button type="button" class="m-big" :class="{ on: dacOn }" :disabled="!!busy" @click="dac">
        <Icon name="chip" :size="19" />
        {{ dacOn ? '切回真实采集' : '切换 DAC 自测波形' }}
      </button>
    </section>

    <!-- 双网策略 -->
    <section class="m-card sec">
      <h4 class="m-h4">双网链路策略<span class="sub">当前链路 {{ snap?.link?.net === '4g' ? '4G' : 'WiFi' }}</span></h4>
      <div class="pols" role="group" aria-label="双网策略">
        <button
          v-for="[k, p] in policies"
          :key="k"
          type="button"
          class="pol"
          :class="{ 'is-on': policy === k }"
          :aria-pressed="policy === k"
          :disabled="!!busy"
          @click="setPolicy(k)"
        >
          <i class="rd" />
          <span class="grow"><b>{{ p.label }}</b><small>{{ p.hint }}</small></span>
          <Icon v-if="policy === k" name="check" :size="18" class="ok" />
        </button>
      </div>
    </section>

    <!-- 最近指令回执 -->
    <section class="m-card sec">
      <h4 class="m-h4">最近指令回执<span class="sub">WS cmd_update 实时推送</span></h4>
      <div v-if="!recent.length" class="m-dim none">暂无指令 · 下发后此处实时显示 RTT 与执行结果</div>
      <div v-for="m in recent" :key="m.cmd_id" class="cmd-row" :class="m.status">
        <span class="c-time tnum">{{ fmtClock(m.acked_at_ms ?? m.sent_at_ms) }}</span>
        <span class="c-op mono">#{{ m.cmd_id }} {{ m.op }}</span>
        <span class="c-msg ellipsis" :title="m.message">{{ m.message || m.status }}</span>
        <span v-if="m.rtt_ms != null" class="c-rtt tnum">{{ m.rtt_ms }} ms</span>
        <span class="tag" :class="m.status === 'acked' ? 'tag--good' : m.status === 'sent' || m.status === 'queued' ? 'tag--warn' : 'tag--high'">{{ m.status }}</span>
      </div>
    </section>

    <p class="foot m-dim">
      {{ canManage ? '当前账号具备管理权限，可直接修改阈值与下发远程指令。' : '当前账号为只读查看权限，仅可查看设备配置影子与指令记录。' }}
    </p>
  </div>
</template>

<style scoped>
.ctab {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px 16px;
}

/* 未解锁：配置区降低不透明度（仍可点击 → 弹出口令框） */
.ctab.locked .sec {
  opacity: 0.78;
}

.lock {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 56px;
  padding: 6px 12px;
  border-radius: var(--r-md);
  font-size: 13.5px;
  color: var(--amber);
  background: var(--amber-a08);
  border: 1px solid var(--amber-a30);
}

.lock.authed {
  color: var(--ecg);
  background: var(--ecg-a08);
  border-color: var(--ecg-a28);
}

.lock b {
  font-weight: 700;
}

/* 说明文字可换行、按钮不压缩，保证窄屏下不横向溢出 */
.lock > .grow {
  min-width: 0;
  line-height: 1.35;
}

.unlock {
  width: auto;
  flex: 0 0 auto;
  min-height: 44px;
  padding: 0 14px;
  color: #fff;
  background: var(--amber);
}

.ctab .input {
  height: 44px;
}

.txtbtn {
  height: 44px;
  padding: 0 10px;
  font-size: 14px;
  font-weight: 600;
  color: inherit;
}

.notice {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--r-md);
  font-size: 13px;
  color: var(--amber);
  background: var(--amber-a08);
  border: 1px solid var(--amber-a30);
}

.sync {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--r-md);
  background: var(--bg-1);
  border: 1px solid var(--line-1);
  min-height: 60px;
}

.sync.synced > :first-child {
  color: var(--ecg);
}

.sync.pending > :first-child {
  color: var(--amber);
}

.sync.offline > :first-child {
  color: var(--ink-3);
}

.sync b {
  font-size: 14px;
  font-weight: 700;
}

.sync-sub {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12.5px;
  color: var(--ink-3);
  margin-top: 2px;
}

.sync-sub b {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-1);
}

.sec {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* ---- 步进器 ---- */
.stps {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.stp {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 8px 6px 10px;
  border-radius: var(--r-md);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  transition:
    border-color 0.2s var(--ease),
    background-color 0.2s var(--ease);
}

.stp.ch {
  border-color: var(--blue-a18);
  background: var(--blue-a10);
}

.lbl {
  font-size: 12.5px;
  color: var(--ink-3);
}

.ctl {
  display: flex;
  align-items: center;
  gap: 4px;
}

.ctl button {
  width: 48px;
  height: 48px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line-2);
  background: var(--bg-1);
  color: var(--ink-1);
  font-size: 24px;
  font-weight: 500;
  line-height: 1;
  display: grid;
  place-items: center;
  transition:
    background-color 0.12s var(--ease),
    border-color 0.12s var(--ease);
}

.ctl button:active {
  background: var(--blue-a18);
  border-color: var(--blue);
}

.ctl b {
  min-width: 3ch;
  text-align: center;
  font-size: 32px;
  font-weight: 700;
  color: var(--ink-1);
  letter-spacing: -0.01em;
}

.stp.ch .ctl b {
  color: #cfe4ff;
}

.stp .sub {
  font-size: 11.5px;
  color: var(--ink-4);
}

/* ---- 开关行 ---- */
.rowbtn {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-height: 60px;
  padding: 6px 12px 6px 10px;
  border-radius: var(--r-md);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  color: var(--blue);
  text-align: left;
}

.rb-txt {
  flex: 1 1 auto;
  min-width: 0;
}

.rb-txt b {
  display: block;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink-1);
}

.rb-txt small {
  font-size: 12px;
  color: var(--ink-3);
}

.bigswitch {
  position: relative;
  flex: 0 0 auto;
  width: 52px;
  height: 30px;
  border-radius: 15px;
  background: var(--bg-4);
  border: 1px solid var(--line-2);
  transition:
    background-color 0.18s var(--ease),
    border-color 0.18s var(--ease);
}

.bigswitch::after {
  content: '';
  position: absolute;
  top: 3px;
  left: 3px;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--ink-2);
  transition:
    transform 0.18s var(--ease),
    background-color 0.18s var(--ease);
}

.bigswitch.on {
  background: var(--ecg-a28);
  border-color: var(--ecg);
}

.bigswitch.on::after {
  transform: translateX(22px);
  background: var(--ecg);
}

/* ---- 操作 ---- */
.acts {
  display: flex;
  gap: 8px;
}

.acts .m-big {
  flex: 1 1 auto;
}

.acts .m-big.half {
  flex: 0 0 auto;
  width: auto;
  padding: 0 16px;
}

/* ---- 寻呼 ---- */
.segm {
  display: flex;
  gap: 8px;
}

.segm > button {
  flex: 1 1 0;
  height: 48px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line-2);
  background: var(--bg-2);
  color: var(--ink-2);
  font-size: 15px;
  font-weight: 600;
  transition:
    background-color 0.15s var(--ease),
    color 0.15s var(--ease),
    border-color 0.15s var(--ease);
}

.segm > button.is-on {
  color: var(--ink-1);
  background: var(--blue-a18);
  border-color: var(--blue);
}

.dur {
  flex: 0 0 auto;
  width: 92px;
  height: 48px;
  padding: 0 28px 0 10px;
  font-size: 15px;
  background-position: right 9px center;
}

.tts {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.tchip {
  height: 44px;
  padding: 0 14px;
  border-radius: 22px;
  border: 1px solid var(--line-2);
  background: var(--bg-2);
  color: var(--ink-2);
  font-size: 14px;
  font-weight: 500;
}

.tchip.is-on {
  color: #d6e9ff;
  background: var(--blue-a18);
  border-color: var(--blue);
}

.tts .input {
  width: 100%;
}

.m-big.on {
  color: var(--cyan);
  border-color: var(--cyan-a32);
  background: var(--cyan-a10);
}

/* ---- 双网策略 ---- */
.pols {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pol {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 60px;
  padding: 8px 12px;
  border-radius: var(--r-md);
  border: 1px solid var(--line-2);
  background: var(--bg-2);
  color: var(--ink-2);
  text-align: left;
}

.pol b {
  display: block;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink-1);
}

.pol small {
  font-size: 12px;
  color: var(--ink-3);
}

.rd {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: 2px solid var(--line-3);
  flex: 0 0 auto;
}

.pol.is-on {
  border-color: var(--ecg-a28);
  background: var(--ecg-a08);
}

.pol.is-on .rd {
  border-color: var(--ecg);
  background: radial-gradient(circle, var(--ecg) 0 5px, transparent 6px);
}

.pol.is-on b {
  color: var(--ecg);
}

.ok {
  color: var(--ecg);
}

/* ---- 指令回执 ---- */
.cmd-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  font-size: 13px;
  border-top: 1px solid var(--line-1);
}

.cmd-row:first-of-type {
  border-top: 0;
}

.c-time {
  color: var(--ink-3);
  font-size: 12.5px;
}

.c-op {
  color: var(--ink-1);
  white-space: nowrap;
  font-size: 12.5px;
}

.c-msg {
  color: var(--ink-2);
  min-width: 0;
  flex: 1 1 auto;
}

.c-rtt {
  color: var(--ink-2);
  font-size: 12.5px;
  white-space: nowrap;
  flex: 0 0 auto;
}

.none {
  padding: 8px 0;
}

.foot {
  text-align: center;
  padding: 0 12px;
}
</style>
