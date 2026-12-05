<script setup>
/* 全局 Toast */
import Icon from '../ui/Icon.vue'
import { dismiss, toasts } from '../../stores/toast'

const META = {
  info: { icon: 'info', color: 'var(--blue)' },
  success: { icon: 'check', color: 'var(--ecg)' },
  warn: { icon: 'alert', color: 'var(--amber)' },
  error: { icon: 'alert', color: 'var(--red)' },
  critical: { icon: 'octagon', color: 'var(--red)' },
}
</script>

<template>
  <Teleport to="body">
    <div class="toasts" aria-live="polite">
      <div v-for="t in toasts" :key="t.id" class="toast rise-in" :class="t.type" role="status" @click="dismiss(t.id)">
        <span class="t-ico"><Icon :name="META[t.type]?.icon ?? 'info'" :size="16" /></span>
        <div class="grow min0">
          <div v-if="t.title" class="t-title ellipsis">{{ t.title }}</div>
          <div class="t-text">{{ t.text }}</div>
        </div>
        <button type="button" class="t-x" aria-label="关闭提示" @click.stop="dismiss(t.id)">
          <Icon name="x" :size="14" />
        </button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.toasts {
  position: fixed;
  top: calc(var(--topbar-h) + 10px);
  right: 14px;
  z-index: 90;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 340px;
  max-width: calc(100vw - 24px);
  pointer-events: none;
}

.toast {
  pointer-events: auto;
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 10px 10px 10px 12px;
  border-radius: var(--r-md);
  background: var(--bg-1);
  border: 1px solid var(--line-2);
  border-left: 3px solid var(--blue);
  box-shadow: var(--shadow-1);
  cursor: pointer;
}

.toast.success {
  border-left-color: var(--ecg);
}

.toast.warn {
  border-left-color: var(--amber);
}

.toast.error,
.toast.critical {
  border-left-color: var(--red);
}

.toast.critical {
  animation:
    rise-in 0.22s var(--ease) both,
    toast-pulse 1.2s ease-out infinite;
}

.t-ico {
  color: var(--blue);
  margin-top: 1px;
}

.success .t-ico {
  color: var(--ecg);
}

.warn .t-ico {
  color: var(--amber);
}

.error .t-ico,
.critical .t-ico {
  color: var(--red);
}

.min0 {
  min-width: 0;
}

.t-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-1);
}

.t-text {
  font-size: 12.5px;
  color: var(--ink-2);
  line-height: 1.5;
  word-break: break-word;
}

.t-x {
  color: var(--ink-4);
  width: 22px;
  height: 22px;
  border-radius: 5px;
  display: grid;
  place-items: center;
  flex: 0 0 auto;
}

.t-x:hover {
  color: var(--ink-1);
  background: var(--bg-3);
}

@keyframes toast-pulse {
  0%,
  100% {
    box-shadow:
      var(--shadow-1),
      0 0 0 0 rgba(255, 77, 94, 0.5);
  }
  70% {
    box-shadow:
      var(--shadow-1),
      0 0 0 7px rgba(255, 77, 94, 0);
  }
}

/* 右侧医护控制抽屉打开时：提示框整体左移，不遮挡抽屉头部 */
:global(body:has(.drawer.open)) .toasts {
  right: 574px;
}

/* 手机端：位于顶栏（52px）与床位切换条（52px）之下，避开安全区 */
@media (max-width: 767px) {
  .toasts {
    top: calc(env(safe-area-inset-top, 0px) + 112px);    left: 8px;
    right: 8px;
    width: auto;
  }
}
</style>
