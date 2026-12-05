<script setup>
/* 远程控制与设备运维抽屉（全局可随时滑出）
   按当前设备 my_role 权限分级：owner / manager 直接可写；viewer 仅只读查看 */
import { computed, onBeforeUnmount, watch } from 'vue'
import Icon from '../ui/Icon.vue'
import ConfigShadowForm from './ConfigShadowForm.vue'
import QuickCommands from './QuickCommands.vue'
import OpsDiagnostics from './OpsDiagnostics.vue'
import { ui, closeDrawer } from '../../stores/ui'
import { useCurrentDevice } from '../../composables/useCurrentDevice'
import { useControl } from '../../composables/useControl'
import { roleInfo } from '../../core/rbac'
import { acquireDevice } from '../../stores/streams'
import { state } from '../../stores/registry'

const cur = useCurrentDevice()
/** 抽屉目标床位：显式指定（如中央站某床）或当前床位 */
const targetId = computed(() => ui.drawerDevice ?? cur.id.value)
const ctl = useControl(() => targetId.value)
const { snap, canManage, role, busy } = ctl
const roleMeta = computed(() => roleInfo(role.value))

const TABS = [
  { k: 'config', label: '配置', icon: 'sliders', sub: 'Desired vs Reported' },
  { k: 'quick', label: '快捷控制', icon: 'zap', sub: '即时指令' },
  { k: 'ops', label: '运维诊断', icon: 'link', sub: '审计与链路' },
]
const tab = computed({
  get: () => ui.drawerTab,
  set: (v) => {
    ui.drawerTab = v
  },
})

/* 抽屉打开期间保持目标床位的单床流（接收 cmd_update / config_shadow 回执） */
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
    <aside class="drawer" :class="{ open: ui.drawer }" :aria-hidden="!ui.drawer" aria-label="医护远程控制台" :inert="!ui.drawer">
      <header class="dw-hd">
        <span class="dw-ico"><Icon name="sliders" :size="18" /></span>
        <div class="grow min0">
          <b class="ellipsis">{{ snap?.bed_name ?? targetId }}</b>
          <div class="sub ellipsis">
            {{ snap?.online === false ? '设备离线' : '设备在线' }} · 固件 {{ snap?.fw ?? '--' }} ·
            <span class="mono">{{ snap?.boot_id ?? '--' }}</span>
          </div>
        </div>
        <label class="dev">
          <select class="input dev-sel" :value="targetId" aria-label="选择床位" @change="ui.drawerDevice = $event.target.value">
            <option v-for="d in state.order" :key="d" :value="d">{{ state.devices[d]?.bed_name ?? d }}</option>
          </select>
        </label>
        <button type="button" class="icon-btn" aria-label="关闭控制台" @click="closeDrawer">
          <Icon name="x" :size="18" />
        </button>
      </header>

      <!-- 设备权限状态条 -->
      <div class="dw-lock" :class="{ authed: canManage }">
        <Icon :name="canManage ? 'shield-check' : 'eye'" :size="16" />
        <template v-if="canManage">
          <span>当前设备权限：<b>{{ roleMeta.label }}</b>（{{ role }}）· 可直接修改配置与下发控制指令</span>
        </template>
        <template v-else>
          <span>当前设备权限：<b>{{ roleMeta.label }}</b>（{{ role }}）· 只读查看，无法修改配置或下发指令</span>
        </template>
      </div>

      <nav class="dw-tabs" role="tablist">
        <button
          v-for="t in TABS"
          :key="t.k"
          type="button"
          role="tab"
          :aria-selected="tab === t.k"
          :class="{ 'is-on': tab === t.k }"
          @click="tab = t.k"
        >
          <Icon :name="t.icon" :size="16" />
          <span>{{ t.label }}</span>
        </button>
      </nav>

      <div class="dw-body" :class="{ busy }">
        <ConfigShadowForm v-show="tab === 'config'" :ctl="ctl" />
        <QuickCommands v-show="tab === 'quick'" :ctl="ctl" />
        <OpsDiagnostics v-show="tab === 'ops'" :ctl="ctl" />
      </div>
    </aside>
  </Teleport>
</template>

<style scoped>
.dw-overlay {
  position: fixed;
  inset: 0;
  z-index: 50;
  background: rgba(4, 7, 10, 0.5);
}

.drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 55;
  width: 560px;
  max-width: 100vw;
  background: var(--bg-1);
  border-left: 1px solid var(--line-2);
  box-shadow: var(--shadow-2);
  display: flex;
  flex-direction: column;
  transform: translateX(100%);
  visibility: hidden;
  transition:
    transform 0.26s var(--ease),
    visibility 0s linear 0.26s;
}

.drawer.open {
  transform: none;
  visibility: visible;
  transition: transform 0.26s var(--ease);
  animation: none;
}

.min0 {
  min-width: 0;
}

.dw-hd {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 12px 10px 14px;
  border-bottom: 1px solid var(--line-1);
}

.dw-hd b {
  display: block;
  font-size: 15px;
}

.sub {
  font-size: 11.5px;
  color: var(--ink-3);
}

.dw-ico {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: var(--blue);
  background: var(--blue-a10);
  border: 1px solid var(--blue-a18);
  flex: 0 0 auto;
}

.dev-sel {
  height: 30px;
  width: 132px;
  font-size: 12px;
  padding-left: 8px;
}

.dw-lock {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 7px 14px;
  font-size: 12.5px;
  color: var(--amber);
  background: var(--amber-a08);
  border-bottom: 1px solid var(--amber-a30);
}

.dw-lock.authed {
  color: var(--ecg);
  background: var(--ecg-a08);
  border-bottom-color: var(--ecg-a28);
}

.dw-lock b {
  font-weight: 700;
}

.dw-lock .btn--ghost {
  color: inherit;
}

.dw-tabs {
  display: flex;
  gap: 2px;
  padding: 8px 10px 0;
  border-bottom: 1px solid var(--line-1);
  flex: 0 0 auto;
}

.dw-tabs button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 12px;
  border-radius: var(--r-sm) var(--r-sm) 0 0;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-3);
  border-bottom: 2px solid transparent;
  transition:
    color 0.15s var(--ease),
    background-color 0.15s var(--ease);
}

.dw-tabs button:hover {
  color: var(--ink-1);
  background: var(--bg-2);
}

.dw-tabs button.is-on {
  color: var(--ink-1);
  background: var(--bg-2);
  border-bottom-color: var(--ecg);
}

.dw-tabs button.is-on :deep(.icon) {
  color: var(--ecg);
}

.dw-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 14px;
  transition: opacity 0.15s var(--ease);
}

.dw-body.busy {
  opacity: 0.75;
  pointer-events: none;
}

@media (max-width: 520px) {
  .drawer {
    width: 100vw;
  }

  .dev {
    display: none;
  }
}
</style>
