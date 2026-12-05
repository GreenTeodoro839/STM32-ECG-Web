import { api } from '../api/index'
import { displayName } from '../api/auth'
import { canManage } from '../core/rbac'
import { toast } from '../stores/toast'
import { playUi } from '../stores/alarm'

/**
 * 确认报警（按当前设备 my_role 权限校验：manager / owner 直接可用；viewer 只读拒绝）。
 * 若事件为活跃 sos，后端会自动向设备下发 CMD(sos_ack) 实现双向安抚闭环。
 * @returns {Promise<boolean>} 是否提交成功
 */
export async function ackEvent(ev, { note } = {}) {
  if (!ev || ev.id == null) return false
  if (!canManage(ev.device_id)) {
    toast('当前设备为只读查看权限（viewer），无法确认报警', { type: 'warn', title: '权限不足' })
    return false
  }
  const critical = ev.severity === 'critical' || ev.kind === 'sos'
  const who = displayName()
  try {
    await api.ack(ev.id, { ack_by: who, note: note || undefined })
    playUi('ok')
    toast(
      ev.kind === 'sos' && ev.state === 'on'
        ? 'SOS 已确认 · 安抚指令（sos_ack）已下发，设备停止蜂鸣、LED 切换安抚态'
        : critical
          ? '报警已确认，处置记录已写入事件档案'
          : '报警已确认',
      { type: 'success', title: `${who} · 已响应` },
    )
    return true
  } catch (e) {
    playUi('error')
    toast(e?.message || '确认失败', { type: 'error', title: '确认报警失败' })
    return false
  }
}
