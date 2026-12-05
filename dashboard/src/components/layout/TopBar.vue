<script setup>
/* 顶部状态条：床位切换 / 在线状态 / 双网链路 / SDRAM 补传 / 演示模式 / 报警声 /
   手机扫码 / 控制台 / 账号菜单（角色徽章、修改密码、退出登录）/ 实时时钟 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import Icon from '../ui/Icon.vue'
import LinkCapsule from './LinkCapsule.vue'
import SdramCapsule from './SdramCapsule.vue'
import { useCurrentDevice } from '../../composables/useCurrentDevice'
import { state } from '../../stores/registry'
import { streamState } from '../../stores/streams'
import { auth, displayName } from '../../api/auth'
import { roleInfo, roleOf } from '../../core/rbac'
import { setSoundEnabled, snoozeAudio, snoozeLeft, sound } from '../../stores/alarm'
import { openAddDevice, openChangePassword, openDrawer, ui } from '../../stores/ui'
import { logoutSession, switchMode } from '../../stores/boot'
import { fmtClock } from '../../core/format'

const router = useRouter()
const { id, snap, goto } = useCurrentDevice()

const hasDevices = computed(() => state.order.length > 0)
const online = computed(() => !!snap.value && snap.value.online !== false)
const ws = computed(() => (id.value ? streamState[id.value] ?? 'idle' : 'idle'))
const wsHint = computed(
  () =>
    ({
      connecting: '实时流连接中',
      open: '实时流已连接',
      closed: '实时流已断开，自动重连中',
      unknown: '未知设备（4404）',
      forbidden: '无设备访问权限（4403）',
      idle: '未连接',
    })[ws.value] ?? '',
)
const progress = computed(() => (id.value ? state.backfill[id.value] ?? null : null))
const demo = computed(() => state.mode === 'demo')
const snoozed = computed(() => sound.enabled && snoozeLeft() > 0)

const userName = computed(() => displayName())
const devRole = computed(() => (id.value && snap.value ? roleInfo(roleOf(id.value)) : null))
const userMenuOpen = ref(false)
const menuRef = ref(null)

function toggleSound() {
  setSoundEnabled(!sound.enabled)
}

function onDocClick(e) {
  if (userMenuOpen.value && menuRef.value && !menuRef.value.contains(e.target)) {
    userMenuOpen.value = false
  }
}
onMounted(() => document.addEventListener('pointerdown', onDocClick))
onBeforeUnmount(() => document.removeEventListener('pointerdown', onDocClick))

function doAddDevice() {
  userMenuOpen.value = false
  openAddDevice()
}

function doManageDevices() {
  userMenuOpen.value = false
  router.push('/devices')
}

function doChangePw() {
  userMenuOpen.value = false
  openChangePassword()
}

function doLogout() {
  userMenuOpen.value = false
  logoutSession({ reason: demo.value ? '' : '已退出账号登录', redirect: true })
}
</script>

<template>
  <header class="topbar">
    <div class="grp">
      <template v-if="hasDevices">
        <label class="bed">
          <Icon name="ward" :size="15" class="bed-ico" />
          <select class="select bed-select" :value="id" aria-label="当前床位" @change="goto($event.target.value)">
            <option v-for="d in state.order" :key="d" :value="d">{{ state.devices[d]?.bed_name || d }}</option>
            <option v-if="id && !state.order.includes(id)" :value="id">{{ id }}（未知床位）</option>
          </select>
        </label>
        <span class="online tnum" :class="online ? 'on' : 'off'" :title="online ? '设备在线' : '设备离线'">
          <i class="dot" :class="online ? 'dot--good' : ''" />
          {{ online ? '在线' : '离线' }}
        </span>
      </template>
      <button v-else type="button" class="btn btn--sm btn--ecg" @click="openAddDevice">
        <Icon name="plus" :size="14" />
        添加 / 绑定设备
      </button>

      <span v-if="ws === 'connecting' || ws === 'closed' || ws === 'unknown' || ws === 'forbidden'" class="ws tnum" :title="wsHint">
        <i class="dot dot--warn blink" />
        {{ ws === 'unknown' ? '未知设备' : ws === 'forbidden' ? '无权限' : '重连中' }}
      </span>
      <span v-if="state.backend === 'down'" class="ws tnum" title="监护后端 /api 不可达，正在重试">
        <Icon name="cloud-off" :size="13" />
        后端离线
      </span>
      <span v-if="demo" class="tag tag--cyan demo-tag" title="当前为内置演示引擎驱动的仿真数据">
        <Icon name="flask" :size="12" />
        演示数据
      </span>
    </div>

    <div v-if="hasDevices" class="grp grow center-grp">
      <LinkCapsule :link="snap?.link" :offline="!online" />
      <SdramCapsule :snap="snap" :progress="progress" />
    </div>
    <div v-else class="grow" />

    <div class="grp right">
      <label class="demo-switch" :class="{ on: demo }" title="演示模式：本地运行 4 床位多模态仿真引擎，不连接后端">
        <span class="demo-switch-txt">{{ demo ? '演示模式' : '真实后端' }}</span>
        <button
          type="button"
          class="switch"
          :class="{ 'is-on': demo }"
          role="switch"
          :aria-checked="demo"
          aria-label="演示模式开关"
          @click="switchMode(demo ? 'live' : 'demo')"
        />
      </label>
      <button v-if="demo" type="button" class="btn btn--sm console-btn" @click="ui.demo = true">
        <Icon name="sliders" :size="14" />
        演练控制台
      </button>

      <span class="vsep" />

      <button
        type="button"
        class="icon-btn"
        :class="{ 'is-on': sound.enabled }"
        :title="sound.enabled ? (snoozed ? `报警声音已开启（静音暂停 ${snoozeLeft()} s）` : '报警声音已开启 · 点击关闭') : '报警声音已关闭 · 点击开启'"
        :aria-pressed="sound.enabled"
        aria-label="报警声音开关"
        @click="toggleSound()"
      >
        <Icon :name="sound.enabled ? 'volume' : 'volume-off'" :size="18" />
      </button>
      <button
        v-if="sound.enabled"
        type="button"
        class="snooze tnum"
        :title="snoozed ? '点击取消静音暂停' : '报警声音暂停 2 分钟（出现新的危急报警时自动恢复）'"
        @click="snoozed ? snoozeAudio(0) : snoozeAudio(120)"
      >
        {{ snoozed ? `静音 ${snoozeLeft()}s` : '静音 2 分' }}
      </button>

      <button
        v-if="hasDevices"
        type="button"
        class="icon-btn"
        title="手机扫码：打开当前床位的手机端值班视图"
        aria-label="手机扫码"
        @click="ui.qr = true"
      >
        <Icon name="qr" :size="18" />
      </button>

      <button
        v-if="hasDevices"
        type="button"
        class="icon-btn"
        title="设备配置与远程控制抽屉"
        aria-label="设备控制台"
        @click="openDrawer('config')"
      >
        <Icon name="sliders" :size="18" />
      </button>

      <!-- 账号菜单 -->
      <div ref="menuRef" class="acct-wrap">
        <button type="button" class="acct-btn" :aria-expanded="userMenuOpen" @click="userMenuOpen = !userMenuOpen">
          <span class="avatar"><Icon name="user" :size="14" /></span>
          <span class="acct-name ellipsis">{{ userName }}</span>
          <span v-if="devRole" class="tag role-pill" :class="`tag--${devRole.tone}`">{{ devRole.label }}</span>
          <span v-else-if="auth.user?.is_admin" class="tag role-pill tag--good">管理员</span>
          <Icon name="chevron-down" :size="13" class="caret" />
        </button>

        <div v-if="userMenuOpen" class="acct-menu rise-in" role="menu">
          <div class="acct-hd">
            <b>{{ userName }}</b>
            <span class="mono">@{{ auth.user?.username ?? 'guest' }}</span>
            <div v-if="devRole" class="acct-role">
              当前设备权限：<span class="tag" :class="`tag--${devRole.tone}`">{{ devRole.label }}</span>
            </div>
          </div>
          <button type="button" class="m-item" role="menuitem" @click="doAddDevice">
            <Icon name="plus" :size="15" />添加 / 绑定设备
          </button>
          <button type="button" class="m-item" role="menuitem" @click="doManageDevices">
            <Icon name="users" :size="15" />设备与共享管理
          </button>
          <button type="button" class="m-item" role="menuitem" @click="doChangePw">
            <Icon name="key" :size="15" />修改密码
          </button>
          <div class="m-sep" />
          <button type="button" class="m-item danger" role="menuitem" @click="doLogout">
            <Icon name="logout" :size="15" />{{ demo ? '退出演示并登录' : '退出登录' }}
          </button>
        </div>
      </div>

      <span class="clock tnum" aria-label="实时时钟">{{ fmtClock(state.now) }}</span>
    </div>
  </header>
</template>

<style scoped>
.topbar {
  height: var(--topbar-h);
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 14px 0 12px;
  background: var(--bg-1);
  border-bottom: 1px solid var(--line-1);
  min-width: 0;
  position: relative;
  z-index: 20;
}

.grp {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 0 0 auto;
}

.center-grp {
  flex: 0 1 auto;
  justify-content: center;
}

.right {
  margin-left: auto;
}

.bed {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--ink-3);
}

.bed-select {
  height: 30px;
  font-weight: 600;
  max-width: 210px;
  min-width: 146px;
  background-color: var(--bg-2);
}

.online,
.ws {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 600;
  padding: 0 8px;
  height: 24px;
  border-radius: 12px;
  white-space: nowrap;
}

.online.on {
  color: var(--ecg);
  background: var(--ecg-a08);
}

.online.off {
  color: var(--ink-2);
  background: var(--bg-3);
}

.ws {
  color: var(--amber);
  background: var(--amber-a08);
}

.blink {
  animation: blink 1s steps(1) infinite;
}

.demo-tag {
  letter-spacing: 0.04em;
}

.demo-switch {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
  color: var(--ink-3);
  font-size: 12px;
  white-space: nowrap;
}

.demo-switch.on {
  color: var(--cyan);
}

.demo-switch-txt {
  font-weight: 600;
}

.demo-switch .switch {
  pointer-events: none;
}

.console-btn {
  color: var(--cyan);
  border-color: var(--cyan-a32);
  background: var(--cyan-a10);
}

.vsep {
  width: 1px;
  height: 22px;
  background: var(--line-2);
}

.snooze {
  height: 26px;
  padding: 0 9px;
  border-radius: 13px;
  border: 1px solid var(--line-2);
  background: var(--bg-2);
  color: var(--ink-2);
  font-size: 12px;
  white-space: nowrap;
}

.snooze:hover {
  color: var(--ink-1);
  border-color: var(--line-3);
}

/* 账号菜单 */
.acct-wrap {
  position: relative;
}

