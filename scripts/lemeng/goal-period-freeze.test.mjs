// goal-period-freeze.test.mjs — 封版收敛器的纯函数（D9）。
import { describe, expect, it } from 'vitest'
import { FROZEN_TABLES, reconcilePlan } from './goal-period-freeze.mjs'

describe('reconcilePlan', () => {
  it('★ 关闭且未冻结 ⇒ 冻结；打开且有冻结 ⇒ 解冻；其余不动', () => {
    const plan = reconcilePlan(
      [
        { period: '2026-09', state: 'closed' },
        { period: '2026-10', state: 'closed' },
        { period: '2026-11', state: 'open' },
        { period: '2026-12', state: 'open' },
      ],
      new Set(['2026-10', '2026-11']),
    )
    expect(plan).toEqual({ freeze: ['2026-09'], unfreeze: ['2026-11'] })
  })

  it('已冻结的关闭期不重复冻结（幂等；冻结行不会被新数据覆盖）', () => {
    expect(reconcilePlan([{ period: '2026-09', state: 'closed' }], new Set(['2026-09'])))
      .toEqual({ freeze: [], unfreeze: [] })
  })

  it('去重 + 排序（同一期多方案各有一行）', () => {
    expect(reconcilePlan(
      [{ period: '2026-12', state: 'closed' }, { period: '2026-11', state: 'closed' }, { period: '2026-12', state: 'closed' }],
      new Set(),
    ).freeze).toEqual(['2026-11', '2026-12'])
  })
})

describe('FROZEN_TABLES 清单', () => {
  it('覆盖看板依赖的三张活 mart，且每张都有期表达式与粒度键', () => {
    expect(FROZEN_TABLES.map((t) => t.live).sort()).toEqual([
      'mart_goal_breakdown', 'mart_goal_category', 'mart_outbound_breakdown', 'mart_wholesale_external_daily',
    ])
    for (const t of FROZEN_TABLES) {
      expect(t.frozen).toMatch(/^goal_frozen_/)
      expect(t.periodExpr).toBeTruthy()
      expect(t.keys.length).toBeGreaterThan(0)
    }
  })
})
