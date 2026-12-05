/* ==========================================================================
   应用入口
   initBootSync() 在 app.use(router) 之前同步执行（模式判定、登录态恢复、演示引擎初始化），
   确保路由守卫首帧即可准确判断是否跳转 /#/login，不会误连真实后端。
   ========================================================================== */
import { createApp } from 'vue'
import App from './App.vue'
import { router } from './router'
import { boot, initBootSync } from './stores/boot'
import { state, live } from './stores/registry'
import { getRt } from './stores/runtime'
import { getDemo } from './demo/engine'
import './styles/tokens.css'
import './styles/base.css'

initBootSync()

const app = createApp(App)
app.use(router)

boot()

// 开发环境调试钩子（生产构建中不存在）
if (import.meta.env.DEV) {
  window.__ecg = { state, live, getRt, demo: () => getDemo() }
}

router.isReady().then(() => {
  app.mount('#app')
})
