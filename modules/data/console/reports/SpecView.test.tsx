// SpecView.test.tsx — 平台自绘渲染器（Task 4 起的既有验收 + 2026-10-26 Task 6 新增面）。
//
// ★ 本文件最重的两条（Task 1 评审转办的判据 + spec §5 实测坑）：
//  ① **args 两个源头**：渲染器把「`panel.args` + 筛选栏覆盖（#1047）」塞进 /query 的 body，
//     **不做第三种加工**——args 的开放键名（租户自定义过滤参数）安全性全押在服务端
//     `authorize` 那条链上（unknown_param 拒绝 + 保留键闸 + literal/rangeLiteral 转义）。
//     夹具的 args 因此**必须非空且带混合类型**——args 是 `{}` 时「转发」与「硬编码 `{}`」不可区分。
//  ② **多系列按透视数据集装配**：每个系列一个 `data` 数组、`xAxis.data` 用维度值——
//     把多出来的点塞进一个系列会被连成一条线（spec §5 实测）。
//
// Task 6 新增的三组判据（与实现一一对应）：
//  ③ **旧规格零变化**：无 `period`/`slice` 时 body 恒为 `{metricId, args}`（第一条用例逐字咬）；
//  ④ **期间是规格声明**：`period` 只覆盖 `timeScoped !== false` 的面板；KPI 的 `auto` 对比段
//     按期间模式解析（月 → 上月同日期段）；
//  ⑤ **信任信号如实转述**：masking / data_as_of / freshness_line / truncated 有则显示、
//     没有就不编（「未知 ≠ 新鲜」）。
//
// echarts 桩说明：happy-dom 的 `canvas.getContext('2d')` 返回 **null**（实测），真 echarts `init`
// 必抛 ⇒ 组件测试里把渲染器用到的 echarts 表面桩掉（形状收严到实际调用的
// use/init + setOption/resize/dispose）。图表**装配**正确性经 `setOption` 入参断言；
// 真实渲染由 `pnpm --filter web build`（echarts 打进 console 分包）与真机验收兜。
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Outlet, RouterProvider, createMemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@platform/sdk/web', () => ({ platformFetch: vi.fn() }))
vi.mock('echarts/core', () => ({
  use: vi.fn(),
  init: vi.fn(() => ({ setOption: vi.fn(), resize: vi.fn(), dispose: vi.fn() })),
}))
vi.mock('echarts/charts', () => ({ LineChart: {}, BarChart: {} }))
vi.mock('echarts/components', () => ({ GridComponent: {}, TooltipComponent: {}, LegendComponent: {} }))
vi.mock('echarts/renderers', () => ({ CanvasRenderer: {} }))
import { platformFetch } from '@platform/sdk/web'
import { init, use } from 'echarts/core'
import { BarChart, LineChart } from 'echarts/charts'
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import SpecView from './SpecView'
import { resetTotalCache } from './kpi-totals'
import { ECHARTS_REGISTRY } from './ReportView'
import { KpiCard } from './KpiCard'
import { QUERY_BATCH_MAX } from '../../domain/report-batch'

const m = vi.mocked(platformFetch)
const mInit = vi.mocked(init)
const mUse = vi.mocked(use)
const calls: { url: string; init?: RequestInit }[] = []
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })

/** 夹具形状照 domain/report-spec.ts 的白名单字段（只写用例关心的那些）。 */
interface Panel {
  chart: 'line' | 'bar' | 'table' | 'cross_table' | 'kpi' | 'text' | 'ai_text' | 'hierarchy_table'
  title?: string
  /** ai_text 的生成口径（v1 只有 overview）。 */
  focus?: 'overview'
  metricId?: string
  denominatorMetricId?: string
  format?: 'currency' | 'number' | 'percent' | 'currency_wan' | 'wan'
  compare?: 'auto' | 'prev_period' | 'prev_month' | 'none'
  goodDirection?: 'up' | 'down' | 'none'
  timeScoped?: boolean
  dims?: string[]
  args?: Record<string, unknown>
  span: number
  slice?: {
    dimensions?: string[]
    orderBy?: Array<{ column: string; dir: 'asc' | 'desc' }>
    limit?: number
    total?: boolean
  }
  /** table 的渲染期列投影（设计 §7.3.1）；cross_table 时是列维度名（字符串）。 */
  columns?: string[] | string
  /** cross_table 行维度。 */
  rows?: string[]
  /** 可折叠明细（R3 ⑤）。 */
  expandable?: { dimensions?: string[]; limit?: number }
  /** 层级表（P2）；只造集成用例用得到的键。 */
  levels?: Array<{
    level: 'war_zone' | 'region_l2' | 'store' | 'total'
    dims: string[]
    measures: Array<{ metricId: string; label: string; format?: 'currency' | 'number' | 'percent'; target?: number; colorSemantics?: 'target' }>
    sortBy?: number
  }>
  /** 多页归属（R3）；缺省第 1 页。 */
  page?: number
  /** P4-1 呈现字段（只用到的键）。 */
  decimals?: number
  columnLabels?: Record<string, string>
  hide?: string[]
  summary?: 'total'
  footerRow?: { column: string; equals: string }
  rowOrder?: string[]
  labelColumn?: string
  content?: string
  /** 多度量宽表（W1/W2）：列定义（测试夹具只需这几个键）。 */
  measures?: Array<{
    metricId: string
    label?: string
    format?: 'currency' | 'number' | 'percent' | 'currency_wan' | 'wan'
    target?: number
    colorSemantics?: 'target'
    decimals?: number
    muted?: boolean
    hideAfterPeriodEnd?: boolean
    tone?: { kind: 'pace'; paceMetricId: string } | { kind: 'vs_target'; targetLabel: string }
      | { kind: 'vs_floor'; floor: number } | { kind: 'below_floor'; floor: number } | { kind: 'negative' }
  }>
}
interface SpecFixture {
  presentation?: Record<string, unknown>
  period?: { mode: 'month' | 'last_7_days' | 'day' | 'custom'; month?: string; day?: string; from?: string; to?: string }
  /** 多页（R3）：页清单；面板用 `page` 归属（缺省第 1 页）。 */
  pages?: Array<{ title?: string }>
  panels: Panel[]
}
type QueryBody = { metricId: string; args: Record<string, unknown> } & Record<string, unknown>

/** 所有已发出的 /query body（按发出顺序；R4 起多面板走 batch，这里摊平还原逐条 body）。 */
const queryBodies = (): QueryBody[] =>
  calls.flatMap((c) => {
    if (c.url.endsWith('/query/batch')) {
      // batch 条目比单条多一个客户端对位键 `id`（服务端不解释）——断言 body 时剥掉，
      // 这样「有 slice / 无 slice」的逐字断言与单条路径同一把尺。
      const b = JSON.parse(String(c.init?.body)) as { queries: Array<QueryBody & { id?: string }> }
      return b.queries.map(({ id: _id, ...rest }) => rest as QueryBody)
    }
    if (c.url.endsWith('/query')) return [JSON.parse(String(c.init?.body)) as QueryBody]
    return []
  })

/** 已发出的 /query（单面板路径）+ /query/batch（多面板路径）请求数。 */
const queryRequestCount = (): number =>
  calls.filter((c) => c.url.endsWith('/query') || c.url.endsWith('/query/batch')).length

/**
 * 桩集合：`GET /reports/:id/spec` 回一份规格；`POST /query` 按 metricId 分流——
 * `denied` 集合里的口径回 403 `{status:'denied'}`（照 routes/query.ts 的真实映射），
 * 其余回 `okQueries` 里的结果（缺省一张单列表）。
 */
function stub(
  spec: SpecFixture,
  okQueries: Record<string, Record<string, unknown> & { columns: string[]; rows: unknown[][] }>,
  denied: Set<string>,
  extraGet: Record<string, unknown> = {},
  /** 可折叠明细的展开回包（R3 ⑤）；给了才应答 `POST /detail-rows`。 */
  detailRows?: Record<string, unknown> & { status?: number },
  /** 文本引用的解析回包（R3 L2）；给了才应答 `POST /token-text`。 */
  tokenText?: { status?: number; body: Record<string, unknown> },
) {
  m.mockImplementation(async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    if (/\/reports\/[^/]+\/spec$/.test(url)) return json({ spec, version: 7 })
    if (detailRows !== undefined && url.endsWith('/detail-rows')) {
      const { status = 200, ...body } = detailRows
      return json(body, status)
    }
    if (tokenText !== undefined && url.endsWith('/token-text')) {
      return json(tokenText.body, tokenText.status ?? 200)
    }
    for (const [suffix, body] of Object.entries(extraGet)) {
      if (url.endsWith(suffix)) return json(body)
    }
    if (url.endsWith('/query/batch')) {
      // 与**真服务端**同一道参数面（routes/query-batch.ts）：超过单次上限 ⇒ 400，一条都不查。
      // 替身必须收严到真机形状（AGENTS.md #11）：2026-12-04 的线上缺陷 #3124 正是旧桩
      // 对任意条数都回 ok ⇒「整批 15 条被 400 顶回」在组件测试里结构性不可见。
      const parsed = JSON.parse(String(init?.body)) as { queries: Array<{ id: string; metricId: string }> }
      if (parsed.queries.length > QUERY_BATCH_MAX) return json({ error: 'INVALID_BODY' }, 400)
      // R4 批量取数：逐条对位 okQueries / denied（与单条 /query 同一映射）
      const body = parsed
      return json({
        results: body.queries.map((q) => {
          if (denied.has(q.metricId)) {
            return { id: q.id, status: 'denied', metricId: q.metricId, reason: 'metric_not_declared' }
          }
          const item = okQueries[q.metricId] ?? { columns: ['value'], rows: [[1]] }
          return { id: q.id, status: 'ok', truncated: false, ...item }
        }),
      })
    }
    if (url.endsWith('/query')) {
      const body = JSON.parse(String(init?.body)) as { metricId: string; orderBy?: unknown }
      if (denied.has(body.metricId)) {
        return json({ status: 'denied', metricId: body.metricId, reason: 'metric_not_declared' }, 403)
      }
      // 覆盖探测（#1078）：默认数据从 2000 年起、水位 2099 年 ⇒ 对比段可用。
      if (body.orderBy !== undefined) {
        return json({
          status: 'ok', columns: ['value', 'bizday'],
          rows: [[1, '2000-01-01T00:00:00.000Z']], watermark: '2099-12-31',
        })
      }
      return json({ status: 'ok', truncated: false, ...(okQueries[body.metricId] ?? { columns: ['value'], rows: [[1]] }) })
    }
    return json({})
  })
}

