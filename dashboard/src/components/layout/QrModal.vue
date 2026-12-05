<script setup>
/* 手机扫码弹窗：生成当前床位手机端值班视图 /#/m/:id 的二维码
   qrcode 库按需加载（仅在打开弹窗时下载），手机端路由与首屏不背这个包 */
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import Modal from '../ui/Modal.vue'
import Icon from '../ui/Icon.vue'
import { ui } from '../../stores/ui'
import { state } from '../../stores/registry'
import { useCurrentDevice } from '../../composables/useCurrentDevice'
import { toast } from '../../stores/toast'

const BASE_KEY = 'ecg.qr_base'
const { id, snap } = useCurrentDevice()

const canvasEl = ref(null)
const err = ref('')
const editing = ref(false)
const saved = (() => {
  try {
    return localStorage.getItem(BASE_KEY) || ''
  } catch {
    return ''
  }
})()
const base = ref(saved || location.origin)

/* 演示模式下带上 ?mode=demo：手机扫码后同样进入内置演示引擎（否则会连真实后端）。
   用 URL 对象拼装，避免访问前缀带路径 / 查询串时拼出非法地址 */
const url = computed(() => {
  const raw = base.value.trim() || location.origin
  try {
    const u = new URL(raw)
    if (state.mode === 'demo') u.searchParams.set('mode', 'demo')
    else u.searchParams.delete('mode')
    u.hash = `/m/${id.value}`
    return u.toString()
  } catch {
    return `${raw.replace(/\/+$/, '')}${state.mode === 'demo' ? '/?mode=demo' : ''}/#/m/${id.value}`
  }
})

let lib = null
const loadQr = () => (lib ??= import('qrcode').then((m) => m.default ?? m))

async function draw() {
  err.value = ''
  await nextTick()
  const cv = canvasEl.value
  if (!cv) return
  try {
    const QRCode = await loadQr()
    if (!canvasEl.value) return // 弹窗已关闭
    await QRCode.toCanvas(cv, url.value, {
      width: 268,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#0a0f14', light: '#ffffff' },
    })
  } catch (e) {
    err.value = `二维码生成失败：${e?.message ?? e}`
  }
}

watch(
  () => ui.qr,
  (open) => {
    if (open) draw()
  },
)
watch(url, () => ui.qr && draw())
// 弹窗已处于打开状态时组件被重建（如开发期热更新）：补画一次
onMounted(() => {
  if (ui.qr) draw()
})

function saveBase() {
  editing.value = false
  try {
    if (base.value.trim() && base.value.trim() !== location.origin) localStorage.setItem(BASE_KEY, base.value.trim())
    else localStorage.removeItem(BASE_KEY)
  } catch {
    /* 忽略 */
  }
}

async function copy() {
  try {
    await navigator.clipboard.writeText(url.value)
    toast('手机端地址已复制', { type: 'success' })
  } catch {
    toast('复制失败，请手动选择地址复制', { type: 'warn' })
  }
}
</script>

<template>
  <Modal :show="ui.qr" title="手机扫码 · 值班视图" width="760px" :subtitle="`${snap?.bed_name ?? id} · 扫码后在手机上打开单手值守界面`" @close="ui.qr = false">
    <template #icon>
      <span class="qr-ico"><Icon name="qr" :size="20" /></span>
    </template>
    <div v-if="ui.qr" class="qr-body">
      <div class="qr-tile">
        <canvas ref="canvasEl" width="268" height="268" aria-label="手机端值班视图二维码" />
        <div v-if="err" class="qr-err">{{ err }}</div>
      </div>

      <div class="qr-side">
        <div class="field grow">
          <label>手机端访问地址</label>
          <div v-if="!editing" class="url-row">
            <code class="url mono">{{ url }}</code>
            <button type="button" class="icon-btn" title="修改访问地址（如局域网 IP）" aria-label="修改访问地址" @click="editing = true">
              <Icon name="sliders" :size="15" />
            </button>
          </div>
          <div v-else class="url-row">
            <input v-model="base" class="input mono" type="text" aria-label="访问地址前缀" @keydown.enter="saveBase" />
            <button type="button" class="btn btn--sm btn--primary" @click="saveBase">保存</button>
          </div>
        </div>
        <p class="hint">
          手机与监护工作站处于同一局域网即可直接访问。开发调试时若工作站以 localhost 打开，请把地址前缀改为本机局域网 IP（如 http://192.168.1.10:5173）。
        </p>
        <ul class="facts">
          <li><Icon name="check" :size="14" /> Hash 路由，任意静态托管下刷新零 404</li>
          <li><Icon name="check" :size="14" /> 使用您的账号登录，自动继承设备管理/只读权限</li>
          <li><Icon name="check" :size="14" /> SOS / 危急置顶，支持一键确认与安抚</li>
        </ul>
        <div class="row wrap">
          <button type="button" class="btn" @click="copy"><Icon name="copy" :size="15" />复制地址</button>
          <a class="btn" :href="url" target="_blank" rel="noopener"><Icon name="external" :size="15" />新窗口打开</a>
        </div>
      </div>
    </div>
  </Modal>
</template>

<style scoped>
.qr-ico {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: var(--ecg);
  background: var(--ecg-a08);
  border: 1px solid var(--ecg-a28);
}

.qr-body {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}

.qr-tile {
  position: relative;
  width: 292px;
  height: 292px;
  border-radius: var(--r-md);
  background: #fff;
  display: grid;
  place-items: center;
  box-shadow: 0 0 0 1px var(--line-1);
}

.qr-err {
  position: absolute;
  inset: auto 12px 12px;
  color: var(--red);
  font-size: 12px;
  text-align: center;
}

.qr-side {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.url-row {
  display: flex;
  gap: 6px;
  align-items: center;
  min-width: 0;
}

.url {
  flex: 1 1 auto;
  min-width: 0;
  height: 34px;
  line-height: 34px;
  padding: 0 10px;
  border-radius: var(--r-sm);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  color: var(--ink-1);
  font-size: 12.5px;
  user-select: all;
}

.hint {
  font-size: 12px;
  line-height: 1.6;
  color: var(--ink-3);
}

.facts {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12.5px;
  color: var(--ink-2);
}

.facts li {
  display: flex;
  align-items: center;
  gap: 7px;
}

.facts :deep(.icon) {
  color: var(--ecg);
}

a.btn {
  text-decoration: none;
}

@media (max-width: 620px) {
  .qr-body {
    grid-template-columns: minmax(0, 1fr);
    justify-items: center;
  }
}
</style>
