<script setup>
/* 通用模态框：遮罩点击 / Esc 关闭 */
import { onBeforeUnmount, onMounted } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({
  show: { type: Boolean, default: true },
  title: { type: String, default: '' },
  subtitle: { type: String, default: '' },
  wide: { type: Boolean, default: false },
  /** 自定义最大宽度（CSS 长度），优先于 wide */
  width: { type: String, default: '' },
  closeOnOverlay: { type: Boolean, default: true },
})
const emit = defineEmits(['close'])

function onKey(e) {
  if (e.key === 'Escape' && props.show) emit('close')
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <Teleport to="body">
    <div v-if="show" class="overlay" @mousedown.self="closeOnOverlay && emit('close')">
      <div class="modal" :class="{ 'modal--wide': wide }" :style="width ? { maxWidth: width } : null" role="dialog" aria-modal="true" :aria-label="title">
        <header class="modal-hd">
          <slot name="icon" />
          <div class="grow">
            <h2 class="modal-title">{{ title }}</h2>
            <div v-if="subtitle" class="modal-sub ellipsis">{{ subtitle }}</div>
          </div>
          <slot name="actions" />
          <button class="icon-btn" type="button" aria-label="关闭" @click="emit('close')">
            <Icon name="x" :size="18" />
          </button>
        </header>
        <div class="modal-bd">
          <slot />
        </div>
        <footer v-if="$slots.footer" class="modal-ft">
          <slot name="footer" />
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.modal-title {
  font-size: 15px;
  font-weight: 600;
}

.modal-sub {
  font-size: 12px;
  color: var(--ink-3);
  margin-top: 1px;
}
</style>
