<script setup>
/* 设备控制抽屉（v2 极简版）
   宽度收敛为 396px，仅设「常用控制」与「更多设置」两页；
   只在只读权限或离线时展示提示条，去除冗余的协议字段与双床位选择器 */
import { computed, onBeforeUnmount, watch } from 'vue'
import { useRoute } from 'vue-router'
import Icon from '../ui/Icon.vue'
import QuickCommands from './QuickCommands.vue'
import ConfigShadowForm from './ConfigShadowForm.vue'
import { ui, closeDrawer } from '../../stores/ui'
import { useCurrentDevice } from '../../composables/useCurrentDevice'
import { useControl } from '../../composables/useControl'
import { acquireDevice } from '../../stores/streams'
import { state } from '../../stores/registry'

const route = useRoute()
const cur = useCurrentDevice()
watch(
  () => route.fullPath,
  () => {
    if (ui.drawer) closeDrawer()
  },
)
const targetId = computed(() => ui.drawerDevice ?? cur.id.value)
const ctl = useControl(() => targetId.value)
const { snap, canManage, busy } = ctl

const tab = computed({
  get: () => (ui.drawerTab === 'quick' ? 'quick' : 'config'),
  set: (v) => {
    ui.drawerTab = v
  },
})

let release = null
function attach(v) {
  release?.()
  release = v && state.order.includes(v) ? acquireDevice(v) : null
}
watch(
  () => ui.drawer,
  (open) => {
    if (open) attach(targetId.value)
    else {
      release?.()
      release = null
    }
  },
  { immediate: true },
)
watch(targetId, (v) => {
  if (ui.drawer) attach(v)
})
onBeforeUnmount(() => release?.())
</script>

<template>
  <Teleport to="body">
    <div v-if="ui.drawer" class="dw-overlay" @mousedown.self="closeDrawer" />
    <aside class="drawer" :class="{ open: ui.drawer }" :aria-hidden="!ui.drawer" aria-label="设备控制" :inert="!ui.drawer">
      <header class="dw-hd">
        <i class="dot" :class="snap?.online === false ? '' : 'dot--good'" />
        <b class="ellipsis grow">{{ snap?.bed_name ?? targetId }}</b>
        <span v-if="snap?.fw" class="fw mono">v{{ snap.fw }}</span>
        <button type="button" class="icon-btn" aria-label="关闭" @click="closeDrawer">
          <Icon name="x" :size="18" />
        </button>
      </header>

      <div v-if="!canManage" class="dw-note">
        <Icon name="eye" :size="15" />
        当前为只读权限，仅可查看参数
      </div>

      <nav class="dw-tabs" role="tablist">
        <button type="button" role="tab" :aria-selected="tab === 'quick'" :class="{ 'is-on': tab === 'quick' }" @click="tab = 'quick'">
          常用控制
        </button>
        <button type="button" role="tab" :aria-selected="tab === 'config'" :class="{ 'is-on': tab === 'config' }" @click="tab = 'config'">
          更多设置
          <span v-if="ctl.pendingKeys.value.length" class="pend-dot" title="有参数等待设备同步" />
        </button>
      </nav>

      <div class="dw-body" :class="{ busy }">
        <QuickCommands v-show="tab === 'quick'" :ctl="ctl" />
        <ConfigShadowForm v-show="tab === 'config'" :ctl="ctl" />
      </div>
    </aside>
  </Teleport>
</template>

<style scoped>
.dw-overlay {
  position: fixed;
  inset: 0;
  z-index: 50;
  background: rgba(0, 0, 0, 0.52);
}

.drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 55;
  width: 396px;
  max-width: 100vw;
  background: var(--bg-1);
  border-left: 1px solid var(--line-2);
  box-shadow: var(--shadow-2);
  display: flex;
  flex-direction: column;
  transform: translateX(100%);
  visibility: hidden;
  transition:
    transform 0.24s var(--ease),
    visibility 0s linear 0.24s;
}

.drawer.open {
  transform: none;
  visibility: visible;
  transition: transform 0.24s var(--ease);
}

.dw-hd {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 52px;
  padding: 0 12px 0 18px;
  border-bottom: 1px solid var(--line-1);
  flex: 0 0 auto;
}

.dw-hd b {
  font-size: 15px;
  font-weight: 600;
}

.fw {
  font-size: 11.5px;
  color: var(--ink-3);
}

.dw-note {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 18px;
  font-size: 12.5px;
  color: var(--amber);
  background: var(--amber-a08);
  border-bottom: 1px solid var(--line-1);
}

.dw-tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  padding: 10px 16px 0;
  gap: 6px;
  border-bottom: 1px solid var(--line-1);
  flex: 0 0 auto;
}

.dw-tabs button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  font-size: 13px;
  font-weight: 500;
  color: var(--ink-3);
  border-bottom: 2px solid transparent;
  transition: color 0.15s var(--ease);
}

.dw-tabs button:hover {
  color: var(--ink-1);
}

.dw-tabs button.is-on {
  color: var(--ink-1);
  font-weight: 600;
  border-bottom-color: var(--ecg);
}

.pend-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--amber);
}

.dw-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 18px 20px;
  transition: opacity 0.15s var(--ease);
}

.dw-body.busy {
  opacity: 0.7;
  pointer-events: none;
}
</style>
