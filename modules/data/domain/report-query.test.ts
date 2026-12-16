// report-query.test.ts — 报表 args / query body / 对比段装配的单元测试（计划 2026-10-26 Task 2）。
//
// 判据（与 ReportView 的既有行为逐条对齐，抽函数不改语义）：
//  · 期间窗口**最后**写入（规格级当前期间优先于面板自带 bizday）；`timeScoped === false` 不注入；
//  · 门店覆盖只作用于**声明过** `branch_num` 的面板（不静默给其余面板加参）；
//  · 无 slice ⇒ body 只有 `{metricId, args}`（旧规格逐字节一致，不凭空补 `dimensions: []`）；
//  · slice 的 dimensions 回退顺序 = `slice.dimensions` → 面板 dims；两者都空时**不发**；
//  · kpi ⇒ 显式合计（`args.total = true`，前端不对明细行求和）；
//  · 对比段：auto 依期间模式（月 → 上月同日期段；其余 → 等长前移），none / 无期间 ⇒ null。
import { describe, expect, it } from 'vitest'
import type { DataPanel } from './report-query'
import {
  chartCompareRangesOf, compareRangeOf, comparisonCovered, coverageArgsOf, coverageOfQueryResult, coverageQueryBodyOf,
  hierarchyLevelBodiesOf, panelArgsOf, panelQueryBodyOf,
} from './report-query'
import type { KpiPanel } from './report-spec'

const RANGE = { from: '2026-10-01', to: '2026-10-19' }

const line: DataPanel = {
  chart: 'line', title: '趋势', metricId: 'm', dims: ['bizday'],
  args: { branch_num: '92' }, span: 24, timeScoped: true,
}

describe('panelArgsOf', () => {
  it('期间窗口最后写入；timeScoped=false 不注入', () => {
    expect(panelArgsOf(line, RANGE, '93')).toEqual({
      branch_num: '93',
      bizday: { from: '2026-10-01', to: '2026-10-19' },
    })
    const fixed: DataPanel = { ...line, timeScoped: false }
    expect(panelArgsOf(fixed, RANGE, '93')).toEqual({ branch_num: '93' })
  })

  it('共享筛选（V4）：筛选值覆盖面板 args；门店与期间仍在最后', () => {
    const args = panelArgsOf(line, RANGE, '99', {
      defs: [
        { key: 'region', column: 'region', label: '区域', type: 'string' },
        { key: 'branch_num', column: 'branch_num', label: '门店', type: 'string' },
      ],
      values: { region: 'B', branch_num: '77' },
    })
    expect(args).toEqual({
      region: 'B',
      branch_num: '99',                       // 请求期门店覆盖优先于筛选值
      bizday: { from: '2026-10-01', to: '2026-10-19' },
    })
    // 空值不写入（用户清空筛选 = 回到面板默认）
    expect(panelArgsOf(line, null, undefined, {
      defs: [{ key: 'region', column: 'region', label: '区域', type: 'string' }],
      values: { region: '' },
    })).toEqual({ branch_num: '92' })
  })

  it('branch 只覆盖声明过的面板；无期间 ⇒ 不动 bizday', () => {
    // 未声明 branch_num 的面板：branchNum 不注入（筛选栏只在规格 args 声明过的键上覆盖）
    const noBranch: DataPanel = { ...line, args: { system_book: '3120' } }
    expect(panelArgsOf(noBranch, null, '93')).toEqual({ system_book: '3120' })
    // 无期间 ⇒ 不注入 bizday（面板自带 bizday 原样保留）
    const own: DataPanel = {
      ...line,
      args: { bizday: { from: '2026-01-01', to: '2026-01-31' } },
    }
    expect(panelArgsOf(own, null)).toEqual({ bizday: { from: '2026-01-01', to: '2026-01-31' } })
  })
})

