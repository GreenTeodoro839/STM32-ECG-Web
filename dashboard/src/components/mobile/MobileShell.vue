<script setup>
/* 手机端值班视图外壳：顶栏 + 床位切换条 + 三个 Tab（监护 / 事件 / 控制）+ 底部 Tab 栏
   · 真机占满整个视口并适配安全区；桌面宽度下由 MobileView 嵌入 390×844 手机框预览
   · 监护页常驻（心电画布与渲染器不重建，被覆盖时暂停绘制）；事件 / 控制页为覆盖层
   · 单床实时流在此建立（顶栏状态、报警声域、各页数据共用），切床或离开时释放 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import Icon from '../ui/Icon.vue'
import MonitorTab from './MonitorTab.vue'
import EventsTab from './EventsTab.vue'
import ControlTab from './ControlTab.vue'
import { activeOf, getLive, state, topSeverityOf } from '../../stores/registry'
import { acquireDevice } from '../../stores/streams'
import { setScope, setSoundEnabled, snoozeAudio, snoozeLeft, sound } from '../../stores/alarm'
import { canManage } from '../../core/rbac'
import { setHomePref } from '../../router'
import { logoutSession, switchMode } from '../../stores/boot'
import { fmtClock, sevRank } from '../../core/format'
import '../../styles/mobile.css'

const props = defineProps({
  deviceId: { type: String, required: true },
  framed: { type: Boolean, default: false },
})

const router = useRouter()
const tab = ref('monitor')
const menu = ref(false)

const TABS = [
  { k: 'monitor', label: '监护', icon: 'activity' },
  { k: 'events', label: '事件', icon: 'list' },
  { k: 'control', label: '控制', icon: 'sliders' },
]

/* ------------------------------------------------------------ 实时流 */
let release = null
function attach(v) {
  release?.()
  release = null
  if (state.order.includes(v)) release = acquireDevice(v)
  setScope([v])
}
onMounted(() => attach(props.deviceId))
watch(() => props.deviceId, (v, old) => v !== old && attach(v))
onBeforeUnmount(() => {
  release?.()
  release = null
  setScope([])
})

/* ------------------------------------------------------------ 顶栏 / 床位条 */
const demo = computed(() => state.mode === 'demo')
const snoozed = computed(() => sound.enabled && snoozeLeft() > 0)

function toggleSound() {
  setSoundEnabled(!sound.enabled)
}

/** 床位切换条：每床一个触控胶囊，带报警状态点与实时心率 */
const beds = computed(() =>
  state.order.map((d) => {
    const s = state.devices[d]
    const off = !s || s.online === false
    const rank = off ? 0 : sevRank(topSeverityOf([d]))
    const hr = getLive(d)?.hr
    return {
      id: d,
      name: s?.bed_name ?? d,
      off,
      hr: Number.isFinite(hr) && hr > 0 ? Math.round(hr) : null,
      cls: off ? 'off' : rank >= 4 ? 'crit' : rank >= 3 ? 'high' : rank >= 2 ? 'warn' : '',
    }
  }),
)

function go(d) {
  if (d === props.deviceId) return
  router.replace({ name: 'mobile', params: { id: d } })
}

/* ------------------------------------------------------------ Tab 角标 */
const active = computed(() => activeOf(props.deviceId))
const unacked = computed(() => active.value.filter((e) => !e.ack_by && e.severity !== 'info').length)
const crit = computed(() => active.value.some((e) => e.severity === 'critical'))
const canCtrl = computed(() => !!props.deviceId && canManage(props.deviceId))

/* ------------------------------------------------------------ 更多菜单 */
function toDesktop() {
  menu.value = false
  setHomePref('desktop')
  router.push(`/monitor/${props.deviceId}`)
}

function toggleMode() {
  menu.value = false
  switchMode(demo.value ? 'live' : 'demo')
}

function doLogout() {
  menu.value = false
  logoutSession({ reason: demo.value ? '' : '已退出登录', redirect: true })
}
</script>

