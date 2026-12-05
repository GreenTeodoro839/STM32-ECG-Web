/* ==========================================================================
   报警声音中心
   · scope = 当前正在监护的床位集合（单床页 = 该床；中央站 = 全部床位）
   · 取 scope 内最高报警级别驱动循环提示音：critical / high 循环，warn 提示
   · 静音暂停（snooze）在出现新的危急报警时自动解除
   ========================================================================== */
import { shallowReactive } from 'vue'
import { topSeverityOf } from './registry'
import { sevRank } from '../core/format'
import { alarms } from '../audio/alarms'

const PREF = 'ecg.sound.v1'

export const sound = shallowReactive({
  enabled: false,
  ready: false,
  snoozeUntil: 0,
  level: 'none',
})

const scope = new Set()
let prevRank = 0

export function initSound() {
  try {
    sound.enabled = localStorage.getItem(PREF) === '1'
  } catch {
    /* 忽略 */
  }
}

export function setSoundEnabled(on) {
  sound.enabled = !!on
  if (on) sound.ready = alarms.ensure()
  else alarms.stopAll()
  try {
    localStorage.setItem(PREF, on ? '1' : '0')
  } catch {
    /* 忽略 */
  }
  if (on) alarms.ui('ok')
  evaluateAlarm(true)
}

/** 首次用户手势时解锁音频（若此前已开启声音） */
export function unlockAudio() {
  if (sound.enabled && !sound.ready) {
    sound.ready = alarms.ensure()
    evaluateAlarm(true)
  }
}

export function snoozeAudio(sec = 120) {
  sound.snoozeUntil = Date.now() + sec * 1000
  evaluateAlarm(true)
}

export const snoozeLeft = () => Math.max(0, Math.ceil((sound.snoozeUntil - Date.now()) / 1000))

export function setScope(ids) {
  scope.clear()
  for (const id of ids) scope.add(id)
  evaluateAlarm()
}

export function evaluateAlarm(force = false) {
  const top = topSeverityOf([...scope])
  const rank = sevRank(top)
  if (rank >= 4 && prevRank < 4) sound.snoozeUntil = 0 // 新的危急报警：解除静音暂停
  prevRank = rank
  sound.level = top
  let lvl = 'none'
  if (sound.enabled && sound.ready && Date.now() >= sound.snoozeUntil) lvl = top
  if (lvl === 'info') lvl = 'none'
  if (force) alarms.setLevel('none')
  alarms.setLevel(lvl)
}

export function playUi(kind) {
  if (sound.enabled && sound.ready) alarms.ui(kind)
}

export function warnBlip() {
  if (sound.enabled && sound.ready && Date.now() >= sound.snoozeUntil && !alarms.timer) {
    if (alarms.ctx?.state === 'running') alarms.patternWarn(alarms.ctx.currentTime + 0.03)
  }
}
