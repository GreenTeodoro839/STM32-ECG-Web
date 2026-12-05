<script setup>
/* 快捷远程控制：蜂鸣寻呼（可带语音播报）/ 远程静音 60 s / DAC 自测 ↔ 实采 / 双网策略切换
   + 最近指令回执 */
import { computed, reactive } from 'vue'
import Icon from '../ui/Icon.vue'
import { NET_POLICY, fmtClock } from '../../core/format'
import { state } from '../../stores/registry'

const props = defineProps({ ctl: { type: Object, required: true } })
const c = props.ctl

const page = reactive({ pattern: 'page', duration_ms: 1500, tts: '' })
const Patterns = [
  { v: 'page', l: '寻呼 page' },
  { v: 'alert', l: '告警 alert' },
  { v: 'short', l: '短鸣 short' },
]
const policies = Object.entries(NET_POLICY)

const flags = computed(() => c.snap.value?.vitals?.ecg_flags ?? 0)
const dacOn = computed(() => (flags.value & 0x08) !== 0)
const disabled = computed(() => !c.authed.value || !!c.busy.value)
const policy = computed(() => c.shadow.value?.reported?.net_policy ?? 'auto')
const net = computed(() => c.snap.value?.link?.net ?? 'wifi')
const offline = computed(() => c.snap.value?.online === false)

const recent = computed(() => (state.cmds[c.snap.value?.device_id] ?? []).slice(0, 5))
</script>

<template>
  <div class="quick">
    <div v-if="offline" class="notice warn"><Icon name="cloud-off" :size="15" /> 设备离线：指令将进入队列，待设备重连后下发</div>

    <!-- 远程蜂鸣寻呼 -->
    <section class="box">
      <header class="bx-hd">
        <span class="bx-ico"><Icon name="bell" :size="17" /></span>
        <div class="grow">
          <b>远程蜂鸣寻呼</b>
          <div class="sub">CMD(beep) · 板载蜂鸣器，可选 L610 语音播报</div>
        </div>
      </header>
      <div class="bx-bd col gap-12">
        <div class="row wrap">
          <div class="seg" role="group" aria-label="蜂鸣模式">
            <button v-for="p in Patterns" :key="p.v" type="button" :class="{ 'is-on': page.pattern === p.v }" @click="page.pattern = p.v">{{ p.l }}</button>
          </div>
          <label class="inline tnum">时长
            <select v-model.number="page.duration_ms" class="input sel">
              <option :value="600">600 ms</option>
              <option :value="1000">1 s</option>
              <option :value="1500">1.5 s</option>
              <option :value="3000">3 s</option>
            </select>
          </label>
        </div>
        <div class="field">
          <label>语音播报提示语（可选，tts）</label>
          <input v-model="page.tts" class="input" type="text" maxlength="24" placeholder="如：请按时服药" />
        </div>
        <div class="row end">
          <span class="mono dim2">{"op":"beep","pattern":"{{ page.pattern }}","duration_ms":{{ page.duration_ms }}{{ page.tts.trim() ? `,"tts":"${page.tts.trim()}"` : '' }}}</span>
          <button type="button" class="btn btn--primary" :disabled="disabled" @click="c.run('beep', { pattern: page.pattern, duration_ms: page.duration_ms, ...(page.tts.trim() ? { tts: page.tts.trim() } : {}) }, '蜂鸣寻呼')">
            <Icon name="bell" :size="15" /> 发出寻呼
          </button>
        </div>
      </div>
    </section>

    <!-- 一键指令 -->
    <section class="box">
      <header class="bx-hd">
        <span class="bx-ico"><Icon name="zap" :size="17" /></span>
        <div class="grow"><b>一键指令</b><div class="sub">即时下发 · 设备回执 CMD_ACK</div></div>
      </header>
      <div class="bx-bd grid">
        <button type="button" class="cmd" :disabled="disabled" @click="c.run('mute', { duration_s: 60 }, '远程静音')">
          <Icon name="bell-off" :size="20" />
          <b>远程静音 60 s</b>
          <span>mute · 抑制设备本地声光报警</span>
        </button>
        <button type="button" class="cmd" :class="{ on: dacOn }" :disabled="disabled" @click="c.run('set_dac', { enabled: !dacOn }, dacOn ? '切回实采' : 'DAC 自测')">
          <Icon name="chip" :size="20" />
          <b>{{ dacOn ? '切回真实采集' : '切换 DAC 自测' }}</b>
          <span>set_dac · {{ dacOn ? '当前为自测波形' : '输出标准自测心电' }}</span>
        </button>
      </div>
    </section>

    <!-- 双网策略 -->
    <section class="box">
      <header class="bx-hd">
        <span class="bx-ico"><Icon name="swap" :size="17" /></span>
        <div class="grow">
          <b>双网链路策略</b>
          <div class="sub">set_net · 当前链路 {{ net === 'wifi' ? 'WiFi' : '4G' }} · {{ NET_POLICY[policy]?.hint }}</div>
        </div>
      </header>
      <div class="bx-bd">
        <div class="policies">
          <button
            v-for="[k, p] in policies"
            :key="k"
            type="button"
            class="pol"
            :class="{ 'is-on': policy === k }"
            :disabled="disabled || policy === k"
            @click="c.run('set_net', { policy: k }, `切换策略「${p.label}」`)"
          >
            <b>{{ p.label }}</b>
            <span>{{ p.hint }}</span>
          </button>
        </div>
      </div>
    </section>

    <!-- 最近指令回执 -->
    <section class="box">
      <header class="bx-hd">
        <span class="bx-ico"><Icon name="check" :size="17" /></span>
        <div class="grow"><b>最近指令回执</b><div class="sub">WS cmd_update 实时推送</div></div>
      </header>
      <div class="bx-bd">
        <div v-if="!recent.length" class="empty small">暂无指令 · 下发后此处实时显示 RTT 与执行结果</div>
        <div v-for="m in recent" :key="m.cmd_id" class="cmd-row" :class="m.status">
          <span class="mono tnum time">{{ fmtClock(m.acked_at_ms ?? m.sent_at_ms) }}</span>
          <span class="op mono">#{{ m.cmd_id }} {{ m.op }}</span>
          <span class="grow ellipsis msg" :title="m.message">{{ m.message || m.status }}</span>
          <span v-if="m.rtt_ms != null" class="mono tnum rtt">{{ m.rtt_ms }} ms</span>
          <span class="tag" :class="m.status === 'acked' ? 'tag--good' : m.status === 'sent' || m.status === 'queued' ? 'tag--warn' : 'tag--high'">
            {{ m.status }}
          </span>
        </div>
      </div>
    </section>

    <p class="foot dim2">
      {{ c.canManage.value ? '当前账号具备管理权限（owner / manager），可直接下发远程指令。' : '当前账号为只读查看权限（viewer），远程控制按钮已禁用。' }}
    </p>
  </div>
