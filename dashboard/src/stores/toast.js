/* 全局 Toast 提示 */
import { shallowReactive } from 'vue'

export const toasts = shallowReactive([])
let seq = 0

/**
 * @param {string} text
 * @param {{type?: 'info'|'success'|'warn'|'error'|'critical', title?: string, ttl?: number}} opt
 */
export function toast(text, { type = 'info', title = '', ttl } = {}) {
  const id = ++seq
  const item = { id, text, type, title, at: Date.now() }
  toasts.unshift(item)
  if (toasts.length > 4) toasts.pop()
  const ms = ttl ?? (type === 'critical' ? 9000 : type === 'error' ? 6000 : 4200)
  setTimeout(() => dismiss(id), ms)
  return id
}

export function dismiss(id) {
  const i = toasts.findIndex((t) => t.id === id)
  if (i >= 0) toasts.splice(i, 1)
}

export const toastError = (e, prefix = '操作失败') =>
  toast(e?.message || String(e), { type: 'error', title: prefix })