describe('panelQueryBodyOf', () => {
  it('无 slice ⇒ 只有 {metricId, args}（旧规格逐字节一致）', () => {
    expect(panelQueryBodyOf(line, { system_book: '3120' })).toEqual({
      metricId: 'm',
      args: { system_book: '3120' },
    })
  })

  it('slice ⇒ 追加 dimensions/orderBy/limit；dimensions 回落到面板 dims', () => {
    const bar: DataPanel = {
      chart: 'bar', title: 't', metricId: 'm', dims: ['cause'], args: {}, span: 24, timeScoped: true,
      slice: { dimensions: ['cause'], orderBy: [{ column: 'cause', dir: 'asc' }], limit: 10 },
    }
    expect(panelQueryBodyOf(bar, {})).toEqual({
      metricId: 'm',
      args: {},
      dimensions: ['cause'],
      orderBy: [{ column: 'cause', dir: 'asc' }],
      limit: 10,
    })
    // slice 未声明 dimensions ⇒ 回落到面板 dims（否则静默变成「不分组的单行合计」）
    const fallback: DataPanel = { ...bar, slice: { limit: 5 } }
    expect(panelQueryBodyOf(fallback, {})).toEqual({
      metricId: 'm', args: {}, dimensions: ['cause'], limit: 5,
    })
    // 两者都空 ⇒ 不发 dimensions（空数组 = 显式合计，与「没声明分组」语义不同）
    const empty: DataPanel = { ...bar, dims: [], slice: { limit: 5 } }
    expect(panelQueryBodyOf(empty, {})).toEqual({ metricId: 'm', args: {}, limit: 5 })
  })

  it('kpi ⇒ 显式合计（args.total = true）', () => {
    const kpi: KpiPanel = {
      chart: 'kpi', title: 't', metricId: 'm', format: 'number', span: 12,
      timeScoped: true, compare: 'auto', goodDirection: 'none', args: {},
    }
    expect(panelQueryBodyOf(kpi, { branch_num: '92' })).toEqual({
      metricId: 'm',
      args: { branch_num: '92', total: true },
    })
  })
})

describe('compareRangeOf', () => {
  const kpi: KpiPanel = {
    chart: 'kpi', title: '客单价', metricId: 'sales', format: 'currency', span: 12,
    timeScoped: true, compare: 'auto', goodDirection: 'up', args: {},
  }

  it('auto 依期间模式：month → prev_month；其余 → prev_period', () => {
    expect(compareRangeOf(kpi, 'month', RANGE)).toEqual({ from: '2026-09-01', to: '2026-09-19' })
    expect(compareRangeOf(kpi, 'custom', RANGE)).toEqual({ from: '2026-09-12', to: '2026-09-30' })
    expect(compareRangeOf(kpi, 'last_7_days', RANGE)).toEqual({ from: '2026-09-12', to: '2026-09-30' })
  })

  it('指定口径原样生效；none / 无期间 ⇒ null', () => {
    expect(compareRangeOf({ ...kpi, compare: 'prev_month' }, 'custom', RANGE))
      .toEqual({ from: '2026-09-01', to: '2026-09-19' })
    expect(compareRangeOf({ ...kpi, compare: 'none' }, 'month', RANGE)).toBeNull()
    expect(compareRangeOf(kpi, 'month', null)).toBeNull()
  })
})

// 对比可用性 = 数据覆盖度（issue #1078）：判据是「对比期整段落在指标已有数据范围内」，
// 不是「对比期查询得数」——后者在只覆盖了一部分时也会得数，于是产出假环比。
describe('coverageArgsOf / coverageQueryBodyOf', () => {
  it('覆盖探测去掉期间窗口与 total，保留其余过滤参数', () => {
    const args = { system_book: '3120', branch_num: '92', bizday: { from: '2026-10-01', to: '2026-10-19' }, total: true }
    expect(coverageArgsOf(args)).toEqual({ system_book: '3120', branch_num: '92' })
  })

  it('body 走**明细形态**（不发 dimensions）：子集聚合的 orderBy 会被组装器丢掉，earliest 就不可靠', () => {
    const body = coverageQueryBodyOf('m', { branch_num: '92', bizday: { from: '2026-10-01', to: '2026-10-19' } })
    expect(body).toEqual({
      metricId: 'm',
      args: { branch_num: '92' },
      orderBy: [{ column: 'bizday', dir: 'asc' }],
      limit: 1,
    })
    expect(body).not.toHaveProperty('dimensions')
  })
})

