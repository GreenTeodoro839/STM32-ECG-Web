<script setup>
/* 顶栏（v2 精简版）
   左：当前上下文 —— 单床页面显示床位切换 + 「设备控制」入口；其它页面显示页面标题
   右：链路状态（一行，详情放悬停提示）· 报警声音 · 账号菜单 · 时钟
   其余低频功能（扫码、演示开关、演练控制台、修改密码…）全部收进账号菜单 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import Icon from '../ui/Icon.vue'
import SignalBars from '../ui/SignalBars.vue'
import { useCurrentDevice } from '../../composables/useCurrentDevice'
import { state } from '../../stores/registry'
import { streamState } from '../../stores/streams'
import { auth, displayName } from '../../api/auth'
import { roleInfo, roleOf } from '../../core/rbac'
import { setSoundEnabled, snoozeLeft, sound } from '../../stores/alarm'
import { openAddDevice, openChangePassword, openDrawer, ui } from '../../stores/ui'
import { logoutSession, switchMode } from '../../stores/boot'
import { csqBars, fmtClock, fmtNum, rssiBars } from '../../core/format'

const route = useRoute()
const { id, snap, goto } = useCurrentDevice()

const hasDevices = computed(() => state.order.length > 0)
/** 单床上下文页面：顶栏显示床位切换与链路状态 */
const deviceScoped = computed(() => route.name === 'monitor' || route.name === 'history')
const online = computed(() => !!snap.value && snap.value.online !== false)
const ws = computed(() => (id.value ? streamState[id.value] ?? 'idle' : 'idle'))
const wsBad = computed(() => ['connecting', 'closed', 'unknown', 'forbidden'].includes(ws.value))
const wsText = computed(() => ({ unknown: '未知设备', forbidden: '无权限' })[ws.value] ?? '重连中')
const demo = computed(() => state.mode === 'demo')
const snoozed = computed(() => sound.enabled && snoozeLeft() > 0)

/* 链路：一行摘要，完整指标放进 title */
const link = computed(() => snap.value?.link ?? null)
const net = computed(() => link.value?.net ?? 'wifi')
const bars = computed(() => (net.value === 'wifi' ? rssiBars(link.value?.wifi_rssi) : csqBars(link.value?.csq)))
const linkTip = computed(() => {
  const l = link.value
  if (!l) return ''
  const sig = net.value === 'wifi' ? `${l.wifi_rssi ?? '--'} dBm` : `CSQ ${l.csq ?? '--'}`
  return `${net.value === 'wifi' ? 'WiFi' : '4G'} ${sig} · 延迟 ${l.delay_ms ?? '--'} ms · 丢帧 ${fmtNum(l.loss_pct, 1)}% · 累计切换 ${l.switch_count ?? 0} 次`
})
/* SDRAM 补传：只在补传进行中出现 */
const sync = computed(() => {
  const p = id.value ? state.backfill[id.value] : null
  if (p?.syncing) return Math.round(p.sync_pct ?? 0)
  const pend = snap.value?.sdram?.pending_blocks ?? 0
  return pend > 0 ? Math.round(snap.value?.sdram?.sync_pct ?? 0) : null
})

const userName = computed(() => displayName())
const initial = computed(() => (userName.value || '?').trim().slice(0, 1).toUpperCase())
const devRole = computed(() => (id.value && snap.value ? roleInfo(roleOf(id.value)) : null))
const menuOpen = ref(false)
const menuRef = ref(null)

function onDocClick(e) {
  if (menuOpen.value && menuRef.value && !menuRef.value.contains(e.target)) menuOpen.value = false
}
onMounted(() => document.addEventListener('pointerdown', onDocClick))
onBeforeUnmount(() => document.removeEventListener('pointerdown', onDocClick))

function pick(fn) {
  menuOpen.value = false
  fn()
}
const doLogout = () => logoutSession({ reason: demo.value ? '' : '已退出账号登录', redirect: true })
</script>

