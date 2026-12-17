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
          // 层级槽：每层每列各填一条不同指标（同层同 id 会撞 HIERARCHY_MEASURE_UNIQUE）；
          // 声明了按时间进度的列另给进度槽一条值（P4-1）。
          if (s.levels !== undefined) {
            return s.levels.flatMap((lv) => lv.measures.flatMap((m) => [[m.key, `m:${m.key}`], ...(m.paceKey === undefined ? [] : [[m.paceKey, `m:${m.paceKey}`]])]))
          }
          // 宽表槽：列键各填一条不同指标（同 id 会撞 DUPLICATE_MEASURE）；同上
          if (s.measures !== undefined) {
            return s.measures.flatMap((m) => [[m.key, `m:${m.key}`], ...(m.paceKey === undefined ? [] : [[m.paceKey, `m:${m.paceKey}`]])])
          }
          // KPI 槽：分母 / 时间进度的槽位键也是必填的取数部分（P4-1；副行里的 `${key}` 由编译器换成指标 id）
          const own: Array<[string, string]> = [[s.key, 'm:x']]
          if (s.denominatorKey !== undefined) own.push([s.denominatorKey, 'm:den'])
          if (s.paceKey !== undefined) own.push([s.paceKey, 'm:pace'])
          return own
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


describe('目标看板模板（P4-1 换装：对齐 data-analysis，设计 2026-12-16-goal-dashboard-ui-parity §4）', () => {
  const dash = templateById('goal_dashboard_p1')!
  const compiled = compileTemplate(dash, GOAL_DASHBOARD_VALUES)
  const spec = compiled.ok ? { ...compiled.spec, period: { mode: 'month' as const, month: '2026-12' } } : null
  type TableP = Extract<NonNullable<typeof spec>['panels'][number], { chart: 'table' }>
  type KpiP = Extract<NonNullable<typeof spec>['panels'][number], { chart: 'kpi' }>
  const kpiAt = (i: number): KpiP => {
    const p = spec!.panels[i]
    if (p === undefined || p.chart !== 'kpi') throw new Error(`第 ${i} 个面板不是 KPI`)
    return p
  }
  const panel = (title: string): TableP => {
    const p = spec!.panels.find((x) => x.title === title)
    if (p === undefined || p.chart !== 'table') throw new Error(`没有表格面板「${title}」`)
    return p
  }

  it('★ 顺序与并排：6 KPI → 品牌 → 门店 → 商品销售 TOP → 商品出库 TOP → 类别 → 供应链 | 外部批发', () => {
    expect(dash.slots.map((s) => [s.chart, s.span])).toEqual([
      ['kpi', 4], ['kpi', 4], ['kpi', 4], ['kpi', 4], ['kpi', 4], ['kpi', 4],
      ['table', 24], ['hierarchy_table', 24], ['table', 24], ['table', 24], ['table', 24],
      ['hierarchy_table', 12], ['table', 12],
    ])
  })

  it('★ 报表级呈现：页头、关切换条与打印、挂监控收页头、紧凑密度、空值文案；编译后原样带出', () => {
    const presentation = {
      header: { badge: 'period', subtitle: ['range', 'data_updated', 'last_collected'], back: { label: '目标', href: '/console/goals' } },
      periodBar: false, print: false, monitor: 'header', density: 'compact', emptyText: '—',
    }
    expect(dash.presentation).toEqual(presentation)
    expect(spec!.presentation).toEqual(presentation)
  })

  it('★ KPI：分子 ÷ 分母显式声明；副行里的槽位键已换成指标 id；徽标 / 悬停 / 着色', () => {
    const k = kpiAt(0)
    expect(k).toMatchObject({
      chart: 'kpi', title: '门店零售金额完成率',
      metricId: 'lemeng:goal:monthly_store_breakdown_total_sale_actual',
      denominatorMetricId: 'lemeng:goal_target:monthly_store_breakdown_total_sale',
      format: 'percent', decimals: 1, badge: true, hover: true, receipt: 'hover',
      tone: { kind: 'pace', paceMetricId: 'lemeng:goal:monthly_store_breakdown_total_pace' },
    })
    expect(k.subLine).toBe(
      '{{metric:lemeng:goal:monthly_store_breakdown_total_sale_actual|fmt:wan}} / '
      + '{{metric:lemeng:goal_target:monthly_store_breakdown_total_sale|fmt:wan}} · 进度 '
      + '{{metric:lemeng:goal:monthly_store_breakdown_total_pace|fmt:percent|decimals:0}}',
    )
    // 两张比率卡：卡面不放「计算过程」
    expect(kpiAt(4).receipt).toBe('hover')
    expect(kpiAt(5).receipt).toBe('hover')
    expect(spec!.panels.slice(0, 4).map((p) => p.title)).toEqual([
      '门店零售金额完成率', '门店配送金额完成率', '供应链出库目标完成率', '供应链出库毛利完成率',
    ])
    // 两张比率卡：没有徽标与悬停（老系统如此）；配销比 0 位小数、不着色；毛利率 ÷ 12% 三色
    expect(kpiAt(4)).toMatchObject({ title: '总配销比', decimals: 0, metricId: 'lemeng:goal:monthly_store_breakdown_total_delivery_actual', denominatorMetricId: 'lemeng:goal:monthly_store_breakdown_total_sale_actual' })
    expect(kpiAt(4)).not.toHaveProperty('badge')
    expect(kpiAt(4)).not.toHaveProperty('tone')
    expect(kpiAt(5)).toMatchObject({ title: '毛利率', tone: { kind: 'vs_floor', floor: 0.12 } })
    expect(kpiAt(5).subLine).toContain('目标 12%')
  })

  it('★ 品牌×指标：板名带报表标题占位、隐藏键列、中文列名、万格式、合计行', () => {
    const brand = panel('{title}·品牌×指标')
    expect(brand).toMatchObject({
      dims: ['system_book'], hide: ['system_book'], columnLabels: { brand_name: '品牌' }, summary: 'total',
    })
    expect(brand.slice).toMatchObject({ dimensions: ['system_book'], total: true })
    expect(brand.measures!.map((m) => [m.label, m.format, m.decimals])).toEqual([
      ['销售目标', 'currency_wan', undefined], ['销售金额', 'currency_wan', undefined], ['销售完成率', 'percent', 1],
      ['配送金额', 'currency_wan', undefined], ['配销比', 'percent', 0], ['配送毛利', 'currency_wan', undefined], ['配送毛利率', 'percent', 1],
    ])
    expect(brand.measures![2]!.tone).toEqual({ kind: 'pace', paceMetricId: 'lemeng:goal:monthly_store_breakdown_total_pace' })
    expect(brand.measures![4]!.tone).toBeUndefined()
    // 只有毛利率比 12%；配送毛利是金额，不拿它去比 12%（2026-12-17 真机核对订正）
    expect(brand.measures![5]!.tone).toBeUndefined()
    expect(brand.measures![6]!.tone).toEqual({ kind: 'vs_floor', floor: 0.12 })
    // 合计随同一条查询带回（服务端算）
    const body = panelQueryBodyOf({ ...brand, measures: undefined, metricId: brand.measures![0]!.metricId }, {})
    expect(body).toMatchObject({ dimensions: ['system_book'], total: true })
  })

  it('★ 门店零售/配送数据报表：首列「大区名称」、12 列与老系统一致、三层仍是战区/小区/门店', () => {
    const trees = spec!.panels.filter((p): p is HierarchyTablePanel => p.chart === 'hierarchy_table')
    expect(trees).toHaveLength(2)
    const tree = trees[0]!
    expect(tree.title).toBe('{title}·门店零售/配送数据报表')
    expect(tree.labelColumn).toBe('大区名称')
    expect(tree.levels.map((lv) => [lv.level, lv.dims])).toEqual([
      ['war_zone', ['region_l1']],
      ['region_l2', ['region_l1', 'region_name']],
      ['store', ['region_l1', 'region_name', 'system_book', 'branch_num']],
    ])
    const labels = ['销售目标', '销售金额', '销售完成率', '配送目标', '配送金额', '配送完成率', '当天销售金额', '最新一日配送金额',
      '剩余日均销售目标', '剩余日均配送目标', '配销比目标', '配销比']
    for (const lv of tree.levels) {
      expect(lv.measures.map((m) => m.label)).toEqual(labels)
      expect(lv.sortBy).toBe(2)
      expect(lv.mobileMeasures).toEqual([2, 5, 6])
    }
    // 期已结束 ⇒ 当天 / 剩余日这四列显示「—」（老系统如此），其余列不受影响
    expect(labels.map((l, i) => [l, tree.levels[0]!.measures[i]!.hideAfterPeriodEnd === true]).filter(([, d]) => d).map(([l]) => l)).toEqual([
      '当天销售金额', '最新一日配送金额', '剩余日均销售目标', '剩余日均配送目标',
    ])
    // 着色：完成率按时间进度；剩余日均负数标红；配销比目标整列浅灰；配销比对比目标三色
    const m = tree.levels[0]!.measures
    expect(m[2]!.tone).toEqual({ kind: 'pace', paceMetricId: 'lemeng:goal:monthly_store_breakdown_total_pace' })
    expect(m[8]!.tone).toEqual({ kind: 'negative' })
    expect(m[10]).toMatchObject({ muted: true, decimals: 0 })
    expect(m[11]!.tone).toEqual({ kind: 'vs_target', targetLabel: '配销比目标' })
    expect(m.map((x) => x.format)).toEqual(['currency_wan', 'currency_wan', 'percent', 'currency_wan', 'currency_wan', 'percent',
      'currency_wan', 'currency_wan', 'currency_wan', 'currency_wan', 'percent', 'percent'])
    const idsOf = (li: number): string[] => hierarchyLevelBodiesOf(tree, li, {}).map(({ body }) => String(body.metricId))
    expect(idsOf(0).slice(0, 3)).toEqual([
      'lemeng:goal_target:monthly_store_breakdown_war_zone_sale',
      'lemeng:goal:monthly_store_breakdown_war_zone_sale_actual',
      'lemeng:goal:monthly_store_breakdown_war_zone_sale_rate',
    ])
    expect(idsOf(1)[0]).toBe('lemeng:goal_target:monthly_store_breakdown_region_l2_sale')
    expect(idsOf(2)[0]).toBe('lemeng:goal_target:monthly_store_breakdown_store_sale')
    for (const li of [0, 1, 2]) {
      expect(idsOf(li)).toHaveLength(12)
      for (const { body } of hierarchyLevelBodiesOf(tree, li, {})) expect(body.dimensions).toEqual(tree.levels[li]!.dims)
    }
  })

  it('★ 类别表：合计行挪到表尾、行序 水果/标品/耗材、没有时间进度列', () => {
    const category = panel('{title}·供应链出库·品类汇总')
    expect(category.dims).toEqual(['category'])
    expect(category).toMatchObject({ columnLabels: { category: '类别' }, footerRow: { column: 'category', equals: '合计' }, rowOrder: ['水果', '标品', '耗材'] })
    expect(category.measures!.map((m) => [m.metricId, m.label, m.format, m.decimals])).toEqual([
      ['lemeng:goal_target:category_outbound_amt', '出库目标', 'currency_wan', undefined],
      ['lemeng:goal:category_outbound_amount', '出库金额', 'currency_wan', undefined],
      ['lemeng:goal:category_outbound_rate', '出库完成率', 'percent', 1],
      ['lemeng:goal_target:category_outbound_profit', '毛利目标', 'currency_wan', undefined],
      ['lemeng:goal:category_outbound_profit', '出库毛利', 'currency_wan', undefined],
      ['lemeng:goal:category_outbound_margin', '毛利率', 'percent', 1],
    ])
    expect(category.measures![2]!.tone).toEqual({ kind: 'pace', paceMetricId: 'lemeng:goal:monthly_store_breakdown_total_pace' })
    expect(category.measures![5]!.tone).toEqual({ kind: 'below_floor', floor: 0.12 })
    expect(panelQueryBodyOf(category, {}).dimensions).toEqual(['category'])
  })

  it('商品榜与批发：板名、中文列名、隐藏辅助列、万格式', () => {
    const sale = panel('销售商品 TOP 榜')
    expect(sale).toMatchObject({ hide: ['item_code', 'brand_names'], columnLabels: { item_name: '商品名称' } })
    expect(sale.dims).toEqual(['item_code', 'item_name', 'brand_names'])
    expect(sale.topN).toBe(20)
    expect(sale.measures!.map((m) => [m.label, m.metricId, m.format])).toEqual([
      ['销售金额', 'lemeng:item_code:sale_amount', 'currency_wan'], ['销售毛利', 'lemeng:item_code:sale_profit', 'currency_wan'],
    ])
    const out = panel('出库商品 TOP 榜')
    expect(out.measures!.map((m) => m.metricId)).toEqual(['lemeng:item_code:out_amount', 'lemeng:item_code:out_profit'])
    const wholesale = panel('{range}外部批发客户出库报表')
    expect(wholesale).toMatchObject({ dims: ['bizday'], span: 12, columnLabels: { bizday: '时间' } })
    expect(wholesale.slice?.orderBy).toEqual([{ column: 'bizday', dir: 'asc' }])
    expect(panelQueryBodyOf(wholesale, {}).dimensions).toEqual(['bizday'])
  })

  it('供应链出库数据报表：板名带日期占位、首列「大区名称」、与批发并排各占一半', () => {
    const trees = spec!.panels.filter((p): p is HierarchyTablePanel => p.chart === 'hierarchy_table')
    const supply = trees[1]!
    expect(supply.title).toBe('{range}供应链出库数据报表')
    expect(supply.labelColumn).toBe('大区名称')
    expect(supply.span).toBe(12)
    expect(supply.levels.map((lv) => [lv.level, lv.dims, lv.measures.map((m) => m.label)])).toEqual([
      ['war_zone', ['region_l1'], ['出库金额', '出库毛利', '毛利率']],
      ['region_l2', ['region_l1', 'region_name'], ['出库金额', '出库毛利', '毛利率']],
      ['store', ['region_l1', 'region_name', 'system_book', 'branch_num'], ['出库金额', '出库毛利', '毛利率']],
    ])
    expect(hierarchyLevelBodiesOf(supply, 0, {}).map(({ body }) => body.metricId)).toEqual([
      'lemeng:outbound:breakdown_amount', 'lemeng:outbound:breakdown_profit', 'lemeng:outbound:breakdown_margin',
    ])
  })

  it('★ 编译出的 spec（13 个面板）过 schema 与 lint', () => {
    expect(compiled.ok, compiled.ok ? '' : `${compiled.reason}:${compiled.detail ?? ''}`).toBe(true)
    const parsed = ReportSpecSchema.safeParse(spec)
    expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(true)
    expect(spec!.panels).toHaveLength(13)
    expect(lintReportSpec(spec!).filter((i) => i.level === 'error')).toEqual([])
  })

  it('★ 品牌表 / 战区门店表的每条度量查询都下推 dimensions（服务端分组；#3127 真机缺陷）', () => {
    const dimsByTitle = (title: string): string[][] => spec!.panels
      .filter((p): p is TableP => p.chart === 'table' && p.title === title)
      .map((p) => {
        // 与渲染器的扇出同一姿势：切片形状由面板决定、只装配一次，逐度量列只换 metricId。
        const base = panelQueryBodyOf(p, {})
        return Array.isArray(base.dimensions) ? (base.dimensions as string[]) : []
      })
    expect(dimsByTitle('{title}·品牌×指标')).toEqual([['system_book']])
    const trees = spec!.panels.filter((p): p is HierarchyTablePanel => p.chart === 'hierarchy_table')
    for (const { body } of hierarchyLevelBodiesOf(trees[0]!, 0, {})) expect(body.dimensions).toEqual(['region_l1'])
  })

  it('★ 副行引用了没有取值的槽位键 ⇒ 编译失败并点名', () => {
    const template = {
      ...dash,
      slots: dash.slots.map((s) => (s.key === 'sale_rate' ? { ...s, subLine: '进度 {{metric:${no_such_slot}|fmt:percent}}' } : s)),
    }
    const out = compileTemplate(template, GOAL_DASHBOARD_VALUES)
    expect(out).toEqual({ ok: false, reason: 'UNKNOWN_SLOT', keys: ['no_such_slot'] })
  })
})
