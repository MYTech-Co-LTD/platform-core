// KpiCard.test.tsx — KPI 卡的历史覆盖判据（issue #1078）。
//
// 判据：对比期**整段**落在指标数据覆盖内才出环比；覆盖不足（起点晚于对比期起点 /
// 水位早于对比期终点 / 探测失败）一律 `-`，本期数值照常显示。
// mock 点 = `../lib/api` 的 `apiSend`（前缀/失败体翻译在 api.test.ts 判，本文件只判卡片行为）。
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../lib/api', () => ({ apiSend: vi.fn() }))
import { apiSend } from '../lib/api'
import { parseReportSpec } from '../../domain/report-spec'
import KpiCard, { resetCoverageCache } from './KpiCard'

const m = vi.mocked(apiSend)

function panelOf() {
  const parsed = parseReportSpec({
    panels: [{
      chart: 'kpi', title: '销售额', metricId: 'm', format: 'number',
      compare: 'prev_period', goodDirection: 'up', span: 12, args: {},
    }],
  })
  if (!parsed.ok) throw new Error(parsed.code)
  const p = parsed.spec.panels[0]
  if (p?.chart !== 'kpi') throw new Error('fixture 不是 kpi')
  return p
}

const ARGS = { bizday: { from: '2026-10-01', to: '2026-10-19' } }
const PREV = { from: '2026-09-12', to: '2026-09-30' }

type Body = { args?: Record<string, unknown>; orderBy?: unknown }

/** 覆盖探测 = 带 orderBy 的请求；其余是合计（本期/对比期）。 */
function mockApi(opts: { from?: string | null; to?: string | null; cur?: number; prev?: number | null }) {
  m.mockImplementation(async (_path, _method, body) => {
    const b = (body ?? {}) as Body
    if (b.orderBy !== undefined) {
      if (opts.from === null) return { status: 'denied' }
      return {
        status: 'ok',
        columns: ['value', 'bizday'],
        rows: [[1, `${opts.from}T00:00:00.000Z`]],
        ...(opts.to === undefined ? {} : { watermark: opts.to }),
      }
    }
    const args = b.args ?? {}
    const isPrev = args.bizday !== undefined && (args.bizday as { from?: string }).from === PREV.from
    return { total: isPrev ? (opts.prev === undefined ? 80 : opts.prev) : (opts.cur ?? 100) }
  })
}

beforeEach(() => { resetCoverageCache(); m.mockReset() })
afterEach(() => { cleanup() })

describe('KpiCard 同比/环比', () => {
  it('同时给出环比与同比两行', async () => {
    const YOY = { from: '2025-10-01', to: '2025-10-19' }
    m.mockImplementation(async (_path, _method, body) => {
      const b = (body ?? {}) as Body
      if (b.orderBy !== undefined) {
        return {
          status: 'ok',
          columns: ['value', 'bizday'],
          rows: [[1, '2020-01-01T00:00:00.000Z']],
          watermark: '2026-10-26',
        }
      }
      const from = ((b.args ?? {}).bizday as { from?: string } | undefined)?.from
      if (from === YOY.from) return { total: 80 }
      if (from === PREV.from) return { total: 125 }
      return { total: 100 }
    })
    render(<KpiCard panel={panelOf()} args={ARGS} compareRange={PREV} yoyRange={YOY} />)

    expect(await screen.findByTestId('kpi-delta')).toHaveTextContent('环比 -20.0%')
    expect(await screen.findByTestId('kpi-yoy')).toHaveTextContent('同比 +25.0%')
  })
})