describe('coverageOfQueryResult', () => {
  it('取最早 bizday 与水位 watermark；水位缺席 ⇒ to=null（只判起点）', () => {
    expect(coverageOfQueryResult({
      status: 'ok',
      columns: ['value', 'business_day', 'bizday'],
      rows: [['15938.60', 'x', '2026-09-23T00:00:00.000Z']],
      watermark: '2026-10-26',
    })).toEqual({ from: '2026-09-23', to: '2026-10-26' })
    expect(coverageOfQueryResult({
      status: 'ok', columns: ['bizday'], rows: [['2026-09-23']],
    })).toEqual({ from: '2026-09-23', to: null })
  })

  it('失败 / 空集 / 没有 bizday 列 / 坏形状 ⇒ null（宁可不出对比，不出假数）', () => {
    expect(coverageOfQueryResult({ status: 'denied', columns: ['bizday'], rows: [['2026-09-23']] })).toBeNull()
    expect(coverageOfQueryResult({ status: 'ok', columns: ['bizday'], rows: [] })).toBeNull()
    expect(coverageOfQueryResult({ status: 'ok', columns: ['value'], rows: [[1]] })).toBeNull()
    expect(coverageOfQueryResult({ status: 'ok', columns: ['bizday'], rows: [['not-a-day']] })).toBeNull()
    expect(coverageOfQueryResult(null)).toBeNull()
  })
})

describe('chartCompareRangesOf', () => {
  const panel = { ...line, compare: 'prev_period' as const, compareYoY: true }

  it('上期 + 去年同期两条基线', () => {
    const out = chartCompareRangesOf(panel as any, RANGE, 'day')
    expect(out.map((x) => x.label)).toEqual(['上期', '去年同期'])
    expect(out[0]!.range).toEqual({ from: '2026-09-12', to: '2026-09-30' })
    expect(out[1]!.range).toEqual({ from: '2025-10-01', to: '2025-10-19' })
  })

  it('compare=none / 无期间 ⇒ 不查对比', () => {
    expect(chartCompareRangesOf({ ...panel, compare: 'none' } as any, RANGE, 'day')).toEqual([])
    expect(chartCompareRangesOf(panel as any, null, 'day')).toEqual([])
  })
})

describe('comparisonCovered', () => {
  const PREV = { from: '2026-09-12', to: '2026-09-30' }

  it('对比期起点早于数据起点 ⇒ 不完整（本 issue 的现场：9-12 < 9-23）', () => {
    expect(comparisonCovered(PREV, { from: '2026-09-23', to: '2026-10-26' })).toBe(false)
  })

  it('整段落在覆盖范围内 ⇒ 可用（含边界日）', () => {
    expect(comparisonCovered(PREV, { from: '2026-09-01', to: '2026-10-26' })).toBe(true)
    expect(comparisonCovered(PREV, { from: '2026-09-12', to: '2026-09-30' })).toBe(true)
  })

  it('对比期末尾超过水位 ⇒ 不完整（尾段没物化完）', () => {
    expect(comparisonCovered(PREV, { from: '2026-09-01', to: '2026-09-20' })).toBe(false)
  })

  it('覆盖未知（探测失败）⇒ 不出对比', () => {
    expect(comparisonCovered(PREV, null)).toBe(false)
  })
})

describe('cross_table 查询体（R3）', () => {
  it('行维度 + 列维度一起下推，不附加 slice/total', () => {
    const panel = {
      chart: 'cross_table' as const, title: '门店×品类', metricId: 'm', args: {},
      rows: ['branch_name'], columns: 'category_name', format: 'number' as const, span: 24, timeScoped: true,
    }
    expect(panelQueryBodyOf(panel, { branch_num: '92' })).toEqual({
      metricId: 'm',
      args: { branch_num: '92' },
      dimensions: ['branch_name', 'category_name'],
    })
  })
})

