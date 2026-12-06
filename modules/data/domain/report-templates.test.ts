// report-templates.test.ts — 模板槽位（R2）：必填/可选/未知槽与 schema 收口。
import { describe, expect, it } from 'vitest'
import { GOAL_DASHBOARD_VALUES, compileTemplate, REPORT_TEMPLATES, templateById } from './report-templates'
import { hierarchyLevelBodiesOf, panelQueryBodyOf } from './report-query'
import type { HierarchyTablePanel } from './report-spec'
import { lintReportSpec } from './report-lint'
import { ReportSpecSchema } from './report-spec'

const daily = templateById('daily_ops')!

describe('compileTemplate', () => {
  it('必填槽齐 ⇒ 产出合法 spec，且通过语义 lint', () => {
    const out = compileTemplate(daily, { revenue: 'm:sales', orders: 'm:orders', trend: 'm:sales' })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.spec.panels.map((p) => p.chart)).toEqual(['kpi', 'kpi', 'line', 'ai_text'])
    expect(out.spec.period).toEqual({ mode: 'last_7_days' })
    expect(lintReportSpec(out.spec)).toEqual([])
  })

  it('可选槽留空 ⇒ 省略该面板（不给残缺面板）', () => {
    const out = compileTemplate(daily, { revenue: 'm:sales', orders: 'm:orders', trend: 'm:sales' })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.spec.panels.filter((p) => p.chart === 'kpi')).toHaveLength(2)
  })

  it('缺必填槽 ⇒ 失败并列出键', () => {
    const out = compileTemplate(daily, { revenue: 'm:sales' })
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('MISSING_REQUIRED_SLOT')
    expect(out.keys).toEqual(['orders', 'trend'])
  })

  it('未知槽 ⇒ 失败（防拼写错误静默丢失）', () => {
    const out = compileTemplate(daily, {
      revenue: 'm:sales', orders: 'm:orders', trend: 'm:sales', revenu: 'm:x',
    })
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('UNKNOWN_SLOT')
    expect(out.keys).toEqual(['revenu'])
  })

  it('内置模板本身都能用最小填法编译（防止模板与 schema 漂移）', () => {
    for (const t of REPORT_TEMPLATES) {
      const values = Object.fromEntries(
        t.slots.flatMap((s) => {
          if (s.chart === 'ai_text') return []
          // 层级槽：每层每列各填一条不同指标（同层同 id 会撞 HIERARCHY_MEASURE_UNIQUE）
          if (s.levels !== undefined) return s.levels.flatMap((lv) => lv.measures.map((m) => [m.key, `m:${m.key}`]))
          // 宽表槽：列键各填一条不同指标（同 id 会撞 DUPLICATE_MEASURE）
          if (s.measures !== undefined) return s.measures.map((m) => [m.key, `m:${m.key}`])
          return [[s.key, 'm:x']]
        }),
      )
      const out = compileTemplate(t, values)
      expect(out.ok, `模板 ${t.id} 编译失败：${out.ok ? '' : out.reason}`).toBe(true)
    }
  })
})

describe('目标达成模板（件② #2708 / C2）', () => {
  const goal = templateById('goal_achievement')!

  it('槽位形状：达成/进度 KPI + 按门店达标表（target=1 着色）+ 节奏折线 + 分析', () => {
    // 比率声明（060）⇒ KPI 合计 = Σ分子/Σ分母、折线逐点同理，与 data-analysis 呈现一致。
    expect(goal.slots.map((s) => s.chart)).toEqual(['kpi', 'kpi', 'table', 'line', 'ai_text'])
    const table = goal.slots.find((s) => s.key === 'by_store')!
    expect(table.dims).toEqual(['branch_num'])
    const sale = table.measures!.find((m) => m.key === 'sale_rate')!
    expect(sale).toMatchObject({ target: 1, colorSemantics: 'target', format: 'percent', required: true })
  })

  it('编译 → 合法 spec，且 target/colorSemantics 透传到宽表列（不是模板层的死字段）', () => {
    const out = compileTemplate(goal, {
      achievement: 'lemeng:goal:monthly_store_sale_sale_achievement_rate',
      progress: 'lemeng:goal:monthly_store_sale_sale_progress_rate',
      sale_rate: 'lemeng:goal:monthly_store_sale_sale_achievement_rate',
      outbound_rate: 'lemeng:goal:monthly_store_sale_outbound_achievement_rate',
      pace: 'lemeng:goal:monthly_store_sale_sale_progress_rate',
      rhythm: 'lemeng:goal:monthly_store_sale_sale_achievement_rate',
    })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    // 无默认期间只会得到 MISSING_PERIOD（warn）；不许有 error 级问题
    expect(lintReportSpec(out.spec).filter((i) => i.level === 'error')).toEqual([])
    const table = out.spec.panels.find((p) => p.chart === 'table' && 'measures' in p && p.measures !== undefined)!
    const measures = (table as { measures: Array<{ target?: number; colorSemantics?: string }> }).measures
    expect(measures[0]).toMatchObject({ target: 1, colorSemantics: 'target' })
  })

  it('缺必填达成率槽 ⇒ 失败（不产出没有达成率的「目标」报表）', () => {
    const out = compileTemplate(goal, { sale_rate: 'm:sale' })
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('MISSING_REQUIRED_SLOT')
  })
})


