<script setup>
/* 新建 / 编辑通用 HTTP 通知通道弹窗（哪吒探针风格 · API_CONTRACT v2 §5）
   · 顶部一键渠道预设按钮（Bark / 企业微信 / 飞书 / 钉钉 / Telegram / PushPlus / 自定义 Webhook）
   · 表单：名称、启用、URL、Method (GET/POST/PUT)、Type (json/form/text)、Headers JSON、Body 模板、TLS 校验
   · 可点击快速插入的 #TITLE# / #MESSAGE# / #BED_NAME# / #HR# 等 20 个保留字标签栏 */
import { computed, reactive, ref, watch } from 'vue'
import Modal from '../ui/Modal.vue'
import Icon from '../ui/Icon.vue'
import { DEFAULT_NOTIFY_PRESETS, PLACEHOLDERS } from '../../core/alerts'

const props = defineProps({
  show: { type: Boolean, default: false },
  initial: { type: Object, default: null },
  presets: { type: Array, default: () => [] },
  placeholders: { type: Array, default: () => [] },
  busy: { type: Boolean, default: false },
})
const emit = defineEmits(['close', 'save'])

const isEdit = computed(() => props.initial?.id != null)
const err = ref('')
const activeTip = ref('')
const activeField = ref('request_body') // 'url' | 'request_headers' | 'request_body'
const urlEl = ref(null)
const hdrEl = ref(null)
const bodyEl = ref(null)

const presetList = computed(() => (props.presets.length ? props.presets : DEFAULT_NOTIFY_PRESETS))
const tagList = computed(() => {
  if (props.placeholders.length) {
    return props.placeholders.map((p) => ({
      tag: p.tag ?? p.key ?? p.name,
      label: p.label ?? p.desc ?? p.description ?? '',
    }))
  }
  return PLACEHOLDERS
})

const form = reactive({
  name: '',
  preset_key: 'webhook',
  enabled: true,
  url: '',
  request_method: 'POST',
  request_type: 'json',
  headers_text: '{}',
  request_body: '',
  verify_tls: true,
})

watch(
  () => [props.show, props.initial],
  ([open]) => {
    if (!open) return
    err.value = ''
    activeTip.value = ''
    const src = props.initial
    if (src) {
      form.name = src.name ?? ''
      form.preset_key = src.preset_key ?? 'webhook'
      form.enabled = src.enabled !== false
      form.url = src.url ?? ''
      form.request_method = src.request_method ?? 'POST'
      form.request_type = src.request_type ?? 'json'
      form.headers_text =
        src.request_headers && Object.keys(src.request_headers).length ? JSON.stringify(src.request_headers, null, 2) : '{}'
      form.request_body = src.request_body ?? ''
      form.verify_tls = src.verify_tls !== false
      activeField.value = form.request_method === 'GET' ? 'url' : 'request_body'
    } else {
      applyPreset(presetList.value[0])
    }
  },
  { immediate: true },
)

function applyPreset(p) {
  if (!p) return
  const key = p.key ?? p.preset_key ?? 'webhook'
  const prevNames = new Set(presetList.value.map((x) => x.name))
  if (!form.name.trim() || prevNames.has(form.name.trim())) {
    form.name = p.name ?? key
  }
  form.preset_key = key
  form.url = p.url ?? ''
  form.request_method = p.request_method ?? 'POST'
  form.request_type = p.request_type ?? 'json'
  const hdrs = p.request_headers ?? {}
  form.headers_text = Object.keys(hdrs).length ? JSON.stringify(hdrs, null, 2) : '{}'
  form.request_body = typeof p.request_body === 'string' ? p.request_body : p.request_body ? JSON.stringify(p.request_body, null, 2) : ''
  form.verify_tls = p.verify_tls !== false
  activeTip.value = p.tip ?? p.description ?? ''
  activeField.value = form.request_method === 'GET' ? 'url' : 'request_body'
}

