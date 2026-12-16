// report-format.test.ts — KPI 值与差值的格式化/颜色语义（计划 2026-10-26 Task 2 从 KpiCard 原样抽出）。
//
// 纪律（spec 全局约束）：
//  · 无数据 / 零分母 ⇒ `-`（不显示 0、∞、空白）；
//  · 比率型对比给**百分点**（pp），避免「率的增长率」这种二级歧义；其余给相对变化率；
//  · 对比基数为 0 ⇒ `-`（增长率无定义）；
//  · 颜色只由 `goodDirection` 决定；持平 / 无方向 ⇒ 中性（别把「持平」染成失败）。
import { describe, expect, it } from 'vitest'
import { DATA_STATUS_LABEL, dataStatusOf, formatDelta, formatValue, threeToneOf, TONE_COLOR, toneOf } from './report-format'
import type { KpiPanel } from './report-spec'

describe('formatValue', () => {
  it('currency / number / percent；null ⇒ -', () => {
    expect(formatValue(51273.89, 'currency')).toBe('¥51,273.89')
    expect(formatValue(1234, 'number')).toBe('1,234')
    expect(formatValue(0.4736, 'percent')).toBe('47.36%')
    expect(formatValue(null, 'currency')).toBe('-')
  })
})

describe('formatValue：万格式与小数位（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.4）', () => {
  it('currency_wan：绝对值 ≥1 万给 1 位小数加「万」；<1 万取整、不带千分位（老系统 fmtWan 原样）', () => {
    expect(formatValue(7_933_000, 'currency_wan')).toBe('¥793.3万')
    expect(formatValue(8558, 'currency_wan')).toBe('¥8558')
    expect(formatValue(0, 'currency_wan')).toBe('¥0')
    expect(formatValue(-92, 'currency_wan')).toBe('¥-92')
    expect(formatValue(-15_000, 'currency_wan')).toBe('¥-1.5万')
  })

  it('wan：不带 ¥（KPI 副行用）；null ⇒ -', () => {
    expect(formatValue(2_382_000, 'wan')).toBe('238.2万')
    expect(formatValue(2115, 'wan')).toBe('2115')
    expect(formatValue(null, 'wan')).toBe('-')
  })

  it('decimals 覆盖默认小数位；不给时三种旧格式逐字不变', () => {
    expect(formatValue(0.274, 'percent', 1)).toBe('27.4%')
    expect(formatValue(0.62, 'percent', 0)).toBe('62%')
    expect(formatValue(1234.5, 'currency', 0)).toBe('¥1235')
    expect(formatValue(0.274, 'percent')).toBe('27.40%')
    expect(formatValue(1234.5, 'currency')).toBe('¥1,234.50')
    expect(formatValue(1234, 'number')).toBe('1,234')
    expect(formatValue(null, 'percent', 1)).toBe('-')
  })
})

describe('formatDelta', () => {
  it('比率给百分点（pp）；其余给相对变化率；零基数 ⇒ -', () => {
    expect(formatDelta(0.5, 0.47, 'percent')).toBe('+3.00pp')
    expect(formatDelta(0.4, 0.5, 'percent')).toBe('-10.00pp')
    expect(formatDelta(150, 100, 'number')).toBe('+50.0%')
    expect(formatDelta(50, 0, 'currency')).toBe('-')
  })
})

describe('toneOf', () => {
  const kpi = (goodDirection: KpiPanel['goodDirection']): KpiPanel => ({
    chart: 'kpi', title: 't', metricId: 'm', format: 'number', span: 12,
    timeScoped: true, compare: 'auto', goodDirection, args: {},
  })

  it('方向决定颜色；持平 / 无方向 ⇒ 中性', () => {
    expect(toneOf(kpi('up'), 2, 1)).toBe('success')
    expect(toneOf(kpi('up'), 1, 2)).toBe('danger')
    expect(toneOf(kpi('down'), 1, 2)).toBe('success')
    expect(toneOf(kpi('down'), 2, 1)).toBe('danger')
    expect(toneOf(kpi('up'), 1, 1)).toBe('secondary')
    expect(toneOf(kpi('none'), 2, 1)).toBe('secondary')
  })
})

describe('三色与数据状态（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.3 / §3.4）', () => {
  it('三色：值 ÷ 参照 ≥1 绿、≥0.8 琥珀、其余红；值或参照缺值、参照 ≤0 ⇒ 不着色', () => {
    expect(threeToneOf(0.52, 0.516)).toBe('good')
    expect(threeToneOf(1, 1)).toBe('good')
    expect(threeToneOf(0.415, 0.516)).toBe('warn')
    expect(threeToneOf(0.364, 0.516)).toBe('bad')
    expect(threeToneOf(0.3, null)).toBeUndefined()
    expect(threeToneOf(null, 0.5)).toBeUndefined()
    expect(threeToneOf(undefined, 0.5)).toBeUndefined()
    expect(threeToneOf(Number.NaN, 0.5)).toBeUndefined()
    expect(threeToneOf(0.3, 0)).toBeUndefined()
    // 超过 150% 不另标红（人裁 ⑨）：只按三色走
    expect(threeToneOf(13.8, 0.516)).toBe('good')
  })

  it('三色只用 DESIGN.md 语义色', () => {
    expect(TONE_COLOR).toEqual({ good: '#0FA958', warn: '#E08A00', bad: '#E5484D' })
  })

  it('数据状态：分母为 0 或缺 ⇒ 未就绪；无数据 ⇒ 缺失；水位到期末 ⇒ 已完成；否则部分', () => {
    const base = { numerator: 100, denominator: 200, watermark: '2026-12-16', periodTo: '2026-12-31', today: '2026-12-16' }
    expect(dataStatusOf(base)).toBe('partial')
    expect(dataStatusOf({ ...base, watermark: '2026-12-31' })).toBe('complete')
    expect(dataStatusOf({ ...base, numerator: null })).toBe('missing')
    expect(dataStatusOf({ ...base, denominator: 0 })).toBe('not_ready')
    expect(dataStatusOf({ ...base, denominator: null })).toBe('not_ready')
    // 水位未知（没声明来源）：期已过且有数 ⇒ 已完成，否则部分
    expect(dataStatusOf({ ...base, watermark: null, periodTo: '2026-11-30' })).toBe('complete')
    expect(dataStatusOf({ ...base, watermark: null })).toBe('partial')
    // 单指标卡（没有分母）只看数据与水位
    expect(dataStatusOf({ ...base, denominator: undefined, numerator: null })).toBe('missing')
  })

  it('状态词用中文（人裁 ④）', () => {
    expect(DATA_STATUS_LABEL).toEqual({ complete: '已完成', partial: '部分', missing: '缺失', not_ready: '未就绪' })
  })
})
