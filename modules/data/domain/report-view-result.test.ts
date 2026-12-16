// report-view-result.test.ts — 渲染结局的纯函数（从 ReportView 抽出后首次有直接单测，P2）。
import { describe, expect, it } from 'vitest'
import { applyTopN, batchResultOf, mergeMeasureResults, topRowsOf } from './report-view-result'

const ok = (columns: string[], rows: unknown[][], extra: Record<string, unknown> = {}) =>
  ({ kind: 'ok' as const, columns, rows, truncated: false, ...extra })

describe('mergeMeasureResults（多度量外连接）', () => {
  const measures = [
    { metricId: 'm1', label: '销售额', format: 'currency' as const },
    { metricId: 'm2', label: '订单数' },
  ]

  it('★ 维度列取首结果（含服务端插入的标签列），度量列按 label 追加；缺格 = null', () => {
    const out = mergeMeasureResults(measures, [
      ok(['system_book', 'brand_name', 'branch_num', 'branch_name', 'value'], [['3120', '熊喵', '1', '一店', 10]]),
      ok(['system_book', 'brand_name', 'branch_num', 'branch_name', 'value'], [['3120', '熊喵', '2', '二店', 7]]),
    ])
    expect(out.kind).toBe('ok')
    if (out.kind !== 'ok') return
    expect(out.columns).toEqual(['system_book', 'brand_name', 'branch_num', 'branch_name', '销售额', '订单数'])
    expect(out.rows).toEqual([
      ['3120', '熊喵', '1', '一店', 10, null],
      ['3120', '熊喵', '2', '二店', null, 7],
    ])
  })

  it('★ 合计行（P4-1）：各列合计以结构化 totals 返回（键 = 列头，缺 ⇒ null），渲染层不做算术', () => {
    const out = mergeMeasureResults(measures, [
      ok(['brand_name', 'value'], [['熊喵', 10]], { total: '17.50' }),
      ok(['brand_name', 'value'], [['熊喵', 3]]),
    ])
    expect(out.kind).toBe('ok')
    if (out.kind !== 'ok') return
    expect(out.totals).toEqual({ 销售额: '17.50', 订单数: null })
    expect(out.total).toBe('销售额 17.50、订单数 -')
    // 全部列都没有合计 ⇒ totals 不出现（旧报表回包形状不变）
    const none = mergeMeasureResults(measures, [ok(['brand_name', 'value'], []), ok(['brand_name', 'value'], [])])
    expect(none.kind === 'ok' && none.totals).toBeUndefined()
  })

  it('★ 任一度量 denied ⇒ 整面板 denied；否则返回第一个 error', () => {
    expect(mergeMeasureResults(measures, [ok(['k', 'value'], []), { kind: 'denied' }]).kind).toBe('denied')
    expect(mergeMeasureResults(measures, [{ kind: 'error', text: 'A' }, { kind: 'error', text: 'B' }])).toEqual({ kind: 'error', text: 'A' })
  })
})

describe('batchResultOf', () => {
  it('★ ok / denied / error / 缺席 四态', () => {
    expect(batchResultOf({ status: 'ok', columns: ['value'], rows: [[1]] })).toMatchObject({ kind: 'ok', columns: ['value'] })
    expect(batchResultOf({ status: 'denied', reason: 'metric_not_declared' })).toEqual({ kind: 'denied' })
    expect(batchResultOf({ status: 'error', reason: 'warehouse_error' })).toEqual({ kind: 'error', text: '查询失败（warehouse_error）' })
    expect(batchResultOf(undefined)).toEqual({ kind: 'error', text: '查询缺失' })
  })
})

describe('排行榜（P3 S2）：topRowsOf / applyTopN', () => {
  it('★ 按首度量列降序取前 N；缺值排末；不改原数组', () => {
    const rows = [['a', 10], ['b', null], ['c', 30], ['d', 20]]
    expect(topRowsOf(rows, 1, 2)).toEqual([['c', 30], ['d', 20]])
    expect(rows[0]).toEqual(['a', 10])
  })

  it('★ applyTopN 用首度量的 label 定位列；非多度量/未声明 ⇒ 原样', () => {
    const panel = { topN: 1, measures: [{ metricId: 'm1', label: '销售额' }, { metricId: 'm2', label: '毛利' }] }
    const result = { kind: 'ok' as const, columns: ['item_num', 'item_name', '销售额', '毛利'], rows: [['1', 'A', 5, 1], ['2', 'B', 9, 2]], truncated: false }
    const out = applyTopN(panel, result)
    expect(out.kind === 'ok' && out.rows).toEqual([['2', 'B', 9, 2]])
    expect(applyTopN({ ...panel, topN: undefined }, result)).toBe(result)
    expect(applyTopN({ topN: 1 }, result)).toBe(result)
  })
})
