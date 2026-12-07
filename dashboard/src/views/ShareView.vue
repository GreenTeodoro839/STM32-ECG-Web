<script setup>
/* 免登临时只读分享访问页（/#/share/:shareToken · API_CONTRACT v2 §3.3）
   · 无需账号登录，通过 GET /api/share/{token} + WS /ws/share/{token} 实时查看单床数据
   · 展示：心电波形、核心体征、端侧体位与微环境、4G / SDRAM 状态、实时事件流与双轨回放弹窗
   · 严格只读：无任何控制按钮与确认按钮；链接失效/过期/吊销时展示友好提示页；PC 与手机均自适应 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '../components/ui/Icon.vue'
import LinkCapsule from '../components/layout/LinkCapsule.vue'
import SdramCapsule from '../components/layout/SdramCapsule.vue'
import AlarmBanner from '../components/monitor/AlarmBanner.vue'
import EcgStrip from '../components/monitor/EcgStrip.vue'
import VitalsPanel from '../components/monitor/VitalsPanel.vue'
import PostureCard from '../components/monitor/PostureCard.vue'
import EnvCard from '../components/monitor/EnvCard.vue'
import HrTrend from '../components/monitor/HrTrend.vue'
import EventStream from '../components/monitor/EventStream.vue'
import EventReplayModal from '../components/monitor/EventReplayModal.vue'
import { api } from '../api/index'
import { applySnapshot, getLive, state } from '../stores/registry'
import { acquireShare, ensureEvents, ensureTrendHistory, streamState } from '../stores/streams'
import { getRt } from '../stores/runtime'
import { FLAG, fmtClock, fmtDateTime, fmtDur, fmtNum, hasFlag, sqiTone } from '../core/format'

const route = useRoute()
const router = useRouter()

const shareToken = computed(() => String(route.params.shareToken || ''))
const loading = ref(true)
const invalidReason = ref('') // 非空表示链接不存在 / 已过期 / 已吊销
const shareInfo = ref(null) // { label, expires_at_ms, device_id }
const deviceId = ref('')

const strip = ref(null)
const frozen = ref(false)
const speed = ref(25)
const sweep = ref(false)

let release = null

function cleanup() {
  release?.()
  release = null
}

async function initShare(tok) {
  cleanup()
  loading.value = true
  invalidReason.value = ''
  shareInfo.value = null
  deviceId.value = ''
  if (!tok) {
    invalidReason.value = '无效的分享链接地址'
    loading.value = false
    return
  }
  try {
    const res = await api.shareInfo(tok)
    const share = res?.share ?? {}
    const dev = res?.device ?? null
    const id = share.device_id || dev?.device_id
    if (!id || !dev) {
      invalidReason.value = '分享链接对应的监护设备不存在'
      loading.value = false
      return
    }
    shareInfo.value = share
    deviceId.value = id
    const snap = { ...dev, my_role: 'share' }
    if (Array.isArray(res.active_events)) snap.active_events = res.active_events
    applySnapshot(snap, { withActive: true })
    release = acquireShare(tok, id, {
      onInvalid: (code) => {
        invalidReason.value = code === 4410 ? '该临时分享链接已过期或已被设备拥有者吊销' : '该临时分享链接已失效'
        cleanup()
      },
    })
    const rt = getRt(id)
    ensureTrendHistory(rt, { force: true, shareToken: tok })
    ensureEvents(rt, { force: true, shareToken: tok })
  } catch (e) {
    if (e?.status === 410) invalidReason.value = '该临时分享链接已过期或已被吊销'
    else if (e?.status === 404) invalidReason.value = '分享链接不存在或已失效'
    else invalidReason.value = e?.message || '无法加载分享视图，请稍后重试'
  } finally {
    loading.value = false
  }
}

onMounted(() => initShare(shareToken.value))
watch(shareToken, (v, old) => {
  if (v !== old) initShare(v)
})
onBeforeUnmount(cleanup)

// 本地倒计时检查过期
watch(
  () => state.now,
  (now) => {
    const exp = shareInfo.value?.expires_at_ms
    if (exp != null && exp <= now && !invalidReason.value) {
      invalidReason.value = '该临时分享链接有效期已到，连接已自动关闭'
      cleanup()
    }
  },
)

const snap = computed(() => (deviceId.value ? state.devices[deviceId.value] ?? null : null))
const L = computed(() => (deviceId.value ? getLive(deviceId.value) : null))
const online = computed(() => !!snap.value && snap.value.online !== false)
const ws = computed(() => (deviceId.value ? streamState[deviceId.value] ?? 'idle' : 'idle'))
const flags = computed(() => L.value?.ecgFlags ?? snap.value?.vitals?.ecg_flags ?? 0)
const leadOff = computed(() => snap.value?.vitals?.rhythm_code === 5 || hasFlag(flags.value, FLAG.NO_HR))
const sqi = computed(() => L.value?.sqi ?? snap.value?.vitals?.sqi ?? NaN)
const notch = computed(() => hasFlag(flags.value, FLAG.NOTCH))
const artifact = computed(() => hasFlag(flags.value, FLAG.ARTIFACT))

const remainingText = computed(() => {
  const exp = shareInfo.value?.expires_at_ms
  if (exp == null) return '永久有效'
  const sec = Math.max(0, (exp - state.now) / 1000)
  if (sec < 86400) return `剩余 ${fmtDur(sec)}`
  const days = Math.floor(sec / 86400)
  const hrs = Math.floor((sec % 86400) / 3600)
  return `剩余 ${days} 天 ${hrs} 小时`
})
</script>

<template>
  <div class="share-page">
    <!-- 加载态 -->
    <div v-if="loading" class="center-state">
      <div class="state-card card">
        <Icon name="refresh" :size="28" class="spin ecg-c" />
        <b>正在验证临时分享链接…</b>
        <span>即将进入单床实时监护只读视图</span>
      </div>
    </div>

    <!-- 过期 / 吊销 / 无效 -->
    <div v-else-if="invalidReason" class="center-state">
      <div class="state-card card invalid">
        <span class="inv-ico"><Icon name="link" :size="28" /></span>
        <h2>临时分享链接已失效</h2>
        <p>{{ invalidReason }}</p>
        <div class="row center wrap mt-8">
          <button type="button" class="btn btn--primary" @click="router.push('/login')">
            <Icon name="user" :size="15" />前往账号登录
          </button>
        </div>
      </div>
    </div>

    <!-- 正常只读分享视图 -->
    <template v-else>
      <header class="sh-top">
        <div class="brand">
          <svg viewBox="0 0 32 32" width="24" height="24" aria-hidden="true">
            <path d="M3 17h6l2.5-7 4.5 13 3-9 1.5 3H29" fill="none" stroke="#2ee66b" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <div class="min0">
            <b class="ellipsis">{{ snap?.bed_name || deviceId }}</b>
            <span v-if="snap?.patient_note" class="note ellipsis">{{ snap.patient_note }}</span>
          </div>
        </div>

        <span class="tag tag--cyan">
          <Icon name="eye" :size="12" />临时只读分享视图
        </span>
        <span v-if="shareInfo?.label" class="tag tag--muted">{{ shareInfo.label }}</span>
        <span class="tag tag--blue tnum" :title="shareInfo?.expires_at_ms ? `过期时间：${fmtDateTime(shareInfo.expires_at_ms, true)}` : '长期有效'">
          <Icon name="clock" :size="12" />{{ remainingText }}
        </span>

        <span class="grow" />

        <div class="caps">
          <span class="online tnum" :class="online ? 'on' : 'off'">
            <i class="dot" :class="online ? 'dot--good' : ''" />{{ online ? '在线' : '离线' }}
          </span>
          <LinkCapsule :link="snap?.link" :offline="!online" />
          <SdramCapsule :snap="snap" :progress="state.backfill[deviceId] ?? null" />
          <span v-if="ws !== 'open'" class="tag tag--warn">重连中</span>
          <span class="clock tnum">{{ fmtClock(state.now) }}</span>
        </div>
      </header>

      <main class="sh-body">
        <AlarmBanner :device-id="deviceId" readonly />

        <div class="sh-grid">
          <section class="card wave-card">
            <header class="card-hd wave-hd">
              <span class="card-title">心电波形</span>
              <span class="tag tag--muted">{{ speed }} mm/s</span>
              <span class="grow" />
              <span class="tag" :class="notch ? 'tag--good' : 'tag--muted'">50 Hz 陷波 {{ notch ? 'ON' : 'OFF' }}</span>
              <span v-if="artifact" class="tag tag--warn">体动伪影</span>
              <span v-if="leadOff" class="tag tag--high">导联脱落</span>
              <span class="sqi tnum" :class="sqiTone(sqi)">SQI <b>{{ fmtNum(sqi, 0) }}</b></span>
              <div class="seg">
                <button v-for="s in [12.5, 25, 50]" :key="s" type="button" :class="{ 'is-on': speed === s }" @click="speed = s">{{ s }}</button>
              </div>
              <button type="button" class="btn btn--sm" :class="{ 'btn--ecg': frozen }" @click="strip?.toggleFreeze?.()">
                <Icon :name="frozen ? 'play' : 'pause'" :size="13" />{{ frozen ? '恢复' : '冻结' }}
              </button>
            </header>
            <div class="wave-wrap">
              <EcgStrip ref="strip" :device-id="deviceId" :sweep="sweep" :mm-per-sec="speed" :lead-off="leadOff" @freeze-change="frozen = $event" />
            </div>
          </section>

          <aside class="side">
            <VitalsPanel :device-id="deviceId" />
            <PostureCard :device-id="deviceId" />
            <EnvCard :device-id="deviceId" />
          </aside>

          <div class="bottom">
            <HrTrend :device-id="deviceId" />
            <EventStream :device-id="deviceId" readonly :share-token="shareToken" />
          </div>
        </div>
      </main>

      <EventReplayModal readonly />
    </template>
  </div>
</template>

<style scoped>
.share-page {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg-0);
  overflow: hidden;
}

.center-state {
  flex: 1 1 auto;
  display: grid;
  place-items: center;
  padding: 20px;
}

.state-card {
  max-width: 440px;
  width: 100%;
  padding: 32px 24px;
  align-items: center;
  text-align: center;
  gap: 10px;
}

.state-card h2 {
  font-size: 18px;
}

.state-card p,
.state-card span {
  font-size: 13px;
  color: var(--ink-3);
  font-weight: 400;
  line-height: 1.6;
}

.ecg-c {
  color: var(--ecg);
}

.inv-ico {
  width: 56px;
  height: 56px;
  border-radius: 14px;
  display: grid;
  place-items: center;
  color: var(--amber);
  background: var(--amber-a08);
  border: 1px solid var(--amber-a30);
}

.sh-top {
  flex: 0 0 auto;
  min-height: var(--topbar-h);
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 14px;
  background: var(--bg-1);
  border-bottom: 1px solid var(--line-1);
}

.brand {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.min0 {
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.brand b {
  font-size: 14.5px;
  line-height: 1.2;
}

.note {
  font-size: 11.5px;
  color: var(--ink-3);
}

.caps {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.online {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px;
  border-radius: 12px;
  font-size: 12px;
  font-weight: 600;
}

.online.on {
  color: var(--ecg);
  background: var(--ecg-a08);
}

.online.off {
  color: var(--ink-2);
  background: var(--bg-3);
}

.clock {
  font-size: 17px;
  font-weight: 600;
  color: var(--ink-1);
}

.sh-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.sh-grid {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 356px;
  grid-template-rows: minmax(270px, 46fr) minmax(290px, 54fr);
  grid-template-areas:
    'wave side'
    'bottom side';
  gap: 12px;
}

.wave-card {
  grid-area: wave;
  overflow: hidden;
}

.wave-hd {
  flex-wrap: wrap;
}

.wave-wrap {
  flex: 1 1 auto;
  min-height: 210px;
  display: flex;
}

.sqi {
  font-size: 12px;
  color: var(--ink-3);
}

.sqi b {
  color: var(--ink-1);
}

.side {
  grid-area: side;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  overflow-y: auto;
}

.bottom {
  grid-area: bottom;
  display: grid;
  grid-template-columns: 1.2fr 1fr;
  gap: 12px;
  min-height: 0;
}

@media (max-width: 1080px) {
  .sh-grid {
    grid-template-columns: 1fr;
    grid-template-rows: auto auto auto;
    grid-template-areas:
      'wave'
      'side'
      'bottom';
  }

  .wave-wrap {
    height: 220px;
  }

  .side {
    overflow: visible;
  }

  .bottom {
    grid-template-columns: 1fr;
    grid-auto-rows: 320px;
  }
}

@media (max-width: 640px) {
  .sh-body {
    padding: 8px;
    gap: 8px;
  }

  .clock {
    display: none;
  }
}
</style>
