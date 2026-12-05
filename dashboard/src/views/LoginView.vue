<script setup>
/* 账号登录 / 注册页（/#/login · API_CONTRACT v2 §2.2）
   · 精致临床深色居中卡片，支持「登录 / 注册」Tab 切换（注册开关读取 GET /api/auth/config）
   · 提供「一键进入演示模式（免登录体验）」按钮 */
import { onMounted, reactive, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Icon from '../components/ui/Icon.vue'
import { api } from '../api/index'
import { saveAuth } from '../api/auth'
import { refreshDevices, switchMode } from '../stores/boot'
import { state } from '../stores/registry'
import { redirectHome } from '../router'
import { toast } from '../stores/toast'

const route = useRoute()
const router = useRouter()

const tab = ref('login') // 'login' | 'register'
const allowRegister = ref(true)
const configLoaded = ref(false)
const backendDown = ref(false)
const busy = ref(false)
const err = ref('')

const loginForm = reactive({ username: '', password: '' })
const regForm = reactive({ username: '', display_name: '', password: '', confirm: '' })

onMounted(async () => {
  if (state.mode === 'demo') return
  try {
    const cfg = await api.authConfig()
    allowRegister.value = cfg?.allow_register !== false
    backendDown.value = false
  } catch {
    backendDown.value = true
  } finally {
    configLoaded.value = true
  }
})

async function onAuthSuccess(res, welcome) {
  saveAuth(res, { persist: true })
  state.backend = 'ok'
  try {
    await refreshDevices()
  } catch {
    /* 设备刷新失败仍允许进入 */
  }
  toast(welcome, { type: 'success', title: `欢迎，${res?.user?.display_name || res?.user?.username}` })
  const redir = typeof route.query.redirect === 'string' && route.query.redirect.startsWith('/') ? route.query.redirect : null
  if (redir && redir !== '/login') router.replace(redir)
  else router.replace(redirectHome())
}

async function submitLogin() {
  if (busy.value) return
  err.value = ''
  const u = loginForm.username.trim()
  const p = loginForm.password
  if (!u || !p) {
    err.value = '请输入用户名与密码'
    return
  }
  busy.value = true
  try {
    const res = await api.login(u, p)
    await onAuthSuccess(res, '账号登录成功')
  } catch (e) {
    err.value = e?.status === 401 ? '用户名或密码错误' : e?.message || '登录失败'
  } finally {
    busy.value = false
  }
}

async function submitRegister() {
  if (busy.value) return
  err.value = ''
  const u = regForm.username.trim()
  const dn = regForm.display_name.trim()
  if (!/^[a-zA-Z0-9_]{3,32}$/.test(u)) {
    err.value = '用户名需为 3~32 位字母、数字或下划线'
    return
  }
  if (regForm.password.length < 6) {
    err.value = '密码长度不能少于 6 位'
    return
  }
  if (regForm.password !== regForm.confirm) {
    err.value = '两次输入的密码不一致'
    return
  }
  busy.value = true
  try {
    const res = await api.register({
      username: u,
      password: regForm.password,
      display_name: dn || u,
    })
    await onAuthSuccess(res, '账号注册成功，已自动登录')
  } catch (e) {
    err.value = e?.status === 409 ? '该用户名已被注册，请换一个用户名' : e?.message || '注册失败'
  } finally {
    busy.value = false
  }
}

function enterDemo() {
  switchMode('demo', '/monitor/ecg-01')
}
</script>

<template>
  <div class="login-page">
    <div class="grid-bg" aria-hidden="true" />
    <main class="login-card rise-in">
      <header class="head">
        <div class="logo">
          <svg viewBox="0 0 40 40" width="34" height="34" aria-hidden="true">
            <path
              d="M3 21h8l3.5-10 5.5 18 4-12 2.2 4H37"
              fill="none"
              stroke="#2ee66b"
              stroke-width="2.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </div>
        <div>
          <h1>ECG-IoT 远程监护平台</h1>
          <p class="sub">STM32F429 多模态心电监护 · 实时波形 · 报警规则与家人共享</p>
        </div>
      </header>

      <div v-if="backendDown" class="warn-bar">
        <Icon name="cloud-off" :size="15" />
        <span>未检测到后端服务（/api），您可先点击下方进入「内置演示模式」完整体验。</span>
      </div>

      <div class="tabs" role="tablist">
        <button type="button" role="tab" :class="{ 'is-on': tab === 'login' }" :aria-selected="tab === 'login'" @click="(tab = 'login'), (err = '')">
          <Icon name="user" :size="15" />账号登录
        </button>
        <button
          v-if="allowRegister"
          type="button"
          role="tab"
          :class="{ 'is-on': tab === 'register' }"
          :aria-selected="tab === 'register'"
          @click="(tab = 'register'), (err = '')"
        >
          <Icon name="plus" :size="15" />注册账号
        </button>
      </div>

      <!-- 登录 -->
      <form v-if="tab === 'login'" class="form" @submit.prevent="submitLogin">
        <div class="field">
          <label for="l-user">用户名</label>
          <input id="l-user" v-model="loginForm.username" class="input" type="text" autocomplete="username" placeholder="请输入用户名（如 admin / alice）" />
        </div>
        <div class="field">
          <label for="l-pass">密码</label>
          <input id="l-pass" v-model="loginForm.password" class="input" type="password" autocomplete="current-password" placeholder="请输入账号密码" />
        </div>

        <p v-if="err" class="err-box"><Icon name="alert" :size="15" /> {{ err }}</p>

        <button type="submit" class="btn btn--primary btn--lg submit-btn" :disabled="busy">
          <Icon v-if="busy" name="refresh" :size="16" class="spin" />
          <Icon v-else name="shield-check" :size="16" />
          登录监护工作站
        </button>
      </form>

      <!-- 注册 -->
      <form v-else class="form" @submit.prevent="submitRegister">
        <div class="field">
          <label for="r-user">用户名（3~32 位字母/数字/下划线）</label>
          <input id="r-user" v-model="regForm.username" class="input mono" type="text" autocomplete="username" placeholder="例如 alice" />
        </div>
        <div class="field">
          <label for="r-dn">显示名称（可选）</label>
          <input id="r-dn" v-model="regForm.display_name" class="input" type="text" maxlength="32" placeholder="如：张女士 / 李医生" />
        </div>
        <div class="row-2">
          <div class="field">
            <label for="r-pass">密码（≥ 6 位）</label>
            <input id="r-pass" v-model="regForm.password" class="input" type="password" autocomplete="new-password" placeholder="至少 6 位" />
          </div>
          <div class="field">
            <label for="r-cfm">确认密码</label>
            <input id="r-cfm" v-model="regForm.confirm" class="input" type="password" autocomplete="new-password" placeholder="再次输入" />
          </div>
        </div>

        <p v-if="err" class="err-box"><Icon name="alert" :size="15" /> {{ err }}</p>

        <button type="submit" class="btn btn--primary btn--lg submit-btn" :disabled="busy">
          <Icon v-if="busy" name="refresh" :size="16" class="spin" />
          <Icon v-else name="check" :size="16" />
          创建账号并登录
        </button>
      </form>

      <div v-if="configLoaded && !allowRegister" class="reg-off">
        <Icon name="info" :size="14" /> 当前站点已关闭自助注册，请联系管理员分配账号。
      </div>

      <div class="divider"><span>或免登录直接体验</span></div>

      <button type="button" class="btn btn--lg demo-btn" @click="enterDemo">
        <Icon name="flask" :size="17" />
        一键进入演示模式（免登录体验）
      </button>

      <footer class="foot">
        <span>内置 4 床位多模态仿真 · 支持体验设备共享、临时只读链接、规则引擎与 Webhook 推送</span>
      </footer>
    </main>
  </div>
</template>

<style scoped>
.login-page {
  height: 100%;
  min-height: 100%;
  overflow: auto;
  display: grid;
  place-items: center;
  padding: 24px 16px;
  position: relative;
  background:
    radial-gradient(920px 520px at 50% -10%, rgba(46, 230, 107, 0.12), transparent 65%),
    radial-gradient(700px 440px at 85% 110%, rgba(51, 140, 237, 0.1), transparent 65%),
    var(--bg-0);
}

.grid-bg {
  position: fixed;
  inset: 0;
  pointer-events: none;
  background-image:
    linear-gradient(rgba(154, 184, 220, 0.04) 1px, transparent 1px),
    linear-gradient(90deg, rgba(154, 184, 220, 0.04) 1px, transparent 1px);
  background-size: 32px 32px;
}

.login-card {
  position: relative;
  z-index: 1;
  width: 100%;
  max-width: 440px;
  padding: 26px 26px 22px;
  border-radius: var(--r-lg);
  background: var(--bg-1);
  border: 1px solid var(--line-2);
  box-shadow: var(--shadow-2);
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.head {
  display: flex;
  align-items: center;
  gap: 14px;
}

.logo {
  width: 52px;
  height: 52px;
  border-radius: 13px;
  background: var(--bg-2);
  border: 1px solid var(--ecg-a28);
  box-shadow: 0 0 22px var(--ecg-a08);
  display: grid;
  place-items: center;
  flex: 0 0 auto;
}

.head h1 {
  font-size: 18px;
  font-weight: 700;
  letter-spacing: 0.01em;
}

.sub {
  font-size: 12px;
  font-weight: 400;
  color: var(--ink-3);
  margin-top: 3px;
}

.warn-bar {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 11px;
  border-radius: var(--r-sm);
  color: var(--amber);
  background: var(--amber-a08);
  border: 1px solid var(--amber-a30);
  font-size: 12px;
  line-height: 1.5;
}

.tabs {
  display: flex;
  gap: 6px;
  padding: 4px;
  border-radius: var(--r-md);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}

.tabs button {
  flex: 1 1 0;
  height: 36px;
  border-radius: var(--r-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-3);
  transition: all 0.15s var(--ease);
}

.tabs button:hover {
  color: var(--ink-1);
}

.tabs button.is-on {
  background: var(--bg-4);
  color: var(--ink-1);
  box-shadow: 0 1px 0 rgba(255, 255, 255, 0.06) inset;
}

.form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.form .input {
  height: 38px;
}

.row-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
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

.submit-btn {
  width: 100%;
  margin-top: 4px;
  font-weight: 600;
}

.reg-off {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ink-3);
}

.divider {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 11.5px;
  color: var(--ink-4);
}

.divider::before,
.divider::after {
  content: '';
  flex: 1 1 auto;
  height: 1px;
  background: var(--line-1);
}

.demo-btn {
  width: 100%;
  color: var(--cyan);
  background: var(--cyan-a10);
  border-color: var(--cyan-a32);
  font-weight: 600;
}

.demo-btn:hover {
  background: var(--cyan-a18);
  border-color: var(--cyan);
}

.foot {
  text-align: center;
  font-size: 11.5px;
  color: var(--ink-4);
  line-height: 1.5;
}

@media (max-width: 480px) {
  .row-2 {
    grid-template-columns: 1fr;
  }
}
</style>
