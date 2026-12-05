/* ==========================================================================
   事件应用：WS event / ward_event 消息 → 事件列表、活跃集合、时间轴标记、声音与提示
   ========================================================================== */
import { state, isOn } from './registry'
import { getRt, wallToDevice } from './runtime'
import { toast } from './toast'
import { evaluateAlarm, warnBlip } from './alarm'
import { sevInfo, kindLabel } from '../core/format'

const MAX_EVENTS = 200

/** @param {{action: 'on'|'off'|'acked', event: object}} msg */
export function applyEvent(msg, deviceId) {
  const ev = msg?.event
  if (!ev || typeof ev !== 'object') return
  const id = ev.device_id || deviceId
  if (!id) return
  const action = msg.action

  // 最近事件列表（新的在前）
  const prevList = state.events[id] ?? []
  const at = prevList.findIndex((e) => e.id === ev.id)
  let next
  if (at >= 0) {
    next = prevList.slice()
    next[at] = ev
  } else next = [ev, ...prevList]
  if (next.length > MAX_EVENTS) next.length = MAX_EVENTS
  state.events[id] = next

  // 活跃集合
  const prevActive = state.active[id] ?? []
  let act = prevActive
  if (isOn(ev)) act = [ev, ...prevActive.filter((e) => e.id !== ev.id)]
  else act = prevActive.filter((e) => e.id !== ev.id)
  if (act !== prevActive || isOn(ev)) state.active[id] = act

  // 时间轴标记（事件墙上时间 → 设备时间轴）
  const rt = getRt(id)
  if (ev.t_start_ms != null) {
    const t = wallToDevice(rt, ev.t_start_ms)
    if (Number.isFinite(t)) rt.timeline.addMarker({ t, kind: ev.kind, severity: ev.severity, eventId: ev.id })
  }

  const bed = state.devices[id]?.bed_name ?? id
  if (action === 'on' && isOn(ev)) {
    const sev = sevInfo(ev.severity)
    if (sev.rank >= 2) {
      toast(ev.title || kindLabel(ev.kind), {
        type: sev.rank >= 4 ? 'critical' : sev.rank === 3 ? 'error' : 'warn',
        title: `${sev.label} · ${bed}`,
        ttl: sev.rank >= 4 ? 10000 : 6000,
      })
    } else if (ev.kind === 'symptom') {
      toast(ev.title || '患者标记主观不适', { type: 'info', title: `症状打标 · ${bed}` })
    }
    if (sev.rank === 2) warnBlip()
  } else if (action === 'acked') {
    toast(`${ev.ack_by ?? '医护'} 已确认`, { type: 'success', title: `${kindLabel(ev.kind)} · ${bed}` })
  } else if (action === 'off' && sevInfo(ev.severity).rank >= 3) {
    toast('报警已解除', { type: 'success', title: `${kindLabel(ev.kind)} · ${bed}` })
  }
  evaluateAlarm()
}

/** 合并 REST 拉取到的事件（历史页首屏），按 id 去重，新的在前 */
export function mergeEvents(id, rows) {
  if (!Array.isArray(rows) || !rows.length) return
  const map = new Map()
  for (const e of rows) if (e && e.id != null) map.set(e.id, e)
  for (const e of state.events[id] ?? []) if (e && e.id != null && !map.has(e.id)) map.set(e.id, e)
  const list = [...map.values()].sort((a, b) => (b.t_start_ms ?? 0) - (a.t_start_ms ?? 0))
  if (list.length > MAX_EVENTS) list.length = MAX_EVENTS
  state.events[id] = list
}
