// goal-breakdown-metrics.test.ts — 目标层级树 L1 指标的**命名契约**（issue #3123）。
//
// 为什么需要：P1a 的 30 条 breakdown 指标是手写的，真机上连续踩了两类笔误——
// 目标值指标写错命名空间（#3099 UNKNOWN_PANEL_METRIC）、比率分子引用了不存在的列名
// （#3104 `sale_target` 应为 `target_sale`）。P2 再加 31 条同族指标 ⇒ 用一张对照表把
// 「id ↔ 层 ↔ 关系 ↔ 列」钉死，笔误在 CI 就红，而不是等到发布看板时才炸。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

interface MetricDecl {
  name: string
  label?: string
  expression?: string
  ratio?: { numerator: string; denominator: string }
  grain?: string[]
}

const yml = parse(readFileSync(fileURLToPath(new URL('../dbt/semantics/l1_metrics.yml', import.meta.url)), 'utf8')) as {
  metrics: MetricDecl[]
}
const byId = new Map(yml.metrics.map((m) => [m.name, m]))

const LEVELS = ['war_zone', 'region_l2', 'store'] as const
const GRAIN = ['period', 'bizday', 'level', 'system_book', 'region_l1', 'region_name', 'branch_num']

/** 层级树每层的 13 个度量列：键 → (id 后缀, 命名空间, 形态, 列或分子, 分母)。 */
const MEASURES: ReadonlyArray<readonly [string, string, 'goal' | 'goal_target', 'expr' | 'ratio', string, string]> = [
  ['sale_target', 'sale', 'goal_target', 'expr', 'target_sale', ''],
  ['sale_actual', 'sale_actual', 'goal', 'expr', 'sale_actual', ''],
  ['sale_rate', 'sale_rate', 'goal', 'ratio', 'sale_actual', 'target_sale'],
  ['delivery_target', 'delivery', 'goal_target', 'expr', 'target_delivery', ''],
  ['delivery_actual', 'delivery_actual', 'goal', 'expr', 'delivery_actual', ''],
  ['delivery_rate', 'delivery_rate', 'goal', 'ratio', 'delivery_actual', 'target_delivery'],
  ['daily_sale', 'daily_sale_actual', 'goal', 'expr', 'daily_sale_actual', ''],
  ['daily_delivery', 'daily_delivery_actual', 'goal', 'expr', 'daily_delivery_actual', ''],
  ['remaining_daily_sale_target', 'remaining_daily_sale_target', 'goal', 'expr', 'remaining_daily_sale_target', ''],
  ['remaining_daily_delivery_target', 'remaining_daily_delivery_target', 'goal', 'expr', 'remaining_daily_delivery_target', ''],
  ['delivery_sale_ratio_target', 'delivery_sale_ratio_target', 'goal', 'ratio', 'target_delivery', 'target_sale'],
  ['delivery_sale_ratio', 'delivery_sale_ratio', 'goal', 'ratio', 'delivery_actual', 'sale_actual'],
  ['outbound_profit', 'outbound_profit_actual', 'goal', 'expr', 'outbound_profit_actual', ''],
]

describe('目标层级树 L1 指标命名契约', () => {
  for (const level of LEVELS) {
    it(`${level}：13 个度量列的指标都存在，且指向本层 level 表的列`, () => {
      for (const [key, suffix, ns, kind, a, b] of MEASURES) {
        const id = `lemeng:${ns}:monthly_store_breakdown_${level}_${suffix}`
        const m = byId.get(id)
        expect(m, `${level}/${key} 缺指标 ${id}`).toBeDefined()
        const rel = `mart_goal_breakdown_${level}`
        if (kind === 'expr') {
          expect(m?.expression, `${id} expression`).toBe(`sum(${rel}.${a})`)
          expect(m?.ratio, `${id} 不该带 ratio`).toBeUndefined()
        } else {
          expect(m?.ratio?.numerator, `${id} numerator`).toBe(`sum(${rel}.${a})`)
          expect(m?.ratio?.denominator, `${id} denominator`).toBe(`sum(${rel}.${b})`)
        }
        expect(m?.grain, `${id} grain`).toEqual(GRAIN)
      }
    })
  }

  it('★ 三层列集合一致：战区/小区各恰 13 条、门店 13 + P1a 另有的 7 条，没有多余命名', () => {
    const prefixOf = (level: string): string => `:monthly_store_breakdown_${level}_`
    /** `lemeng:<ns>:monthly_store_breakdown_<level>_<suffix>` → `<ns>:<suffix>`。 */
    const idsOf = (level: string): string[] => [...byId.keys()]
      .filter((id) => id.includes(prefixOf(level)))
      .map((id) => {
        const at = id.indexOf(prefixOf(level))
        // 去掉源段 `lemeng:`（三层同源），留下 `<命名空间>:<后缀>`
        return `${id.slice(id.indexOf(':') + 1, at)}:${id.slice(at + prefixOf(level).length)}`
      })
      .sort()
    const expected = MEASURES.map(([, suffix, ns]) => `${ns}:${suffix}`).sort()
    expect(idsOf('war_zone')).toEqual(expected)
    expect(idsOf('region_l2')).toEqual(expected)
    // 门店层在 P1a 另有出库金额/毛利的两族 + 时间进度（品牌表与 KPI 在用）。
    expect(idsOf('store')).toEqual([...expected,
      'goal:outbound_amt_actual', 'goal:outbound_amt_rate', 'goal:outbound_margin',
      'goal:outbound_profit_rate', 'goal:pace',
      'goal_target:outbound_amt', 'goal_target:outbound_profit',
    ].sort())
  })

  it('★ label 归一后全仓唯一（物化撞 metrics_title_per_dept_uq）', () => {
    const labels = yml.metrics.map((m) => (m.label ?? '').trim().toLowerCase()).filter((l) => l !== '')
    const dup = labels.filter((l, i) => labels.indexOf(l) !== i)
    expect([...new Set(dup)]).toEqual([])
  })
})

