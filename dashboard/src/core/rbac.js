/* ==========================================================================
   三级设备权限（Per-Device RBAC · API_CONTRACT v2 §2.3）
   owner   拥有者：全部权限（含删除设备、重置密钥、管理家人成员）
   manager 完全管理：确认报警、配置下发、远程控制、报警规则、生成/吊销临时链接、查看成员
   viewer  只读查看：实时/历史/回放/CSV
   share   临时只读分享访问
   ========================================================================== */
import { state } from '../stores/registry'

export const ROLE_META = {
  owner: { label: '拥有者', short: 'Owner', tone: 'good', desc: '全部控制、共享成员与密钥管理' },
  manager: { label: '完全管理', short: 'Manager', tone: 'blue', desc: '可确认报警、远程控制、配置规则与临时链接' },
  viewer: { label: '只读查看', short: 'Viewer', tone: 'muted', desc: '仅可实时监护与历史回放，不可控制' },
  share: { label: '临时只读', short: 'Share', tone: 'cyan', desc: '临时只读分享视图' },
}

export function roleInfo(role) {
  return ROLE_META[role] ?? ROLE_META.viewer
}

export function roleOf(deviceId) {
  if (!deviceId) return state.mode === 'demo' ? 'owner' : 'viewer'
  const s = state.devices[deviceId]
  if (s?.my_role) return s.my_role
  return state.mode === 'demo' ? 'owner' : 'viewer'
}

export function canManage(deviceId) {
  const r = roleOf(deviceId)
  return r === 'owner' || r === 'manager'
}

export function isOwner(deviceId) {
  return roleOf(deviceId) === 'owner'
}
