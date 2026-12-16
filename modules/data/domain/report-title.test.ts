// report-title.test.ts — 板名占位与页头的日期文案（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.2）。
import { describe, expect, it } from 'vitest'
import { PERIOD_BADGE_LABEL, beijingToday, periodBadgeOf, rangeTextOf, resolvePanelTitle } from './report-title'

describe('板名占位与页头日期（P4-1）', () => {
  const range = { from: '2026-12-01', to: '2026-12-31' }

  it('★ {title} = 报表标题；{range} = M月D日-M月D日；占位是闭集，别的花括号原样不动', () => {
    expect(resolvePanelTitle('{title}·品牌×指标', { reportTitle: '12月经营指标', range })).toBe('12月经营指标·品牌×指标')
    expect(resolvePanelTitle('{range}供应链出库数据报表', { reportTitle: 'x', range })).toBe('12月1日-12月31日供应链出库数据报表')
    expect(resolvePanelTitle('门店 {a} {title}', { reportTitle: 'T', range: null })).toBe('门店 {a} T')
    expect(resolvePanelTitle('{range}报表', { reportTitle: 'T', range: null })).toBe('报表')
    expect(resolvePanelTitle('没有占位符', { reportTitle: 'T', range })).toBe('没有占位符')
    expect(resolvePanelTitle('{ range } {TITLE}', { reportTitle: 'T', range })).toBe('{ range } {TITLE}')
  })

  it('rangeTextOf：跨月 / 同月都按「M月D日-M月D日」', () => {
    expect(rangeTextOf({ from: '2026-11-26', to: '2026-12-05' })).toBe('11月26日-12月5日')
    expect(rangeTextOf(range)).toBe('12月1日-12月31日')
  })

  it('★ 期间徽标：期末早于今天 ⇒ 已结束；否则进行中；没有期间 ⇒ 不给徽标', () => {
    expect(periodBadgeOf(range, '2026-12-16')).toBe('active')
    expect(periodBadgeOf(range, '2026-12-31')).toBe('active')
    expect(periodBadgeOf(range, '2027-01-01')).toBe('closed')
    expect(periodBadgeOf(null, '2027-01-01')).toBeNull()
    expect(PERIOD_BADGE_LABEL).toEqual({ active: '进行中', closed: '已结束' })
  })

  it('beijingToday：按北京的日历日给 YYYY-MM-DD（UTC 25 号 17 点 = 北京 26 号 1 点）', () => {
    expect(beijingToday(new Date('2026-12-25T17:00:00Z'))).toBe('2026-12-26')
    expect(beijingToday(new Date('2026-12-25T15:59:00Z'))).toBe('2026-12-25')
  })
})
