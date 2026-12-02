/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  test: {
    // 全 web 包统一 happy-dom（任务书约定：environment 走包级配置而非文件头注释）
    environment: 'happy-dom',
    environmentOptions: {
      happyDOM: {
        // iframe 不真拉子页（企微扫码 iframe 的 src 是外网 URL，测试里只断言属性）
        settings: { navigation: { disableChildFrameNavigation: true } },
      },
    },
    setupFiles: ['./src/test-setup.ts'],
    // 用例级超时：组件测试里有「点击 → 异步取数 → 渲染抽屉」这样的链路，CI 并发跑包时
    // 默认 5s 不够（2026-12-02 实测：`Roles.test.tsx` 报 `Test timed out in 5000ms`，
    // 而它内部的 waitFor 本身已经放到 5s ⇒ 内层等待可以吃掉整个预算）。
    // 15s 与 modules/data、apps/server 两个包同一口径；真卡死仍由它收掉。
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
})