function insertTag(tag) {
  const f = activeField.value
  const map = { url: urlEl.value, request_headers: hdrEl.value, request_body: bodyEl.value }
  const fieldKey = f === 'request_headers' ? 'headers_text' : f
  const el = map[f]
  const cur = String(form[fieldKey] ?? '')
  if (el && typeof el.selectionStart === 'number') {
    const start = el.selectionStart
    const end = el.selectionEnd ?? start
    form[fieldKey] = cur.slice(0, start) + tag + cur.slice(end)
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(start + tag.length, start + tag.length)
    })
  } else {
    form[fieldKey] = cur + tag
  }
}

function submit() {
  err.value = ''
  if (!form.name.trim()) {
    err.value = '请填写通知通道名称'
    return
  }
  if (!/^https?:\/\/.+/i.test(form.url.trim())) {
    err.value = '请输入以 http:// 或 https:// 开头的有效 URL'
    return
  }
  let parsedHeaders = {}
  const rawH = form.headers_text.trim()
  if (rawH) {
    try {
      const obj = JSON.parse(rawH)
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        err.value = '自定义 Headers 必须是 JSON 对象（例如 {"Authorization": "Bearer xxx"}）'
        return
      }
      parsedHeaders = obj
    } catch (e) {
      err.value = `Headers JSON 格式错误：${e.message}`
      return
    }
  }
  emit('save', {
    id: props.initial?.id ?? undefined,
    name: form.name.trim(),
    preset_key: form.preset_key || 'webhook',
    enabled: !!form.enabled,
    url: form.url.trim(),
    request_method: form.request_method,
    request_type: form.request_type,
    request_headers: parsedHeaders,
    request_body: form.request_method === 'GET' ? '' : form.request_body,
    verify_tls: !!form.verify_tls,
  })
}
</script>

<template>
  <Modal :show="show" :title="isEdit ? '编辑 HTTP 通知通道' : '新建通用 HTTP 通知通道'" subtitle="参考哪吒探针推送模式 · 支持任意 Webhook / 群机器人 / Bark / Telegram" width="780px" @close="emit('close')">
    <template #icon>
      <span class="ce-ico"><Icon name="radio" :size="19" /></span>
    </template>

    <div class="col gap-12">
      <!-- 一键渠道预设栏 -->
      <div class="preset-wrap">
        <div class="p-lbl">一键填充渠道模板：</div>
        <div class="chips">
          <button
            v-for="p in presetList"
            :key="p.key ?? p.preset_key"
            type="button"
            class="chip"
            :class="{ 'is-on': form.preset_key === (p.key ?? p.preset_key) }"
            @click="applyPreset(p)"
          >
            {{ p.name }}
          </button>
        </div>
        <p v-if="activeTip" class="tip"><Icon name="info" :size="14" /> {{ activeTip }}</p>
      </div>

      <!-- 名称 + 启用 + TLS -->
      <div class="grid-top">
        <div class="field grow">
          <label>通道名称 <em class="req">*</em></label>
          <input v-model="form.name" class="input" type="text" maxlength="48" placeholder="如：家人 Bark 紧急推送" />
        </div>
        <div class="field">
          <label>请求方法</label>
          <select v-model="form.request_method" class="select">
            <option value="GET">GET</option>
            <option value="POST">POST</option>
            <option value="PUT">PUT</option>
          </select>
        </div>
        <div class="field">
          <label>请求类型</label>
          <select v-model="form.request_type" class="select" :disabled="form.request_method === 'GET'">
            <option value="json">JSON (application/json)</option>
            <option value="form">Form (x-www-form-urlencoded)</option>
            <option value="text">Text (text/plain)</option>
          </select>
        </div>
      </div>

      <!-- URL -->
      <div class="field">
        <label>请求 URL（支持 #TITLE# / #MESSAGE# 等占位符，后端自动 URL 编码）<em class="req">*</em></label>
        <input
          ref="urlEl"
          v-model="form.url"
          class="input mono"
          type="text"
          placeholder="https://api.day.app/YOUR_KEY/#TITLE#/#MESSAGE#?group=ECG监护"
          @focus="activeField = 'url'"
        />
      </div>

      <!-- 保留字快速插入栏 -->
      <div class="tag-box">
        <div class="tb-hd">
          <b>保留字占位符（点击插入到当前焦点：{{ activeField === 'url' ? 'URL' : activeField === 'request_headers' ? 'Headers' : 'Body 模板' }}）</b>
          <span>URL 自动 URL 编码 · JSON Body 自动字符串转义</span>
        </div>
        <div class="tag-bar">
          <button v-for="t in tagList" :key="t.tag" type="button" class="tag-pill mono" :title="t.label" @click="insertTag(t.tag)">
            {{ t.tag }} <em>{{ t.label }}</em>
          </button>
        </div>
      </div>

      <!-- Headers & Body -->
      <div class="grid-hb">
        <div class="field">
          <label>自定义 Headers（JSON 对象）</label>
          <textarea
            ref="hdrEl"
            v-model="form.headers_text"
            class="textarea mono code-ta"
            rows="6"
            placeholder='{"Authorization": "Bearer YOUR_TOKEN"}'
            @focus="activeField = 'request_headers'"
          />
        </div>
        <div class="field">
          <label>请求 Body 模板（{{ form.request_method === 'GET' ? 'GET 请求不使用 Body' : form.request_type.toUpperCase() }}）</label>
          <textarea
            ref="bodyEl"
            v-model="form.request_body"
            class="textarea mono code-ta"
            rows="6"
            :disabled="form.request_method === 'GET'"
            placeholder='{"title": "#TITLE#", "content": "#MESSAGE#"}'
            @focus="activeField = 'request_body'"
          />
        </div>
      </div>

      <!-- 开关行 -->
      <div class="row wrap gap-16">
        <label class="sw-row">
          <button type="button" class="switch" :class="{ 'is-on': form.enabled }" role="switch" :aria-checked="form.enabled" @click="form.enabled = !form.enabled" />
          <span>启用该通知通道</span>
        </label>
        <label class="sw-row">
          <button type="button" class="switch" :class="{ 'is-on': form.verify_tls }" role="switch" :aria-checked="form.verify_tls" @click="form.verify_tls = !form.verify_tls" />
          <span>校验 HTTPS TLS 证书（内网自签证书可关闭）</span>
        </label>
      </div>

      <p v-if="err" class="err-box"><Icon name="alert" :size="15" /> {{ err }}</p>
    </div>

    <template #footer>
      <button type="button" class="btn" @click="emit('close')">取消</button>
      <button type="button" class="btn btn--primary" :disabled="busy" @click="submit">
        <Icon v-if="busy" name="refresh" :size="15" class="spin" />
        <Icon v-else name="check" :size="15" />
        {{ isEdit ? '保存通道配置' : '创建通知通道' }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.ce-ico {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: var(--cyan);
  background: var(--cyan-a10);
  border: 1px solid var(--cyan-a32);
}

.req {
  font-style: normal;
  color: var(--red);
}

.preset-wrap {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--r-md);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}

