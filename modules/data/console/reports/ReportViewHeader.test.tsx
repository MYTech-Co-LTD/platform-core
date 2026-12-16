// ReportViewHeader.test.tsx — 独立页（/r/:id）的页头与挂监控位置（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.2）。
//
// 判据：声明了 `presentation` 的报表才有页头徽标 / 副标题、才隐藏时间切换条与打印、才把挂监控收进「⋯」；
// 不声明的报表（绝大多数）页头逐字不变。「今天」经由 report-title 的 beijingToday 取，测试里钉死成 2026-12-16。
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../lib/api', () => ({
  apiSend: vi.fn(),
  apiGet: vi.fn(async () => ({})),
  apiPostBlob: vi.fn(),
  messageOf: (e: unknown) => String((e as Error)?.message ?? e),
  ApiError: class ApiError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status } },
}))
vi.mock('echarts/core', () => ({ use: vi.fn(), init: vi.fn(() => ({ setOption: vi.fn(), resize: vi.fn(), dispose: vi.fn() })) }))
vi.mock('echarts/charts', () => ({ LineChart: {}, BarChart: {} }))
vi.mock('echarts/components', () => ({ GridComponent: {}, TooltipComponent: {}, LegendComponent: {} }))
vi.mock('echarts/renderers', () => ({ CanvasRenderer: {} }))
vi.mock('../../domain/report-title', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../domain/report-title')>()),
  beijingToday: () => '2026-12-16',
}))

import { apiSend } from '../lib/api'
import ReportView from './ReportView'
import { parseReportSpec } from '../../domain/report-spec'

const m = vi.mocked(apiSend)

function specOf(presentation?: Record<string, unknown>) {
  const parsed = parseReportSpec({
    period: { mode: 'month', month: '2026-12' },
    ...(presentation === undefined ? {} : { presentation }),
    panels: [
      {
        chart: 'kpi', title: '门店零售金额完成率', metricId: 'k:actual', denominatorMetricId: 'k:target', args: {},
        format: 'percent', decimals: 1, compare: 'none', goodDirection: 'none', span: 4, timeScoped: true,
        badge: true, hover: true, receipt: 'hover',
      },
      {
        // 第二张卡：分子来源的物化时间更早 ⇒ 页头「数据更新」取它、「最近查询」取第一张卡的
        chart: 'kpi', title: '门店配送金额完成率', metricId: 'k:actual2', denominatorMetricId: 'k:target2', args: {},
        format: 'percent', decimals: 1, compare: 'none', goodDirection: 'none', span: 4, timeScoped: true,
        badge: true, hover: true, receipt: 'hover',
      },
      {
        chart: 'table', title: '{title}·品牌×指标', dims: ['brand_name'], args: { system_book: '3120' }, span: 24, timeScoped: true,
        measures: [{ metricId: 't:amt', label: '销售金额', format: 'currency_wan' }],
      },
    ],
  })
  if (!parsed.ok) throw new Error(parsed.code)
  return parsed.spec
}

const LEGACY = {
  header: {
    badge: 'period', subtitle: ['range', 'data_updated', 'last_collected'],
    back: { label: '目标', href: '/console/goals' },
  },
  periodBar: false, print: false, monitor: 'header',
}

/** 与线上回包同形：显式合计带水位 / 物化时间；分组查询是 ok 形态。 */
function stubApi(over: Record<string, Record<string, unknown>> = {}) {
  const q: Record<string, unknown> = {
    'k:actual': { total: 2_382_000, watermark: '2026-12-16', materialized_at: '2026-12-16 20:09' },
    'k:target': { total: 8_706_143 },
    'k:actual2': { total: 1_476_000, watermark: '2026-12-16', materialized_at: '2026-12-16 09:10' },
    'k:target2': { total: 5_719_102 },
    't:amt': { status: 'ok', truncated: false, columns: ['brand_name', 'value'], rows: [['熊喵鲜生', 1]] },
    ...over,
  }
  m.mockImplementation(async (_path, _method, body) => q[(body as { metricId?: string }).metricId ?? ''] ?? { total: null })
}

const mount = (spec: ReturnType<typeof specOf>) =>
  render(<ReportView reportId="r1" title="12月经营指标" spec={spec} chrome="standalone" />)

beforeEach(() => { m.mockReset() })
afterEach(cleanup)

describe('独立页页头（P4-1）', () => {
  it('★ 返回入口、标题、徽标、副标题（数据更新取最早、最近查询取最晚）', async () => {
    stubApi()
    mount(specOf(LEGACY))
    const back = await screen.findByTestId('report-back')
    expect(back).toHaveTextContent('← 目标')
    expect(back).toHaveAttribute('href', '/console/goals')
    expect(screen.getByTestId('report-title')).toHaveTextContent('12月经营指标')
    expect(screen.getByTestId('report-badge')).toHaveTextContent('进行中')
    await waitFor(() => expect(screen.getByTestId('report-subtitle'))
      .toHaveTextContent('2026-12-01 ~ 2026-12-31 · 数据更新 2026-12-16 09:10 · 最近查询 2026-12-16 20:09'))
  })

  it('★ periodBar=false / print=false：没有「当前视图」、没有时间切换条、没有打印', async () => {
    stubApi()
    mount(specOf(LEGACY))
    await screen.findByText('熊喵鲜生')
    expect(screen.queryByTestId('view-scope')).toBeNull()
    expect(screen.queryByText(/近 7 天/)).toBeNull()
    expect(screen.queryByRole('button', { name: /打\s*印/ })).toBeNull()
  })

  it('★ 板名占位：{title} 换成报表标题', async () => {
    stubApi()
    mount(specOf(LEGACY))
    expect((await screen.findAllByText('12月经营指标·品牌×指标')).length).toBeGreaterThanOrEqual(1)
  })

  it('★ monitor=header：面板头不再放「挂监控」，统一收进页头「更多」', async () => {
    stubApi()
    mount(specOf(LEGACY))
    await screen.findByText('熊喵鲜生')
    expect(screen.queryByRole('button', { name: /挂\s*监\s*控/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '更多' }))
    const item = await screen.findByRole('menuitem', { name: '12月经营指标·品牌×指标' })
    fireEvent.click(item)
    expect(await screen.findByText('给「12月经营指标·品牌×指标」挂监控')).toBeInTheDocument()
  })

  it('期末已过 ⇒ 徽标「已结束」', async () => {
    stubApi()
    const spec = specOf({ ...LEGACY, header: { badge: 'period' } })
    const parsed = parseReportSpec({ ...spec, period: { mode: 'month', month: '2026-11' } })
    if (!parsed.ok) throw new Error(parsed.code)
    mount(parsed.spec)
    expect(await screen.findByTestId('report-badge')).toHaveTextContent('已结束')
  })

  it('★ 不声明 presentation 的报表：页头逐字不变（标题 + 打印），没有页头徽标 / 副标题', async () => {
    stubApi()
    mount(specOf())
    await screen.findByText('熊喵鲜生')
    expect(screen.getByText('12月经营指标')).toBeInTheDocument()
    expect(screen.queryByTestId('report-header')).toBeNull()
    expect(screen.getByRole('button', { name: /打\s*印/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /挂\s*监\s*控/ })).toBeInTheDocument()
  })
})