.acct-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  max-width: 210px;
  padding: 0 9px 0 6px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line-2);
  background: var(--bg-2);
  color: var(--ink-1);
  font-size: 12.5px;
  font-weight: 600;
  transition:
    border-color 0.15s var(--ease),
    background-color 0.15s var(--ease);
}

.acct-btn:hover {
  border-color: var(--line-3);
  background: var(--bg-3);
}

.avatar {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: var(--blue-a18);
  color: #9cc7ff;
  flex: 0 0 auto;
}

.acct-name {
  max-width: 84px;
}

.role-pill {
  height: 18px;
  padding: 0 6px;
  font-size: 10.5px;
}

.caret {
  color: var(--ink-3);
}

.acct-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  width: 228px;
  background: var(--bg-1);
  border: 1px solid var(--line-2);
  border-radius: var(--r-md);
  box-shadow: var(--shadow-1);
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  z-index: 50;
}

.acct-hd {
  padding: 8px 10px 10px;
  border-bottom: 1px solid var(--line-1);
  margin-bottom: 4px;
}

.acct-hd b {
  display: block;
  font-size: 13.5px;
  color: var(--ink-1);
}

.acct-hd > span {
  font-size: 11.5px;
  color: var(--ink-3);
}

.acct-role {
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--ink-3);
  display: flex;
  align-items: center;
  gap: 6px;
}

.m-item {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 10px;
  border-radius: var(--r-sm);
  color: var(--ink-2);
  font-size: 12.5px;
  font-weight: 500;
  text-align: left;
  transition: background-color 0.12s var(--ease), color 0.12s var(--ease);
}

.m-item:hover {
  background: var(--bg-3);
  color: var(--ink-1);
}

.m-item.danger {
  color: var(--red);
}

.m-item.danger:hover {
  background: var(--red-a08);
}

.m-sep {
  height: 1px;
  background: var(--line-1);
  margin: 4px 0;
}

.clock {
  font-size: 20px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--ink-1);
  min-width: 92px;
  text-align: right;
}

@media (max-width: 767px) {
  .topbar {
    overflow-x: auto;
    scrollbar-width: none;
  }

  .topbar::-webkit-scrollbar {
    display: none;
  }

  .topbar .grp {
    flex: 0 0 auto;
  }

  .topbar .right {
    margin-left: 0;
  }
}

@media (max-width: 1360px) {
  .demo-switch-txt,
  .snooze,
  .role-pill {
    display: none;
  }

  .clock {
    font-size: 17px;
    min-width: 78px;
  }
}
</style>
