// goal-period-freeze.test.mjs — 封版收敛器的纯函数（D9）。
import { describe, expect, it } from 'vitest'
import { FROZEN_TABLES, reconcilePlan, reconcilePlanByTable } from './goal-period-freeze.mjs'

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

describe('reconcilePlanByTable（逐表规划）', () => {
  /** 活表名 → 冻结表名（清单里找不到即测试写错，直接抛） */
  const name = (/** @type {string} */ live) => {
    const t = FROZEN_TABLES.find((x) => x.live === live)
    if (t === undefined) throw new Error(`FROZEN_TABLES 里没有 ${live}`)
    return t.frozen
  }
  /** @type {Array<{ period: string, state: 'open' | 'closed' }>} */
  const periods = [
    { period: '2026-11', state: 'closed' },
    { period: '2026-12', state: 'open' },
  ]

  it('★ 后登记的表：别的表已冻结的关闭期，自己还没有行 ⇒ 补冻一次（并标出是补冻）', () => {
    // 2026-12-05 真机：mart_goal_category 登记进清单时 2026-11 早被别的表冻结过 ⇒ 并集判据永远计划不到它
    const frozenByTable = {
      [name('mart_goal_breakdown')]: new Set(['2026-11']),
      [name('mart_outbound_breakdown')]: new Set(['2026-11']),
      [name('mart_wholesale_external_daily')]: new Set(['2026-11']),
      [name('mart_goal_category')]: new Set(),
    }
    const plan = reconcilePlanByTable(periods, frozenByTable)
    expect(plan[name('mart_goal_category')]).toEqual({ freeze: ['2026-11'], unfreeze: [], backfill: ['2026-11'] })
    for (const live of ['mart_goal_breakdown', 'mart_outbound_breakdown', 'mart_wholesale_external_daily']) {
      expect(plan[name(live)], live).toEqual({ freeze: [], unfreeze: [], backfill: [] })
    }
  })

  it('四张表都有该期 ⇒ 无动作（幂等：冻结行不会被新数据覆盖）', () => {
    const frozenByTable = Object.fromEntries(FROZEN_TABLES.map((t) => [t.frozen, new Set(['2026-11'])]))
    for (const t of FROZEN_TABLES) {
      expect(reconcilePlanByTable(periods, frozenByTable)[t.frozen]).toEqual({ freeze: [], unfreeze: [], backfill: [] })
    }
  })

  it('首次冻结（别的表也没有）不算补冻；重开 ⇒ 各自解冻', () => {
    const none = Object.fromEntries(FROZEN_TABLES.map((t) => [t.frozen, new Set()]))
    expect(reconcilePlanByTable(periods, none)[name('mart_goal_category')])
      .toEqual({ freeze: ['2026-11'], unfreeze: [], backfill: [] })
    /** @type {Array<{ period: string, state: 'open' | 'closed' }>} */
    const reopened = [{ period: '2026-11', state: 'open' }]
    const all = Object.fromEntries(FROZEN_TABLES.map((t) => [t.frozen, new Set(['2026-11'])]))
    for (const t of FROZEN_TABLES) {
      expect(reconcilePlanByTable(reopened, all)[t.frozen]).toEqual({ freeze: [], unfreeze: ['2026-11'], backfill: [] })
    }
  })

  it('缺某张表的入参 ⇒ 当作还没有冻结行（不抛）', () => {
    const plan = reconcilePlanByTable(periods, { [name('mart_goal_breakdown')]: new Set(['2026-11']) })
    expect(plan[name('mart_goal_category')].freeze).toEqual(['2026-11'])
    expect(plan[name('mart_goal_category')].backfill).toEqual(['2026-11'])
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
