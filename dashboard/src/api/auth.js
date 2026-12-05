/* ==========================================================================
   账号鉴权状态（API_CONTRACT v2 §2）
   · 登录态保存于 localStorage（刷新保持登录），包含 token / user / expires_at_ms
   · 演示模式下仅保留在内存（不覆盖真实后端的 localStorage 登录态）
   · 401 / WS 4401 时触发统一未授权回调（清理状态并跳转 /#/login）
   ========================================================================== */
import { shallowReactive } from 'vue'

const KEY = 'ecg.auth.v2'

export const auth = shallowReactive({
  token: null,
  user: null, // UserInfo: { id, username, display_name, is_admin, created_at_ms }
  expiresAtMs: null,
})

let unauthorizedHandler = null

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = fn
}

export function triggerUnauthorized(reason = '登录已失效，请重新登录') {
  clearAuth()
  unauthorizedHandler?.(reason)
}

/** 当前用户展示名 */
export function displayName() {
  return auth.user?.display_name || auth.user?.username || '用户'
}

/** 保存账号登录态：{ token, user, expires_at_ms }；persist=false 时仅存内存（演示模式） */
export function saveAuth(o, { persist = true } = {}) {
  auth.token = o?.token ?? null
  auth.user = o?.user ?? null
  auth.expiresAtMs = o?.expires_at_ms ?? null
  if (!persist) return
  try {
    if (auth.token && auth.user) {
      localStorage.setItem(KEY, JSON.stringify({ token: auth.token, user: auth.user, expires_at_ms: auth.expiresAtMs }))
    } else {
      localStorage.removeItem(KEY)
    }
  } catch {
    /* 隐私模式下 localStorage 不可用：仅保留在内存 */
  }
}

export function setDemoAuth() {
  saveAuth(
    {
      token: 'demo-session-token',
      user: {
        id: 1,
        username: 'demo',
        display_name: '演示医生',
        is_admin: true,
        created_at_ms: Date.now() - 86400_000 * 30,
      },
      expires_at_ms: null,
    },
    { persist: false },
  )
}

export function clearAuth({ persist = true } = {}) {
  saveAuth(null, { persist })
}

export function loadAuth() {
  try {
    const s = localStorage.getItem(KEY)
    if (!s) return
    const o = JSON.parse(s)
    if (o?.token && o?.user && (!o.expires_at_ms || o.expires_at_ms > Date.now())) {
      saveAuth(o, { persist: false })
    } else {
      localStorage.removeItem(KEY)
    }
  } catch {
    /* 忽略损坏的存储 */
  }
}

/** 当前是否已登录（过期视为未登录） */
export function isAuthed() {
  return !!auth.token && !!auth.user && (auth.expiresAtMs == null || auth.expiresAtMs > Date.now())
}

/** 过期检查（由 1 Hz 心跳调用） */
export function expireAuth() {
  if (auth.token && auth.expiresAtMs != null && auth.expiresAtMs <= Date.now()) {
    triggerUnauthorized('登录凭证已过期，请重新登录')
    return true
  }
  return false
}
