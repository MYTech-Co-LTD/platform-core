// report-lint.test.ts — 语义 lint 的结构判据（R2）。
import { describe, expect, it } from 'vitest'
import { lintBlocksPublish, lintReportSpec, type LintIssue } from './report-lint'
import { parseReportSpec, type ReportSpec } from './report-spec'

function specOf(raw: unknown): ReportSpec {
  const parsed = parseReportSpec(raw)
  if (!parsed.ok) throw new Error(`fixture 不合法: ${parsed.code}`)
  return parsed.spec
}

const kpi = (over: Record<string, unknown> = {}) => ({
  chart: 'kpi', title: '销售额', metricId: 'm:sales', format: 'number',
  compare: 'none', goodDirection: 'none', span: 12, args: {}, ...over,
})

const codes = (issues: LintIssue[]): string[] => issues.map((i) => i.code)

describe('lintReportSpec', () => {
  it('干净报表 ⇒ 无问题', () => {
    const spec = specOf({ period: { mode: 'day', day: '2026-11-09' }, panels: [kpi()] })
    expect(lintReportSpec(spec)).toEqual([])
  })

  it('面板自带 bizday + 报表 period ⇒ 错（会被静默覆盖）', () => {
    const spec = specOf({
      period: { mode: 'day', day: '2026-11-09' },
      panels: [kpi({ args: { bizday: { from: '2026-01-01', to: '2026-01-31' } } })],
    })
    const issues = lintReportSpec(spec)
    expect(codes(issues)).toContain('PANEL_BIZDAY_OVERRIDDEN')
    expect(issues[0]?.level).toBe('error')
    expect(lintBlocksPublish(issues)).toBe(true)
  })

  it('ai_text 没有数据面板 ⇒ 错（叙事无事实）', () => {
    // 写侧有结构闸，这里直接构造「绕过写侧」的形状来验证 lint 的兜底
    const spec = {
      panels: [{ chart: 'ai_text', title: '结论', focus: 'overview' }],
    } as unknown as ReportSpec
    const issues = lintReportSpec(spec)
    expect(codes(issues)).toContain('AI_WITHOUT_DATA')
    expect(lintBlocksPublish(issues)).toBe(true)
  })

  it('同名 KPI 指向不同指标 ⇒ warn（读者无法分辨）', () => {
    const spec = specOf({
      period: { mode: 'day', day: '2026-11-09' },
      panels: [kpi(), kpi({ metricId: 'm:gross', title: '销售额' })],
    })
    const issues = lintReportSpec(spec)
    const hit = issues.find((i) => i.code === 'DUPLICATE_KPI_TITLE')
    expect(hit?.level).toBe('warn')
    expect(hit?.panelIndexes).toEqual([0, 1])
    expect(lintBlocksPublish(issues)).toBe(false)
  })

  it('共享筛选（V4）：未绑定到面板 / 覆盖面板 args ⇒ warn', () => {
    const spec = specOf({
      period: { mode: 'day', day: '2026-11-09' },
      filters: [
        { key: 'region', column: 'region', label: '区域', type: 'string' },
      ],
      panels: [kpi({ args: { branch_num: '92' } })],
    })
    const issues = lintReportSpec(spec)
    expect(codes(issues)).toContain('FILTER_KEY_UNBOUND')

    const bound = specOf({
      period: { mode: 'day', day: '2026-11-09' },
      filters: [{ key: 'branch_num', column: 'branch_num', label: '门店', type: 'string' }],
      panels: [kpi({ args: { branch_num: '92' } })],
    })
    const i2 = lintReportSpec(bound)
    expect(codes(i2)).toContain('FILTER_KEY_OVERRIDES_PANEL')
    expect(codes(i2)).not.toContain('FILTER_KEY_UNBOUND')
    expect(lintBlocksPublish(i2)).toBe(false)   // 两条都是 warn
  })

  it('timeScoped=false 声明对比 ⇒ 错（对比无定义）', () => {
    const spec = specOf({
      period: { mode: 'day', day: '2026-11-09' },
      panels: [kpi({ timeScoped: false, compare: 'prev_period' })],
    })
    expect(codes(lintReportSpec(spec))).toContain('COMPARE_ON_NON_TIME_SCOPED')
  })

  it('没有 period 却有按时间的面板 ⇒ warn（观看时按昨天兜底）', () => {
    const spec = specOf({ panels: [kpi()] })
    const issues = lintReportSpec(spec)
    expect(codes(issues)).toContain('MISSING_PERIOD')
    expect(lintBlocksPublish(issues)).toBe(false)
  })
})

describe('P4-1 呈现字段的语义 lint', () => {
  it('副标题声明日期范围却没有 period ⇒ warn（不拦发布：模板编译时还没有期）', () => {
    const base = { presentation: { header: { subtitle: ['range'] } } }
    const noPeriod = lintReportSpec(specOf({ ...base, panels: [kpi()] }))
    expect(noPeriod).toContainEqual(expect.objectContaining({ level: 'warn', code: 'HEADER_RANGE_WITHOUT_PERIOD' }))
    expect(lintBlocksPublish(noPeriod)).toBe(false)
    const withPeriod = lintReportSpec(specOf({ ...base, period: { mode: 'month', month: '2026-12' }, panels: [kpi()] }))
    expect(codes(withPeriod)).not.toContain('HEADER_RANGE_WITHOUT_PERIOD')
  })
})
