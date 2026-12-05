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
  { name: 'monitor', icon: 'activity', label: '监护', title: '单床实时监护', needsId: true },
  { name: 'ward', icon: 'ward', label: '中央站', title: '多床位中央站', needsId: false },
  { name: 'history', icon: 'history', label: '历史', title: '历史回溯与报告', needsId: true },
  { name: 'devices', icon: 'users', label: '设备', title: '设备与共享', needsId: false },
  { name: 'alerts', icon: 'bell', label: '报警', title: '报警规则与通知', needsId: false },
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
      <div class="brand" title="ECG-IoT 远程监护">
        <svg viewBox="0 0 32 32" width="26" height="26" aria-hidden="true">
          <path
            d="M3 17h6l2.5-7 4.5 13 3-9 1.5 3H29"
            fill="none"
            stroke="var(--ecg)"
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
  background: var(--bg-0);
  border-right: 1px solid var(--line-1);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 12px 0;
  position: relative;
}

.brand {
  width: 40px;
  height: 40px;
  display: grid;
  place-items: center;
  margin-bottom: 10px;
}

.nav-item {
  width: 52px;
  height: 52px;
  border-radius: var(--r-md);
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
  color: var(--ink-1);
  background: var(--bg-3);
}

.nav-item.is-on :deep(.icon) {
  color: var(--ecg);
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
  background: var(--bg-0);
}

.shell-content {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  position: relative;
}
</style>
