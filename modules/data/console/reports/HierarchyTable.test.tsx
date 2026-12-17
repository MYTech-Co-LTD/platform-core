// HierarchyTable.test.tsx — 层级表组件（P2，#3123）：按层加载 / 折叠 / 降级 / 窄屏行详情。
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { apiSend, useIsMobile } = vi.hoisted(() => ({ apiSend: vi.fn(), useIsMobile: vi.fn(() => false) }))
vi.mock('../lib/api', () => ({ apiSend, messageOf: (e: unknown) => String((e as Error)?.message ?? e) }))
vi.mock('../lib/useIsMobile', () => ({ useIsMobile }))

import { HierarchyTable } from './HierarchyTable'
import type { HierarchyTablePanel } from '../../domain/report-spec'

const panel: HierarchyTablePanel = {
  chart: 'hierarchy_table', title: '门店战区', args: {}, span: 24, timeScoped: true,
  levels: [
    {
      level: 'war_zone', dims: ['region_l1'], sortBy: 1, mobileMeasures: [1],
      measures: [
        { metricId: 'wz:sale', label: '销售金额', format: 'currency' },
        { metricId: 'wz:rate', label: '销售完成率', format: 'percent', target: 1, colorSemantics: 'target' },
      ],
    },
    {
      level: 'store', dims: ['region_l1', 'branch_num'],
      measures: [
        { metricId: 'st:sale', label: '销售金额', format: 'currency' },
        { metricId: 'st:rate', label: '销售完成率', format: 'percent', target: 1, colorSemantics: 'target' },
      ],
    },
  ],
}

const data: Record<string, { columns: string[]; rows: unknown[][] }> = {
  'wz:sale': { columns: ['region_l1', 'value'], rows: [['东部战区', 100], ['西部战区', 80]] },
  'wz:rate': { columns: ['region_l1', 'value'], rows: [['东部战区', 0.5], ['西部战区', 1.2]] },
  'st:sale': { columns: ['region_l1', 'branch_num', 'value'], rows: [['东部战区', '1', 60], ['西部战区', '9', 80]] },
  'st:rate': { columns: ['region_l1', 'branch_num', 'value'], rows: [['东部战区', '1', 0.6]] },
}

type Sent = Array<{ metricId: string; dimensions?: string[] }>
/** 已发出的全部查询条目（按发出顺序摊平）。 */
const sent = (): Sent[] => apiSend.mock.calls.map((c) => (c[2] as { queries: Sent }).queries)

function stubBatch(opts: { denied?: Set<string>; levelError?: string } = {}): void {
  apiSend.mockImplementation(async (_path: string, _method: string, body: { queries: Array<{ id: string; metricId: string }> }) => ({
    results: body.queries.map((q) => {
      if (opts.denied?.has(q.metricId)) return { id: q.id, status: 'denied', reason: 'metric_not_declared' }
      if (opts.levelError !== undefined && q.metricId.startsWith('st:')) return { id: q.id, status: 'error', reason: opts.levelError }
      return { id: q.id, status: 'ok', truncated: false, ...data[q.metricId] }
    }),
  }))
}

beforeEach(() => { apiSend.mockReset(); useIsMobile.mockReturnValue(false) })
afterEach(cleanup)