<template>
  <header class="topbar">
    <!-- 左：上下文 -->
    <template v-if="deviceScoped && hasDevices">
      <label class="bed" :title="online ? '设备在线' : '设备离线'">
        <i class="dot" :class="online ? 'dot--good' : ''" />
        <select class="bed-select" :value="id" aria-label="切换床位" @change="goto($event.target.value)">
          <option v-for="d in state.order" :key="d" :value="d">{{ state.devices[d]?.bed_name || d }}</option>
          <option v-if="id && !state.order.includes(id)" :value="id">{{ id }}（未知床位）</option>
        </select>
        <Icon name="chevron-down" :size="14" class="bed-caret" />
      </label>
      <span v-if="!online" class="state off">离线</span>
      <button v-if="route.name === 'monitor'" type="button" class="btn btn--sm btn--ghost ctl-btn" @click="openDrawer('quick')">
        <Icon name="sliders" :size="14" />
        设备控制
      </button>
    </template>
    <h1 v-else class="page-title">{{ route.meta?.title }}</h1>

    <span class="grow" />

    <!-- 右：状态 -->
    <div class="status">
      <span v-if="state.backend === 'down'" class="state warn" title="监护后端 /api 不可达，正在重试">
        <Icon name="cloud-off" :size="14" />后端离线
      </span>
      <template v-else-if="deviceScoped && hasDevices && snap">
        <span v-if="wsBad" class="state warn"><i class="dot dot--warn blink" />{{ wsText }}</span>
        <span v-if="sync != null" class="state cyan tnum" title="断网期间缓存在设备 SDRAM 的数据正在补传">
          <Icon name="chip" :size="14" />补传 {{ sync }}%
        </span>
        <span v-if="online" class="link tnum" :title="linkTip">
          <Icon :name="net === 'wifi' ? 'wifi' : 'signal'" :size="15" />
          {{ net === 'wifi' ? 'WiFi' : '4G' }}
          <SignalBars :bars="bars" :height="11" />
          <span class="muted">{{ link?.delay_ms ?? '--' }} ms</span>
        </span>
      </template>
      <button v-if="demo" type="button" class="demo-pill" title="当前为演示数据 · 点击打开演练控制台" @click="ui.demo = true">
        演示
      </button>
    </div>

    <button
      type="button"
      class="icon-btn"
      :class="{ muted: !sound.enabled }"
      :title="sound.enabled ? (snoozed ? `报警声音暂停中（${snoozeLeft()} s）` : '报警声音：开 · 点击关闭') : '报警声音：关 · 点击开启'"
      :aria-pressed="sound.enabled"
      aria-label="报警声音开关"
      @click="setSoundEnabled(!sound.enabled)"
    >
      <Icon :name="sound.enabled && !snoozed ? 'volume' : 'volume-off'" :size="18" />
    </button>

    <div ref="menuRef" class="acct">
      <button type="button" class="acct-btn" :aria-expanded="menuOpen" aria-haspopup="menu" @click="menuOpen = !menuOpen">
        <span class="avatar">{{ initial }}</span>
        <span class="acct-name">{{ userName }}</span>
        <Icon name="chevron-down" :size="13" class="muted" />
      </button>

      <div v-if="menuOpen" class="menu" role="menu">
        <div class="acct-hd">
          <b>{{ userName }}</b>
          <span>@{{ auth.user?.username ?? 'guest' }}<template v-if="devRole"> · {{ devRole.label }}</template></span>
        </div>
        <button type="button" class="menu-item" role="menuitem" @click="pick(openAddDevice)">
          <Icon name="plus" :size="15" />添加 / 绑定设备
        </button>
        <button v-if="hasDevices" type="button" class="menu-item" role="menuitem" @click="pick(() => (ui.qr = true))">
          <Icon name="qr" :size="15" />在手机上查看
        </button>
        <button type="button" class="menu-item" role="menuitem" @click="pick(openChangePassword)">
          <Icon name="key" :size="15" />修改密码
        </button>
        <div class="menu-sep" />
        <template v-if="demo">
          <button type="button" class="menu-item" role="menuitem" @click="pick(() => (ui.demo = true))">
            <Icon name="flask" :size="15" />演练控制台
          </button>
          <button type="button" class="menu-item" role="menuitem" @click="pick(() => switchMode('live'))">
            <Icon name="swap" :size="15" />切换到真实后端
          </button>
        </template>
        <button v-else type="button" class="menu-item" role="menuitem" @click="pick(() => switchMode('demo'))">
          <Icon name="flask" :size="15" />进入演示模式
        </button>
        <div class="menu-sep" />
        <button type="button" class="menu-item danger" role="menuitem" @click="pick(doLogout)">
          <Icon name="logout" :size="15" />{{ demo ? '退出演示' : '退出登录' }}
        </button>
      </div>
    </div>

    <span class="clock tnum" aria-label="当前时间">{{ fmtClock(state.now) }}</span>
  </header>