/** 挂载形态照宿主壳（同 reports/index.test.tsx）：SpecView 经 Outlet 注入 session。 */
function renderView(onClose: () => void = () => {}) {
  const router = createMemoryRouter(
    [
      {
        element: <Outlet context={{ session: { scopes: ['data:query'] } }} />,
        children: [{ path: '/console/data/reports', element: <SpecView reportId="r9" title="自绘大盘" onClose={onClose} /> }],
      },
    ],
    { initialEntries: ['/console/data/reports'] },
  )
  render(<RouterProvider router={router} />)
}

/** antd 给「恰好两个汉字」的按钮标签中间插真实空格（autoInsertSpace）⇒ 容空白正则查。 */
const button = (label: string) =>
  screen.getByRole('button', { name: new RegExp(`^${label.split('').join('\\s*')}$`) })

beforeEach(() => {
  calls.length = 0
  m.mockReset()
  mInit.mockClear()
  // 合计缓存是模块级的（30s）：用例之间清掉，否则「某个指标只查一次」的断言会读到上一个用例的回包。
  resetTotalCache()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers() // 期间用例可能钉过 Date（vi.setSystemTime）
})

describe('自绘渲染器 SpecView', () => {
  it('★ 打开自绘行 ⇒ 拉规格 + 逐面板查数据（走既有 /query）', async () => {
    // args 非空且混合类型（见文件头①）：字符串 + 布尔——「原样转发」才可被判。
    // 旧规格（无 period / 无 slice）⇒ body **只有** {metricId, args}（文件头③）。
    stub({
      panels: [{
        chart: 'line', title: '净销售额趋势', metricId: 'lemeng:retail:net_sales',
        dims: ['bizday'], args: { system_book: '3120', include_refund: false }, span: 12,
      }],
    }, {}, new Set())
    renderView()

    // ① 两条请求都发出（先规格后数据；顺序不断言——并发面板查询是实现自由）
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/reports/r9/spec'))).toBe(true))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/query'))).toBe(true))
    // ② 页面出现面板标题
    expect(await screen.findByText('净销售额趋势')).toBeInTheDocument()
    // ③ query 的 body 里该面板的 metricId/args **逐字**（toEqual：多带键/改值都咬）
    //    ⚠️ dims **不进 body**——/query 的 QueryBody 只有 {metricId, args}；无 slice 时
    //    `dimensions` 也不得凭空出现（`dimensions: []` 是显式合计，语义完全不同）。
    const q = calls.find((c) => c.url.endsWith('/query'))!
    expect(JSON.parse(String(q.init?.body))).toEqual({
      metricId: 'lemeng:retail:net_sales',
      args: { system_book: '3120', include_refund: false },
    })
  })

  it('★ 筛选栏：默认值取自面板 args；改门店 ⇒ 以覆盖后的 args 重查（#1047）', async () => {
    stub({
      panels: [{
        chart: 'table', title: '会员销售', metricId: 'lemeng:member:branch_vip_money', dims: [],
        args: { system_book: '3120', branch_num: '92', bizday: { from: '2026-10-01', to: '2026-10-19' } },
        span: 24,
      }],
    }, { 'lemeng:member:branch_vip_money': { columns: ['value'], rows: [[24284.39]] } }, new Set(), {
      '/branches?system_book=3120': { branches: [
        { branchNum: '91', name: '熊喵曲靖沾益1店' },
        { branchNum: '92', name: '熊喵曲靖沾益2店' },
      ] },
    })
    renderView()

    expect(await screen.findByText('24284.39')).toBeInTheDocument()
    // 筛选栏渲染：门店默认值来自规格 args（名称来自 /branches）
    expect(screen.getByTestId('spec-filters')).toBeInTheDocument()
    expect(screen.getByText('92 · 熊喵曲靖沾益2店')).toBeInTheDocument()
    // 无 period ⇒ RangePicker 在（期间控件不在）
    expect(screen.queryByTestId('period-bar')).not.toBeInTheDocument()

    // 改门店 92 → 91：antd Select 交互（mouseDown 开 + 点选项；combobox role 配方照 metrics/index.test）
    const combos = screen.getAllByRole('combobox')
    fireEvent.mouseDown(combos[combos.length - 1])
    fireEvent.click(await screen.findByTitle('91 · 熊喵曲靖沾益1店'))

    // 重查：POST body 的 args.branch_num 被覆盖，其余参数保持规格值
    await waitFor(() => {
      const posts = queryBodies()
      expect(posts.length).toBeGreaterThanOrEqual(2)
      expect(posts[posts.length - 1].args).toMatchObject({
        branch_num: '91',
        system_book: '3120',
        bizday: { from: '2026-10-01', to: '2026-10-19' },
      })
    })
  })

  it('★ 面板查询被拒（denied）⇒ 该面板出人话，不拖垮整页', async () => {
    // 两面板：p1（table，正常回数）+ p2（line，403 denied）——denied 只塌自己那格
    stub({
      panels: [
        { chart: 'table', title: '门店明细', metricId: 'lemeng:retail:stores', dims: [], args: {}, span: 12 },
        { chart: 'line', title: '秘密口径', metricId: 'x:secret', dims: ['bizday'], args: {}, span: 12 },
      ],
    }, {
      'lemeng:retail:stores': { columns: ['store', 'value'], rows: [['3120', '9876']] },
    }, new Set(['x:secret']))
    renderView()

    // 被拒的那格出人话（denied 的 reason 是英文裸码，不直接上屏）
    expect(await screen.findByText('这条口径当前不可用')).toBeInTheDocument()
    // 其余面板照常渲染：标题 + 数据真的画出来了（table 走 DOM，最硬的可观测面）
    expect(await screen.findByText('9876')).toBeInTheDocument()
    expect(screen.getByText('门店明细')).toBeInTheDocument()
    // 窄屏护栏：表在卡内横向滚动，不撑破 Col/页面（#1047 企微 390px 实测顶破）
    expect(screen.getByTestId('table-scroll')).toHaveStyle({ overflowX: 'auto' })
    // 整页没塌：标题栏与关闭按钮仍在
    expect(screen.getByText('自绘大盘')).toBeInTheDocument()
    expect(button('关闭')).toBeInTheDocument()
  })

  it('★ table columns 投影：只渲染声明列，bizday 显示 YYYY-MM-DD', async () => {
    stub({
      panels: [{
        chart: 'table', title: '连续无业绩天数', metricId: 'm1', dims: ['bizday'],
        columns: ['bizday', 'value'], args: {}, span: 24,
      }],
    }, {
      m1: {
        columns: ['value', 'system_book', 'brand_name', 'bizday', 'branch_num', 'branch_name'],
        rows: [[0, 3120, '熊喵鲜生', '2026-10-01T00:00:00.000Z', 92, '熊喵曲靖沾益2店']],
      },
    }, new Set())
    renderView()
    await waitFor(() => expect(screen.getByText('2026-10-01')).toBeInTheDocument())
    expect(screen.queryByText('branch_name')).toBeNull()
    expect(screen.queryByText('system_book')).toBeNull()
    expect(screen.queryByText('熊喵曲靖沾益2店')).toBeNull()
  })

  it('★ 图表 x 轴日期显示 YYYY-MM-DD（ISO 串截断，不再显示 T00:00:00Z）', async () => {
    stub({
      panels: [{ chart: 'line', title: '趋势', metricId: 'm1', dims: ['bizday'], args: {}, span: 24 }],
    }, {
      m1: {
        columns: ['value', 'bizday'],
        rows: [['100', '2026-09-01T00:00:00.000Z'], ['200', '2026-09-02T00:00:00.000Z']],
      },
    }, new Set())
    renderView()
    await waitFor(() => expect(mInit).toHaveBeenCalled())
    const chartStub = mInit.mock.results[0].value as unknown as { setOption: ReturnType<typeof vi.fn> }
    const option = chartStub.setOption.mock.calls[0][0] as { xAxis: { data: string[] } }
    expect(option.xAxis.data).toEqual(['2026-09-01', '2026-09-02'])
  })

  it('★ #400：日期型值按 Asia/Shanghai 落到**正确业务日**——上海零点形态（前日 16:00Z）不再差一天，非午夜时间戳带 HH:mm', async () => {
    stub({
      panels: [
        { chart: 'line', title: '趋势', metricId: 'm1', dims: ['day'], args: {}, span: 24 },
        { chart: 'table', title: '明细', metricId: 'm2', dims: ['day'], columns: ['day', 'created_at'], args: {}, span: 24 },
      ],
    }, {
      m1: {
        columns: ['value', 'day'],
        // pg 在 Asia/Shanghai 进程时区下把 date 解析为「上海零点」⇒ UTC ISO 落在前一天。
        rows: [['1', new Date('2026-08-14T16:00:00.000Z')], ['2', new Date('2026-08-15T16:00:00.000Z')]],
      },
      m2: {
        columns: ['value', 'day', 'created_at'],
        rows: [['1', '2026-08-15', '2026-08-15T03:27:00.000Z']],
      },
    }, new Set())
    renderView()
    await waitFor(() => expect(mInit).toHaveBeenCalled())
    const chartStub = mInit.mock.results[0].value as unknown as { setOption: ReturnType<typeof vi.fn> }
    const option = chartStub.setOption.mock.calls[0][0] as { xAxis: { data: string[] } }
    // 上海零点形态 = 业务日 8-15 / 8-16（旧口径截 UTC 日期部分会显示 8-14/8-15，差一天）
    expect(option.xAxis.data).toEqual(['2026-08-15', '2026-08-16'])
    // 表格：date 列纯日期；真时间戳按上海带 HH:mm（03:27Z = 11:27 上海）
    await waitFor(() => expect(screen.getByText('2026-08-15')).toBeInTheDocument())
    expect(screen.getByText('2026-08-15 11:27')).toBeInTheDocument()
  })

  it('★ #399：x 轴按维度值升序（返回行序不可信——SQL 无 ORDER BY）；数字串 numeric 感知（2 在 10 前）', async () => {
    stub({
      panels: [{ chart: 'line', title: '趋势', metricId: 'm1', dims: ['bizday'], args: {}, span: 24 }],
    }, {
      m1: {
        columns: ['value', 'bizday'],
        // 乱序返回（无 ORDER BY 的真实形态）
        rows: [['3', '2026-09-03'], ['1', '2026-09-01'], ['2', '2026-09-02']],
      },
    }, new Set())
    renderView()
    await waitFor(() => expect(mInit).toHaveBeenCalled())
    const chartStub = mInit.mock.results[0].value as unknown as { setOption: ReturnType<typeof vi.fn> }
    const option = chartStub.setOption.mock.calls[0][0] as {
      xAxis: { data: string[] }; series: Array<{ data: Array<number | null> }>
    }
    expect(option.xAxis.data).toEqual(['2026-09-01', '2026-09-02', '2026-09-03'])
    // 值随 x 对齐（排序后 series 数据同步重排——不是只排标签）
    expect(option.series[0]!.data).toEqual([1, 2, 3])
  })

  it('★ 多系列按透视数据集装配（每系列一个 data 数组；xAxis.data 用维度值）——spec §5 实测坑 1', async () => {
    // dims 两个维度：bizday 做 x 轴、system_book 做系列 ⇒ 必须透视成 2 系列 × 2 点。
    // 「把多出来的点塞进一个系列」的错法会让 series 长度=1 且 data 长 4（点被连成一条线）。
    stub({
      panels: [{
        chart: 'line', title: '分店趋势', metricId: 'm1', dims: ['bizday', 'system_book'],
        args: {}, span: 24,
      }],
    }, {
      m1: {
        columns: ['value', 'system_book', 'bizday'],
        rows: [
          ['100', '3120', '2026-09-01'],
          ['200', '64188', '2026-09-01'],
          ['300', '3120', '2026-09-02'],
          ['400', '64188', '2026-09-02'],
        ],
      },
    }, new Set())
    renderView()
    await waitFor(() => expect(mInit).toHaveBeenCalled())

    // echarts 收到的 option：透视数据集（数值经 Number 归一——pg 的 numeric 走驱动回来是字符串）
    const chartStub = mInit.mock.results[0].value as unknown as { setOption: ReturnType<typeof vi.fn> }
    const option = chartStub.setOption.mock.calls[0][0] as {
      xAxis: { data: string[] }
      series: Array<{ name: string; type: string; data: Array<number | null> }>
      grid: Record<string, unknown>
    }
    expect(option.xAxis.data).toEqual(['2026-09-01', '2026-09-02'])
    expect(option.series).toEqual([
      { name: '3120', type: 'line', data: [100, 300] },
      { name: '64188', type: 'line', data: [200, 400] },
    ])
    // spec §5 实测坑 2：grid 显式留白 + 容器 overflow:hidden（画布溢出到隔壁格子）
    expect(option.grid).toMatchObject({ containLabel: true })
    for (const side of ['left', 'right', 'top', 'bottom']) {
      expect(typeof option.grid[side]).toBe('number')
    }
    const container = mInit.mock.calls[0][0] as HTMLElement
    expect(container.style.overflow).toBe('hidden')
  })

  it('关闭按钮回调 onClose（SpecView 的退出契约）', async () => {
    stub({ panels: [] }, {}, new Set())
    const onClose = vi.fn()
    renderView(onClose)
    expect(await screen.findByText('自绘大盘')).toBeInTheDocument()
    fireEvent.click(button('关闭'))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('★ 图表 init 收口：每图恰一次（批量结果一次到达、后续父级重渲染不重建已挂画布）——评审 Minor ①', async () => {
    // 两块 line 面板走 /query/batch：两块的结果在**同一次**父级状态更新里到达（R4 起）。
    // 旧实现的病灶（effect 依赖每次渲染都是新对象的 option ⇒ 兄弟结果到达触发重建、init 变 3）
    // 修法后每图只在挂载时 init 一次，总数恒等于面板数；本用例钉住「到达后稳态仍 = 2」。
    stub({
      panels: [
        { chart: 'line', title: '快面板', metricId: 'm1', dims: ['bizday'], args: {}, span: 12 },
        { chart: 'line', title: '慢面板', metricId: 'm2', dims: ['bizday'], args: {}, span: 12 },
      ],
    }, {
      m1: { columns: ['bizday', 'value'], rows: [['2026-09-01', 1]] },
      m2: { columns: ['bizday', 'value'], rows: [['2026-09-01', 2]] },
    }, new Set())
    renderView()

    await waitFor(() => expect(mInit).toHaveBeenCalledTimes(2))
    // 稳态复核：再等一拍仍是 2（防「断言时第 3 次还没轮到」的早断言假绿）
    await new Promise((r) => setTimeout(r, 50))
    expect(mInit).toHaveBeenCalledTimes(2)
    // 整页多面板 = 恰 1 个批量请求
    expect(queryRequestCount()).toBe(1)
  })

  it('★ 空度量值保留 null（断线，不画成 0）——评审 Minor ②', async () => {
    // Number(null) === 0 且 finite ⇒ 裸 Number() 会把「无值」洗成 0 画出去（撒谎的折线）。
    stub({
      panels: [{ chart: 'line', title: '断线面板', metricId: 'm1', dims: ['bizday'], args: {}, span: 12 }],
    }, {
      m1: { columns: ['value', 'bizday'], rows: [[100, '2026-09-01'], [null, '2026-09-02']] },
    }, new Set())
    renderView()
    await waitFor(() => expect(mInit).toHaveBeenCalled())
    const chartStub = mInit.mock.results[0].value as unknown as { setOption: ReturnType<typeof vi.fn> }
    const option = chartStub.setOption.mock.calls[0][0] as { series: Array<{ data: Array<number | null> }> }
    expect(option.series[0].data).toEqual([100, null])
  })

  it('★ bar 面板走 BarChart 分支（series type=bar）+ use 注册清单机检——评审 Minor ③', async () => {
    // 注册面闭环：漏注册 BarChart 时组件测试照绿（use 是桩，不真装配）、真机才炸——
    // 这里对**导出的注册清单**做恒等断言（测试与实现 import 同一 mock 模块 ⇒ 同一对象引用）。
    for (const item of [LineChart, BarChart, GridComponent, TooltipComponent, LegendComponent, CanvasRenderer]) {
      expect(ECHARTS_REGISTRY).toContain(item)
    }
    // 闭环的另一半：清单必须**真的**被交给 `use()`。
    expect(mUse).toHaveBeenCalledWith(ECHARTS_REGISTRY)
    stub({
      panels: [{ chart: 'bar', title: '柱状面板', metricId: 'm1', dims: ['bizday'], args: {}, span: 12 }],
    }, {
      m1: { columns: ['value', 'bizday'], rows: [[80, '2026-09-01']] },
    }, new Set())
    renderView()
    await waitFor(() => expect(mInit).toHaveBeenCalled())
    const chartStub = mInit.mock.results[0].value as unknown as { setOption: ReturnType<typeof vi.fn> }
    // 柱状图走 baseOption + media（窄屏类目标签自适应，见下条用例）⇒ series 在 baseOption 里
    const option = chartStub.setOption.mock.calls[0][0] as { baseOption: { series: Array<{ name: string; type: string }> } }
    expect(option.baseOption.series).toEqual([{ name: '', type: 'bar', data: [80] }])
  })

  it('★ 窄屏柱状类目标签：media 查询强制全显 + 45° 倾斜 + 截断；折线图不带 media（Task 13 走查）', async () => {
    // 症状复现：8 个 4–5 字类目在 ~340px 画布里，echarts 默认 interval:'auto' 会抽掉一半标签
    // （柱在、标签没了）；标签更长时相邻重叠。修法 = 窄容器下 interval:0 + rotate:45 + truncate。
    // 组件测试只能断言**声明面**（echarts 是桩，媒体查询不会真求值）——真实触发由 390×844
    // 截图验收兜底；两条用例合起来才是闭环（声明 + 真机）。
    const labels = ['会员消费', '普通零售', '团购核销', '外卖配送', '储值卡消费', '企业团购', '员工内购', '其他销售']
    stub({
      panels: [
        { chart: 'bar', title: '柱状面板', metricId: 'm1', dims: ['order_sale_type_name'], args: {}, span: 24 },
        { chart: 'line', title: '折线面板', metricId: 'm2', dims: ['bizday'], args: {}, span: 24 },
      ],
    }, {
      m1: { columns: ['value', 'order_sale_type_name'], rows: labels.map((l, i) => [String(i + 1), l]) },
      m2: { columns: ['value', 'bizday'], rows: [['1', '2026-09-01']] },
    }, new Set())
    renderView()
    await waitFor(() => expect(mInit).toHaveBeenCalledTimes(2))

    type Option = {
      baseOption?: {
        xAxis: { type: string; data: string[]; axisLabel?: unknown }
        grid: Record<string, unknown>
        series: Array<{ type: string }>
      }
      media?: Array<Record<string, unknown>>
      xAxis?: { axisLabel?: unknown }
    }
    const options = mInit.mock.results.map(
      (r) => (r.value as unknown as { setOption: ReturnType<typeof vi.fn> }).setOption.mock.calls[0][0] as Option,
    )
    const bar = options.find((o) => o.baseOption?.series[0]?.type === 'bar')!
    const line = options.find((o) => o.baseOption === undefined)!

    // 柱状图：类目全量保留（不是被抽稀的 4 个/8→4），且窄屏媒体查询把标签钉成「全显 + 倾斜 + 截断」。
    // 顺序断言按 #399 口径 A 更新：x 轴恒按维度值升序（这里用排序副本对照——旧期望钉的是返回行序）
    expect(bar.baseOption!.xAxis.data).toEqual([...labels].sort((a, b) => a.localeCompare(b, 'zh', { numeric: true })))
    expect(bar.media).toEqual([{
      query: { maxWidth: 520 },
      option: {
        grid: { bottom: 24 },
        xAxis: { axisLabel: { interval: 0, rotate: 45, fontSize: 11, overflow: 'truncate', width: 84 } },
      },
    }])
    // 呼吸位：宽屏留白仍是原来的 12，窄屏 bottom 在 media 里抬到 24（> 12，见上面的 toEqual）
    expect(bar.baseOption!.grid.bottom).toBe(12)

    // 折线图**一字不动**：option 根部就是原形状，没有 baseOption/media（宽屏桌面行为不变）
    expect(line.baseOption).toBeUndefined()
    expect(line.media).toBeUndefined()
    expect(line.xAxis).toEqual({ type: 'category', data: ['2026-09-01'] })
  })
})