describe('HierarchyTable', () => {
  it('★ 首屏只查首层（服务端分组、按完成率降序、达标着色）；首层落定后调一次 onSettled', async () => {
    stubBatch()
    const settled = vi.fn()
    render(<HierarchyTable panel={panel} args={{ bizday: { from: '2026-12-01', to: '2026-12-04' } }} onSettled={settled} />)
    expect(await screen.findByText('西部战区')).toBeInTheDocument()
    const rows = document.querySelectorAll('[data-testid="hierarchy-table"] tbody tr.ant-table-row')
    expect([...rows].map((tr) => tr.querySelector('td')?.textContent)).toEqual(['▸西部战区', '▸东部战区'])
    expect(sent().flat().map((q) => q.metricId)).toEqual(['wz:sale', 'wz:rate'])
    for (const q of sent().flat()) expect(q.dimensions).toEqual(['region_l1'])
    // 达标（≥100%）绿、未达标红：按原始值判定，显示值已格式化
    const red = screen.getByText('50.00%')
    expect(['#E5484D', 'rgb(229, 72, 77)']).toContain(red.style.color)
    const green = screen.getByText('120.00%')
    expect(['#0FA958', 'rgb(15, 169, 88)']).toContain(green.style.color)
    // 行上的 children 只是拼树用的：antd 不能把它当树形数据再给一个自带的「+」展开钮（与我们自己的 ▸ 重复）
    expect(document.querySelector('.ant-table-row-expand-icon')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Expand row' })).toBeNull()
    // 无目标语义的列不染色
    expect(screen.getByText('¥80.00').style.color).toBe('')
    expect(settled).toHaveBeenCalledTimes(1)
  })

  it('★ 展开才查下一层；已加载的层不重复查；收起不再发请求', async () => {
    stubBatch()
    render(<HierarchyTable panel={panel} args={{}} />)
    await screen.findByText('西部战区')
    fireEvent.click(screen.getAllByRole('button', { name: '展开' })[0]!)   // 西部战区
    expect(await screen.findByText('9')).toBeInTheDocument()
    expect(sent().flat().map((q) => q.metricId)).toEqual(['wz:sale', 'wz:rate', 'st:sale', 'st:rate'])
    expect(sent()[1]).toHaveLength(2)
    for (const q of sent()[1]!) expect(q.dimensions).toEqual(['region_l1', 'branch_num'])

    fireEvent.click(screen.getAllByRole('button', { name: '展开' })[0]!)   // 东部战区：层已加载 ⇒ 不发查询
    expect(await screen.findByText('1')).toBeInTheDocument()
    expect(sent()).toHaveLength(2)
    fireEvent.click(screen.getAllByRole('button', { name: '收起' })[0]!)   // 西部战区收起
    expect(screen.queryByText('9')).not.toBeInTheDocument()
    expect(sent()).toHaveLength(2)
  })

  it('★ 首层任一度量 denied ⇒ 整面板降级，没有展开入口', async () => {
    stubBatch({ denied: new Set(['wz:rate']) })
    render(<HierarchyTable panel={panel} args={{}} />)
    expect(await screen.findByText('这条口径当前不可用')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '展开' })).not.toBeInTheDocument()
  })

  it('★ 下层失败不塌上层：表照常、上方一行人话、节点不再可展开', async () => {
    stubBatch({ levelError: 'warehouse_error' })
    render(<HierarchyTable panel={panel} args={{}} />)
    await screen.findByText('西部战区')
    fireEvent.click(screen.getAllByRole('button', { name: '展开' })[0]!)
    expect(await screen.findByText('下一层数据加载失败：查询失败（warehouse_error）')).toBeInTheDocument()
    expect(screen.getByText('西部战区')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '展开' })).not.toBeInTheDocument()
  })

  it('★ 窄屏：只显示 mobileMeasures 列；行末「详情」抽屉列出该层全部度量', async () => {
    useIsMobile.mockReturnValue(true)
    stubBatch()
    render(<HierarchyTable panel={panel} args={{}} />)
    await screen.findByText('西部战区')
    const header = document.querySelector('[data-testid="hierarchy-table"] thead')?.textContent ?? ''
    expect(header).toContain('销售完成率')
    expect(header).not.toContain('销售金额')
    fireEvent.click(screen.getAllByRole('button', { name: '详情' })[0]!)
    // 窄屏表格里没有金额列 ⇒ ¥80.00 只出现在抽屉里；抽屉同时给出该层全部度量
    expect(await screen.findAllByText('¥80.00')).toHaveLength(1)
    expect(screen.getByText('销售金额')).toBeInTheDocument()
  })
})