</template>

<style scoped>
.topbar {
  height: var(--topbar-h);
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 16px 0 18px;
  border-bottom: 1px solid var(--line-1);
  min-width: 0;
  position: relative;
  z-index: 20;
}

.page-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--ink-1);
  white-space: nowrap;
}

/* 床位切换：看起来像标题，点开是原生下拉 */
.bed {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 8px 0 10px;
  margin-left: -10px;
  border-radius: var(--r-sm);
  cursor: pointer;
  min-width: 0;
  transition: background-color 0.15s var(--ease);
}

.bed:hover {
  background: var(--bg-2);
}

.bed-select {
  appearance: none;
  background: transparent;
  border: 0;
  outline: none;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink-1);
  padding-right: 18px;
  margin-right: -18px;
  cursor: pointer;
  max-width: 260px;
  text-overflow: ellipsis;
}

.bed-select option {
  background: var(--bg-2);
  color: var(--ink-1);
  font-size: 13px;
}

.bed-caret {
  color: var(--ink-3);
  pointer-events: none;
}

.ctl-btn {
  color: var(--ink-2);
}

.status {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
  margin-right: 4px;
}

.state,
.link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  white-space: nowrap;
  color: var(--ink-2);
}

.state.warn {
  color: var(--amber);
}

.state.cyan {
  color: var(--cyan);
}

.state.off {
  color: var(--ink-3);
  font-size: 12.5px;
}

.link {
  cursor: default;
}

.muted {
  color: var(--ink-3);
}

.blink {
  animation: blink 1s steps(1) infinite;
}

.demo-pill {
  height: 22px;
  padding: 0 9px;
  border-radius: 11px;
  font-size: 12px;
  font-weight: 600;
  color: var(--cyan);
  background: var(--cyan-a10);
  white-space: nowrap;
  transition: background-color 0.15s var(--ease);
}

.demo-pill:hover {
  background: var(--cyan-a18);
}

.icon-btn.muted {
  color: var(--ink-4);
}

/* 账号 */
.acct {
  position: relative;
}

.acct-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 8px 0 4px;
  border-radius: 17px;
  color: var(--ink-1);
  font-size: 13px;
  transition: background-color 0.15s var(--ease);
}

.acct-btn:hover {
  background: var(--bg-2);
}

.avatar {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: var(--bg-4);
  color: var(--ink-1);
  font-size: 12px;
  font-weight: 700;
  flex: 0 0 auto;
}

.acct-name {
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acct-hd {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px 10px;
}

.acct-hd b {
  font-size: 13.5px;
  color: var(--ink-1);
}

.acct-hd span {
  font-size: 12px;
  color: var(--ink-3);
}

.clock {
  font-size: 15px;
  font-weight: 600;
  color: var(--ink-1);
  min-width: 70px;
  text-align: right;
}

@media (max-width: 1280px) {
  .acct-name,
  .link .muted {
    display: none;
  }
}

@media (max-width: 767px) {
  .topbar {
    padding: 0 10px;
    gap: 6px;
  }

  .ctl-btn,
  .clock,
  .link {
    display: none;
  }
}
</style>