describe('Task 6：期间 / slice / KPI / 文本 / 信任信号', () => {
  it('★ period=month ⇒ timeScoped 面板注入 bizday 窗口；timeScoped=false 的面板不受影响', async () => {
    // 「今天」钉在 2026-10-26（上海日）：当月区间 = 10-01 .. 10-26（只到当天，不画未来）
    vi.setSystemTime(new Date('2026-10-26T12:00:00+08:00'))
    stub({
      period: { mode: 'month', month: '2026-10' },
      panels: [
        {
          chart: 'table', title: '本月销售额', metricId: 'net_sales', dims: [],
          args: { system_book: '3120', branch_num: '92' }, span: 24,
        },
        {
          chart: 'table', title: '门店字典快照', metricId: 'store_snapshot', dims: [],
          args: { system_book: '3120' }, span: 24, timeScoped: false,
        },
      ],
    }, {}, new Set(), {
      '/branches?system_book=3120': { branches: [{ branchNum: '92', name: '熊喵曲靖沾益2店' }] },
    })
    renderView()

    // 期间控件在场（旧规格没有这条栏）
    expect(await screen.findByTestId('period-bar')).toBeInTheDocument()
    await waitFor(() => expect(queryBodies().length).toBe(2))

    const byMetric = new Map(queryBodies().map((b) => [b.metricId, b]))
    expect(byMetric.get('net_sales')!.args).toMatchObject({
      system_book: '3120', branch_num: '92', bizday: { from: '2026-10-01', to: '2026-10-26' },
    })
    // timeScoped=false ⇒ 不注入期间（这条面板按自身 args 取数）
    expect(byMetric.get('store_snapshot')!.args.bizday).toBeUndefined()
  })

  it('★ slice ⇒ body 追加服务端分组/排序/截断；无 slice 的面板一个键都不多', async () => {
    stub({
      panels: [
        {
          chart: 'bar', title: '会员销售（按订单类型）', metricId: 'vip', dims: ['order_sale_type_name'],
          args: { system_book: '3120' }, span: 24,
          slice: { dimensions: ['order_sale_type_name'], orderBy: [{ column: 'order_sale_type_name', dir: 'asc' }], limit: 20 },
        },
        {
          chart: 'table', title: '明细', metricId: 'detail', dims: [], args: { system_book: '3120' }, span: 24,
        },
      ],
    }, {
      vip: { columns: ['order_sale_type_name', 'value'], rows: [['会员', '100']] },
      detail: { columns: ['value'], rows: [['1']] },
    }, new Set())
    renderView()
    await waitFor(() => expect(queryBodies().length).toBe(2))

    const byMetric = new Map(queryBodies().map((b) => [b.metricId, b]))
    // slice：dimensions 回落到声明的 dims，orderBy/limit 原样透传（授权核心再校验列名）
    expect(byMetric.get('vip')).toEqual({
      metricId: 'vip',
      args: { system_book: '3120' },
      dimensions: ['order_sale_type_name'],
      orderBy: [{ column: 'order_sale_type_name', dir: 'asc' }],
      limit: 20,
    })
    // 无 slice ⇒ 与旧规格逐字一致（不凭空补 dimensions: []——那是显式合计）
    expect(byMetric.get('detail')).toEqual({
      metricId: 'detail',
      args: { system_book: '3120' },
    })
  })

  it('★ KPI：比率 = 两个显式合计相除；对比期无数据 ⇒ 差值「-」', async () => {
    // 客单价 = sales ÷ orders。当前段 150/3 = 50；对比段 sales 无数据 ⇒ 差值为「-」（不是 0）。
    m.mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      const body = JSON.parse(String(init?.body)) as QueryBody
      // 覆盖探测（#1078）：明细形态 + orderBy bizday asc；数据从 2000 年起、水位 2099 年 ⇒ 覆盖完整。
      if (body.orderBy !== undefined) {
        return json({
          status: 'ok', columns: ['value', 'bizday'],
          rows: [[1, '2000-01-01T00:00:00.000Z']], watermark: '2099-12-31',
        })
      }
      const inCompare = (body.args.bizday as { from?: string } | undefined)?.from === '2026-09-12'
      const totals: Record<string, number | null> = inCompare
        ? { sales: null, orders: 3 }
        : { sales: 150, orders: 3 }
      return json({ status: 'ok', truncated: false, columns: ['total'], rows: [[totals[body.metricId]]], total: totals[body.metricId] })
    })
    render(
      <KpiCard
        panel={{
          chart: 'kpi', title: '客单价', metricId: 'sales', denominatorMetricId: 'orders',
          format: 'currency', compare: 'prev_period', goodDirection: 'up', span: 12,
          // zod 的 default 让这两个键在**输出**类型里是必填的（渲染器拿到的就是补全后的形状）
          args: {}, timeScoped: true,
        }}
        args={{ system_book: '3120', bizday: { from: '2026-10-01', to: '2026-10-19' } }}
        compareRange={{ from: '2026-09-12', to: '2026-09-30' }}
      />,
    )

    expect(await screen.findByText('¥50.00')).toBeInTheDocument()
    // 对比期：分子 null ⇒ 已知无数（「-」），不是 0 也不是空白
    await waitFor(() => expect(screen.getByTestId('kpi-delta').textContent).toBe('环比 -'))
    // 取数纪律：当前段 2 次（分子+分母）+ 对比段 1 次（分子已缺数 ⇒ 分母不再查）——
    // **全部**是显式合计，对比段的 bizday 被替换为上个等长段；另有 2 次覆盖探测（分子+分母）。
    const bodies = queryBodies()
    const totals = bodies.filter((b) => b.args.total === true)
    expect(totals).toHaveLength(3)
    expect(totals.filter((b) => (b.args.bizday as { from?: string }).from === '2026-09-12')).toHaveLength(1)
    expect(bodies.filter((b) => b.orderBy !== undefined)).toHaveLength(2)
  })

  it('★ KPI：零分母 ⇒ 值「-」（不显示 0 / ∞ / 空白）', async () => {
    m.mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      const body = JSON.parse(String(init?.body)) as QueryBody
      const total = body.metricId === 'sales' ? 150 : 0
      return json({ status: 'ok', columns: ['total'], rows: [[total]], total })
    })
    render(
      <KpiCard
        panel={{
          chart: 'kpi', title: '客单价', metricId: 'sales', denominatorMetricId: 'orders',
          format: 'currency', compare: 'none', goodDirection: 'none', span: 12,
          args: {}, timeScoped: true,
        }}
        args={{ system_book: '3120' }}
        compareRange={null}
      />,
    )
    await waitFor(() => expect(screen.getByTestId('kpi-value').textContent).toBe('-'))
    // 无对比段 ⇒ 不渲染差值（别拿「-」冒充「对比过」）
    expect(screen.queryByTestId('kpi-delta')).toBeNull()
  })

  it('★ period=month + kpi compare=auto ⇒ 对比段取上月同日期段（10-01..10-26 → 09-01..09-26）', async () => {
    vi.setSystemTime(new Date('2026-10-26T12:00:00+08:00'))
    m.mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      if (/\/reports\/[^/]+\/spec$/.test(url)) {
        return json({
          spec: {
            period: { mode: 'month', month: '2026-10' },
            panels: [{ chart: 'kpi', title: '本月销售额', metricId: 'sales', format: 'number', span: 12 }],
          },
          version: 7,
        })
      }
      const body = JSON.parse(String(init?.body)) as QueryBody
      // 覆盖探测：数据从 2000 年起、水位 2099 年 ⇒ 对比段可用。
      if (body.orderBy !== undefined) {
        return json({
          status: 'ok', columns: ['value', 'bizday'],
          rows: [[1, '2000-01-01T00:00:00.000Z']], watermark: '2099-12-31',
        })
      }
      return json({ status: 'ok', truncated: false, columns: ['total'], rows: [[111]], total: 111 })
    })
    renderView()
    await waitFor(() => expect(queryBodies().filter((b) => b.args.total === true).length).toBe(2))

    const byRange = new Map(
      queryBodies().filter((b) => b.args.total === true)
        .map((b) => [(b.args.bizday as { from: string }).from, b]),
    )
    expect(byRange.has('2026-10-01')).toBe(true)
    expect(byRange.get('2026-10-01')!.args.bizday).toEqual({ from: '2026-10-01', to: '2026-10-26' })
    // auto + month ⇒ prev_month（不是等长前移的 09-06..09-30）
    expect(byRange.get('2026-09-01')!.args.bizday).toEqual({ from: '2026-09-01', to: '2026-09-26' })
  })

  it('★ 动态副标题：登记标题不跟随期间/门店时，当前视图由副标题说清', async () => {
    stub({
      period: { mode: 'custom', from: '2026-10-01', to: '2026-10-19' },
      panels: [{ chart: 'text', title: '说明', content: 'x', span: 24 }],
    }, {}, new Set())
    renderView()
    const scope = await screen.findByTestId('view-scope')
    expect(scope).toHaveTextContent('统计期间 2026-10-01 ~ 2026-10-19')
  })

  it('★ 动态副标题：门店名取自 /branches（不是登记标题）', async () => {
    stub({
      panels: [{
        chart: 'line', title: '趋势', metricId: 'm', dims: ['bizday'],
        args: { system_book: '3120', branch_num: '92' }, span: 24,
      }],
    }, {}, new Set(), {
      '/branches?system_book=3120': { branches: [{ branchNum: '92', name: '熊喵曲靖沾益2店' }] },
    })
    renderView()
    await waitFor(() =>
      expect(screen.getByTestId('view-scope')).toHaveTextContent('门店 熊喵曲靖沾益2店（92）'))
  })

  it('★ text 面板：保留换行、按纯文本渲染（不解析 HTML）', async () => {
    stub({
      panels: [{ chart: 'text', title: '本月结论', content: '第一行\n<b>不是标签</b>', span: 24 }],
    }, {}, new Set())
    renderView()

    const para = await screen.findByText(/第一行/)
    expect(para.textContent).toBe('第一行\n<b>不是标签</b>')
    // whiteSpace:pre-wrap ⇒ 换行真的折行（不是被压成一行）
    expect(para).toHaveStyle({ whiteSpace: 'pre-wrap' })
    // 纯文本：内容里的尖括号**没有**被当成标签渲染
    expect(document.querySelector('b')).toBeNull()
  })

  it('★ ai_text 面板：不进 /query，按 reportId/panelIndex/期间/门店 拉 SSE 并流式上屏（Task 9）', async () => {
    const enc = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of [
          'data: {"type":"phase","phase":"thinking","label":"正在分析…"}\n\n',
          'data: {"type":"delta","text":"本月"}\n\n',
          'data: {"type":"done","text":"本月销售额稳","fallback":false,"dataAsOf":"2026-10-25","generatedAt":"x","cached":false}\n\n',
        ]) c.enqueue(enc.encode(chunk))
        c.close()
      },
    })
    m.mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      if (/\/reports\/[^/]+\/spec$/.test(url)) {
        return json({
          spec: {
            period: { mode: 'custom', from: '2026-10-01', to: '2026-10-19' },
            panels: [
              // 数据面板声明 branch_num（筛选栏默认值从它来 ⇒ ai_text 的切片门店与之一致）
              { chart: 'table', title: '会员销售', metricId: 'm1', dims: [], args: { system_book: '3120', branch_num: '92' }, span: 12 },
              { chart: 'ai_text', title: '本月结论', focus: 'overview', span: 24 },
            ],
          },
          version: 7,
        })
      }
      if (url.endsWith('/narrative/stream')) return { ok: true, body: stream } as unknown as Response
      if (url.endsWith('/branches?system_book=3120')) {
        return json({ branches: [{ branchNum: '92', name: '熊喵曲靖沾益2店' }] })
      }
      if (url.endsWith('/query')) {
        return json({ status: 'ok', truncated: false, columns: ['value'], rows: [[1]] })
      }
      return json({})
    })
    renderView()

    expect(await screen.findByText('本月销售额稳', undefined, { timeout: 3000 })).toBeInTheDocument()
    // ① ai_text 不走 /query：查询循环只发了那一个 table 面板
    expect(queryBodies().map((b) => b.metricId)).toEqual(['m1'])
    // ② 流请求体：面板下标（1）+ 当前期间 + 门店；未钉版本 ⇒ 不带 version 键（`.strict()` 端点）
    const call = calls.find((c) => c.url.endsWith('/narrative/stream'))!
    expect(call.init?.method).toBe('POST')
    expect(JSON.parse(String(call.init?.body))).toEqual({
      panelIndex: 1,
      period: { mode: 'custom', from: '2026-10-01', to: '2026-10-19' },
      branchNum: '92',
    })
    // ③ 卡片标题 + AI 标签（与静态 text 面板可区分）
    expect(screen.getByText('本月结论')).toBeInTheDocument()
    expect(screen.getByText('AI')).toBeInTheDocument()
  })

  it('★ 信任信号页脚：masking / freshness_line / data_as_of / truncated 如实展示', async () => {
    stub({
      panels: [
        { chart: 'table', title: '会员销售', metricId: 'm1', dims: [], args: {}, span: 24 },
        { chart: 'table', title: '库存', metricId: 'm2', dims: [], args: {}, span: 24 },
      ],
    }, {
      // 面板 1：脱敏 + 新鲜度行 + 截断（freshness_line 在场时以它为准）
      m1: {
        columns: ['value'], rows: [['1']],
        truncated: true,
        masking: { shop_name: 'partial' },
        freshness_line: '数据截止 2026-10-25（T+1）',
        data_as_of: '2026-10-25 03:00:00 +08:00',
      },
      // 面板 2：只有 data_as_of（没有 freshness_line）⇒ 回落到「数据截止 <ts>」
      m2: { columns: ['value'], rows: [['2']], data_as_of: '2026-10-24 03:00:00 +08:00' },
    }, new Set())
    renderView()

    await waitFor(() => expect(screen.getAllByTestId('trust-line')).toHaveLength(2))
    const all = screen.getAllByTestId('trust-line').map((el) => el.textContent ?? '').join(' | ')
    expect(all).toContain('结果超过单次查询上限，已截断')
    expect(all).toContain('含脱敏列：shop_name')
    expect(all).toContain('数据截止 2026-10-25（T+1）')
    expect(all).toContain('数据截止 2026-10-24 03:00:00 +08:00')
  })
})

