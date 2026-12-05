import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ManifestSchema } from '@platform/sdk'
import mod from './index'

// 模块回归锁（F0.0）：三同 id、权限码矩阵、声明↔注册双向一致、迁移目录在位。
// 装载期由宿主 ManifestSchema.parse + 双向核对再验一遍；这里钉的是声明自身不漂。

describe('goals 模块声明（D13 / F0.0）', () => {
  it('manifest.yaml 过 schema，id = goals（三同之一）', () => {
    const m = ManifestSchema.parse(mod.manifest)
    expect(m.id).toBe('goals')
    expect(m.name).toBe('目标')
    expect(m.migrations?.dir).toBe('./migrations')
  })

  it('权限码矩阵：view/manage 两码，均为 goals: 前缀', () => {
    const codes = mod.manifest.permissions.map((p) => p.code).sort()
    expect(codes).toEqual(['goals:manage', 'goals:view'])
  })

  it('api.internal 声明集合与 createRouter 注册的路由集合逐条一致（双向核对的本地版）', () => {
    const declared = new Set((mod.manifest.api?.internal ?? []).map((e) => `${e.method} ${e.path}`))
    const registered = new Set(
      mod
        .createRouter({ pool: null as never })
        .routes.filter((r) => r.method !== 'ALL')
        .map((r) => `${r.method} ${r.path}`),
    )
    const undeclared = [...registered].filter((x) => !declared.has(x))
    const unregistered = [...declared].filter((x) => !registered.has(x))
    expect(undeclared, '注册了但未声明（装载即挂）').toEqual([])
    expect(unregistered, '声明了但未注册（永不可达）').toEqual([])
    expect(declared.size).toBe(9)
  })

  it('写侧端点一律 goals:manage（发布也是人 gate，不开新码）', () => {
    for (const e of mod.manifest.api?.internal ?? []) {
      if (e.method !== 'GET') expect(e.scope, `${e.method} ${e.path}`).toBe('goals:manage')
    }
  })

  it('console 菜单：/console/goals，入口 goals:view', () => {
    const entry = mod.manifest.frontend?.console?.[0]
    expect(entry).toMatchObject({ path: '/console/goals', title: '目标', scope: 'goals:view' })
  })

  it('migrations 目录在位（001_goal_kernel.sql 已落）', () => {
    expect(existsSync(join(dirname(fileURLToPath(import.meta.url)), 'migrations', '001_goal_kernel.sql'))).toBe(true)
  })
})
