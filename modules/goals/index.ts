// index.ts — 目标模块入口（薄控制面；正典 spec D13，计划 2026-12-03-goal-zero-code-scheme-period F0）。
//
// manifest.yaml 是单一事实源（装载期 ManifestSchema 校验），不在 TS 里维护第二份副本。
// 本模块只存方案/期与发布就绪；目标值在 forms、指标/报表在 data、通知在 notify。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { ManifestSchema, defineModule } from '@platform/sdk'
import { createGoalsRouter } from './routes'

const manifest = ManifestSchema.parse(
  parseYaml(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'manifest.yaml'), 'utf8')),
)

export default defineModule({
  manifest,
  createRouter: ({ pool, goalRefs }) => createGoalsRouter({ pool, goalRefs }),
})
