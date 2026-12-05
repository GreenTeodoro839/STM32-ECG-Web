<script setup>
/* 无设备空状态引导卡片：系统不默认预置设备，引导用户添加或绑定第一台监护终端 */
import { useRoute, useRouter } from 'vue-router'
import Icon from '../ui/Icon.vue'
import { openAddDevice } from '../../stores/ui'

defineProps({
  title: { type: String, default: '当前账号尚未绑定任何监护设备' },
  subtitle: {
    type: String,
    default: '系统采用按账号动态绑定机制。您可以新建一台监护设备获取 TCP 接入密钥，或凭已有密钥认领 STM32 硬件终端。',
  },
})

const route = useRoute()
const router = useRouter()
</script>

<template>
  <section class="empty-card card">
    <div class="pulse-ring">
      <svg viewBox="0 0 64 36" width="54" height="32" aria-hidden="true">
        <path
          d="M2 19h14l5-13 9 24 6-16 3 5h23"
          fill="none"
          stroke="#2ee66b"
          stroke-width="2.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </div>
    <h3>{{ title }}</h3>
    <p class="desc">{{ subtitle }}</p>
    <div class="acts">
      <button type="button" class="btn btn--primary btn--lg" @click="openAddDevice">
        <Icon name="plus" :size="17" />
        添加 / 绑定设备
      </button>
      <button v-if="route.name !== 'devices'" type="button" class="btn btn--lg" @click="router.push('/devices')">
        <Icon name="users" :size="16" />
        前往设备与共享
      </button>
    </div>
    <div class="hints">
      <span><Icon name="shield-check" :size="14" /> 支持动态签发设备密钥，免重启即刻连入 TCP :9000</span>
      <span><Icon name="users" :size="14" /> 也可请家人将名下设备共享给当前账号</span>
    </div>
  </section>
</template>

<style scoped>
.empty-card {
  margin: auto;
  max-width: 560px;
  width: 100%;
  padding: 36px 28px;
  align-items: center;
  text-align: center;
  gap: 14px;
  background: radial-gradient(460px 200px at 50% 0%, rgba(46, 230, 107, 0.08), transparent 72%), var(--bg-1);
}

.pulse-ring {
  width: 74px;
  height: 74px;
  border-radius: 18px;
  background: var(--bg-2);
  border: 1px solid var(--ecg-a28);
  display: grid;
  place-items: center;
  box-shadow: 0 0 28px var(--ecg-a08);
}

h3 {
  font-size: 18px;
  font-weight: 700;
  color: var(--ink-1);
}

.desc {
  font-size: 13px;
  color: var(--ink-3);
  line-height: 1.65;
  max-width: 440px;
  font-weight: 400;
}

.acts {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  margin-top: 6px;
}

.hints {
  margin-top: 10px;
  padding-top: 14px;
  border-top: 1px solid var(--line-1);
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  color: var(--ink-3);
}

.hints span {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}

.hints :deep(.icon) {
  color: var(--ecg);
}
</style>
