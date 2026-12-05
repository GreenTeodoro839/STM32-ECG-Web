<script setup>
/* 演练控制台（仅演示模式）：心律 / 安全 / 通信与存储 / 远程下发闭环 / 连环演练
   位于左侧（导航栏右侧），与右侧医护控制抽屉互不遮挡 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Icon from '../ui/Icon.vue'
import { ui, openDrawer } from '../../stores/ui'
import { state } from '../../stores/registry'
import { getDemo, RHYTHM_MODES } from '../../demo/engine'
import { toast } from '../../stores/toast'
import { fmtClock } from '../../core/format'

const eng = getDemo()
const KEY = 'ecg.demo_target'
const target = ref((() => {
  try {
    const v = sessionStorage.getItem(KEY)
    return v && state.order.includes(v) ? v : state.order[0] ?? 'ecg-01'
  } catch {
    return 'ecg-01'
  }
})())
watch(target, (v) => {
  try {
    sessionStorage.setItem(KEY, v)
  } catch {
    /* 忽略 */
  }
})

const RHY = Object.entries(RHYTHM_MODES)
const st = ref(null)
const log = ref([])
let timer = 0

function poll() {
  st.value = eng.describe(target.value)
  log.value = eng.log.slice(0, 14)
}
onMounted(() => {
  poll()
  timer = setInterval(poll, 300)
})
onBeforeUnmount(() => clearInterval(timer))
watch(target, poll)

function act(fn, ok) {
  try {
    fn()
    if (ok) toast(ok, { type: 'info', ttl: 3200, title: `演练 · ${state.devices[target.value]?.bed_name ?? target.value}` })
  } catch (e) {
    toast(e?.message || '演练操作失败', { type: 'error' })
  }
}

function outage() {
  act(() => eng.outage(target.value, 20), '断网开始：观察波形缺口、顶栏 SDRAM 胶囊与历史曲线缺口填平')
}

function demoConfig() {
  act(() => {
    eng.putConfig(target.value, { thr_low: 60, thr_high: 100 })
    toast('期望配置已下发：约 80 ms RTT → STM32 写入 24C02 → 状态变为「已落盘同步」', { type: 'info', title: '远程下发闭环演示' })
  })
}

const bedName = computed(() => state.devices[target.value]?.bed_name ?? target.value)
</script>

