/* ==========================================================================
   应用启动：模式判定、账号鉴权恢复、心跳、后端探测、登出清理
   · initBootSync() 必须在 app.use(router) 之前同步执行，确保路由守卫拿到准确的 mode 与登录态
   · 演示模式（?mode=demo）：自动模拟 demo（owner）登录态并加载内置 4 床位
   ========================================================================== */
import { api } from '../api/index'
import { clearAuth, expireAuth, isAuthed, loadAuth, setDemoAuth, setUnauthorizedHandler } from '../api/auth'
import { applySnapshot, resetRegistry, setDeviceList, state } from './registry'
import { resetRuntimes } from './runtime'
import { evaluateAlarm, initSound, setScope, unlockAudio } from './alarm'
import { closeAllStreams, startMaintenance } from './streams'
import { closeDrawer, closeReplay } from './ui'
import { startDemo } from '../demo/engine'
import { toast } from './toast'
import { router } from '../router'

export function detectMode() {
  try {
    return new URLSearchParams(location.search).get('mode') === 'demo' ? 'demo' : 'live'
  } catch {
    return 'live'
  }
}

/** 一键切换演示/真实后端：带参重载并指定可选目标 Hash */
export function switchMode(mode, targetHash = null) {
  const u = new URL(location.href)
  if (mode === 'demo') {
    u.searchParams.set('mode', 'demo')
    if (targetHash) u.hash = targetHash
    else if (u.hash === '#/login' || u.hash.startsWith('#/login?')) u.hash = '/'
  } else {
    u.searchParams.delete('mode')
    if (targetHash) u.hash = targetHash
  }
  location.replace(u.toString())
}

let healthTimer = 0
let ticksStarted = false

export async function refreshDevices() {
  if (state.mode !== 'demo' && !isAuthed()) {
    resetRegistry()
    return []
  }
  const { devices } = await api.devices()
  const list = Array.isArray(devices) ? devices : []
  setDeviceList(list)
  return list
}

export function logoutSession({ reason = '', redirect = true } = {}) {
  closeAllStreams()
  closeDrawer()
  closeReplay()
  setScope([])
  resetRegistry()
  resetRuntimes()
  if (state.mode === 'demo') {
    clearAuth({ persist: false })
    if (redirect) switchMode('live', '#/login')
    return
  }
  clearAuth({ persist: true })
  if (reason) toast(reason, { type: 'warn', title: '身份认证' })
  if (redirect) {
    const cur = router.currentRoute.value
    if (cur.name !== 'login' && cur.name !== 'share') {
      router.replace({ name: 'login' })
    }
  }
}

async function checkBackend() {
  try {
    await api.health()
    if (state.backend !== 'ok') {
      state.backend = 'ok'
      if (isAuthed()) {
        try {
          await refreshDevices()
        } catch {
          /* 设备列表失败不影响在线判定 */
        }
      }
    }
  } catch {
    state.backend = 'down'
  }
}

function startTicks() {
  if (ticksStarted) return
  ticksStarted = true
  setInterval(() => {
    state.tick++
    state.now = Date.now()
    if (state.mode !== 'demo') expireAuth()
    evaluateAlarm()
  }, 1000)
  window.addEventListener('online', () => {
    state.online = true
  })
  window.addEventListener('offline', () => {
    state.online = false
  })
  const unlock = () => unlockAudio()
  window.addEventListener('pointerdown', unlock, { passive: true })
  window.addEventListener('keydown', unlock)
}

/** 同步初始化：在 router 挂载前完成模式判定、登录态恢复与演示引擎准备 */
export function initBootSync() {
  state.mode = detectMode()
  setUnauthorizedHandler((reason) => {
    if (state.mode === 'demo') return
    logoutSession({ reason, redirect: true })
  })
  if (state.mode === 'demo') {
    setDemoAuth()
    const eng = startDemo()
    state.order = eng.ids.slice()
    for (const d of eng.devices.values()) applySnapshot(eng._buildSnap(d), { withActive: true })
    state.backend = 'ok'
    state.booted = true
  } else {
    loadAuth()
  }
}

export async function boot() {
  initSound()
  startTicks()
  startMaintenance()

  if (state.mode === 'demo') {
    state.booted = true
    return
  }

  try {
    await Promise.race([api.health(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000))])
    state.backend = 'ok'
    if (isAuthed()) {
      try {
        await refreshDevices()
      } catch {
        /* 401 已由拦截器处理 */
      }
    }
  } catch {
    state.backend = 'down'
  }
  state.booted = true
  clearInterval(healthTimer)
  healthTimer = setInterval(checkBackend, 8000)
}
