/* ==========================================================================
   HTTP 请求封装 + WebSocket 连接管理（API_CONTRACT v2）
   · 所有业务请求自动附带 Authorization: Bearer <token>（noAuth: true 时除外）
   · HTTP 401 自动清理登录态并触发未授权回调跳转登录页（login/noAuth 请求除外）
   · WebSocket 自动附带 ?token=<token>（auth: false 时用于公开临时分享流 /ws/share/{token}）
   · 处理关闭码：4401 未登录 / 4403 无权限 / 4404 不存在 / 4410 链接已过期或吊销
   ========================================================================== */
import { ApiError, buildQuery } from './error'
import { auth, triggerUnauthorized } from './auth'

async function readError(res) {
  try {
    const j = await res.json()
    const d = j?.detail
    return typeof d === 'string' ? d : d ? JSON.stringify(d) : ''
  } catch {
    return ''
  }
}

/**
 * @param {'GET'|'POST'|'PUT'|'PATCH'|'DELETE'} method
 * @param {string} path 以 /api 开头
 * @param {object} opt { body, query, timeout, raw, noAuth }
 */
export async function request(method, path, { body, query, timeout = 15000, raw = false, noAuth = false } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeout)
  const headers = { Accept: raw ? '*/*' : 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const token = auth.token
  if (token && !noAuth) headers.Authorization = `Bearer ${token}`
  try {
    const res = await fetch(path + buildQuery(query), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
      cache: 'no-store',
    })
    if (res.status === 401) {
      const detail = await readError(res)
      if (!noAuth && auth.token) {
        triggerUnauthorized(detail || '登录状态已失效，请重新登录')
      }
      throw new ApiError(detail || '请先登录账号', { status: 401, detail })
    }
    if (!res.ok) {
      const detail = await readError(res)
      throw new ApiError(detail || `请求失败（HTTP ${res.status}）`, { status: res.status, detail })
    }
    if (raw) return res
    const ct = res.headers.get('content-type') || ''
    return ct.includes('json') ? res.json() : res.text()
  } catch (e) {
    if (e instanceof ApiError) throw e
    if (e?.name === 'AbortError') throw new ApiError('请求超时，请检查后端服务', { status: 0 })
    throw new ApiError('监护后端不可达（/api）', { status: 0 })
  } finally {
    clearTimeout(timer)
  }
}

export function wsUrl(path, withAuth = true) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  let full = path
  if (withAuth && auth.token) {
    const sep = full.includes('?') ? '&' : '?'
    full = `${full}${sep}token=${encodeURIComponent(auth.token)}`
  }
  return `${proto}//${location.host}${full}`
}

/**
 * 建立带自动重连的 WebSocket
 * @param {string} path 如 /ws/devices/ecg-01 或 /ws/share/{token}
 * @param {object} h { onMessage(msg), onOpen(), onClose(code), onStatus(status, info), auth, stopOnMissing }
 * @returns {{ close(): void }}
 */
export function createSocket(path, h = {}) {
  let ws = null
  let closed = false
  let retry = 0
  let timer = 0
  const backoffs = [500, 1000, 2000, 4000, 8000]
  const withAuth = h.auth !== false

  const connect = () => {
    if (closed) return
    if (withAuth && !auth.token) {
      h.onStatus?.('closed', { code: 4401 })
      return
    }
    h.onStatus?.('connecting')
    let sock
    try {
      sock = new WebSocket(wsUrl(path, withAuth))
    } catch {
      schedule(1000)
      return
    }
    ws = sock
    sock.onopen = () => {
      if (closed || ws !== sock) return
      retry = 0
      h.onStatus?.('open')
      h.onOpen?.()
    }
    sock.onmessage = (ev) => {
      let msg
      try {
        msg = JSON.parse(ev.data)
      } catch {
        return
      }
      if (msg && typeof msg.type === 'string') h.onMessage?.(msg)
    }
    sock.onerror = () => {
      /* 由 onclose 统一处理 */
    }
    sock.onclose = (ev) => {
      if (closed || ws !== sock) return
      const code = ev.code
      if (code === 4401 && withAuth) {
        closed = true
        h.onStatus?.('unauthorized', { code })
        h.onClose?.(code)
        triggerUnauthorized('实时流鉴权已失效，请重新登录')
        return
      }
      if (code === 4403) {
        closed = true
        h.onStatus?.('forbidden', { code })
        h.onClose?.(code)
        return
      }
      if (code === 4410) {
        closed = true
        h.onStatus?.('expired', { code })
        h.onClose?.(code)
        return
      }
      const unknown = code === 4404
      h.onStatus?.(unknown ? 'unknown' : 'closed', { code })
      h.onClose?.(code)
      if (unknown && h.stopOnMissing) {
        closed = true
        return
      }
      if (unknown) schedule(6000)
      else schedule(backoffs[Math.min(retry++, backoffs.length - 1)] + Math.random() * 300)
    }
  }
  const schedule = (ms) => {
    clearTimeout(timer)
    timer = setTimeout(connect, ms)
  }
  connect()

  return {
    close() {
      closed = true
      clearTimeout(timer)
      const s = ws
      ws = null
      if (s) {
        try {
          s.close()
        } catch {
          /* 已关闭 */
        }
      }
      h.onStatus?.('idle')
    },
    get readyState() {
      return ws ? ws.readyState : 3
    },
  }
}
