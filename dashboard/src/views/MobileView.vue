<script setup>
/* 手机端值班视图 /#/m/:id
   · 真机（视口 < 768px）：占满整个视口，单手触控、底部三 Tab、安全区适配
   · 桌面宽度：在 390×844 手机框内预览同一套界面，并提供「新窗口打开 / 切回桌面视图」
   根路径 / 在窄屏默认进入本视图（router.redirectHome），可随时从菜单切回桌面 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '../components/ui/Icon.vue'
import MobileShell from '../components/mobile/MobileShell.vue'
import DemoConsole from '../components/demo/DemoConsole.vue'
import { state } from '../stores/registry'
import { homePref, isPhoneWidth, setHomePref } from '../router'
import EmptyDeviceState from '../components/devices/EmptyDeviceState.vue'

const route = useRoute()
const router = useRouter()

const id = computed(() => {
  const p = route.params?.id
  if (typeof p === 'string' && p) return p
  return state.order[0] || ''
})
const hasDevices = computed(() => state.order.length > 0 || !!id.value)

/* 桌面宽度（≥ 768px）以手机框预览；真机全屏 */
const mq = typeof window !== 'undefined' ? window.matchMedia('(min-width: 768px)') : null
const framed = ref(!!mq?.matches)
const onMq = (e) => (framed.value = e.matches)

/* 手机框 390×844，视口高度不足时等比缩小 */
const PHONE_W = 390
const PHONE_H = 844
const scale = ref(1)
function fit() {
  const h = (typeof window !== 'undefined' ? window.innerHeight : PHONE_H) - 124
  scale.value = Math.min(1, Math.max(0.45, h / PHONE_H))
}

onMounted(() => {
  mq?.addEventListener('change', onMq)
  window.addEventListener('resize', fit)
  fit()
})
onBeforeUnmount(() => {
  mq?.removeEventListener('change', onMq)
  window.removeEventListener('resize', fit)
})

const demo = computed(() => state.mode === 'demo')
const mobileDefault = ref(homePref() === 'mobile')

function toggleDefault(v) {
  mobileDefault.value = v
  setHomePref(v ? 'mobile' : isPhoneWidth() ? null : 'desktop')
}

/** 新窗口以 390×844 打开（保留演示模式等查询参数） */
function openWindow() {
  const u = new URL(location.href)
  u.hash = `/m/${id.value}`
  window.open(u.toString(), '_blank', 'width=390,height=844,menubar=no,toolbar=no,location=yes,status=no')
}

function toDesktop() {
  setHomePref('desktop')
  router.push(`/monitor/${id.value}`)
}
</script>

<template>
  <div v-if="!hasDevices" style="height: 100%; display: flex; padding: 20px">
    <EmptyDeviceState />
  </div>
  <!-- 真机：全屏 -->
  <MobileShell v-else-if="!framed" :device-id="id" />

  <!-- 桌面：手机框预览 -->
  <div v-else class="pv">
    <header class="pv-bar">
      <div class="pv-title">
        <b>手机端值班视图预览</b>
        <span class="pv-sub">
          扫描顶栏二维码即可在手机上打开 <code>/#/m/{{ id }}</code>；屏幕宽度 &lt; 768px 时首页自动进入该布局
        </span>
      </div>
      <label class="pv-switch" title="开启后，根路径 / 始终进入手机端值班视图">
        <span>首页默认手机布局</span>
        <button type="button" class="switch" :class="{ 'is-on': mobileDefault }" role="switch" :aria-checked="mobileDefault" @click="toggleDefault(!mobileDefault)" />
      </label>
      <button type="button" class="btn" @click="openWindow">
        <Icon name="external" :size="15" />
        新窗口打开
      </button>
      <button type="button" class="btn" @click="toDesktop">
        <Icon name="activity" :size="15" />
        切回桌面视图
      </button>
    </header>

    <div class="pv-stage">
      <div class="slot" :style="{ width: `${PHONE_W * scale}px`, height: `${PHONE_H * scale}px` }">
        <div class="phone" :style="{ transform: `scale(${scale})`, width: `${PHONE_W}px`, height: `${PHONE_H}px` }">
          <span class="speaker" aria-hidden="true" />
          <div class="screen">
            <MobileShell :device-id="id" framed />
          </div>
        </div>
      </div>
    </div>

    <DemoConsole v-if="demo" />
  </div>
</template>

<style scoped>
.pv {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: radial-gradient(1200px 600px at 50% 0%, rgba(51, 140, 237, 0.08), transparent 70%), var(--bg-0);
}

.pv-bar {
  flex: 0 0 auto;
  min-height: 56px;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 8px 16px;
  background: var(--bg-1);
  border-bottom: 1px solid var(--line-1);
}

.pv-title {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.pv-title b {
  font-size: 14.5px;
}

.pv-sub {
  font-size: 12px;
  color: var(--ink-3);
}

.pv-sub code {
  font-family: var(--font-mono);
  color: var(--info);
  font-size: 12px;
}

.pv-switch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  font-size: 12.5px;
  color: var(--ink-2);
  cursor: pointer;
  white-space: nowrap;
}

.pv-stage {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  place-items: start center;
  padding-top: 20px;
  overflow: hidden;
}

.slot {
  position: relative;
}

.phone {
  position: absolute;
  left: 0;
  top: 0;
  transform-origin: top left;
  padding: 11px;
  border-radius: 50px;
  background: linear-gradient(160deg, #2a323d, #0d1116 40%, #171d25 100%);
  box-shadow:
    0 0 0 1.5px rgba(154, 184, 220, 0.2),
    0 30px 70px rgba(0, 0, 0, 0.6),
    0 0 0 1px rgba(0, 0, 0, 0.8) inset;
}

.speaker {
  position: absolute;
  top: 21px;
  left: 50%;
  width: 84px;
  height: 7px;
  margin-left: -42px;
  border-radius: 4px;
  background: #05070a;
  z-index: 3;
  pointer-events: none;
}

.screen {
  width: 100%;
  height: 100%;
  border-radius: 40px;
  overflow: hidden;
  background: var(--bg-0);
  transform: translateZ(0); /* 成为内部 fixed 元素的包含块，使界面随手机框圆角裁切 */
}
</style>