<template>
  <Teleport to="body">
    <div v-if="ui.demo" class="dc-overlay" @mousedown.self="ui.demo = false" />
    <aside class="console" :class="{ open: ui.demo }" :aria-hidden="!ui.demo" :inert="!ui.demo" aria-label="演练控制台">
      <header class="dc-hd">
        <span class="dc-ico"><Icon name="flask" :size="18" /></span>
        <div class="grow">
          <b>演练控制台</b>
          <div class="sub">内置 4 床位多模态仿真引擎 · 不连接后端</div>
        </div>
        <button type="button" class="icon-btn" aria-label="关闭演练控制台" @click="ui.demo = false"><Icon name="x" :size="18" /></button>
      </header>

      <div class="dc-target">
        <label for="demo-target">演练目标床位</label>
        <select id="demo-target" v-model="target" class="input">
          <option v-for="d in state.order" :key="d" :value="d">{{ state.devices[d]?.bed_name ?? d }}</option>
        </select>
      </div>

      <div class="dc-body">
        <!-- 心律场景 -->
        <section class="sec">
          <h4><span class="n">1</span>心律场景</h4>
          <div class="grid2">
            <button
              v-for="[k, l] in RHY"
              :key="k"
              type="button"
              class="sc"
              :class="{ 'is-on': st?.rhythm === k }"
              :title="l"
              @click="act(() => eng.setRhythm(target, k), l)"
            >
              {{ l.replace(/（.*）/, '') }}
            </button>
          </div>
          <button type="button" class="sc wide" :class="{ 'is-on': st?.hum }" @click="act(() => eng.setHum(target, !st?.hum))">
            <Icon name="zap" :size="15" />
            {{ st?.hum ? '关闭 50 Hz 工频干扰' : '开启 50 Hz 工频干扰' }}
            <em>对比频谱图陷波开关效果</em>
          </button>
        </section>

        <!-- 安全场景 -->
        <section class="sec">
          <h4><span class="n">2</span>安全场景</h4>
          <div class="grid2">
            <button type="button" class="sc danger" :disabled="st?.sos" @click="act(() => eng.triggerSos(target), 'SOS 已触发：点击横幅「确认并安抚」演示双向闭环')">
              <Icon name="siren" :size="16" />触发物理 SOS<em>演示安抚闭环</em>
            </button>
            <button type="button" class="sc danger" :disabled="st?.fall" @click="act(() => eng.triggerFall(target))">
              <Icon name="alert" :size="16" />触发跌倒事件<em>ECG + 加速度双轨回放</em>
            </button>
            <button type="button" class="sc" :disabled="st?.artifact" @click="act(() => eng.triggerArtifact(target, 8))">
              <Icon name="activity" :size="16" />触发体动伪影
            </button>
            <button type="button" class="sc" @click="act(() => eng.triggerSymptom(target))">
              <Icon name="tag" :size="16" />患者症状打标
            </button>
            <button type="button" class="sc wide" @click="act(() => eng.triggerHighTemp(target, 90))">
              <Icon name="thermometer" :size="16" />触发高温预警<em>34.2°C · 热应激 38.5°C</em>
            </button>
          </div>
        </section>

        <!-- 通信与存储 -->
        <section class="sec">
          <h4><span class="n">3</span>通信与存储</h4>
          <div class="grid2">
            <button type="button" class="sc" :disabled="st && !st.online" @click="act(() => eng.switchNet(target), '已切换链路：查看顶栏胶囊与事件流 net_switch')">
              <Icon name="swap" :size="16" />{{ st?.net === 'wifi' ? 'WiFi → 4G 切换' : '4G → WiFi 回切' }}
            </button>
            <button type="button" class="sc cyan" :disabled="st && (!st.online || st.syncing)" @click="outage">
              <Icon name="chip" :size="16" />断网 20 s → SDRAM 补传
            </button>
          </div>
          <div v-if="st && (st.outageLeft > 0 || st.syncing)" class="state tnum" :class="{ sync: st.syncing }">
            <Icon :name="st.syncing ? 'chip' : 'cloud-off'" :size="15" :class="{ spin: st.syncing }" />
            <template v-if="st.outageLeft > 0">断网中 · 距重连 {{ st.outageLeft }} s · 数据持续写入 SDRAM（{{ st.pending }} 块）</template>
            <template v-else>已重连 · 补传中 {{ Math.round(st.sync_pct) }}% · 剩余 {{ st.pending }} 块 · 补传块不写入实时游标</template>
          </div>
        </section>

        <!-- 远程下发闭环 -->
        <section class="sec">
          <h4><span class="n">4</span>远程下发闭环</h4>
          <ol class="steps">
            <li><span class="n">1</span>修改期望配置（desired.cfg_ver +1）→ 状态「下发待确认」</li>
            <li><span class="n">2</span>CMD(set_cfg) 经链路下发，约 80 ms RTT</li>
            <li><span class="n">3</span>STM32 写入 24C02 EEPROM → CMD_ACK → 「已落盘同步」</li>
          </ol>
          <div class="row wrap">
            <button type="button" class="btn btn--sm" @click="openDrawer('config', target)"><Icon name="sliders" :size="14" />打开医护控制台</button>
            <button type="button" class="btn btn--sm btn--primary" @click="demoConfig">
              <Icon name="zap" :size="14" />一键演示：下发阈值 60–100
            </button>
          </div>
        </section>

        <!-- 连环演练 -->
        <section class="sec">
          <h4><span class="n">5</span>连环演练</h4>
          <p class="dim">按剧本依次演练：症状打标 → 心动过速 → 体动伪影 → 跌倒 → WiFi→4G → 断网补传（约 80 s）。</p>
          <button v-if="!st?.tour" type="button" class="btn btn--ecg wide-btn" @click="act(() => eng.tour(target))"><Icon name="play" :size="15" />开始连环演练</button>
          <button v-else type="button" class="btn wide-btn" @click="act(() => eng.stopTour(target))"><Icon name="pause" :size="15" />停止演练</button>
        </section>

        <!-- 演练日志 -->
        <section class="sec">
          <h4>演练日志</h4>
          <div v-if="!log.length" class="dim">尚无操作</div>
          <div v-for="(l, i) in log" :key="l.t + '-' + i" class="lg rise-in">
            <span class="tnum time">{{ fmtClock(l.t) }}</span>
            <span class="txt">{{ l.text }}</span>
          </div>
        </section>
      </div>
    </aside>
  </Teleport>
