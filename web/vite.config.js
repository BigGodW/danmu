import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 开发模式下把 /api 与 /ws 代理到 Node 后台，前端独立跑在 5173 端口
export default defineConfig({
  // 看板挂载在后台的 /dashboard/ 子路径下，静态资源路径要带上基路径
  base: '/dashboard/',
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8787',
        changeOrigin: true
      },
      '/ws': {
        target: 'ws://localhost:8787',
        ws: true
      }
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true
  }
})