describe('供应链出库板块指标（P3 S1）', () => {
  const CASES: ReadonlyArray<readonly [string, 'expr' | 'ratio', string, string]> = [
    ['lemeng:outbound:breakdown_amount', 'expr', 'sum(mart_outbound_breakdown.delivery_amount + mart_outbound_breakdown.internal_amount)', ''],
    ['lemeng:outbound:breakdown_profit', 'expr', 'sum(mart_outbound_breakdown.delivery_profit + mart_outbound_breakdown.internal_profit)', ''],
    ['lemeng:outbound:breakdown_margin', 'ratio', 'sum(mart_outbound_breakdown.delivery_profit + mart_outbound_breakdown.internal_profit)', 'sum(mart_outbound_breakdown.delivery_amount + mart_outbound_breakdown.internal_amount)'],
  ]
  it('三条指标指向 mart_outbound_breakdown，grain 含三层维度', () => {
    for (const [id, kind, a, b] of CASES) {
      const m = byId.get(id)
      expect(m, `缺指标 ${id}`).toBeDefined()
      if (kind === 'expr') expect(m?.expression).toBe(a)
      else {
        expect(m?.ratio?.numerator).toBe(a)
        expect(m?.ratio?.denominator).toBe(b)
      }
      expect(m?.grain).toEqual(['system_book', 'bizday', 'region_l1', 'region_name', 'branch_num'])
    }
  })
})

describe('外部批发板块指标（P3 S3）', () => {
  it('三条按日指标指向 mart_wholesale_external_daily，grain = 账套×日', () => {
    const cases: ReadonlyArray<readonly [string, 'expr' | 'ratio', string, string]> = [
      ['lemeng:wholesale:external_daily_amount', 'expr', 'sum(mart_wholesale_external_daily.wholesale_amount)', ''],
      ['lemeng:wholesale:external_daily_profit', 'expr', 'sum(mart_wholesale_external_daily.wholesale_profit)', ''],
      ['lemeng:wholesale:external_daily_margin', 'ratio', 'sum(mart_wholesale_external_daily.wholesale_profit)', 'sum(mart_wholesale_external_daily.wholesale_amount)'],
    ]
    for (const [id, kind, a, b] of cases) {
      const m = byId.get(id)
      expect(m, `缺指标 ${id}`).toBeDefined()
      if (kind === 'expr') expect(m?.expression).toBe(a)
      else { expect(m?.ratio?.numerator).toBe(a); expect(m?.ratio?.denominator).toBe(b) }
      expect(m?.grain).toEqual(['system_book', 'bizday'])
    }
  })
})

describe('商品 TOP 板块指标（P3 S2）', () => {
  it('商品销售/出库三条指标存在，grain 含 item_num', () => {
    const cases: ReadonlyArray<readonly [string, string, string[]]> = [
      ['lemeng:retail:item_net_amount', 'sum(fct_retail_item_sale.net_amount)', ['system_book', 'bizday', 'branch_num', 'item_num']],
      ['lemeng:outbound:item_amount', 'sum(fct_transfer_item.r_net)', ['system_book', 'bizday', 'item_num']],
      ['lemeng:outbound:item_profit', 'sum(fct_transfer_item.g_gross)', ['system_book', 'bizday', 'item_num']],
    ]
    for (const [id, expr, grain] of cases) {
      const m = byId.get(id)
      expect(m, `缺指标 ${id}`).toBeDefined()
      expect(m?.expression).toBe(expr)
      expect(m?.grain).toEqual(grain)
    }
  })
})

describe('类别出库板块指标（P3 S4）', () => {
  const GRAIN = ['period', 'bizday', 'system_book', 'category']
  const exprs: ReadonlyArray<readonly [string, string, string]> = [
    ['lemeng:goal_target:category_outbound_amt', 'sum(mart_goal_category.target_outbound_amt)', ''],
    ['lemeng:goal_target:category_outbound_profit', 'sum(mart_goal_category.target_outbound_profit)', ''],
    ['lemeng:goal:category_outbound_amount', 'sum(mart_goal_category.actual_amount)', ''],
    ['lemeng:goal:category_outbound_profit', 'sum(mart_goal_category.actual_profit)', ''],
  ]
  const ratios: ReadonlyArray<readonly [string, string, string]> = [
    ['lemeng:goal:category_outbound_rate', 'sum(mart_goal_category.actual_amount)', 'sum(mart_goal_category.target_outbound_amt)'],
    ['lemeng:goal:category_outbound_margin', 'sum(mart_goal_category.actual_profit)', 'sum(mart_goal_category.actual_amount)'],
    ['lemeng:goal:category_pace', 'sum(mart_goal_category.days_elapsed::numeric)', 'sum(mart_goal_category.total_days)'],
  ]
  it('七条指标都指向 mart_goal_category，grain = 期 × 日 × 账套 × 类别', () => {
    for (const [id, e] of exprs) {
      const m = byId.get(id)
      expect(m, `缺指标 ${id}`).toBeDefined()
      expect(m?.expression).toBe(e)
      expect(m?.grain).toEqual(GRAIN)
    }
    for (const [id, n, d] of ratios) {
      const m = byId.get(id)
      expect(m, `缺指标 ${id}`).toBeDefined()
      expect(m?.ratio?.numerator).toBe(n)
      expect(m?.ratio?.denominator).toBe(d)
      expect(m?.grain).toEqual(GRAIN)
    }
  })
})
