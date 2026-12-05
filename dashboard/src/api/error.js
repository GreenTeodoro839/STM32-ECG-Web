/** 统一 API 错误：携带 HTTP 状态码与后端 detail 文案 */
export class ApiError extends Error {
  constructor(message, { status = 0, detail = '' } = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
  }

  get unauthorized() {
    return this.status === 401
  }

  get network() {
    return this.status === 0
  }
}

/** 兼容不同后端包裹形态：数组 / {devices|events|items|data: [...]} / 单对象 */
export function unwrapList(x, keys = ['devices', 'events', 'items', 'data', 'cmds', 'links', 'records', 'list']) {
  if (Array.isArray(x)) return x
  if (x && typeof x === 'object') {
    for (const k of keys) if (Array.isArray(x[k])) return x[k]
    return [x]
  }
  return []
}

export function buildQuery(q) {
  if (!q) return ''
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null || v === '') continue
    p.set(k, String(v))
  }
  const s = p.toString()
  return s ? `?${s}` : ''
}