describe('R3 ⑤ 可折叠明细', () => {
  const expandablePanel = {
    chart: 'table' as const, title: '门店日销', metricId: 'm-detail',
    dims: ['bizday'], slice: { dimensions: ['bizday'] },
    args: { system_book: '3120' }, expandable: { limit: 20 }, span: 24,
  }

  it('★ 展开行 ⇒ 用**原始行值**（不是展示格式化值）POST detail-rows 并渲染明细', async () => {
    stub({
      panels: [expandablePanel],
    }, {
      // 表里显示的是上海业务日 2026-10-01；原始值是 UTC 时间戳——过滤必须拿后者。
      'm-detail': { columns: ['bizday', 'value'], rows: [['2026-09-30T16:00:00.000Z', 1000]] },
    }, new Set(), {}, {
      columns: ['bizday', 'order_no', 'value'],
      rows: [['2026-09-30T16:00:00.000Z', 'SO001', 123]],
      rowCountTotal: 1, truncated: false,
    })
    renderView()

    // 展示层：业务日（证明 raw ≠ display，用例才有区分力）
    expect(await screen.findByText('2026-10-01')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '展开明细' }))

    expect(await screen.findByTestId('detail-rows')).toBeInTheDocument()
    // 请求体：原始值 + 与页面同源的 args + 面板声明的 limit
    const call = calls.find((c) => c.url.endsWith('/detail-rows'))!
    expect(call.init?.method).toBe('POST')
    expect(JSON.parse(String(call.init?.body))).toMatchObject({
      panelIndex: 0,
      row: { bizday: '2026-09-30T16:00:00.000Z' },
      args: { system_book: '3120' },
      limit: 20,
    })
    expect(await screen.findByText('SO001')).toBeInTheDocument()
    expect(screen.getByText(/共 1 行/)).toBeInTheDocument()
  })

  it('能力边界：409 DETAIL_NOT_AVAILABLE ⇒ 人话提示（不是英文裸码）', async () => {
    stub({ panels: [expandablePanel] }, {
      'm-detail': { columns: ['bizday', 'value'], rows: [['2026-10-01', 1000]] },
    }, new Set(), {}, { status: 409, error: 'DETAIL_NOT_AVAILABLE' })
    renderView()

    await screen.findByText('2026-10-01')
    fireEvent.click(screen.getByRole('button', { name: '展开明细' }))
    expect(await screen.findByText(/该指标未声明下钻明细/)).toBeInTheDocument()
    expect(screen.queryByText('DETAIL_NOT_AVAILABLE')).not.toBeInTheDocument()
  })
})