<template>
  <div class="m" :class="{ framed }">
    <!-- 顶栏 -->
    <header class="m-hd" :class="{ crit }">
      <div class="brand">
        <svg viewBox="0 0 32 32" width="24" height="24" aria-hidden="true">
          <path d="M3 17h6l2.5-7 4.5 13 3-9 1.5 3H29" fill="none" stroke="#2ee66b" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <b>值班监护</b>
      </div>
      <span v-if="demo" class="tag tag--cyan">演示</span>
      <span class="grow" />
      <span v-if="snoozed" class="snooze tnum" @click="snoozeAudio(0)">静音 {{ snoozeLeft() }}s</span>
      <span class="clock tnum">{{ fmtClock(state.now) }}</span>
      <button
        type="button"
        class="m-iconbtn"
        :class="{ on: sound.enabled }"
        role="switch"
        :aria-checked="sound.enabled"
        aria-label="报警声音开关"
        @click="toggleSound"
      >
        <Icon :name="sound.enabled ? 'volume' : 'volume-off'" :size="21" />
      </button>
      <button type="button" class="m-iconbtn" aria-label="更多选项" aria-haspopup="menu" :aria-expanded="menu" @click="menu = !menu">
        <Icon name="menu" :size="21" />
      </button>
    </header>

    <!-- 床位切换条 -->
    <div class="beds" role="group" aria-label="切换床位">
      <button
        v-for="b in beds"
        :key="b.id"
        type="button"
        class="bed"
        :class="[b.cls, { 'is-on': b.id === deviceId }]"
        :aria-pressed="b.id === deviceId"
        @click="go(b.id)"
      >
        <i class="dot" aria-hidden="true" />
        <span class="bname ellipsis">{{ b.name }}</span>
        <b v-if="b.hr" class="bhr tnum">{{ b.hr }}</b>
        <Icon v-else-if="b.off" name="cloud-off" :size="14" class="boff" />
      </button>
    </div>

    <!-- 页面：监护常驻；事件 / 控制为覆盖层 -->
    <main class="m-body">
      <div class="m-page">
        <MonitorTab :device-id="deviceId" :active="tab === 'monitor'" @go-events="tab = 'events'" />
      </div>
      <EventsTab v-if="tab === 'events'" class="m-page m-over" :device-id="deviceId" />
      <ControlTab v-if="tab === 'control'" class="m-page m-over" :device-id="deviceId" />
    </main>

    <!-- 底部 Tab 栏 -->
    <nav class="m-tabs" role="tablist" aria-label="值班视图页面">
      <button
        v-for="t in TABS"
        :key="t.k"
        type="button"
        role="tab"
        :aria-selected="tab === t.k"
        :class="{ 'is-on': tab === t.k }"
        @click="tab = t.k"
      >
        <span class="tico">
          <Icon :name="t.icon" :size="22" />
          <i v-if="t.k === 'monitor' && crit" class="alarm-dot" aria-hidden="true" />
          <em v-if="t.k === 'events' && unacked" class="badge tnum" aria-label="未确认报警">{{ unacked > 99 ? '99+' : unacked }}</em>
        </span>
        <span class="tlabel">
          {{ t.label }}
          <Icon v-if="t.k === 'control' && !canCtrl" name="lock" :size="12" class="lock" />
        </span>
      </button>
    </nav>

    <!-- 更多菜单（底部动作面板） -->
    <template v-if="menu">
      <div class="sheet-mask" @click="menu = false" />
      <div class="sheet rise-in" role="menu" aria-label="更多选项">
        <div class="sheet-row" role="menuitem" @click="toggleSound">
          <Icon :name="sound.enabled ? 'volume' : 'volume-off'" :size="20" />
          <span class="grow">报警声音</span>
          <button type="button" class="switch" :class="{ 'is-on': sound.enabled }" role="switch" :aria-checked="sound.enabled" tabindex="-1" @click.stop="toggleSound" />
        </div>
        <div v-if="sound.enabled" class="sheet-row" role="menuitem" @click="snoozed ? snoozeAudio(0) : snoozeAudio(120)">
          <Icon name="bell-off" :size="20" />
          <span class="grow">{{ snoozed ? `取消静音暂停（剩余 ${snoozeLeft()} s）` : '报警声暂停 2 分钟' }}</span>
        </div>
        <div class="sheet-row" role="menuitem" @click="toDesktop">
          <Icon name="activity" :size="20" />
          <span class="grow">切换到电脑版视图<small>首页将默认进入桌面监护主屏</small></span>
          <Icon name="chevron-right" :size="16" />
        </div>
        <div class="sheet-row" role="menuitem" @click="toggleMode">
          <Icon :name="demo ? 'shield-check' : 'flask'" :size="20" />
          <span class="grow">{{ demo ? '切换到真实后端' : '进入内置演示模式' }}<small>{{ demo ? '连接 /api 与 /ws 实时数据' : '本地 4 床位仿真，不连接后端' }}</small></span>
        </div>
        <div class="sheet-row" role="menuitem" @click="doLogout">
          <Icon name="logout" :size="20" />
          <span class="grow">{{ demo ? '退出演示并登录' : '退出登录' }}</span>
        </div>
        <button type="button" class="m-big ghost" role="menuitem" @click="menu = false">取消</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
