import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 后端 HTTP / WebSocket 服务地址（见 API_CONTRACT.md §1）
const HTTP_TARGET = 'http://127.0.0.1:8010'
const WS_TARGET = 'ws://127.0.0.1:8010'

export default defineConfig(({ mode }) => ({
  plugins: [vue()],
  server: {
    // 允许局域网内手机扫码访问开发服务器（二维码指向 location.origin）
    host: true,
    port: 5173,
    proxy: {
      '/api': { target: HTTP_TARGET, changeOrigin: true },
      '/ws': { target: WS_TARGET, ws: true, changeOrigin: true },
    },
  },
  preview: {
    port: 4173,
    proxy: {
      '/api': { target: HTTP_TARGET, changeOrigin: true },
      '/ws': { target: WS_TARGET, ws: true, changeOrigin: true },
    },
  },
  build: {
    target: 'es2020',
    sourcemap: false,
    rollupOptions: {
      output: {
        // 第三方库各自成块：长缓存、并行加载；echarts 与其渲染层 zrender 分开，
        // 任一分块都不超过 Rollup 默认的 500 kB 告警阈值（不靠调高阈值消音）
        manualChunks(id) {
          if (id.includes('node_modules/zrender')) return 'vendor-zrender'
          if (id.includes('node_modules/echarts')) return 'vendor-echarts'
          if (id.includes('node_modules/vue') || id.includes('node_modules/@vue')) return 'vendor-vue'
        },
      },
    },
  },
  define: {
    // 生产部署时 Nginx 同源反代，无需额外配置
    __BUILD_MODE__: JSON.stringify(mode),
  },
}))