</template>

<style scoped>
.dc-overlay {
  position: fixed;
  inset: 0;
  z-index: 56;
  background: rgba(4, 7, 10, 0.45);
}

.console {
  position: fixed;
  top: 0;
  left: var(--sidenav-w);
  bottom: 0;
  z-index: 57;
  width: 392px;
  max-width: calc(100vw - var(--sidenav-w));
  background: var(--bg-1);
  border-right: 1px solid var(--cyan-a32);
  box-shadow: var(--shadow-2);
  display: flex;
  flex-direction: column;
  transform: translateX(-104%);
  visibility: hidden;
  transition:
    transform 0.26s var(--ease),
    visibility 0s linear 0.26s;
}

.console.open {
  transform: none;
  visibility: visible;
  transition: transform 0.26s var(--ease);
}

.dc-hd {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 12px 10px 14px;
  border-bottom: 1px solid var(--line-1);
}

.dc-hd b {
  display: block;
  font-size: 15px;
}

.sub {
  font-size: 11.5px;
  color: var(--ink-3);
}

.dc-ico {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: var(--cyan);
  background: var(--cyan-a10);
  border: 1px solid var(--cyan-a32);
  flex: 0 0 auto;
}

.dc-target {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--line-1);
  background: var(--bg-2);
}

.dc-target label {
  font-size: 12px;
  color: var(--ink-3);
  white-space: nowrap;
}

.dc-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 14px 16px;
}

.sec {
  padding: 12px 0;
  border-bottom: 1px solid var(--line-1);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.sec:last-child {
  border-bottom: 0;
}

.sec h4 {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--ink-1);
}

.n {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  display: inline-grid;
  place-items: center;
  font-size: 11px;
  font-weight: 700;
  color: var(--cyan);
  background: var(--cyan-a18);
  flex: 0 0 auto;
}

.grid2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.sc {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 8px 10px;
  min-height: 44px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line-2);
  background: var(--bg-2);
  color: var(--ink-1);
  font-size: 12.5px;
  font-weight: 600;
  text-align: left;
  line-height: 1.35;
  transition:
    border-color 0.15s var(--ease),
    background-color 0.15s var(--ease);
}

.sc :deep(.icon) {
  color: var(--blue);
  margin-bottom: 2px;
}

.sc em {
  font-style: normal;
  font-weight: 400;
  font-size: 11px;
  color: var(--ink-3);
}

.sc:hover:not(:disabled) {
  border-color: var(--line-3);
  background: var(--bg-3);
}

.sc.is-on {
  border-color: var(--cyan);
  background: var(--cyan-a10);
  box-shadow: 0 0 0 1px var(--cyan-a32) inset;
}

.sc.danger :deep(.icon) {
  color: var(--red);
}

.sc.cyan :deep(.icon) {
  color: var(--cyan);
}

.sc:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.wide {
  grid-column: 1 / -1;
  flex-direction: row;
  align-items: center;
  gap: 7px;
}

.wide-btn {
  width: 100%;
}

.state {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--r-sm);
  font-size: 12.5px;
  color: var(--amber);
  background: var(--amber-a08);
  border: 1px solid var(--amber-a30);
}

.state.sync {
  color: var(--cyan);
  background: var(--cyan-a10);
  border-color: var(--cyan-a32);
}

.steps {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12.5px;
  color: var(--ink-2);
}

.steps li {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  line-height: 1.5;
}

.steps .n {
  margin-top: 1px;
}

.dim {
  font-size: 12px;
  color: var(--ink-3);
  line-height: 1.6;
}

.lg {
  display: flex;
  gap: 10px;
  font-size: 12.5px;
  padding: 4px 0;
  border-top: 1px solid var(--line-1);
}

.lg:first-of-type {
  border-top: 0;
}

.time {
  color: var(--ink-4);
  flex: 0 0 auto;
}

.txt {
  color: var(--ink-2);
  word-break: break-word;
}

/* 手机端（无桌面侧边导航）：控制台占满屏宽 */
@media (max-width: 767px) {
  .console {
    left: 0;
    width: 100vw;
    max-width: 100vw;
  }
}
</style>