describe('waterfall 查询体与对比区间（R3）', () => {
  const panel = {
    chart: 'waterfall' as const, title: '门店贡献', metricId: 'm', args: {},
    dims: ['branch_name'], compare: 'prev_period' as const, format: 'number' as const, span: 24, timeScoped: true,
  }
  it('按单维度分组，不附加 slice/total', () => {
    expect(panelQueryBodyOf(panel, {})).toEqual({ metricId: 'm', args: {}, dimensions: ['branch_name'] })
  })
  it('对比区间 = 等长前移（与 KPI/图表同一函数）', () => {
    const r = chartCompareRangesOf(panel, { from: '2026-11-01', to: '2026-11-07' }, 'last_7_days')
    expect(r).toEqual([{ key: 'prev', label: '上期', range: { from: '2026-10-25', to: '2026-10-31' } }])
  })
})

describe('bullet 查询体（R3）', () => {
  it('显式合计（total=true），与 kpi 同形', () => {
    const panel = {
      chart: 'bullet' as const, title: '净毛利目标', metricId: 'm', args: {},
      target: 100000, format: 'currency' as const, span: 12, timeScoped: true,
    }
    expect(panelQueryBodyOf(panel, { branch_num: '92' })).toEqual({
      metricId: 'm', args: { branch_num: '92', total: true },
    })
  })
})

describe('sparkline 查询体（R3 组件④）', () => {
  it('按 bizday 日粒度分组，不附加 slice/total', () => {
    const panel = {
      chart: 'sparkline' as const, title: '趋势', metricId: 'm', args: {},
      format: 'number' as const, compare: 'none' as const, span: 6, timeScoped: true,
    }
    expect(panelQueryBodyOf(panel, { branch_num: '92' })).toEqual({
      metricId: 'm', args: { branch_num: '92' }, dimensions: ['bizday'],
    })
  })
})

describe('多度量宽表（W1）：panelQueryBodyOf 取第一个度量，切片键同形', () => {
  const panel = {
    chart: 'table', title: '宽表', dims: ['branch_num'], args: { system_book: '3120' },
    measures: [
      { metricId: 'm:sales', label: '销售额', format: 'currency' },
      { metricId: 'm:orders', label: '订单数' },
    ],
    slice: { dimensions: ['branch_num'], orderBy: [{ column: 'value', dir: 'desc' as const }], limit: 50, total: true },
  }

  it('body = 第一个度量的单度量查询（slice 键逐字保留）', () => {
    expect(panelQueryBodyOf(panel as never, { system_book: '3120' })).toEqual({
      metricId: 'm:sales',
      args: { system_book: '3120' },
      dimensions: ['branch_num'],
      orderBy: [{ column: 'value', dir: 'desc' }],
      limit: 50,
      total: true,
    })
  })

  it('★ 声明了 dims 而无 slice ⇒ 照样下推 dimensions（服务端分组；#3127 真机缺陷）', () => {
    // 多度量宽表 = 「同一维度粒度上并排多个指标」的**聚合表**。此前只在有 slice 时才下推
    // dimensions ⇒ 查询按原始粒度返回：目标看板「品牌×指标」表出了 239 行门店、带 period/bizday/level。
    const { slice: _slice, ...noSlice } = panel
    expect(panelQueryBodyOf(noSlice as never, { system_book: '3120' })).toEqual({
      metricId: 'm:sales',
      args: { system_book: '3120' },
      dimensions: ['branch_num'],
    })
  })

  it('★ 合计行（P4-1）：summary=total ⇒ 每条度量查询带 total=true（slice 没写时补上；显式写了以 slice 为准）', () => {
    const { slice: _slice, ...noSlice } = panel
    expect(panelQueryBodyOf({ ...noSlice, summary: 'total' } as never, { system_book: '3120' }))
      .toEqual({ metricId: 'm:sales', args: { system_book: '3120' }, dimensions: ['branch_num'], total: true })
    expect(panelQueryBodyOf({ ...panel, summary: 'total', slice: { ...panel.slice, total: false } } as never, {})).toMatchObject({ total: false })
    // 单度量表（无 slice ⇒ 原始明细形态，dims 不下推，既有语义）同理；没声明 summary 的旧规格请求体逐字不变
    const single = { chart: 'table', title: 't', dims: ['branch_num'], args: {}, metricId: 'm' }
    expect(panelQueryBodyOf({ ...single, summary: 'total' } as never, {})).toEqual({ metricId: 'm', args: {}, total: true })
    expect(panelQueryBodyOf(single as never, {})).toEqual({ metricId: 'm', args: {} })
  })

  it('dims 为空且无 slice ⇒ 不带 dimensions（原始明细形态不变）', () => {
    const { slice: _slice, dims: _dims, ...bare } = panel
    expect(panelQueryBodyOf({ ...bare, dims: [] } as never, {})).toEqual({ metricId: 'm:sales', args: {} })
  })
})