.p-lbl {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
}

.tip {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 12px;
  font-weight: 400;
  color: var(--info);
  line-height: 1.5;
}

.grid-top {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 110px 210px;
  gap: 10px;
}

.tag-box {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px;
  border-radius: var(--r-md);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}

.tb-hd {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.tb-hd b {
  font-size: 12px;
  color: var(--ink-2);
}

.tb-hd span {
  font-size: 11px;
  color: var(--ink-4);
}

.tag-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.tag-pill {
  height: 24px;
  padding: 0 8px;
  border-radius: 12px;
  font-size: 11px;
  background: var(--bg-1);
  border: 1px solid var(--line-2);
  color: #9cc7ff;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  transition: all 0.12s var(--ease);
}

.tag-pill em {
  font-family: var(--font);
  font-style: normal;
  color: var(--ink-3);
  font-size: 10.5px;
}

.tag-pill:hover {
  border-color: var(--cyan);
  background: var(--cyan-a10);
  color: var(--cyan);
}

.grid-hb {
  display: grid;
  grid-template-columns: 0.85fr 1.35fr;
  gap: 10px;
}

.code-ta {
  font-size: 12px;
  line-height: 1.5;
  background: var(--plot);
}

.sw-row {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--ink-2);
  cursor: pointer;
}

.err-box {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--r-sm);
  background: var(--red-a08);
  border: 1px solid var(--red-a32);
  color: var(--red);
  font-size: 12.5px;
}

@media (max-width: 700px) {
  .grid-top,
  .grid-hb {
    grid-template-columns: 1fr;
  }
}
</style>
