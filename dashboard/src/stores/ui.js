/* ==========================================================================
   全局界面状态：控制抽屉 / 二维码弹窗 / 回放弹窗 / 演练控制台 / 添加设备 / 修改密码
   ========================================================================== */
import { shallowReactive } from 'vue'

export const ui = shallowReactive({
  drawer: false,
  drawerTab: 'config', // config | quick | ops
  drawerDevice: null, // 为空时使用当前床位
  qr: false,
  replay: null, // { id, device_id, event, shareToken?, readonly? }
  demo: false,
  addDevice: false,
  changePassword: false,
})

export function openDrawer(tab = 'config', deviceId = null) {
  ui.drawerTab = tab
  ui.drawerDevice = deviceId
  ui.drawer = true
}

export const closeDrawer = () => {
  ui.drawer = false
}

export function openReplay(event, deviceId, opt = {}) {
  if (!event) return
  ui.replay = {
    id: event.id,
    device_id: event.device_id || deviceId,
    event,
    shareToken: opt.shareToken ?? null,
    readonly: !!opt.readonly,
  }
}

export const closeReplay = () => {
  ui.replay = null
}

export const openAddDevice = () => {
  ui.addDevice = true
}

export const closeAddDevice = () => {
  ui.addDevice = false
}

export const openChangePassword = () => {
  ui.changePassword = true
}

export const closeChangePassword = () => {
  ui.changePassword = false
}