describe('目标看板 P1 模板', () => {
  const dash = templateById('goal_dashboard_p1')!

  it('6 KPI + 品牌表 + 层级树；树 = 战区/小区/门店三层 × 13 列', () => {
    expect(dash.slots.map((s) => s.chart)).toEqual([
      'kpi', 'kpi', 'kpi', 'kpi', 'kpi', 'kpi', 'table', 'hierarchy_table', 'table', 'table', 'table', 'hierarchy_table', 'table',
    ])
    expect(dash.slots.find((s) => s.key === 'brand')!.measures).toHaveLength(7)
    const tree = dash.slots.find((s) => s.key === 'tree')!
    expect(tree.levels!.map((lv) => [lv.level, lv.dims])).toEqual([
      ['war_zone', ['region_l1']],
      ['region_l2', ['region_l1', 'region_name']],
      ['store', ['region_l1', 'region_name', 'system_book', 'branch_num']],
    ])
    for (const lv of tree.levels!) {
      expect(lv.measures.map((m) => m.label)).toEqual([
        '销售目标', '销售金额', '销售完成率', '配送目标', '配送金额', '配送完成率', '当日销售金额', '当日配送金额',
        '剩余日均销售目标', '剩余日均配送目标', '配销比目标', '配销比', '出库毛利',
      ])
      expect(lv.sortBy).toBe(2)
      expect(lv.mobileMeasures).toEqual([2, 5, 6])
    }
  })

  it('编译 → 合法 spec，13 个面板；KPI 指标固定到 total_*，表到 store_*', () => {
    const out = compileTemplate(dash, GOAL_DASHBOARD_VALUES)
    expect(out.ok).toBe(true)
    if (!out.ok) return
    const parsed = ReportSpecSchema.safeParse({ ...out.spec, period: { mode: 'month', month: '2026-12' } })
    expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(true)
    expect(out.spec.panels).toHaveLength(13)
    const kpi = out.spec.panels[0] as { metricId: string; chart: string }
    expect(kpi.chart).toBe('kpi')
    expect(kpi.metricId).toBe('lemeng:goal:monthly_store_breakdown_total_sale_rate')
    const table = out.spec.panels.find((p) => p.chart === 'table' && 'measures' in p && p.measures !== undefined) as { measures: Array<{ metricId: string }> }
    expect(table.measures[0]!.metricId).toBe('lemeng:goal_target:monthly_store_breakdown_store_sale')
    const itemTop = out.spec.panels.find((p) => p.chart === 'table' && p.title === '商品销售 TOP') as Extract<typeof out.spec.panels[number], { chart: 'table' }>
    // 集团口径（2026-12-06）：按 item_code 合并两账套，品牌列说明该商品在哪些品牌卖过。
    expect(itemTop.dims).toEqual(['item_code', 'item_name', 'brand_names'])
    expect(itemTop.topN).toBe(20)
    expect(itemTop.measures?.map((m) => m.metricId)).toEqual(['lemeng:item_code:sale_amount', 'lemeng:item_code:sale_profit'])
    const itemOut = out.spec.panels.find((p) => p.chart === 'table' && p.title === '商品出库 TOP') as Extract<typeof out.spec.panels[number], { chart: 'table' }>
    expect(itemOut.dims).toEqual(['item_code', 'item_name', 'brand_names'])
    expect(itemOut.measures?.map((m) => m.metricId)).toEqual(['lemeng:item_code:out_amount', 'lemeng:item_code:out_profit'])
    const category = out.spec.panels.find((p) => p.chart === 'table' && p.title === '类别出库') as Extract<typeof out.spec.panels[number], { chart: 'table' }>
    expect(category.dims).toEqual(['category'])
    expect(category.measures?.map((m) => m.metricId)).toEqual([
      'lemeng:goal_target:category_outbound_amt', 'lemeng:goal:category_outbound_amount',
      'lemeng:goal:category_outbound_rate', 'lemeng:goal_target:category_outbound_profit',
      'lemeng:goal:category_outbound_profit', 'lemeng:goal:category_outbound_margin', 'lemeng:goal:category_pace',
    ])
    expect(category.measures?.map((m) => m.label)).toEqual(['出库目标', '出库金额', '完成率', '毛利目标', '出库毛利', '毛利率', '时间进度'])
    expect(panelQueryBodyOf(category, {}).dimensions).toEqual(['category'])
    const wholesale = out.spec.panels.find((p) => p.chart === 'table' && p.title === '外部批发') as Extract<typeof out.spec.panels[number], { chart: 'table' }>
    expect(wholesale.dims).toEqual(['bizday'])
    expect(wholesale.slice?.orderBy).toEqual([{ column: 'bizday', dir: 'asc' }])
    expect(panelQueryBodyOf(wholesale, {}).dimensions).toEqual(['bizday'])
    const trees = out.spec.panels.filter((p) => p.chart === 'hierarchy_table') as HierarchyTablePanel[]
    expect(trees).toHaveLength(2)
    const tree = trees[0]!
    expect(tree.levels.map((lv) => lv.measures.length)).toEqual([13, 13, 13])
    const supply = trees[1]!
    expect(supply.title).toBe('供应链出库')
    expect(supply.levels.map((lv) => [lv.level, lv.dims, lv.measures.map((m) => m.label)])).toEqual([
      ['war_zone', ['region_l1'], ['出库金额', '出库毛利', '毛利率']],
      ['region_l2', ['region_l1', 'region_name'], ['出库金额', '出库毛利', '毛利率']],
      ['store', ['region_l1', 'region_name', 'system_book', 'branch_num'], ['出库金额', '出库毛利', '毛利率']],
    ])
    expect(hierarchyLevelBodiesOf(supply, 0, {}).map(({ body }) => body.metricId)).toEqual([
      'lemeng:outbound:breakdown_amount', 'lemeng:outbound:breakdown_profit', 'lemeng:outbound:breakdown_margin',
    ])
    const idsOf = (li: number): string[] => hierarchyLevelBodiesOf(tree, li, {}).map(({ body }) => String(body.metricId))
    expect(idsOf(0).slice(0, 3)).toEqual([
      'lemeng:goal_target:monthly_store_breakdown_war_zone_sale',
      'lemeng:goal:monthly_store_breakdown_war_zone_sale_actual',
      'lemeng:goal:monthly_store_breakdown_war_zone_sale_rate',
    ])
    expect(idsOf(1)[0]).toBe('lemeng:goal_target:monthly_store_breakdown_region_l2_sale')
    expect(idsOf(2)[0]).toBe('lemeng:goal_target:monthly_store_breakdown_store_sale')
    for (const li of [0, 1, 2]) {
      for (const { body } of hierarchyLevelBodiesOf(tree, li, {})) expect(body.dimensions).toEqual(tree.levels[li]!.dims)
    }
  })

  it('★ 品牌表/战区门店表的每条度量查询都下推 dimensions（服务端分组；#3127 真机缺陷）', () => {
    // 端到端钉住：模板编译出的面板 ⇒ 实际发出的 /query 体。此前 dims 不下推 ⇒ 品牌表在页面上
    // 出 239 行门店（原始粒度明细），而不是 2 行品牌汇总。
    const out = compileTemplate(dash, GOAL_DASHBOARD_VALUES)
    if (!out.ok) throw new Error(out.reason)
    const dimsByTitle = (title: string): string[][] => out.spec.panels
      .filter((p): p is Extract<typeof p, { chart: 'table' }> => p.chart === 'table' && p.title === title)
      .map((p) => {
        // 与渲染器的扇出同一姿势：切片形状由面板决定、只装配一次，逐度量列只换 metricId。
        const base = panelQueryBodyOf(p, {})
        return Array.isArray(base.dimensions) ? (base.dimensions as string[]) : []
      })
    expect(dimsByTitle('品牌×指标')).toEqual([['system_book']])
  })
})
