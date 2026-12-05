/* ==========================================================================
   API 入口：默认连接真实后端（/api + /ws）；演示模式（?mode=demo）切换为本地仿真实现。
   两套实现具有完全相同的函数签名与返回结构（严格对齐 API_CONTRACT.md v2）。
   ========================================================================== */
import { liveApi } from './live'
import { state } from '../stores/registry'
import { getDemo } from '../demo/engine'

function impl() {
  return state.mode === 'demo' ? getDemo().api : liveApi
}

function wrap(fn) {
  return (...args) => {
    const m = impl()
    return fn(m, ...args)
  }
}

export const api = {
  health: wrap((m) => m.health()),

  // §2.2 账号鉴权
  authConfig: wrap((m) => m.authConfig()),
  register: wrap((m, body) => m.register(body)),
  login: wrap((m, username, password) => m.login(username, password)),
  me: wrap((m) => m.me()),
  changePassword: wrap((m, body) => m.changePassword(body)),

  // §3.1 设备管理
  devices: wrap((m) => m.devices()),
  createDevice: wrap((m, body) => m.createDevice(body)),
  bindDevice: wrap((m, body) => m.bindDevice(body)),
  device: wrap((m, id) => m.device(id)),
  patchDevice: wrap((m, id, body) => m.patchDevice(id, body)),
  deleteDevice: wrap((m, id) => m.deleteDevice(id)),
  deviceCredentials: wrap((m, id) => m.deviceCredentials(id)),
  rotateDeviceToken: wrap((m, id) => m.rotateDeviceToken(id)),

  // §3.2 家人共享
  members: wrap((m, id) => m.members(id)),
  addMember: wrap((m, id, body) => m.addMember(id, body)),
  updateMember: wrap((m, id, userId, body) => m.updateMember(id, userId, body)),
  removeMember: wrap((m, id, userId) => m.removeMember(id, userId)),

  // §3.3 临时分享
  shares: wrap((m, id) => m.shares(id)),
  createShare: wrap((m, id, body) => m.createShare(id, body)),
  revokeShare: wrap((m, id, shareId) => m.revokeShare(id, shareId)),
  shareInfo: wrap((m, token) => m.shareInfo(token)),
  shareVitals: wrap((m, token, q) => m.shareVitals(token, q)),
  shareEvents: wrap((m, token, q) => m.shareEvents(token, q)),
  shareReplay: wrap((m, token, eventId) => m.shareReplay(token, eventId)),

  // §4 报警规则引擎
  alarmPresets: wrap((m) => m.alarmPresets()),
  rules: wrap((m, id) => m.rules(id)),
  createRule: wrap((m, id, body) => m.createRule(id, body)),
  updateRule: wrap((m, id, ruleId, body) => m.updateRule(id, ruleId, body)),
  deleteRule: wrap((m, id, ruleId) => m.deleteRule(id, ruleId)),

  // §5 通用 HTTP 通知通道
  notifyPresets: wrap((m) => m.notifyPresets()),
  notifyChannels: wrap((m) => m.notifyChannels()),
  createNotifyChannel: wrap((m, body) => m.createNotifyChannel(body)),
  updateNotifyChannel: wrap((m, channelId, body) => m.updateNotifyChannel(channelId, body)),
  deleteNotifyChannel: wrap((m, channelId) => m.deleteNotifyChannel(channelId)),
  testNotifyChannel: wrap((m, channelId, body) => m.testNotifyChannel(channelId, body)),
  notifyLogs: wrap((m, q) => m.notifyLogs(q)),

  // §6 核心监护
  vitals: wrap((m, id, q) => m.vitals(id, q)),
  events: wrap((m, id, q) => m.events(id, q)),
  allEvents: wrap((m, q) => m.allEvents(q)),
  replay: wrap((m, eventId) => m.replay(eventId)),
  ack: wrap((m, eventId, body) => m.ack(eventId, body)),
  config: wrap((m, id) => m.config(id)),
  putConfig: wrap((m, id, patch) => m.putConfig(id, patch)),
  cmd: wrap((m, id, op, params) => m.cmd(id, op, params)),
  cmds: wrap((m, id, limit) => m.cmds(id, limit)),
  links: wrap((m, id, limit) => m.links(id, limit)),
  exportCsv: wrap((m, id, q) => m.exportCsv(id, q)),
}

/** 触发浏览器下载 */
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}
