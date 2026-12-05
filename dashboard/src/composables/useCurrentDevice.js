import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { state } from '../stores/registry'

const lastDevice = () => {
  try {
    return sessionStorage.getItem('ecg.last_device')
  } catch {
    return null
  }
}

/** 当前床位：取路由 :id，否则取最近访问且仍有效的床位或第一台设备；无设备时返回空串 */
export function useCurrentDevice() {
  const route = useRoute()
  const router = useRouter()
  const id = computed(() => {
    const p = route.params?.id
    if (typeof p === 'string' && p) return p
    const last = lastDevice()
    if (last && state.order.includes(last)) return last
    return state.order[0] || ''
  })
  const snap = computed(() => (id.value ? state.devices[id.value] ?? null : null))
  function goto(newId) {
    if (!newId || newId === id.value) return
    const name = route.name
    if (name === 'monitor' || name === 'history' || name === 'mobile') {
      router.push({ name, params: { id: newId } })
    } else {
      router.push(`/monitor/${newId}`)
    }
  }
  return { id, snap, goto, route }
}