describe('交叉表多指标（W3）：查询体取首度量 + 行列维度', () => {
  it('dimensions = rows + columns，metricId = 首度量', () => {
    const panel = {
      chart: 'cross_table', title: 't', rows: ['branch_num'], columns: 'category_name',
      args: { system_book: '3120' },
      measures: [{ metricId: 'm1', label: '销售额' }, { metricId: 'm2', label: '订单数' }],
    }
    expect(panelQueryBodyOf(panel as never, { system_book: '3120' })).toEqual({
      metricId: 'm1',
      args: { system_book: '3120' },
      dimensions: ['branch_num', 'category_name'],
    })
  })
})

describe('层级表（P2）：hierarchyLevelBodiesOf', () => {
  const panel: Extract<DataPanel, { chart: 'hierarchy_table' }> = {
    chart: 'hierarchy_table', title: '门店战区', args: {}, span: 24, timeScoped: true,
    // 类型由 DataPanel 收口（层级/度量字段的形状与 spec 一致）
    levels: [
      { level: 'war_zone', dims: ['region_l1'], measures: [{ metricId: 'wz:a', label: 'A' }, { metricId: 'wz:b', label: 'B' }] },
      { level: 'store', dims: ['region_l1', 'branch_num'], measures: [{ metricId: 'st:a', label: 'A' }, { metricId: 'st:b', label: 'B' }] },
    ],
  }
  const range = { bizday: { from: '2026-12-01', to: '2026-12-04' } }

  it('★ 每条 = { metricId, args, dimensions: 本层 dims }，顺序即 measures 声明序', () => {
    expect(hierarchyLevelBodiesOf(panel, 1, range)).toEqual([
      { body: { metricId: 'st:a', args: range, dimensions: ['region_l1', 'branch_num'] }, measure: 0 },
      { body: { metricId: 'st:b', args: range, dimensions: ['region_l1', 'branch_num'] }, measure: 1 },
    ])
  })

  it('层级越界 ⇒ 抛（编程错误，不静默回空）；面板级装配对自取面板同样抛', () => {
    expect(() => hierarchyLevelBodiesOf(panel, 2, {})).toThrow(/第 2 层不存在/)
    expect(() => panelQueryBodyOf(panel as never, {})).toThrow(/自取面板/)
  })
})

describe('排行榜 topN（P3 S2）：查询体必须下推服务端排序与截断', () => {
  const panel = {
    chart: 'table', title: '商品 TOP', dims: ['item_num'], args: {}, span: 24, timeScoped: true,
    measures: [{ metricId: 'm1', label: '销售额' }, { metricId: 'm2', label: '毛利' }],
    topN: 20,
  }
  it('★ body = 首度量 + dims + orderBy value desc + limit N（不靠客户端从 1000 行里挑）', () => {
    expect(panelQueryBodyOf(panel as never, {})).toEqual({
      metricId: 'm1', args: {}, dimensions: ['item_num'],
      orderBy: [{ column: 'value', dir: 'desc' }], limit: 20,
    })
  })
})