describe('KpiCard 对比覆盖', () => {
  it('对比期起点早于数据起点 ⇒ 环比 `-`，且不发对比期合计查询', async () => {
    mockApi({ from: '2026-09-23', to: '2026-10-26' })
    render(<KpiCard panel={panelOf()} args={ARGS} compareRange={PREV} />)

    await waitFor(() => expect(screen.getByTestId('kpi-delta')).toHaveTextContent('-'))
    // 本期数值照常
    expect(screen.getByTestId('kpi-value')).toHaveTextContent('100')
    // `-` 带原因（覆盖不足 + 数据起点），不让用户以为坏了
    expect(screen.getByTestId('kpi-delta')).toHaveAttribute('title', expect.stringContaining('覆盖不足'))
    expect(screen.getByTestId('kpi-delta')).toHaveAttribute('title', expect.stringContaining('2026-09-23'))

    const prevCalls = m.mock.calls.filter(([, , body]) =>
      ((body ?? {}) as Body).args?.bizday !== undefined
      && ((body ?? {}) as Body).args !== undefined
      && (((body ?? {}) as Body).args!.bizday as { from?: string }).from === PREV.from,
    )
    expect(prevCalls).toHaveLength(0)
  })

  it('整段覆盖 ⇒ 正常出环比（无原因提示）', async () => {
    mockApi({ from: '2026-01-01', to: '2026-10-26' })
    render(<KpiCard panel={panelOf()} args={ARGS} compareRange={PREV} />)

    await waitFor(() => expect(screen.getByTestId('kpi-delta')).toHaveTextContent('+25.0%'))
    expect(screen.getByTestId('kpi-delta')).not.toHaveAttribute('title')
  })

  it('覆盖完整但对比期无数 ⇒ `-` 说明「对比期无数据或基数无定义」', async () => {
    mockApi({ from: '2026-01-01', to: '2026-10-26', prev: null })
    render(<KpiCard panel={panelOf()} args={ARGS} compareRange={PREV} />)

    await waitFor(() => expect(screen.getByTestId('kpi-delta')).toHaveTextContent('-'))
    expect(screen.getByTestId('kpi-delta'))
      .toHaveAttribute('title', '对比期无数据或基数无定义')
  })

  it('对比期终点晚于水位 ⇒ 不出环比（尾段没物化完）', async () => {
    mockApi({ from: '2026-01-01', to: '2026-09-20' })
    render(<KpiCard panel={panelOf()} args={ARGS} compareRange={PREV} />)

    await waitFor(() => expect(screen.getByTestId('kpi-delta')).toHaveTextContent('-'))
  })

  it('同一指标的覆盖探测 60s 内复用（不重复请求）', async () => {
    mockApi({ from: '2026-01-01', to: '2026-10-26' })
    const first = render(<KpiCard panel={panelOf()} args={ARGS} compareRange={PREV} />)
    await waitFor(() => expect(screen.getByTestId('kpi-delta')).toHaveTextContent('+25.0%'))
    first.unmount()
    render(<KpiCard panel={panelOf()} args={ARGS} compareRange={PREV} />)
    await waitFor(() => expect(screen.getByTestId('kpi-delta')).toHaveTextContent('+25.0%'))

    const probes = m.mock.calls.filter(([, , body]) =>
      ((body ?? {}) as Body).orderBy !== undefined)
    expect(probes).toHaveLength(1)
  })

  it('覆盖探测失败 ⇒ 不出环比（宁可不出，不出假数）', async () => {
    mockApi({ from: null })
    render(<KpiCard panel={panelOf()} args={ARGS} compareRange={PREV} />)

    await waitFor(() => expect(screen.getByTestId('kpi-delta')).toHaveTextContent('-'))
    expect(screen.getByTestId('kpi-delta')).toHaveAttribute('title', '对比期数据覆盖未知，暂不展示环比')
  })
})

describe('计算凭证入口（R1）', () => {
  it('给了 receiptCtx ⇒ 显示「计算过程」；没给 ⇒ 不显示（默认不增加入口）', async () => {
    mockApi({ from: '2026-01-01', to: '2026-10-26' })
    const ctx = {
      reportId: 'r1', panelIndex: 0,
      period: { mode: 'day' as const, day: '2026-10-19' },
    }
    const withCtx = render(<KpiCard panel={panelOf()} args={ARGS} compareRange={PREV} receiptCtx={ctx} />)
    await waitFor(() => expect(screen.getByTestId('kpi-value')).toBeInTheDocument())
    expect(screen.getByTestId('kpi-receipt')).toBeInTheDocument()
    withCtx.unmount()

    render(<KpiCard panel={panelOf()} args={ARGS} compareRange={PREV} />)
    await waitFor(() => expect(screen.getByTestId('kpi-value')).toBeInTheDocument())
    expect(screen.queryByTestId('kpi-receipt')).toBeNull()
  })
})

