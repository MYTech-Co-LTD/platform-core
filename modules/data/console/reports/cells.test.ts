// cells.test.ts — 单元格呈现函数（P4-1）：表格与层级表共用的唯一实现。
import { describe, expect, it } from 'vitest'
import { measureCellOf } from './cells'
import { TONE_COLOR } from '../../domain/report-format'

describe('measureCellOf（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.4）', () => {
  it('★ 缺值 ⇒ 空值文案；非数值原样；格式与小数位走 formatValue', () => {
    expect(measureCellOf(null, { metricId: 'm', format: 'currency_wan' }, { emptyText: '—' })).toEqual({ text: '—' })
    expect(measureCellOf(undefined, { metricId: 'm' }, { emptyText: '—' })).toEqual({ text: '—' })
    expect(measureCellOf('', { metricId: 'm' }, { emptyText: '—' })).toEqual({ text: '—' })
    expect(measureCellOf('abc', { metricId: 'm', format: 'currency_wan' }, { emptyText: '-' })).toEqual({ text: 'abc' })
    expect(measureCellOf(7_933_000, { metricId: 'm', format: 'currency_wan' }, { emptyText: '-' })).toEqual({ text: '¥793.3万' })
    expect(measureCellOf('170.5', { metricId: 'm', format: 'currency_wan' }, { emptyText: '-' })).toEqual({ text: '¥171' })
    expect(measureCellOf(0.274, { metricId: 'm', format: 'percent', decimals: 1 }, { emptyText: '-' })).toEqual({ text: '27.4%' })
    // 没声明格式 ⇒ 原样字符串（旧表格逐字不变：不带千分位）
    expect(measureCellOf(1234, { metricId: 'm' }, { emptyText: '-' })).toEqual({ text: '1234' })
    expect(measureCellOf(1234.5, { metricId: 'm' }, { emptyText: '-' })).toEqual({ text: '1234.5' })
  })

  it('★ 五种着色：pace / vs_target / vs_floor / below_floor / negative', () => {
    const ctx = { emptyText: '-', pace: 0.516, row: { 配销比目标: 0.66 } }
    expect(measureCellOf(0.27, { metricId: 'm', tone: { kind: 'pace', paceMetricId: 'p' } }, ctx).color).toBe(TONE_COLOR.bad)
    expect(measureCellOf(0.52, { metricId: 'm', tone: { kind: 'pace', paceMetricId: 'p' } }, ctx).color).toBe(TONE_COLOR.good)
    // 时间进度未知 ⇒ 不着色（没有依据不染）
    expect(measureCellOf(0.27, { metricId: 'm', tone: { kind: 'pace', paceMetricId: 'p' } }, { emptyText: '-', pace: null }).color).toBeUndefined()
    expect(measureCellOf(0.62, { metricId: 'm', tone: { kind: 'vs_target', targetLabel: '配销比目标' } }, ctx).color).toBe(TONE_COLOR.warn)
    // 实际 34% ÷ 目标 30% = 1.13 ⇒ 绿（高于目标算绿，人裁 ⑩）
    expect(measureCellOf(0.34, { metricId: 'm', tone: { kind: 'vs_target', targetLabel: '配销比目标' } }, { ...ctx, row: { 配销比目标: 0.3 } }).color).toBe(TONE_COLOR.good)
    expect(measureCellOf(0.138, { metricId: 'm', tone: { kind: 'vs_floor', floor: 0.12 } }, { emptyText: '-' }).color).toBe(TONE_COLOR.good)
    expect(measureCellOf(0.105, { metricId: 'm', tone: { kind: 'vs_floor', floor: 0.12 } }, { emptyText: '-' }).color).toBe(TONE_COLOR.warn)
    expect(measureCellOf(0.11, { metricId: 'm', tone: { kind: 'below_floor', floor: 0.12 } }, { emptyText: '-' }).color).toBe(TONE_COLOR.bad)
    expect(measureCellOf(0.137, { metricId: 'm', tone: { kind: 'below_floor', floor: 0.12 } }, { emptyText: '-' }).color).toBeUndefined()
    expect(measureCellOf(-92, { metricId: 'm', tone: { kind: 'negative' } }, { emptyText: '-' }).color).toBe(TONE_COLOR.bad)
    expect(measureCellOf(9696, { metricId: 'm', tone: { kind: 'negative' } }, { emptyText: '-' }).color).toBeUndefined()
  })

  it('★ 期已结束：声明了 hideAfterPeriodEnd 的列显示空值文案（老系统在已结束的期里，当天 / 剩余日均是 —）；期未结束照常显示', () => {
    const m = { metricId: 'm', format: 'currency_wan' as const, hideAfterPeriodEnd: true }
    expect(measureCellOf(179_063.8, m, { emptyText: '—', periodEnded: true })).toEqual({ text: '—' })
    expect(measureCellOf(179_063.8, m, { emptyText: '—', periodEnded: false })).toEqual({ text: '¥17.9万' })
    expect(measureCellOf(179_063.8, m, { emptyText: '—' })).toEqual({ text: '¥17.9万' })
    // 没声明的列不受影响
    expect(measureCellOf(4_555_447.61, { metricId: 'm', format: 'currency_wan' as const }, { emptyText: '—', periodEnded: true })).toEqual({ text: '¥455.5万' })
  })

  it('没声明 tone ⇒ 保持 W2 的达标绿 / 未达标红；muted 浅灰；缺值不染', () => {
    const w2 = { metricId: 'm', target: 1, colorSemantics: 'target' as const }
    expect(measureCellOf(1.04, w2, { emptyText: '-' }).color).toBe(TONE_COLOR.good)
    expect(measureCellOf(0.3, w2, { emptyText: '-' }).color).toBe(TONE_COLOR.bad)
    expect(measureCellOf(null, w2, { emptyText: '-' }).color).toBeUndefined()
    expect(measureCellOf(0.66, { metricId: 'm', muted: true }, { emptyText: '-' })).toEqual({ text: '0.66', color: '#9AA0A6' })
    // muted 与着色同时声明 ⇒ 着色优先（有依据的颜色比「次要」更重要）
    expect(measureCellOf(-5, { metricId: 'm', muted: true, tone: { kind: 'negative' } }, { emptyText: '-' }).color).toBe(TONE_COLOR.bad)
  })
})
