// report-view-result.test.ts — 渲染结局的纯函数（从 ReportView 抽出后首次有直接单测，P2）。
import { describe, expect, it } from 'vitest'
import { batchResultOf, mergeMeasureResults } from './report-view-result'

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
