<script setup>
/* 桌面端外壳：左侧极简窄导航 + 顶部状态条 + 内容区 + 全局浮层
   导航精简清晰：实时监护 / 多床位中央站 / 历史与报告 / 设备与共享 / 报警与通知
   （已移除冗余的“手机端预览”入口；/#/m/:id 仍保留供手机访问或顶栏扫码直达） */
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import TopBar from './TopBar.vue'
import QrModal from './QrModal.vue'
import ChangePasswordModal from './ChangePasswordModal.vue'
import AddDeviceModal from '../devices/AddDeviceModal.vue'
import EventReplayModal from '../monitor/EventReplayModal.vue'
import ControlDrawer from '../control/ControlDrawer.vue'
import DemoConsole from '../demo/DemoConsole.vue'
import Icon from '../ui/Icon.vue'
import { state } from '../../stores/registry'
import { useCurrentDevice } from '../../composables/useCurrentDevice'

const route = useRoute()
const { id } = useCurrentDevice()

const nav = [
  { name: 'monitor', icon: 'activity', label: '实时监护', title: '单床实时监护主屏', needsId: true },
  { name: 'ward', icon: 'ward', label: '中央站', title: '多床位中央监护站', needsId: false },
  { name: 'history', icon: 'history', label: '历史报告', title: '历史回溯与临床报告', needsId: true },
  { name: 'devices', icon: 'users', label: '设备共享', title: '设备管理、家人共享与临时只读链接', needsId: false },
  { name: 'alerts', icon: 'bell', label: '报警通知', title: '报警规则引擎与 HTTP 通知通道', needsId: false },
]

const to = (item) => {
  if (!item.needsId) return { name: item.name }
  return id.value ? { name: item.name, params: { id: id.value } } : { name: item.name }
}
const isActive = (item) => route.name === item.name

const alarmLevel = computed(() => {
  for (const d of Object.values(state.active)) if (d.some((e) => e.severity === 'critical')) return 'critical'
  for (const d of Object.values(state.active)) if (d.some((e) => e.severity === 'high')) return 'high'
  return 'none'
})
</script>

<template>
  <div class="shell">
    <nav class="sidenav" aria-label="主导航">
      <div class="brand" title="ECG-IoT 多模态远程监护平台">
        <svg viewBox="0 0 32 32" width="30" height="30" aria-hidden="true">
          <path
            d="M3 17h6l2.5-7 4.5 13 3-9 1.5 3H29"
            fill="none"
            stroke="#2ee66b"
            stroke-width="2.4"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </div>
      <RouterLink v-for="item in nav" :key="item.name" :to="to(item)" class="nav-item" :class="{ 'is-on': isActive(item) }" :title="item.title">
        <Icon :name="item.icon" :size="20" />
        <span>{{ item.label }}</span>
      </RouterLink>
      <div class="grow" />
      <div class="mode" :class="{ demo: state.mode === 'demo' }" :title="state.mode === 'demo' ? '内置演示引擎' : '连接真实后端 /api + /ws'">
        {{ state.mode === 'demo' ? 'DEMO' : 'LIVE' }}
      </div>
      <div v-if="alarmLevel !== 'none'" class="sidenav-alarm" :class="alarmLevel" />
    </nav>

    <div class="shell-main">
      <TopBar />
      <main class="shell-content">
        <slot />
      </main>
    </div>

    <EventReplayModal />
    <QrModal />
    <ControlDrawer />
    <AddDeviceModal />
    <ChangePasswordModal />
    <DemoConsole v-if="state.mode === 'demo'" />
  </div>
</template>

<style scoped>
.shell {
  display: flex;
  height: 100%;
  min-height: 100%;
  overflow: hidden;
}

.sidenav {
  width: var(--sidenav-w);
  flex: 0 0 auto;
  background: var(--bg-1);
  border-right: 1px solid var(--line-1);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 10px 0 12px;
  position: relative;
}

.brand {
  width: 42px;
  height: 42px;
  border-radius: 10px;
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  display: grid;
  place-items: center;
  margin-bottom: 8px;
}

.nav-item {
  width: 56px;
  height: 50px;
  border-radius: var(--r-sm);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  color: var(--ink-3);
  font-size: 11px;
  text-decoration: none;
  position: relative;
  transition:
    color 0.15s var(--ease),
    background-color 0.15s var(--ease);
}

.nav-item:hover {
  color: var(--ink-1);
  background: var(--bg-2);
  text-decoration: none;
}

.nav-item.is-on {
  color: var(--ecg);
  background: var(--ecg-a08);
}

.nav-item.is-on::before {
  content: '';
  position: absolute;
  left: -6px;
  top: 12px;
  bottom: 12px;
  width: 3px;
  border-radius: 0 2px 2px 0;
  background: var(--ecg);
  box-shadow: 0 0 10px var(--ecg-a28);
}

.mode {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.12em;
  padding: 3px 7px;
  border-radius: 4px;
  color: var(--ecg);
  background: var(--ecg-a08);
  border: 1px solid var(--ecg-a28);
}

.mode.demo {
  color: var(--cyan);
  background: var(--cyan-a10);
  border-color: var(--cyan-a32);
}

.sidenav-alarm {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 3px;
  background: var(--red);
}

.sidenav-alarm.critical {
  animation: blink 0.9s steps(1) infinite;
  box-shadow: 0 0 14px var(--red);
}

.sidenav-alarm.high {
  background: var(--red);
  opacity: 0.8;
}

.shell-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.shell-content {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  position: relative;
}
</style>