/* 安全区：真机取系统刘海 / 底部手势条 inset；桌面手机框预览时模拟刘海屏与 Home 指示条 */
.m {
  --safe-top: env(safe-area-inset-top, 0px);
  --safe-bot: env(safe-area-inset-bottom, 0px);
}

.m.framed {
  --safe-top: 30px;
  --safe-bot: 20px;
}

/* ---- 顶栏 ---- */
.m-hd {
  flex: 0 0 auto;
  height: calc(52px + var(--safe-top));
  padding: var(--safe-top) 4px 0 12px;
  display: flex;
  align-items: center;
  gap: 4px;
  background: var(--bg-1);
  border-bottom: 1px solid var(--line-1);
  position: relative;
}

/* 危急报警：顶栏底部出现红色脉冲条（不改变任何布局） */
.m-hd.crit::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 3px;
  background: var(--red);
  box-shadow: 0 0 12px var(--red);
  animation: blink 0.8s steps(1) infinite;
}

.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  white-space: nowrap;
}

.brand b {
  font-size: 15.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.clock {
  font-size: 17px;
  font-weight: 600;
  color: var(--ink-1);
  margin: 0 2px;
}

.m-iconbtn.on {
  color: var(--ecg);
  background: var(--ecg-a08);
}

.snooze {
  font-size: 12px;
  font-weight: 600;
  color: var(--amber);
  padding: 6px 9px;
  border-radius: 12px;
  background: var(--amber-a08);
  cursor: pointer;
}

/* ---- 床位切换条 ---- */
.beds {
  flex: 0 0 auto;
  display: flex;
  gap: 8px;
  padding: 6px 12px;
  background: var(--bg-1);
  border-bottom: 1px solid var(--line-1);
  overflow-x: auto;
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
}

.beds::-webkit-scrollbar {
  display: none;
}

.bed {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 44px;
  padding: 0 13px;
  border-radius: 22px;
  border: 1px solid var(--line-2);
  background: var(--bg-2);
  color: var(--ink-2);
  font-size: 14px;
  font-weight: 600;
  max-width: 230px;
  transition:
    border-color 0.15s var(--ease),
    background-color 0.15s var(--ease),
    color 0.15s var(--ease);
}

.bed .dot {
  background: var(--ink-4);
}

.bed.warn .dot {
  background: var(--amber);
}

.bed.high .dot {
  background: var(--red);
}

.bed.crit .dot {
  background: var(--red);
  animation: pulse-red 1.1s var(--ease) infinite;
}

.bed.off {
  color: var(--ink-3);
}

.bed.off .dot {
  background: var(--bg-4);
}

.bed.is-on {
  border-color: var(--ecg);
  background: var(--ecg-a08);
  color: var(--ecg);
}

.bname {
  min-width: 0;
}

.bhr {
  font-size: 15px;
  color: var(--ink-1);
  min-width: 2ch;
  text-align: right;
}

.bed.is-on .bhr {
  color: var(--ink-1);
}

.boff {
  color: var(--ink-4);
}

/* 报警状态点：无论是否选中都保持报警色（置底覆盖选中态的绿色） */
.bed.warn .dot {
  background: var(--amber);
}

.bed.high .dot,
.bed.crit .dot {
  background: var(--red);
}

.bed.crit .dot {
  animation: pulse-red 1.1s var(--ease) infinite;
}

.bed.high .bhr,
.bed.crit .bhr {
  color: var(--red);
}

.bed.warn .bhr {
  color: var(--amber);
}

/* ---- 页面区 ---- */
.m-body {
  flex: 1 1 auto;
  min-height: 0;
  position: relative;
}

.m-page {
  position: absolute;
  inset: 0;
  overflow-y: auto;
  overflow-x: hidden;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  scrollbar-width: none; /* 原生 App 观感：隐藏滚动条，内容仍可滚动 */
}

.m-page::-webkit-scrollbar {
  display: none;
}

.m-over {
  z-index: 2;
  background: var(--bg-0);
}

/* ---- 底部 Tab 栏 ---- */
.m-tabs {
  flex: 0 0 auto;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  height: calc(56px + var(--safe-bot));
  padding-bottom: var(--safe-bot);
  background: var(--bg-1);
  border-top: 1px solid var(--line-1);
  z-index: 5;
  position: relative;
}

/* Home 指示条（仅桌面预览的手机框内模拟） */
.m.framed .m-tabs::after {
  content: '';
  position: absolute;
  left: 50%;
  bottom: 7px;
  width: 134px;
  height: 5px;
  margin-left: -67px;
  border-radius: 3px;
  background: var(--ink-2);
  pointer-events: none;
}

.m-tabs > button {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-3);
  transition: color 0.15s var(--ease);
}

