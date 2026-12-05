/* ==========================================================================
   useNoData —— 实时流「无数据」技术报警判定
   没有数据 ≠ 安全：监护后端不可达、实时流断开、或设备停止上报心电块时，界面必须
   显式进入技术报警态，旧读数不得继续当作当前值显示。
   设备离线（device.online === false）与活跃报警由各界面优先展示，不在此判定。
   ========================================================================== */
import { computed } from 'vue'
import { getLive, state } from '../stores/registry'
import { streamState } from '../stores/streams'

/** 连续超过该时长没有收到心电数据块（契约：每 200 ms 一条）→ 判定读数过期 */
export const NO_DATA_MS = 6000
/** 进入页面后的宽限期：超过后仍无数据才算「通讯中断」 */
const GRACE_MS = 4000

/**
 * @param {() => string} getId 当前床位 id（响应式 getter）
 * @returns {{ cause: import('vue').ComputedRef<string|null>, expired: import('vue').ComputedRef<boolean>, ageMs: import('vue').ComputedRef<number> }}
 *   cause：connecting（建连宽限期内）| unknown（床位未接入）| backend（监护后端不可达）
 *          | stream（实时流断开）| nosignal（流在、设备不供数）| null（供数正常）
 *   expired：读数已过期 —— 心率 / R-R 等必须显示为 --
 */
export function useNoData(getId) {
  const bornAt = Date.now()
  const L = computed(() => getLive(getId()))
  const ws = computed(() => streamState[getId()] ?? 'idle')
  const snap = computed(() => state.devices[getId()] ?? null)
  const hasBlock = computed(() => (L.value?.blockAt ?? 0) > 0)
  /** 距最后一个心电数据块的时间；从未收到则从进入页面起算（依赖 1 Hz 的 state.now） */
  const ageMs = computed(() => Math.max(0, (state.now || Date.now()) - (L.value?.blockAt ?? bornAt)))
  const expired = computed(() => (hasBlock.value ? ageMs.value > NO_DATA_MS : true))
  const cause = computed(() => {
    if (snap.value?.online === false) return null
    if (!snap.value) return state.backend === 'unknown' ? 'connecting' : 'unknown'
    if (state.backend === 'down') return 'backend'
    if (ws.value !== 'open') return hasBlock.value || ageMs.value > GRACE_MS ? 'stream' : 'connecting'
    return ageMs.value > NO_DATA_MS ? 'nosignal' : null
  })
  return { cause, expired, ageMs }
}

/** 各原因对应的横幅文案 */
export const NO_DATA_TEXT = {
  connecting: { title: '连接中', sub: '正在建立实时数据流…' },
  unknown: { title: '暂无数据', sub: '该床位尚未接入或未注册，请从顶栏切换床位' },
  backend: { title: '通讯中断', sub: '监护后端不可达，实时数据已停止更新，正在自动重连' },
  stream: { title: '通讯中断', sub: '实时数据流已断开，自动重连中' },
  nosignal: { title: '无数据', sub: '设备已停止上报心电数据，当前读数已过期' },
}