describe('R3 多页 / 打印', () => {
  it('★ 多页导航：只显示当前页；切页显示另一页（面板按 page 归属）', async () => {
    stub({
      pages: [{ title: '概览' }, { title: '趋势' }],
      panels: [
        { chart: 'table', title: '概览表', metricId: 'm1', dims: [], args: {}, span: 24, page: 1 },
        { chart: 'table', title: '趋势表', metricId: 'm2', dims: [], args: {}, span: 24, page: 2 },
      ],
    }, {
      m1: { columns: ['value'], rows: [['1']] },
      m2: { columns: ['value'], rows: [['2']] },
    }, new Set())
    renderView()

    expect(await screen.findByText('概览表')).toBeInTheDocument()
    expect(screen.queryByText('趋势表')).not.toBeInTheDocument()
    expect(screen.getByTestId('page-nav')).toBeInTheDocument()
    // 打印按钮在多页里明说「本页」
    expect(screen.getByRole('button', { name: /打\s*印\s*本\s*页/ })).toBeInTheDocument()

    fireEvent.click(within(screen.getByTestId('page-nav')).getByText(/第 2 页/))
    expect(await screen.findByText('趋势表')).toBeInTheDocument()
    expect(screen.getByText('概览表')).not.toBeVisible()
  })

  it('★ 未访问的页不挂载内容：第 2 页的 ai_text 在切过去之前不发起生成', async () => {
    stub({
      period: { mode: 'day', day: '2026-10-10' },
      pages: [{ title: '概览' }, { title: '分析' }],
      panels: [
        { chart: 'text', content: '第一页说明', span: 24, page: 1 },
        { chart: 'ai_text', title: 'AI 分析', focus: 'overview', span: 24, page: 2 },
      ],
    }, {}, new Set())
    renderView()

    expect(await screen.findByText('第一页说明')).toBeInTheDocument()
    // 挂载即生成：第 2 页未访问 ⇒ 一条 narrative/stream 都不该发
    expect(calls.some((c) => c.url.endsWith('/narrative/stream'))).toBe(false)

    fireEvent.click(within(screen.getByTestId('page-nav')).getByText(/第 2 页/))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/narrative/stream'))).toBe(true))
  })

  it('★ 打印全部：挂载未访问页，数据就绪后一次调用 window.print()', async () => {
    const print = vi.fn()
    const original = window.print
    window.print = print
    try {
      stub({
        pages: [{ title: '概览' }, { title: '趋势' }],
        panels: [
          { chart: 'table', title: '概览表', metricId: 'm1', dims: [], args: {}, span: 24, page: 1 },
          { chart: 'table', title: '趋势表', metricId: 'm2', dims: [], args: {}, span: 24, page: 2 },
        ],
      }, {
        m1: { columns: ['value'], rows: [['1']] },
        m2: { columns: ['value'], rows: [['2']] },
      }, new Set())
      renderView()

      expect(await screen.findByText('概览表')).toBeInTheDocument()
      expect(screen.queryByText('趋势表')).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: /打\s*印\s*全\s*部/ }))
      // 未访问的第 2 页在打印准备阶段被挂载
      expect(await screen.findByText('趋势表')).toBeInTheDocument()
      await waitFor(() => expect(print).toHaveBeenCalledTimes(1))
    } finally {
      window.print = original
    }
  })

  it('★ 打印全部要等 AI 落定：narrative 流收敛后才开印', async () => {
    const print = vi.fn()
    const original = window.print
    window.print = print
    try {
      stub({
        period: { mode: 'day', day: '2026-10-10' },
        pages: [{ title: '概览' }, { title: '分析' }],
        panels: [
          { chart: 'text', content: '第一页', span: 24, page: 1 },
          { chart: 'ai_text', title: 'AI 分析', focus: 'overview', span: 24, page: 2 },
        ],
      }, {}, new Set())
      renderView()

      expect(await screen.findByText('第一页')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /打\s*印\s*全\s*部/ }))
      // AI 面板在打印准备时挂载 → 发起生成；流自然结束（无事件）即算落定
      await waitFor(() => expect(calls.some((c) => c.url.endsWith('/narrative/stream'))).toBe(true))
      await waitFor(() => expect(print).toHaveBeenCalledTimes(1), { timeout: 4000 })
    } finally {
      window.print = original
    }
  })
})