describe('HierarchyTable 呈现（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.4）', () => {
  const legacy: HierarchyTablePanel = {
    ...panel, labelColumn: '大区名称',
    levels: panel.levels.map((lv) => ({
      ...lv,
      measures: lv.measures.map((m) => (m.metricId.endsWith(':rate')
        ? { metricId: m.metricId, label: m.label, format: 'percent' as const, decimals: 1, tone: { kind: 'pace' as const, paceMetricId: 'pace' } }
        : { ...m, format: 'currency_wan' as const })),
    })),
  }

  it('★ labelColumn 改首列标题；tone=pace 按时间进度着色（120% ÷ 51.6% 绿、50% ÷ 51.6% = 0.97 琥珀）', async () => {
    stubBatch()
    render(<HierarchyTable panel={legacy} args={{ bizday: { from: '2026-12-01', to: '2026-12-04' } }} paces={{ pace: 0.516 }} compact />)
    expect(await screen.findByText('西部战区')).toBeInTheDocument()
    expect([...document.querySelectorAll('.ant-table-thead th')].map((th) => th.textContent)).toEqual(['大区名称', '销售金额', '销售完成率'])
    expect(['#0FA958', 'rgb(15, 169, 88)']).toContain(screen.getByText('120.0%').style.color)
    expect(['#E08A00', 'rgb(224, 138, 0)']).toContain(screen.getByText('50.0%').style.color)
    expect(screen.getByText('¥100')).toBeInTheDocument()
    // 时间进度由页面统一取（一次），层级表自己不为它发请求
    expect(sent().flat().some((x) => (x as { metricId: string }).metricId === 'pace')).toBe(false)
  })

  it('★ 时间进度未知 ⇒ 不着色；缺值用 emptyText', async () => {
    stubBatch()
    // 门店层的完成率给一个缺值，看它显示成什么
    apiSend.mockImplementation(async (_path: string, _method: string, body: { queries: Array<{ id: string; metricId: string }> }) => ({
      results: body.queries.map((q) => (q.metricId === 'st:rate'
        ? { id: q.id, status: 'ok', truncated: false, columns: ['region_l1', 'branch_num', 'value'], rows: [['东部战区', '1', null]] }
        : { id: q.id, status: 'ok', truncated: false, ...data[q.metricId] })),
    }))
    render(<HierarchyTable panel={legacy} args={{ bizday: { from: '2026-12-01', to: '2026-12-04' } }} paces={{}} emptyText="—" />)
    expect(await screen.findByText('西部战区')).toBeInTheDocument()
    expect(screen.getByText('120.0%').style.color).toBe('')
    fireEvent.click(screen.getAllByRole('button', { name: '展开' })[1]!)   // 东部战区
    expect(await screen.findByText('1')).toBeInTheDocument()
    expect(screen.getByText('—')).toBeInTheDocument()
  })
})

describe('HierarchyTable 期已结束（P4-2 前置：对齐老系统已结束的期）', () => {
  const closed: HierarchyTablePanel = {
    ...panel,
    levels: panel.levels.map((lv) => ({
      ...lv,
      measures: lv.measures.map((m, mi) => (mi === 0 ? { ...m, format: 'currency_wan' as const, hideAfterPeriodEnd: true } : m)),
    })),
  }

  it('★ periodEnded：声明了 hideAfterPeriodEnd 的列显示空值文案，其余列照常', async () => {
    stubBatch()
    render(<HierarchyTable panel={closed} args={{ bizday: { from: '2026-11-01', to: '2026-11-30' } }} periodEnded emptyText="—" />)
    expect(await screen.findByText('西部战区')).toBeInTheDocument()
    expect(screen.queryByText('¥80')).toBeNull()
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('120.00%')).toBeInTheDocument()
  })
})