</template>

<style scoped>
.quick {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.notice {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border-radius: var(--r-md);
  font-size: 12.5px;
}

.notice.warn {
  color: var(--amber);
  background: var(--amber-a08);
  border: 1px solid var(--amber-a30);
}

.box {
  border: 1px solid var(--line-1);
  border-radius: var(--r-md);
  background: var(--bg-2);
}

.bx-hd {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 10px 12px 8px;
}

.bx-ico {
  width: 30px;
  height: 30px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  color: var(--blue);
  background: var(--blue-a10);
  flex: 0 0 auto;
}

.bx-hd b {
  display: block;
  font-size: 13px;
}

.sub {
  font-size: 11.5px;
  color: var(--ink-3);
}

.bx-bd {
  padding: 0 12px 12px;
}

.inline {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--ink-3);
  white-space: nowrap;
}

.sel {
  height: 30px;
  padding: 0 26px 0 8px;
  background-position: right 6px center;
}

.end {
  justify-content: flex-end;
}

.dim2 {
  font-size: 11px;
  color: var(--ink-4);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.cmd {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 11px 12px;
  border-radius: var(--r-md);
  border: 1px solid var(--line-2);
  background: var(--bg-1);
  color: var(--ink-2);
  text-align: left;
  transition:
    border-color 0.15s var(--ease),
    background-color 0.15s var(--ease);
}

.cmd > :deep(.icon) {
  color: var(--ecg);
  margin-bottom: 4px;
}

.cmd.on > :deep(.icon) {
  color: var(--cyan);
}

.cmd b {
  font-size: 13px;
  color: var(--ink-1);
}

.cmd span {
  font-size: 11.5px;
  color: var(--ink-3);
}

.cmd:hover:not(:disabled) {
  border-color: var(--line-3);
  background: var(--bg-3);
}

.cmd:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.policies {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.pol {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 9px 10px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line-2);
  background: var(--bg-1);
  text-align: left;
}

.pol b {
  font-size: 12.5px;
  color: var(--ink-1);
}

.pol span {
  font-size: 11px;
  color: var(--ink-3);
  line-height: 1.4;
}

.pol:hover:not(:disabled) {
  border-color: var(--line-3);
}

.pol.is-on {
  border-color: var(--ecg-a28);
  background: var(--ecg-a08);
  cursor: default;
}

.pol.is-on b {
  color: var(--ecg);
}

.pol:disabled:not(.is-on) {
  opacity: 0.5;
}

.small {
  min-height: 44px;
  padding: 10px;
  font-size: 12px;
}

.cmd-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 2px;
  font-size: 12px;
  border-top: 1px solid var(--line-1);
}

.cmd-row:first-of-type {
  border-top: 0;
}

.time {
  color: var(--ink-3);
}

.op {
  color: var(--ink-1);
  font-size: 12px;
  white-space: nowrap;
}

.msg {
  color: var(--ink-2);
  font-size: 12px;
}

.rtt {
  color: var(--ink-2);
}

.foot {
  font-size: 12px;
}
</style>