describe('R4 跨面板查询合并', () => {
  it('★ 请求体逐字相同的两格只发一次 /query，回包扇出到两格', async () => {
    stub({
      panels: [
        { chart: 'table', title: 'A', metricId: 'm1', dims: ['bizday'], args: { system_book: '3120' }, span: 12 },
        { chart: 'table', title: 'B', metricId: 'm1', dims: ['bizday'], args: { system_book: '3120' }, span: 12 },
      ],
    }, { m1: { columns: ['value'], rows: [['7']] } }, new Set())
    renderView()

    await waitFor(() => expect(screen.getAllByText('7').length).toBe(2))
    expect(queryBodies()).toHaveLength(1)
  })

  it('请求体不同（args 不同）⇒ 不合并，批量里两条各自保留', async () => {
    stub({
      panels: [
        { chart: 'table', title: 'A', metricId: 'm1', dims: [], args: { branch_num: '92' }, span: 12 },
        { chart: 'table', title: 'B', metricId: 'm1', dims: [], args: { branch_num: '91' }, span: 12 },
      ],
    }, { m1: { columns: ['value'], rows: [['1']] } }, new Set())
    renderView()

    await waitFor(() => expect(queryBodies()).toHaveLength(2))
    // 一页报表 = 1 个请求（R4 批量），两条 body 各自保留
    expect(queryRequestCount()).toBe(1)
    const batch = calls.find((c) => c.url.endsWith('/query/batch'))!
    const queries = (JSON.parse(String(batch.init?.body)) as { queries: Array<{ args: { branch_num: string } }> }).queries
    expect(queries.map((q) => q.args.branch_num).sort()).toEqual(['91', '92'])
  })
})

