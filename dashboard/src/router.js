/* ==========================================================================
   路由（Hash 模式 · API_CONTRACT v2 §1）
   /#/login             → 账号登录 / 注册页（未登录默认落此页，提供一键演示模式）
   /#/monitor/:id?      → 单床实时监护主屏
   /#/ward              → 多床位中央监护站
   /#/history/:id?      → 历史回溯与临床报告
   /#/devices           → 设备添加/绑定、家人共享与临时只读链接管理
   /#/alerts            → 报警规则引擎 & 哪吒风格通用 HTTP 通知通道
   /#/m/:id?            → 手机端值班视图（窄屏 <768px 自动进入或扫码直达）
   /#/share/:shareToken → 临时只读分享访问页（免登，PC/手机自适应）
   ========================================================================== */
import { createRouter, createWebHashHistory } from 'vue-router'
import { isAuthed } from './api/auth'
import { state } from './stores/registry'

const HOME_PREF = 'ecg.home_pref'

export const isPhoneWidth = () => (typeof window !== 'undefined' ? window.innerWidth < 768 : false)
/** 用户显式选择过首页形态：'desktop' | 'mobile' | null */
export const homePref = () => {
  try {
    return localStorage.getItem(HOME_PREF)
  } catch {
    return null
  }
}
export const setHomePref = (v) => {
  try {
    if (v) localStorage.setItem(HOME_PREF, v)
    else localStorage.removeItem(HOME_PREF)
  } catch {
    /* 忽略 */
  }
}

export function redirectHome() {
  if (state.mode !== 'demo' && !isAuthed()) return '/login'
  const last = (() => {
    try {
      return sessionStorage.getItem('ecg.last_device')
    } catch {
      return null
    }
  })()
  const validLast = last && state.order.includes(last) ? last : null
  const id = validLast || state.order[0] || ''
  if (homePref() === 'mobile' || (!homePref() && isPhoneWidth())) {
    return id ? `/m/${id}` : '/m'
  }
  return id ? `/monitor/${id}` : '/monitor'
}

export const routes = [
  { path: '/', name: 'home', redirect: () => redirectHome() },
  {
    path: '/login',
    name: 'login',
    component: () => import('./views/LoginView.vue'),
    meta: { title: '登录', shell: 'bare', public: true },
  },
  {
    path: '/share/:shareToken',
    name: 'share',
    component: () => import('./views/ShareView.vue'),
    meta: { title: '临时只读分享视图', shell: 'bare', public: true },
  },
  {
    path: '/monitor/:id?',
    name: 'monitor',
    component: () => import('./views/MonitorView.vue'),
    meta: { title: '实时监护' },
  },
  {
    path: '/ward',
    name: 'ward',
    component: () => import('./views/WardView.vue'),
    meta: { title: '多床位中央站' },
  },
  {
    path: '/history/:id?',
    name: 'history',
    component: () => import('./views/HistoryView.vue'),
    meta: { title: '历史与报告' },
  },
  {
    path: '/devices',
    name: 'devices',
    component: () => import('./views/DevicesView.vue'),
    meta: { title: '设备与共享' },
  },
  {
    path: '/alerts',
    name: 'alerts',
    component: () => import('./views/AlertsView.vue'),
    meta: { title: '报警与通知' },
  },
  {
    path: '/m/:id?',
    name: 'mobile',
    component: () => import('./views/MobileView.vue'),
    meta: { title: '值班视图', shell: 'mobile' },
  },
  { path: '/:pathMatch(.*)*', redirect: () => redirectHome() },
]

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
  scrollBehavior: () => ({ top: 0 }),
})

router.beforeEach((to) => {
  const isDemo = state.mode === 'demo'
  const authed = isDemo || isAuthed()
  if (!to.meta?.public && !authed) {
    const redir = to.fullPath && to.fullPath !== '/' && to.fullPath !== '/login' ? to.fullPath : undefined
    return { name: 'login', query: redir ? { redirect: redir } : undefined }
  }
  if (to.name === 'login' && authed) {
    return redirectHome()
  }
  return true
})

router.afterEach((to) => {
  const id = to.params?.id
  if (typeof id === 'string' && id && to.name !== 'mobile') {
    try {
      sessionStorage.setItem('ecg.last_device', id)
    } catch {
      /* 忽略 */
    }
  }
  const base = 'ECG-IoT 远程监护'
  document.title = to.meta?.title ? `${to.meta.title} · ${base}` : base
})