describe('KpiCard 呈现对齐 data-analysis（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.3）', () => {
  const DEC = { bizday: { from: '2026-12-01', to: '2026-12-31' } }
  const legacyPanel = (extra: Record<string, unknown> = {}) => {
    const parsed = parseReportSpec({
      panels: [{
        chart: 'kpi', title: '门店零售金额完成率', metricId: 'm:actual', denominatorMetricId: 'm:target', args: {},
        format: 'percent', decimals: 1, compare: 'none', goodDirection: 'none', span: 4, timeScoped: true,
        badge: true, hover: true, receipt: 'hover',
        subLine: '{{metric:m:actual|fmt:wan}} / {{metric:m:target|fmt:wan}} · 进度 {{metric:m:pace|fmt:percent|decimals:0}}',
        tone: { kind: 'pace', paceMetricId: 'm:pace' },
        ...extra,
      }],
    })
    if (!parsed.ok) throw new Error(parsed.code)
    const p = parsed.spec.panels[0]
    if (p?.chart !== 'kpi') throw new Error('fixture 不是 kpi')
    return p
  }
  /** 按指标 id 给合计回包（与线上 /query 的显式合计形态同形）。 */
  const mockTotals = (map: Record<string, Record<string, unknown>>) => {
    m.mockImplementation(async (_path, _method, body) => {
      const b = (body ?? {}) as { metricId?: string }
      return map[b.metricId ?? ''] ?? { total: null }
    })
  }
  const full = (over: Record<string, Record<string, unknown>> = {}) => ({
    'm:actual': { total: 2_382_000, watermark: '2026-12-16', materialized_at: '2026-12-16 20:09' },
    'm:target': { total: 8_706_143 },
    'm:pace': { total: 0.516 },
    ...over,
  })

  it('★ 副行把 token 换成格式化后的合计；值按 decimals 显示', async () => {
    mockTotals(full())
    render(<KpiCard panel={legacyPanel()} args={DEC} compareRange={null} />)
    await waitFor(() => expect(screen.getByTestId('kpi-subline')).toHaveTextContent('238.2万 / 870.6万 · 进度 52%'))
    expect(screen.getByTestId('kpi-value')).toHaveTextContent('27.4%')
  })

  it('★ 徽标：有数但没到期末 ⇒ 部分；到期末 ⇒ 已完成；分母为 0 ⇒ 未就绪；无数据 ⇒ 缺失', async () => {
    mockTotals(full())
    const first = render(<KpiCard panel={legacyPanel()} args={DEC} compareRange={null} />)
    await waitFor(() => expect(screen.getByTestId('kpi-badge')).toHaveTextContent('部分'))
    first.unmount()
    resetCoverageCache() // 合计有 30s 缓存：换 mock 前清掉，否则读到上一段的回包
    mockTotals(full({ 'm:actual': { total: 2_382_000, watermark: '2026-12-31' } }))
    const second = render(<KpiCard panel={legacyPanel()} args={DEC} compareRange={null} />)
    await waitFor(() => expect(screen.getByTestId('kpi-badge')).toHaveTextContent('已完成'))
    second.unmount()
    resetCoverageCache()
    mockTotals(full({ 'm:target': { total: 0 } }))
    const third = render(<KpiCard panel={legacyPanel()} args={DEC} compareRange={null} />)
    await waitFor(() => expect(screen.getByTestId('kpi-badge')).toHaveTextContent('未就绪'))
    expect(screen.getByTestId('kpi-value')).toHaveTextContent('—')
    third.unmount()
    resetCoverageCache()
    mockTotals(full({ 'm:actual': { total: null, watermark: null } }))
    const fourth = render(<KpiCard panel={legacyPanel()} args={DEC} compareRange={null} />)
    await waitFor(() => expect(screen.getByTestId('kpi-badge')).toHaveTextContent('缺失'))
  })

  it('★ 按时间进度着色：0.364 ÷ 0.516 ⇒ 红；≥ 时间进度 ⇒ 绿；都是 DESIGN.md 语义色', async () => {
    mockTotals(full({ 'm:actual': { total: 3_169_000 } }))
    const low = render(<KpiCard panel={legacyPanel()} args={DEC} compareRange={null} />)
    await waitFor(() => expect(screen.getByTestId('kpi-value')).toHaveStyle({ color: '#E5484D' }))
    low.unmount()
    resetCoverageCache()
    mockTotals(full({ 'm:actual': { total: 4_800_000 } }))
    const high = render(<KpiCard panel={legacyPanel()} args={DEC} compareRange={null} />)
    await waitFor(() => expect(screen.getByTestId('kpi-value')).toHaveStyle({ color: '#0FA958' }))
  })

  it('★ 悬停卡三行；receipt=hover 时「计算过程」只在悬停卡里', async () => {
    mockTotals(full())
    render(
      <KpiCard panel={legacyPanel()} args={DEC} compareRange={null}
        receiptCtx={{ reportId: 'r1', panelIndex: 0, period: null }} />,
    )
    const hover = await screen.findByTestId('kpi-hover')
    expect(hover).toHaveTextContent('总目标 ¥870.6万')
    expect(hover).toHaveTextContent('总完成 ¥238.2万')
    expect(hover).toHaveTextContent('完成率 27.4%')
    // 卡面没有；悬停卡里一个；另有一个只在没有悬停能力的设备（触屏）上显示的兜底入口
    expect(hover).toContainElement(screen.getByTestId('kpi-receipt'))
    expect(screen.getByTestId('kpi-receipt-touch')).toHaveClass('data-report-kpi-receipt-touch')
    expect(screen.getAllByText('计算过程')).toHaveLength(2)
  })

  it('★ receipt=hover 但没有悬停卡（老系统的比率卡）：卡面不放「计算过程」，入口进悬停卡 + 触屏兜底', async () => {
    mockTotals(full())
    render(
      <KpiCard panel={legacyPanel({ hover: undefined, badge: undefined })} args={DEC} compareRange={null}
        receiptCtx={{ reportId: 'r1', panelIndex: 0, period: null }} />,
    )
    await waitFor(() => expect(screen.getByTestId('kpi-subline')).toHaveTextContent('52%'))
    const hover = screen.getByTestId('kpi-hover')
    expect(hover).toContainElement(screen.getByTestId('kpi-receipt'))
    // 比率卡没有「总目标 / 总完成 / 完成率」三行
    expect(hover).not.toHaveTextContent('总目标')
    expect(screen.getByTestId('kpi-receipt-touch')).toBeInTheDocument()
  })

  it('没给 receiptCtx（或仍是默认 link）：行为不变——没有触屏兜底入口', async () => {
    mockTotals(full())
    render(<KpiCard panel={legacyPanel()} args={DEC} compareRange={null} />)
    await waitFor(() => expect(screen.getByTestId('kpi-subline')).toHaveTextContent('52%'))
    expect(screen.queryByTestId('kpi-receipt')).toBeNull()
    expect(screen.queryByTestId('kpi-receipt-touch')).toBeNull()
  })

  it('★ 请求预算：分子、分母、时间进度各发一次（副行与着色复用同一份合计）', async () => {
    mockTotals(full())
    render(<KpiCard panel={legacyPanel()} args={DEC} compareRange={null} />)
    await waitFor(() => expect(screen.getByTestId('kpi-subline')).toHaveTextContent('52%'))
    const ids = m.mock.calls.map(([, , body]) => (body as { metricId?: string }).metricId).sort()
    expect(ids).toEqual(['m:actual', 'm:pace', 'm:target'])
  })

  it('副行引用的数缺了 ⇒ 该处显示 —（不显示 0）', async () => {
    mockTotals(full({ 'm:pace': { total: null } }))
    render(<KpiCard panel={legacyPanel()} args={DEC} compareRange={null} />)
    await waitFor(() => expect(screen.getByTestId('kpi-subline')).toHaveTextContent('238.2万 / 870.6万 · 进度 —'))
  })

  it('不带新字段的旧 KPI：没有徽标 / 副行 / 悬停卡；缺数仍显示 -', async () => {
    m.mockImplementation(async () => ({ total: null }))
    render(<KpiCard panel={panelOf()} args={ARGS} compareRange={null} />)
    await waitFor(() => expect(screen.getByTestId('kpi-value')).toHaveTextContent('-'))
    expect(screen.queryByTestId('kpi-badge')).toBeNull()
    expect(screen.queryByTestId('kpi-subline')).toBeNull()
    expect(screen.queryByTestId('kpi-hover')).toBeNull()
  })
})
