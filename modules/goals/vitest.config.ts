import { defineConfig } from 'vitest/config'

export default defineConfig({
  // console 测试用 tsx；后端测试仍跑 node 环境（console 测试文件用 docblock 切 happy-dom）
  esbuild: { jsx: 'automatic' },
  test: { environment: 'node' },
})
