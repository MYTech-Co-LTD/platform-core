// index.ts — 目标模块入口（薄控制面；正典 spec D13，计划 2026-12-03-goal-zero-code-scheme-period F0）。
//
// manifest.yaml 是单一事实源（装载期 ManifestSchema 校验），不在 TS 里维护第二份副本。
// 本模块只存方案/期与发布就绪；目标值在 forms、指标/报表在 data、通知在 notify。
// 路由在 F0.1 起注册（scheme/period CRUD）；F0.0 仅脚手架，保持声明集合为空。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { parse as parseYaml } from 'yaml'
import { ManifestSchema, defineModule } from '@platform/sdk'
import type { Identity } from '@platform/sdk'

const manifest = ManifestSchema.parse(
  parseYaml(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'manifest.yaml'), 'utf8')),
)

export default defineModule({
  manifest,
  createRouter: () => {
    // 宿主契约的本地声明：session/PAT 中间件在 mount 之前注入 identity。
    const r = new Hono<{ Variables: { identity: Identity } }>()
    // F0.1：/schemes、/periods 在这里注册；新增路由必须同步 manifest.api.internal。
    return r
  },
})
