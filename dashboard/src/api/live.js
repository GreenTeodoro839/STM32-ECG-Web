/* ==========================================================================
   真实后端 REST 实现（严格对齐 API_CONTRACT.md v2）
   ========================================================================== */
import { request } from './http'
import { unwrapList } from './error'

const enc = encodeURIComponent

export const liveApi = {
  /** GET /api/health（公开） */
  health: () => request('GET', '/api/health', { timeout: 5000, noAuth: true }),

  /* ----------------------------- §2.2 账号鉴权 ----------------------------- */
  /** GET /api/auth/config（公开）→ { allow_register } */
  authConfig: () => request('GET', '/api/auth/config', { timeout: 5000, noAuth: true }),

  /** POST /api/auth/register { username, password, display_name } */
  register: (body) => request('POST', '/api/auth/register', { body, noAuth: true }),

  /** POST /api/auth/login { username, password } */
  login: (username, password) => request('POST', '/api/auth/login', { body: { username, password }, noAuth: true }),

  /** GET /api/auth/me → { authenticated, user } */
  me: () => request('GET', '/api/auth/me', { timeout: 5000 }),

  /** POST /api/auth/change-password { old_password, new_password } */
  changePassword: (body) => request('POST', '/api/auth/change-password', { body }),

  /* ----------------------------- §3.1 设备管理 ----------------------------- */
  /** GET /api/devices → { devices: [DeviceSnapshot, ...] } */
  async devices() {
    const r = await request('GET', '/api/devices')
    return { devices: unwrapList(r, ['devices']) }
  },

  /** POST /api/devices { device_id?, bed_name, patient_note } → { device, device_token } */
  createDevice: (body) => request('POST', '/api/devices', { body }),

  /** POST /api/devices/bind { device_id, device_token, bed_name? } → { device } */
  bindDevice: (body) => request('POST', '/api/devices/bind', { body }),

  /** GET /api/devices/{device_id} → DeviceSnapshot */
  device: (id) => request('GET', `/api/devices/${enc(id)}`),

  /** PATCH /api/devices/{device_id} { bed_name, patient_note } */
  async patchDevice(id, body) {
    const r = await request('PATCH', `/api/devices/${enc(id)}`, { body })
    return r?.device ?? r
  },

  /** DELETE /api/devices/{device_id} */
  deleteDevice: (id) => request('DELETE', `/api/devices/${enc(id)}`),

  /** GET /api/devices/{device_id}/credentials → { device_id, device_token, tcp_port } */
  deviceCredentials: (id) => request('GET', `/api/devices/${enc(id)}/credentials`),

  /** POST /api/devices/{device_id}/rotate-token → { device_id, device_token } */
  rotateDeviceToken: (id) => request('POST', `/api/devices/${enc(id)}/rotate-token`),

  /* ----------------------------- §3.2 家人共享 ----------------------------- */
  /** GET /api/devices/{device_id}/members → [Member, ...] */
  async members(id) {
    return unwrapList(await request('GET', `/api/devices/${enc(id)}/members`), ['members', 'items', 'data'])
  },

  /** POST /api/devices/{device_id}/members { username, role } */
  addMember: (id, body) => request('POST', `/api/devices/${enc(id)}/members`, { body }),

  /** PATCH /api/devices/{device_id}/members/{user_id} { role } */
  updateMember: (id, userId, body) => request('PATCH', `/api/devices/${enc(id)}/members/${enc(userId)}`, { body }),

  /** DELETE /api/devices/{device_id}/members/{user_id} */
  removeMember: (id, userId) => request('DELETE', `/api/devices/${enc(id)}/members/${enc(userId)}`),

  /* ----------------------------- §3.3 临时分享 ----------------------------- */
  /** GET /api/devices/{device_id}/shares → [ShareLinkItem, ...] */
  async shares(id) {
    return unwrapList(await request('GET', `/api/devices/${enc(id)}/shares`), ['shares', 'items', 'data'])
  },

  /** POST /api/devices/{device_id}/shares { label, ttl_hours } */
  createShare: (id, body) => request('POST', `/api/devices/${enc(id)}/shares`, { body }),

  /** DELETE /api/devices/{device_id}/shares/{share_id} */
  revokeShare: (id, shareId) => request('DELETE', `/api/devices/${enc(id)}/shares/${enc(shareId)}`),

  /** GET /api/share/{share_token}（公开免登） */
  shareInfo: (shareToken) => request('GET', `/api/share/${enc(shareToken)}`, { noAuth: true }),

  /** GET /api/share/{share_token}/vitals（公开免登） */
  async shareVitals(shareToken, q = {}) {
    return unwrapList(await request('GET', `/api/share/${enc(shareToken)}/vitals`, { query: q, noAuth: true }))
  },

  /** GET /api/share/{share_token}/events（公开免登） */
  async shareEvents(shareToken, q = {}) {
    return unwrapList(await request('GET', `/api/share/${enc(shareToken)}/events`, { query: q, noAuth: true }))
  },

  /** GET /api/share/{share_token}/events/{event_id}/replay（公开免登） */
  shareReplay: (shareToken, eventId) =>
    request('GET', `/api/share/${enc(shareToken)}/events/${enc(eventId)}/replay`, { noAuth: true }),

  /* ----------------------------- §4 报警规则引擎 --------------------------- */
  /** GET /api/alarm-presets */
  async alarmPresets() {
    return unwrapList(await request('GET', '/api/alarm-presets'), ['presets', 'items', 'data'])
  },

  /** GET /api/devices/{device_id}/rules */
  async rules(id) {
    return unwrapList(await request('GET', `/api/devices/${enc(id)}/rules`), ['rules', 'items', 'data'])
  },

  /** POST /api/devices/{device_id}/rules */
  createRule: (id, body) => request('POST', `/api/devices/${enc(id)}/rules`, { body }),

  /** PUT /api/devices/{device_id}/rules/{rule_id} */
  updateRule: (id, ruleId, body) => request('PUT', `/api/devices/${enc(id)}/rules/${enc(ruleId)}`, { body }),

  /** DELETE /api/devices/{device_id}/rules/{rule_id} */
  deleteRule: (id, ruleId) => request('DELETE', `/api/devices/${enc(id)}/rules/${enc(ruleId)}`),

  /* ----------------------------- §5 通用 HTTP 通知通道 --------------------- */
  /** GET /api/notify-presets */
  notifyPresets: () => request('GET', '/api/notify-presets'),

  /** GET /api/notify-channels */
  async notifyChannels() {
    return unwrapList(await request('GET', '/api/notify-channels'), ['channels', 'items', 'data'])
  },

  /** POST /api/notify-channels */
  createNotifyChannel: (body) => request('POST', '/api/notify-channels', { body }),

  /** PUT /api/notify-channels/{channel_id} */
  updateNotifyChannel: (channelId, body) => request('PUT', `/api/notify-channels/${enc(channelId)}`, { body }),

  /** DELETE /api/notify-channels/{channel_id} */
  deleteNotifyChannel: (channelId) => request('DELETE', `/api/notify-channels/${enc(channelId)}`),

  /** POST /api/notify-channels/{channel_id}/test */
  testNotifyChannel: (channelId, body = {}) => request('POST', `/api/notify-channels/${enc(channelId)}/test`, { body }),

  /** GET /api/notify-logs */
  async notifyLogs(q = {}) {
    return unwrapList(await request('GET', '/api/notify-logs', { query: q }), ['logs', 'items', 'data'])
  },

  /* ----------------------------- §6 原有监护核心接口 ----------------------- */
  async vitals(id, q = {}) {
    return unwrapList(await request('GET', `/api/devices/${enc(id)}/vitals`, { query: q }))
  },

  async events(id, q = {}) {
    return unwrapList(await request('GET', `/api/devices/${enc(id)}/events`, { query: q }))
  },

  async allEvents(q = {}) {
    return unwrapList(await request('GET', '/api/events', { query: q }))
  },

  replay: (eventId) => request('GET', `/api/events/${enc(eventId)}/replay`),

  ack: (eventId, body) => request('POST', `/api/events/${enc(eventId)}/ack`, { body }),

  config: (id) => request('GET', `/api/devices/${enc(id)}/config`),

  putConfig: (id, patch) => request('PUT', `/api/devices/${enc(id)}/config`, { body: patch }),

  cmd: (id, op, params = {}) => request('POST', `/api/devices/${enc(id)}/cmd`, { body: { op, params } }),

  async cmds(id, limit = 50) {
    return unwrapList(await request('GET', `/api/devices/${enc(id)}/cmds`, { query: { limit } }))
  },

  async links(id, limit = 50) {
    return unwrapList(await request('GET', `/api/devices/${enc(id)}/links`, { query: { limit } }))
  },

  async exportCsv(id, q = {}) {
    const res = await request('GET', `/api/devices/${enc(id)}/export.csv`, { query: q, raw: true, timeout: 90000 })
    return res.blob()
  },
}