describe('R3 文本语义内嵌（L2）', () => {
  const period = { mode: 'custom' as const, from: '2026-10-01', to: '2026-10-02' }

  it('★ 含 {{…}} 的文本 ⇒ 服务端解析后渲染（原文不出现、前端不拼数）', async () => {
    stub({
      period,
      panels: [
        { chart: 'table', title: '销售', metricId: 'm1', dims: [], args: {}, span: 12 },
        { chart: 'text', content: '本期 {{metric:m1|fmt:number}}', span: 12 },
      ],
    }, { m1: { columns: ['value'], rows: [['1']] } }, new Set(), {}, undefined, {
      body: { text: '本期 1,234' },
    })
    renderView()

    expect(await screen.findByText('本期 1,234')).toBeInTheDocument()
    expect(screen.queryByText(/{{metric/)).not.toBeInTheDocument()
    const call = calls.find((c) => c.url.endsWith('/token-text'))!
    expect(call.init?.method).toBe('POST')
    expect(JSON.parse(String(call.init?.body))).toMatchObject({ panelIndex: 1, period })
  })

  it('★ 引用解析失败 ⇒ 整块给可读原因（fail-closed，不回原文、不留空）', async () => {
    stub({
      period,
      panels: [
        { chart: 'table', title: '销售', metricId: 'm1', dims: [], args: {}, span: 12 },
        { chart: 'text', content: '本期 {{metric:m1}}', span: 12 },
      ],
    }, { m1: { columns: ['value'], rows: [['1']] } }, new Set(), {}, undefined, {
      status: 409,
      body: { error: 'TOKEN_UNRESOLVED', detail: '文本引用的指标不在本报表里：m1' },
    })
    renderView()

    expect(await screen.findByText(/这段文本引用的指标暂不可用/)).toBeInTheDocument()
    expect(screen.queryByText(/{{metric/)).not.toBeInTheDocument()
  })
})

describe('版式：个人版式（issue #2295）', () => {
  const panels = [
    { chart: 'table' as const, title: '甲', metricId: 'm1', dims: [], args: {}, span: 12 },
    { chart: 'table' as const, title: '乙', metricId: 'm1', dims: [], args: {}, span: 12 },
  ]
  /** 渲染顺序（值 = 规格下标）——版式只改次序，服务端下标不变。 */
  const renderOrder = (): number[] =>
    Array.from(document.querySelectorAll('[data-panel-index]'))
      .map((el) => Number(el.getAttribute('data-panel-index')))

  it('★ 个人版式 ⇒ 换序 + 改宽；面板下标仍是规格下标', async () => {
    stub({ panels }, {}, new Set(), {
      '/my-layout': { items: [{ key: '1|table|乙', span: 24 }, { key: '1|table|甲', span: 8 }] },
    })
    renderView()
    await screen.findByText('乙')

    // 个人版式是 useEffect 异步取的：findByText('乙') 命中的可能是默认次序的 DOM
    // （乙在默认序也在场）⇒ 必须等 layout 状态落地后再断言次序与列宽，否则竞态假红。
    await waitFor(() => expect(renderOrder()).toEqual([1, 0]))
    const cols = document.querySelectorAll('[data-panel-index]')
    expect(cols[0].className).toContain('ant-col-24')
    expect(cols[1].className).toContain('ant-col-8')
  })

  it('★ 键集合对不上（所有者改过面板）⇒ 默认次序 + 失效提示', async () => {
    stub({ panels }, {}, new Set(), {
      '/my-layout': { items: [{ key: '1|table|旧甲', span: 12 }, { key: '1|table|旧乙', span: 12 }] },
    })
    renderView()
    await screen.findByText(/个人版式已失效/)

    expect(renderOrder()).toEqual([0, 1])
  })

  it('个人版式读取失败 ⇒ 静默回默认（增补面不拖垮观看）', async () => {
    m.mockImplementation(async (url: string) => {
      calls.push({ url })
      if (/\/reports\/[^/]+\/spec$/.test(url)) return json({ spec: { panels }, version: 7 })
      if (url.endsWith('/my-layout')) return json({ error: 'FORBIDDEN' }, 403)
      if (url.endsWith('/query/batch')) {
        return json({ results: [{ id: 'q0', status: 'ok', truncated: false, columns: ['value'], rows: [['1']] }, { id: 'q1', status: 'ok', truncated: false, columns: ['value'], rows: [['2']] }] })
      }
      return json({})
    })
    renderView()
    await screen.findByText('甲')

    expect(renderOrder()).toEqual([0, 1])
    expect(screen.queryByText(/个人版式已失效/)).not.toBeInTheDocument()
  })
})

describe('多度量宽表（W1）', () => {
  const wide = {
    chart: 'table' as const, title: '门店分析', dims: ['branch_num'], span: 24,
    measures: [
      { metricId: 'm1', label: '销售额', format: 'currency' as const },
      { metricId: 'm2', label: '订单数' },
    ],
  }
  const okM1 = { columns: ['branch_num', 'value'], rows: [['87', 10], ['116', 20]] }
  const okM2 = { columns: ['branch_num', 'value'], rows: [['116', 5]] }

  it('★ 两度量外连接成一张表；缺度量显示 -；列头用声明 label', async () => {
    stub({ panels: [wide] }, { m1: okM1, m2: okM2 }, new Set())
    renderView()
    // antd 表头 + 隐藏测量行会重复文本 ⇒ 用复数断言
    expect((await screen.findAllByText('销售额')).length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('订单数').length).toBeGreaterThanOrEqual(1)
    // 87 行：销售额 ¥10.00（format=currency）、订单数缺 ⇒ 空单元格（与既有表格 null 形态一致）
    expect(screen.getByText('¥10.00')).toBeInTheDocument()
    const row87 = [...document.querySelectorAll('tbody tr')]
      .find((tr) => tr.textContent?.includes('87') && tr.className.includes('ant-table-row'))
    const cells87 = row87?.querySelectorAll('td') ?? []
    expect(cells87).toHaveLength(3)
    expect(cells87[2]?.textContent).toBe('-')
    // 116 行两侧都有
    expect(screen.getByText('¥20.00')).toBeInTheDocument()
    expect(screen.getByText('5')).toBeInTheDocument()
  })

  it('★ 任一度量 denied ⇒ 整面板降级（不泄露其余列）', async () => {
    stub({ panels: [wide] }, { m1: okM1 }, new Set(['m2']))
    renderView()
    expect(await screen.findByText('这条口径当前不可用')).toBeInTheDocument()
    expect(screen.queryAllByText('销售额')).toHaveLength(0)
  })

  it('★ 待查体超过服务端单次上限 ⇒ 按上限分片并行（7+8=15 ⇒ 12+3 两个 batch），15 列照常合并', async () => {
    // 线上真实形状（2026-12-04 目标看板缺陷 #3124）：两张多度量表合计 15 条查询，
    // 服务端 /query/batch 单次上限 12 条 ⇒ 整批发出去会被参数面 400 顶回、两表全红。
    const brand = {
      chart: 'table' as const, title: '品牌×指标', dims: ['system_book'], span: 24,
      measures: Array.from({ length: 7 }, (_, i) => ({ metricId: `b${i + 1}`, label: `品${i + 1}` })),
    }
    const zone = {
      chart: 'table' as const, title: '战区门店', dims: ['branch_num'], span: 24,
      measures: Array.from({ length: 8 }, (_, i) => ({ metricId: `z${i + 1}`, label: `区${i + 1}` })),
    }
    const ok = Object.fromEntries([
      ...Array.from({ length: 7 }, (_, i) => [`b${i + 1}`, { columns: ['system_book', 'value'], rows: [['3120', 100 + i]] }]),
      ...Array.from({ length: 8 }, (_, i) => [`z${i + 1}`, { columns: ['branch_num', 'value'], rows: [['87', 200 + i]] }]),
    ])
    stub({ panels: [brand, zone] }, ok, new Set())
    renderView()
    // 末片（第 13–15 条）喂的列也渲染出来 ⇒ 没有被「只认第一片」丢掉
    expect((await screen.findAllByText('区8')).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('207')).toBeInTheDocument()

    const batches = calls.filter((c) => c.url.endsWith('/query/batch'))
    expect(batches).toHaveLength(2)
    const bodies = batches.map((c) => JSON.parse(String(c.init?.body)) as { queries: Array<{ id: string; metricId: string }> })
    expect(bodies.map((b) => b.queries.length)).toEqual([12, 3])
    // id 是对位键：片内唯一、跨片不撞（15 条各不相同）
    const ids = bodies.flatMap((b) => b.queries.map((q) => q.id))
    expect(new Set(ids).size).toBe(15)
    // 两张表的 15 个指标都发出了查询
    expect(new Set(bodies.flatMap((b) => b.queries.map((q) => q.metricId))).size).toBe(15)
  })

  it('★ 声明了 dims ⇒ 每条度量查询都带 dimensions（服务端分组；#3127 真机缺陷）', async () => {
    // 此前 dims 单独出现（无 slice）时不下推 ⇒ 查询按原始粒度返回，表里全是粒度键列、
    // 行数 = 明细行数（目标看板「品牌×指标」出了 239 行门店）。
    stub({ panels: [wide] }, { m1: okM1, m2: okM2 }, new Set())
    renderView()
    expect(await screen.findByText('¥10.00')).toBeInTheDocument()
    const bodies = queryBodies()
    expect(bodies).toHaveLength(2)
    for (const b of bodies) expect(b.dimensions).toEqual(['branch_num'])
  })
})

describe('表格条件格式（W2）', () => {
  const wideColored = {
    chart: 'table' as const, title: '门店达标', dims: ['branch_num'], span: 24,
    measures: [
      { metricId: 'm1', label: '销售额', format: 'currency' as const, target: 15, colorSemantics: 'target' as const },
      { metricId: 'm2', label: '订单数' },
    ],
  }

  it('★ 达标绿 / 未达标红 / 缺值不染（按原始值判定，显示值格式化）', async () => {
    stub({ panels: [wideColored] }, {
      m1: { columns: ['branch_num', 'value'], rows: [['87', 20], ['116', 10]] },
      m2: { columns: ['branch_num', 'value'], rows: [['87', null]] },
    }, new Set())
    renderView()
    expect(await screen.findByText('¥20.00')).toBeInTheDocument()
    const green = screen.getByText('¥20.00').closest('span')
    expect(['#0FA958', 'rgb(15, 169, 88)']).toContain((green as HTMLElement | null)?.style.color)
    const red = screen.getByText('¥10.00').closest('span')
    expect(['#E5484D', 'rgb(229, 72, 77)']).toContain((red as HTMLElement | null)?.style.color)
    // 缺值（null）不染色：无 style span
    const row87 = [...document.querySelectorAll('tbody tr')]
      .find((tr) => tr.textContent?.includes('87') && tr.className.includes('ant-table-row'))
    const lastCell = row87?.querySelectorAll('td')[2]
    expect(lastCell?.textContent).toBe('-')
    expect(lastCell?.querySelector('span[style]')).toBeNull()
  })

  it('无 colorSemantics 的列不着色（即使数值低于任何目标）', async () => {
    stub({ panels: [{ ...wideColored, measures: [{ metricId: 'm2', label: '订单数' }] }] }, {
      m2: { columns: ['branch_num', 'value'], rows: [['87', 3]] },
    }, new Set())
    renderView()
    expect(await screen.findByText('3')).toBeInTheDocument()
    expect(screen.getByText('3').closest('span')).toBeNull()
  })
})

describe('交叉表多指标（W3）', () => {
  const cross = {
    chart: 'cross_table' as const, title: '门店×品类', rows: ['branch_num'], columns: 'category_name', span: 24,
    measures: [{ metricId: 'm1', label: '销售额', format: 'currency' as const }, { metricId: 'm2', label: '订单数' }],
  }

  it('★ 嵌套表头：每个度量一组列；缺组合显示 -', async () => {
    stub({ panels: [cross] }, {
      m1: { columns: ['branch_num', 'category_name', 'value'], rows: [['87', '水果', 100], ['87', '肉品', 50]] },
      m2: { columns: ['branch_num', 'category_name', 'value'], rows: [['87', '水果', 7]] },
    }, new Set())
    renderView()
    expect((await screen.findAllByText('销售额')).length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('订单数').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('水果').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('肉品').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('¥100.00')).toBeInTheDocument()
    expect(screen.getByText('¥50.00')).toBeInTheDocument()
    expect(screen.getAllByText('-').length).toBeGreaterThanOrEqual(1)
  })

  it('缺维度列 ⇒ 人话错误，不崩', async () => {
    stub({ panels: [cross] }, {
      m1: { columns: ['branch_num', 'value'], rows: [['87', 1]] },
      m2: { columns: ['branch_num', 'value'], rows: [['87', 2]] },
    }, new Set())
    renderView()
    expect(await screen.findByText('返回结果缺少维度或度量列')).toBeInTheDocument()
  })
})

describe('层级表接入报表页（P2）', () => {
  it('★ 层级表面板不进统一 jobs 循环：页面发出的查询体只有首层的度量', async () => {
    stub({ panels: [{
      chart: 'hierarchy_table', title: '门店战区', args: {}, span: 24,
      levels: [
        { level: 'war_zone', dims: ['region_l1'], measures: [{ metricId: 'wz:sale', label: '销售金额', format: 'currency' }] },
        { level: 'store', dims: ['region_l1', 'branch_num'], measures: [{ metricId: 'st:sale', label: '销售金额', format: 'currency' }] },
      ],
    }] }, {
      'wz:sale': { columns: ['region_l1', 'value'], rows: [['东部战区', 100]] },
    }, new Set())
    renderView()
    expect(await screen.findByText('东部战区')).toBeInTheDocument()
    expect(queryBodies().map((b) => b.metricId)).toEqual(['wz:sale'])
  })
})

describe('表格呈现（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.4）', () => {
  const brand = (over: Record<string, unknown> = {}) => ({
    chart: 'table' as const, title: '品牌×指标', dims: ['brand_name'], span: 24,
    slice: { dimensions: ['brand_name'] },
    columnLabels: { brand_name: '品牌' }, hide: ['system_book'], summary: 'total' as const,
    measures: [
      { metricId: 'm:rate', label: '销售完成率', format: 'percent' as const, decimals: 1, tone: { kind: 'pace' as const, paceMetricId: 'm:pace' } },
      { metricId: 'm:amt', label: '销售金额', format: 'currency_wan' as const },
    ],
    ...over,
  })
  const q = {
    'm:rate': { columns: ['system_book', 'brand_name', 'value'], rows: [['3120', '熊喵鲜生', 0.274], ['64188', '品品甜', null]], total: 0.26 },
    'm:amt': { columns: ['system_book', 'brand_name', 'value'], rows: [['3120', '熊喵鲜生', 2_184_000], ['64188', '品品甜', 199_000]], total: 2_382_000 },
    'm:pace': { columns: ['value'], rows: [[0.516]], total: 0.516 },
  }
  const heads = () => [...document.querySelectorAll('.ant-table-thead th')].map((th) => th.textContent)
  const bodyTexts = () => [...document.querySelectorAll('.ant-table-tbody tr.ant-table-row')]
    .map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent).join(' | '))
  const summaryTexts = () => [...document.querySelectorAll('.ant-table-summary tr')]
    .map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent).join(' | '))

  it('★ 隐藏列不渲染；列显示名生效；缺值用报表声明的文案；数字右对齐', async () => {
    stub({ presentation: { emptyText: '—', density: 'compact' }, panels: [brand()] }, q, new Set())
    renderView()
    expect(await screen.findByText('熊喵鲜生')).toBeInTheDocument()
    expect(heads()).toEqual(['品牌', '销售完成率', '销售金额'])
    expect(screen.queryByText('system_book')).toBeNull()
    expect(bodyTexts()).toEqual(['熊喵鲜生 | 27.4% | ¥218.4万', '品品甜 | — | ¥19.9万'])
    // 度量列右对齐（antd 6 用内联 text-align），维度列不动
    expect([...document.querySelectorAll<HTMLElement>('.ant-table-thead th')].map((th) => th.style.textAlign)).toEqual(['', 'right', 'right'])
    expect(document.querySelector('.data-report')).toHaveClass('data-report-compact')
  })

  it('★ 合计行：末行「合计」，各度量列显示回包的 total；信任行不再重复合计', async () => {
    stub({ presentation: { emptyText: '—' }, panels: [brand()] }, q, new Set())
    renderView()
    await screen.findByText('熊喵鲜生')
    await screen.findByText('合计')
    expect(summaryTexts()).toEqual(['合计 | 26.0% | ¥238.2万'])
    // 信任行只剩它该说的（新鲜度等）；没有别的内容时整行不渲染
    expect(screen.queryByTestId('trust-line')?.textContent ?? '').not.toContain('合计')
  })

  it('★ 按时间进度着色：0.27 ÷ 0.516 ⇒ 红；时间进度全页只查一次；合计随同一条查询带回', async () => {
    stub({ panels: [brand()] }, q, new Set())
    renderView()
    const cell = await screen.findByText('27.4%')
    await waitFor(() => expect(['#E5484D', 'rgb(229, 72, 77)']).toContain(cell.style.color))
    expect(queryBodies().filter((b) => b.metricId === 'm:pace')).toHaveLength(1)
    expect(queryBodies().filter((b) => b.metricId === 'm:rate')[0]).toMatchObject({ total: true })
  })

  it('★ footerRow：把「合计」数据行挪到表尾，正文不再出现它', async () => {
    const cat = {
      chart: 'table' as const, title: '类别', dims: ['category'], span: 24, slice: { dimensions: ['category'] },
      footerRow: { column: 'category', equals: '合计' },
      measures: [{ metricId: 'm:cat', label: '出库金额', format: 'currency_wan' as const }],
    }
    stub({ presentation: { density: 'compact' }, panels: [cat] },
      { 'm:cat': { columns: ['category', 'value'], rows: [['水果', 1_000_000], ['合计', 1_800_000], ['标品', 800_000]] } }, new Set())
    renderView()
    await screen.findByText('水果')
    expect(bodyTexts()).toEqual(['水果 | ¥100.0万', '标品 | ¥80.0万'])
    expect(summaryTexts()).toEqual(['合计 | ¥180.0万'])
  })

  it('★ rowOrder：正文按声明的先后排，没列到的排其后；只影响展示、不进请求体', async () => {
    const cat = {
      chart: 'table' as const, title: '类别', dims: ['category'], span: 24,
      rowOrder: ['水果', '耗材'],
      measures: [{ metricId: 'm:cat', label: '出库金额', format: 'currency_wan' as const }],
    }
    stub({ panels: [cat] },
      { 'm:cat': { columns: ['category', 'value'], rows: [['标品', 3], ['其他', 9], ['耗材', 2], ['水果', 1]] } }, new Set())
    renderView()
    await screen.findByText('水果')
    expect(bodyTexts()).toEqual(['水果 | ¥1', '耗材 | ¥2', '标品 | ¥3', '其他 | ¥9'])
    expect(queryBodies()[0]).toEqual({ metricId: 'm:cat', args: {}, dimensions: ['category'] })
  })

  it('★ 期已结束（period 全在过去的月份）：声明了 hideAfterPeriodEnd 的列显示空值文案', async () => {
    const closed = {
      chart: 'table' as const, title: '门店', dims: ['branch_num'], span: 24,
      measures: [
        { metricId: 'm:amt', label: '销售金额', format: 'currency_wan' as const },
        { metricId: 'm:day', label: '当天销售金额', format: 'currency_wan' as const, hideAfterPeriodEnd: true },
      ],
    }
    stub({ period: { mode: 'month', month: '2020-01' }, presentation: { emptyText: '—' }, panels: [closed] },
      { 'm:amt': { columns: ['branch_num', 'value'], rows: [['1', 1_500_000]] }, 'm:day': { columns: ['branch_num', 'value'], rows: [['1', 17_900]] } }, new Set())
    renderView()
    await screen.findByText('¥150.0万')
    const cells = [...document.querySelectorAll('.ant-table-tbody tr.ant-table-row td')].map((td) => td.textContent)
    expect(cells).toEqual(['1', '¥150.0万', '—'])
  })

  it('不带新字段的宽表：表头原样、请求体不带 total、不查时间进度、没有表尾（旧报表逐字不变）', async () => {
    const { columnLabels: _cl, hide: _h, summary: _s, ...plain } = brand()
    const { tone: _t, decimals: _d, ...rate } = plain.measures[0]
    stub({ panels: [{ ...plain, measures: [rate, { ...plain.measures[1], format: 'currency' as const }] }] }, q, new Set())
    renderView()
    await screen.findByText('熊喵鲜生')
    expect(heads()).toEqual(['system_book', 'brand_name', '销售完成率', '销售金额'])
    expect(queryBodies().every((b) => !('total' in b))).toBe(true)
    expect(queryBodies().some((b) => b.metricId === 'm:pace')).toBe(false)
    expect(document.querySelector('.ant-table-summary')).toBeNull()
    expect(screen.getByText('¥2,184,000.00')).toBeInTheDocument()
  })
})