.m-tabs > button.is-on {
  color: var(--ecg);
}

.tico {
  position: relative;
  display: inline-flex;
}

.tlabel {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.lock {
  opacity: 0.8;
}

.alarm-dot {
  position: absolute;
  top: -2px;
  right: -6px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--red);
  box-shadow: 0 0 0 2px var(--bg-1);
  animation: blink 0.8s steps(1) infinite;
}

.badge {
  position: absolute;
  top: -6px;
  right: -18px;
  min-width: 19px;
  height: 19px;
  padding: 0 5px;
  border-radius: 10px;
  background: var(--red);
  color: #fff;
  font-size: 11.5px;
  font-style: normal;
  font-weight: 700;
  line-height: 19px;
  text-align: center;
  box-shadow: 0 0 0 2px var(--bg-1);
}

/* ---- 更多菜单 ---- */
.sheet-mask {
  position: absolute;
  inset: 0;
  z-index: 20;
  background: rgba(4, 7, 10, 0.6);
}

.sheet {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 21;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 12px calc(12px + var(--safe-bot));
  background: var(--bg-1);
  border-top: 1px solid var(--line-2);
  border-radius: 16px 16px 0 0;
}

.sheet-row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 52px;
  padding: 0 4px;
  font-size: 15px;
  font-weight: 500;
  color: var(--ink-1);
  border-bottom: 1px solid var(--line-1);
  cursor: pointer;
}

.sheet-row > :first-child {
  color: var(--ink-3);
}

.sheet-row small {
  display: block;
  font-size: 12px;
  font-weight: 400;
  color: var(--ink-3);
}

.sheet-row .switch {
  width: 46px;
  height: 26px;
}

.sheet-row .switch::after {
  width: 20px;
  height: 20px;
}

.sheet-row .switch.is-on::after {
  transform: translateX(20px);
}

.sheet .m-big {
  margin-top: 8px;
}
</style>
