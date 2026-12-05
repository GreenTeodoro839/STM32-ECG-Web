<script setup>
/* 临时只读分享链接二维码弹窗（按需加载 qrcode 库） */
import { nextTick, ref, watch } from 'vue'
import Modal from '../ui/Modal.vue'
import Icon from '../ui/Icon.vue'
import { toast } from '../../stores/toast'

const props = defineProps({
  show: { type: Boolean, default: false },
  url: { type: String, default: '' },
  label: { type: String, default: '' },
  expiresText: { type: String, default: '' },
})
const emit = defineEmits(['close'])

const canvasEl = ref(null)
const err = ref('')
let lib = null
const loadQr = () => (lib ??= import('qrcode').then((m) => m.default ?? m))

async function draw() {
  err.value = ''
  await nextTick()
  const cv = canvasEl.value
  if (!cv || !props.url) return
  try {
    const QRCode = await loadQr()
    if (!canvasEl.value) return
    await QRCode.toCanvas(cv, props.url, {
      width: 248,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#0a0f14', light: '#ffffff' },
    })
  } catch (e) {
    err.value = `二维码生成失败：${e?.message ?? e}`
  }
}

watch(
  () => [props.show, props.url],
  ([open]) => {
    if (open) draw()
  },
  { immediate: true },
)

async function copy() {
  try {
    await navigator.clipboard.writeText(props.url)
    toast('分享链接已复制', { type: 'success' })
  } catch {
    toast('复制失败，请手动复制', { type: 'warn' })
  }
}
</script>

<template>
  <Modal :show="show" title="临时只读分享二维码" :subtitle="`${label || '临时链接'} · ${expiresText || '免登只读查看'}`" width="520px" @close="emit('close')">
    <template #icon>
      <span class="sq-ico"><Icon name="qr" :size="19" /></span>
    </template>

    <div v-if="show" class="sq-body">
      <div class="sq-tile">
        <canvas ref="canvasEl" width="248" height="248" aria-label="临时只读分享二维码" />
        <div v-if="err" class="sq-err">{{ err }}</div>
      </div>

      <code class="sq-url mono">{{ url }}</code>

      <p class="sq-tip">微信 / 浏览器扫码即可免登录实时查看该单床心电波形、体征与事件回放（严格只读，无法控制设备或确认报警，可随时吊销）。</p>

      <div class="row center wrap">
        <button type="button" class="btn btn--primary" @click="copy"><Icon name="copy" :size="15" />复制链接</button>
        <a class="btn" :href="url" target="_blank" rel="noopener"><Icon name="external" :size="15" />新窗口预览</a>
      </div>
    </div>
  </Modal>
</template>

<style scoped>
.sq-ico {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: var(--cyan);
  background: var(--cyan-a10);
  border: 1px solid var(--cyan-a32);
}

.sq-body {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}

.sq-tile {
  position: relative;
  width: 272px;
  height: 272px;
  border-radius: var(--r-md);
  background: #fff;
  display: grid;
  place-items: center;
  box-shadow: 0 0 0 1px var(--line-1);
}

.sq-err {
  position: absolute;
  inset: auto 10px 10px;
  color: var(--red);
  font-size: 12px;
}

.sq-url {
  width: 100%;
  padding: 8px 10px;
  border-radius: var(--r-sm);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
  color: var(--ink-1);
  font-size: 12px;
  word-break: break-all;
  user-select: all;
}

.sq-tip {
  font-size: 12px;
  color: var(--ink-3);
  text-align: center;
  line-height: 1.6;
}

a.btn {
  text-decoration: none;
}
</style>
