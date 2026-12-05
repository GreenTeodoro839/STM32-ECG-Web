<script setup>
/* 常用控制（极简一屏）：快捷动作 + 心率报警范围 + 网络偏好
   不展示底层 JSON 指令包、操作码英文名或冗长协议说明 */
import { computed, ref } from 'vue'
import Icon from '../ui/Icon.vue'
import { NET_POLICY } from '../../core/format'

const props = defineProps({ ctl: { type: Object, required: true } })
const c = props.ctl

const tts = ref('')
const showTts = ref(false)
const policies = Object.entries(NET_POLICY)

const flags = computed(() => c.snap.value?.vitals?.ecg_flags ?? 0)
const dacOn = computed(() => (flags.value & 0x08) !== 0)
const disabled = computed(() => !c.authed.value || !!c.busy.value)
const policy = computed(() => c.shadow.value?.reported?.net_policy ?? 'auto')
const offline = computed(() => c.snap.value?.online === false)

const hrChanged = computed(() => c.changed.value.includes('thr_low') || c.changed.value.includes('thr_high'))
const hrErr = computed(() => c.validation.value?.thr ?? '')

function setNum(key, val) {
  if (!c.authed.value) return
  const n = Number(val)
  if (Number.isFinite(n)) {
    c.form[key] = n
    c.touched[key] = true
  }
}

function sendBeep() {
  const text = tts.value.trim()
  c.run('beep', { pattern: 'page', duration_ms: 1500, ...(text ? { tts: text } : {}) }, '蜂鸣寻呼')
  if (text) tts.value = ''
}
</script>

<template>
  <div class="quick">
    <div v-if="offline" class="offline-tip">
      <Icon name="cloud-off" :size="15" />
      设备当前离线，指令将在重连后自动执行
    </div>

    <!-- 快捷动作 -->
    <section class="group">
      <h4 class="g-title">快捷动作</h4>
      <div class="act-grid">
        <button type="button" class="act-btn" :disabled="disabled" @click="c.run('mute', { duration_s: 60 }, '设备静音')">
          <Icon name="bell-off" :size="18" />
          <span>设备静音 60 秒</span>
        </button>

        <button type="button" class="act-btn" :disabled="disabled" @click="sendBeep">
          <Icon name="bell" :size="18" />
          <span>蜂鸣寻呼床旁</span>
        </button>

        <button
          type="button"
          class="act-btn"
          :class="{ on: dacOn }"
          :disabled="disabled"
          @click="c.run('set_dac', { enabled: !dacOn }, dacOn ? '切回实采' : '自测波形')"
        >
          <Icon name="chip" :size="18" />
          <span>{{ dacOn ? '恢复真实采集' : '切换自测波形' }}</span>
        </button>

        <button type="button" class="act-btn subtle" :disabled="disabled" @click="showTts = !showTts">
          <Icon name="volume" :size="18" />
          <span>语音播报提醒</span>
        </button>
      </div>

      <div v-if="showTts" class="tts-box">
        <input v-model="tts" class="input grow" type="text" maxlength="24" placeholder="输入床旁语音内容，如：请按时服药" @keydown.enter="sendBeep" />
        <button type="button" class="btn btn--primary" :disabled="disabled || !tts.trim()" @click="sendBeep">发送</button>
      </div>
    </section>

    <!-- 心率报警范围 -->
    <section class="group">
      <div class="g-hd">
        <h4 class="g-title">心率报警范围</h4>
        <span class="unit">bpm</span>
      </div>
      <div class="thr-row">
        <label class="thr-field">
          <span>下限</span>
          <input
            type="number"
            class="input tnum"
            :value="c.form.thr_low"
            min="20"
            max="150"
            :disabled="disabled"
            @input="setNum('thr_low', $event.target.value)"
          />
        </label>
        <span class="dash">—</span>
        <label class="thr-field">
          <span>上限</span>
          <input
            type="number"
            class="input tnum"
            :value="c.form.thr_high"
            min="80"
            max="240"
            :disabled="disabled"
            @input="setNum('thr_high', $event.target.value)"
          />
        </label>
        <button v-if="hrChanged" type="button" class="btn btn--primary save-hr" :disabled="!!hrErr || disabled" @click="c.submit()">
          保存
        </button>
      </div>
      <p v-if="hrErr" class="err">{{ hrErr }}</p>
    </section>

    <!-- 网络偏好 -->
    <section class="group">
      <div class="g-hd">
        <h4 class="g-title">网络切换策略</h4>
        <span class="unit">当前 {{ c.snap.value?.link?.net === '4g' ? '4G' : 'WiFi' }}</span>
      </div>
      <div class="seg full-seg" role="group" aria-label="网络策略">
        <button
          v-for="[k, p] in policies"
          :key="k"
          type="button"
          :class="{ 'is-on': policy === k }"
          :disabled="disabled || policy === k"
          :title="p.hint"
          @click="c.run('set_net', { policy: k }, `切换为${p.label}`)"
        >
          {{ p.label }}
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.quick {
  display: flex;
  flex-direction: column;
  gap: 22px;
}

.offline-tip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border-radius: var(--r-sm);
  font-size: 12.5px;
  color: var(--amber);
  background: var(--amber-a08);
}

.group {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.g-hd {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
}

.g-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-2);
}

.unit {
  font-size: 12px;
  color: var(--ink-3);
}

.act-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.act-btn {
  display: flex;
  align-items: center;
  gap: 9px;
  height: 44px;
  padding: 0 12px;
  border-radius: var(--r-md);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  color: var(--ink-1);
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  transition:
    background-color 0.15s var(--ease),
    border-color 0.15s var(--ease);
}

.act-btn :deep(.icon) {
  color: var(--ink-2);
  flex: 0 0 auto;
}

.act-btn:hover:not(:disabled) {
  background: var(--bg-3);
  border-color: var(--line-2);
}

.act-btn.on {
  border-color: var(--cyan-a32);
  background: var(--cyan-a10);
  color: var(--cyan);
}

.act-btn.on :deep(.icon) {
  color: var(--cyan);
}

.act-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.tts-box {
  display: flex;
  gap: 8px;
}

.thr-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.thr-field {
  flex: 1 1 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  height: 36px;
  border-radius: var(--r-sm);
  background: var(--bg-2);
  border: 1px solid var(--line-2);
}

.thr-field span {
  font-size: 12px;
  color: var(--ink-3);
  white-space: nowrap;
}

.thr-field .input {
  border: 0;
  background: transparent;
  height: 34px;
  padding: 0;
  width: 100%;
  font-weight: 600;
  text-align: right;
}

.thr-field .input:focus {
  background: transparent;
}

.dash {
  color: var(--ink-4);
}

.save-hr {
  height: 36px;
}

.err {
  font-size: 12px;
  color: var(--red);
}

.full-seg {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
}

.full-seg > button {
  height: 30px;
}
</style>
