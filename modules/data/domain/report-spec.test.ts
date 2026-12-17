import { describe, expect, it } from 'vitest'
import { parseReportInput, parseReportSpec, CHART_TYPES, ReportSpecSchema, MAX_PANELS, MAX_TEXT } from './report-spec'

const ok = {
  panels: [{
    chart: 'line', title: '净销售额趋势', metricId: 'lemeng:retail:net_sales',
    dims: ['bizday'], args: { system_book: '3120' }, span: 12, timeScoped: true,
  }],
}

describe('报表规格（严格白名单）', () => {
  it('合法规格通过', () => {
    // ⚠️ 夹具必须**把 zod 默认值写全**（dims/args/span）：schema 里它们有 `.default()`，
    //    解析结果会补齐 ⇒ 拿一个缺省的夹具去做 `toEqual` 必红（这是实施时最容易踩的一步）。
    expect(parseReportSpec(ok)).toEqual({ ok: true, spec: ok })
  })

  it('★ 白名单外的键一律拒（含可执行字段）——spec §3⑥ 的实测回归', () => {
    for (const extra of [
      { selectSql: 'select 1' },                    // 可执行内容
      { panels: [{ ...ok.panels[0], script: 'alert(1)' }] },
      { panels: [{ ...ok.panels[0], args: { x: 1 } }], extra: true },
    ]) {
      const out = parseReportSpec({ ...ok, ...extra })
      expect(out.ok).toBe(false)
      expect(out.ok === false && out.code).toBe('INVALID_SPEC')
    }
  })

  it('★ 图型必须在白名单里（未知图型给专门码，便于前端出人话）', () => {
    const out = parseReportSpec({ panels: [{ ...ok.panels[0], chart: 'sankey3d' }] })
    expect(out).toEqual({ ok: false, code: 'UNKNOWN_CHART_TYPE' })
  })

  it('args 放行 date_range 窗口对象（{from,to}），坏对象拒（#1047 报表页日期窗）', () => {
    // 合法档：bizday 窗口与 /query 参数面同形（rangeLiteral 在查询侧校验形状/顺序）
    const windowed = {
      panels: [{
        ...ok.panels[0],
        args: { system_book: '3120', bizday: { from: '2026-10-01', to: '2026-10-19' } },
      }],
    }
    expect(parseReportSpec(windowed).ok).toBe(true)
    // 坏档：外壳不符（缺 to / 多余键）一律 INVALID_SPEC——值合法性的单一事实源在 /query
    for (const bad of [{ from: '2026-10-01' }, { from: '2026-10-01', to: '2026-10-19', till: 'x' }]) {
      const out = parseReportSpec({ panels: [{ ...ok.panels[0], args: { bizday: bad } }] })
      expect(out.ok).toBe(false)
    }
  })

  it('面板数与字段长度有上限（体量闸）', () => {
    const many = { panels: Array.from({ length: MAX_PANELS + 1 }, () => ok.panels[0]) }
    expect(parseReportSpec(many)).toEqual({ ok: false, code: 'SPEC_TOO_LARGE' })
  })
})

const base = { system_book: '3120', branch_num: '92', bizday: { from: '2026-10-01', to: '2026-10-19' } }

describe('B+C schema', () => {
  it('period 四种模式通过；month/day/custom 缺参拒', () => {
    const ok = { period: { mode: 'month', month: '2026-10' }, panels: [{ chart: 'line', title: 't', metricId: 'm', dims: ['bizday'], args: base, span: 24 }] }
    expect(parseReportSpec(ok).ok).toBe(true)
    expect(parseReportSpec({ ...ok, period: { mode: 'month' } }).ok).toBe(false)
    expect(parseReportSpec({ ...ok, period: { mode: 'day', day: '2026-10-13' } }).ok).toBe(true)
    expect(parseReportSpec({ ...ok, period: { mode: 'day' } }).ok).toBe(false)
    expect(parseReportSpec({ ...ok, period: { mode: 'custom', from: '2026-10-19', to: '2026-10-01' } }).ok).toBe(false)
  })

  it('kpi / line / bar 都可带 compare；非法枚举拒', () => {
    const kpi = { chart: 'kpi', title: '客单价', metricId: 'm1', denominatorMetricId: 'm2', format: 'currency', compare: 'prev_month', span: 12 }
    expect(parseReportSpec({ panels: [kpi] }).ok).toBe(true)
    const line = { chart: 'line', title: 't', metricId: 'm', dims: [], args: {}, span: 24, compare: 'prev_month', compareYoY: true }
    expect(parseReportSpec({ panels: [line] }).ok).toBe(true)
    const bad = { panels: [{ ...line, compare: 'last_year' }] }
    expect(parseReportSpec(bad).ok).toBe(false)
  })

  it('text 通过；超长/带 metricId 拒', () => {
    expect(parseReportSpec({ panels: [{ chart: 'text', content: '本月结论', span: 24 }] }).ok).toBe(true)
    expect(parseReportSpec({ panels: [{ chart: 'text', content: 'x'.repeat(MAX_TEXT + 1), span: 24 }] }).ok).toBe(false)
    expect(parseReportSpec({ panels: [{ chart: 'text', content: 'x', metricId: 'm', span: 24 }] }).ok).toBe(false)
  })

  it('slice 只在 line/bar/table；kpi 带 slice 拒', () => {
    const table = { chart: 'table', title: 't', metricId: 'm', dims: ['bizday'], args: {}, span: 24, slice: { dimensions: ['bizday'], orderBy: [{ column: 'bizday', dir: 'asc' }], limit: 100 } }
    expect(parseReportSpec({ panels: [table] }).ok).toBe(true)
    const kpi = { chart: 'kpi', title: 't', metricId: 'm', format: 'number', slice: {}, span: 12 }
    expect(parseReportSpec({ panels: [kpi] }).ok).toBe(false)
  })

  it('columns 只在 table：非空、唯一；其它图型带 columns 拒', () => {
    const table = {
      chart: 'table', title: 't', metricId: 'm', dims: ['bizday'], args: {}, span: 24,
      columns: ['bizday', 'value'],
    }
    expect(parseReportSpec({ panels: [table] }).ok).toBe(true)
    expect(parseReportSpec({ panels: [{ ...table, columns: [] }] }).ok).toBe(false)
    expect(parseReportSpec({ panels: [{ ...table, columns: ['value', 'value'] }] }).ok).toBe(false)
    expect(parseReportSpec({
      panels: [{ chart: 'line', title: 't', metricId: 'm', dims: ['bizday'], args: {}, span: 24, columns: ['value'] }],
    }).ok).toBe(false)
  })

  it('expandable（R3 ⑤）：table + 分组通过；无分组/非 table/越界 limit 拒', () => {
    const grouped = {
      chart: 'table', title: '门店销售', metricId: 'm', dims: ['branch_num'], args: {}, span: 24,
      slice: { dimensions: ['branch_num'] }, expandable: { limit: 20 },
    }
    expect(parseReportSpec({ panels: [grouped] }).ok).toBe(true)
    // 只有 dims（slice 没有 dimensions）也算分组——与 panelQueryBodyOf 同一回退顺序
    expect(parseReportSpec({ panels: [{ ...grouped, slice: {} }] }).ok).toBe(true)
    expect(parseReportSpec({ panels: [{ ...grouped, dims: [], slice: {} }] }).ok).toBe(false)
    expect(parseReportSpec({
      panels: [{ chart: 'line', title: 't', metricId: 'm', dims: ['bizday'], args: {}, span: 24, expandable: {} }],
    }).ok).toBe(false)
    expect(parseReportSpec({ panels: [{ ...grouped, expandable: { limit: 501 } }] }).ok).toBe(false)
    expect(parseReportSpec({ panels: [{ ...grouped, expandable: { dimensions: ['order_no'] } }] }).ok).toBe(true)
  })

  it('多页（R3）：pages + 面板 page 通过；page 无 pages / 越界拒', () => {
    const p2 = { ...ok.panels[0], page: 2 }
    expect(parseReportSpec({
      pages: [{ title: '概览' }, { title: '明细' }], panels: [{ ...ok.panels[0], page: 1 }, p2],
    }).ok).toBe(true)
    // 只有 1 页也合法（= 单页报表，渲染不出现导航）
    expect(parseReportSpec({ pages: [{ title: '概览' }], panels: [ok.panels[0]] }).ok).toBe(true)
    // page 声明但没有 pages ⇒ 无处安放（写侧拒绝，不留到观看时静默丢失）
    expect(parseReportSpec({ panels: [{ ...ok.panels[0], page: 2 }] }).ok).toBe(false)
    // 越界页码 ⇒ 该面板永远不会显示
    expect(parseReportSpec({ pages: [{ title: 'a' }], panels: [{ ...ok.panels[0], page: 2 }] }).ok).toBe(false)
    // 页数上限
    expect(parseReportSpec({
      pages: Array.from({ length: 13 }, () => ({})), panels: [ok.panels[0]],
    }).ok).toBe(false)
  })

  it('文本 L2 引用（R3）：只能引用本报表已有的指标；语法必须合法', () => {
    const line = { chart: 'line', title: 't', metricId: 'm:sales', dims: ['bizday'], args: {}, span: 12 }
    const text = (content: string) => ({ chart: 'text', content, span: 24 })
    expect(parseReportSpec({ panels: [line, text('本期 {{metric:m:sales|fmt:currency}}')] }).ok).toBe(true)
    expect(parseReportSpec({ panels: [line, text('{{delta:m:sales|vs:prev_month}}')] }).ok).toBe(true)
    // 报表外的指标 ⇒ 拒（引用即授权面）
    expect(parseReportSpec({ panels: [line, text('{{metric:m:secret}}')] }).ok).toBe(false)
    // 语法/参数不合法 ⇒ 拒，不静默当文本
    expect(parseReportSpec({ panels: [line, text('{{metric:m:sales')] }).ok).toBe(false)
    expect(parseReportSpec({ panels: [line, text('{{metric:m:sales|nope:1}}')] }).ok).toBe(false)
  })

  it('旧规格仍通过（默认值补齐）', () => {
    const old = { panels: [{ chart: 'line', title: 't', metricId: 'm', dims: ['bizday'], args: {}, span: 12 }] }
    expect(parseReportSpec(old).ok).toBe(true)
  })
})

describe('ai_text（AI 生成文本组件，focus=overview/root_cause/daily_review）', () => {
  const period = { mode: 'custom' as const, from: '2026-10-01', to: '2026-10-19' }
  const ai = { chart: 'ai_text' as const, title: '本月结论', focus: 'overview' as const, span: 24 }
  const line = {
    chart: 'line' as const, title: '趋势', metricId: 'lemeng:retail:net_sales',
    dims: ['bizday'], args: { branch_num: '92' }, span: 24, timeScoped: true,
  }

  it('ai_text 通过；focus 越界给 UNKNOWN_AI_FOCUS（与未知图型区分开）', () => {
    expect(parseReportSpec({ period, panels: [ai, line] }).ok).toBe(true)
    expect(parseReportSpec({ period, panels: [{ ...ai, focus: 'root_cause' }, line] }).ok).toBe(true)
    expect(parseReportSpec({ period, panels: [{ ...ai, focus: 'daily_review' }, line] }).ok).toBe(true)
    expect(parseReportSpec({ period, panels: [{ ...ai, focus: 'cost' }, line] }))
      .toEqual({ ok: false, code: 'UNKNOWN_AI_FOCUS' })
  })

  it('ai_text 带未知键 ⇒ INVALID_SPEC（白名单不放宽）', () => {
    expect(parseReportSpec({ period, panels: [{ ...ai, content: 'x' }, line] }))
      .toEqual({ ok: false, code: 'INVALID_SPEC' })
  })
})

describe('text 面板 format（R3）', () => {
  const parse = (panel: unknown) => parseReportSpec({ panels: [panel] })

  it('缺省 plain；显式 markdown 合法；未知格式拒', () => {
    const plain = parse({ chart: 'text', content: '说明' })
    expect(plain.ok).toBe(true)
    if (plain.ok) expect(plain.spec.panels[0]).toMatchObject({ chart: 'text', format: 'plain' })

    expect(parse({ chart: 'text', content: '**说明**', format: 'markdown' }).ok).toBe(true)
    expect(parse({ chart: 'text', content: '说明', format: 'html' }).ok).toBe(false)
  })
})

describe('cross_table（R3 组件①）', () => {
  const parse = (panel: unknown) => parseReportSpec({ panels: [panel] })
  const base = { chart: 'cross_table', title: '门店×品类', metricId: 'm:sales', rows: ['branch_name'], columns: 'category_name' }

  it('最少字段可解析；format 缺省 number、span 缺省 24', () => {
    const out = parse(base)
    expect(out.ok).toBe(true)
    if (out.ok) expect(out.spec.panels[0]).toMatchObject({ chart: 'cross_table', format: 'number', span: 24 })
  })

  it('行维度 1–2 个；0 或 3 个都拒', () => {
    expect(parse({ ...base, rows: [] }).ok).toBe(false)
    expect(parse({ ...base, rows: ['a', 'b', 'c'] }).ok).toBe(false)
    expect(parse({ ...base, rows: ['a', 'b'] }).ok).toBe(true)
  })

  it('未知键拒（白名单不放宽）', () => {
    expect(parse({ ...base, slice: { dimensions: ['x'] } }).ok).toBe(false)
  })
})

describe('waterfall（R3 组件②）', () => {
  const parse = (panel: unknown) => parseReportSpec({ panels: [panel] })
  const base = { chart: 'waterfall', title: '门店贡献', metricId: 'm:sales', dims: ['branch_name'] }

  it('缺省 compare=prev_period、format=number、span=24', () => {
    const out = parse(base)
    expect(out.ok).toBe(true)
    if (out.ok) expect(out.spec.panels[0]).toMatchObject({ chart: 'waterfall', compare: 'prev_period', format: 'number', span: 24 })
  })

  it('维度必须恰好 1 个', () => {
    expect(parse({ ...base, dims: [] }).ok).toBe(false)
    expect(parse({ ...base, dims: ['a', 'b'] }).ok).toBe(false)
  })
})

describe('bullet（R3 组件③）', () => {
  const parse = (panel: unknown) => parseReportSpec({ panels: [panel] })
  const base = { chart: 'bullet', title: '净毛利目标', metricId: 'm:net', target: 100000 }

  it('缺省 format=number、span=12', () => {
    const out = parse(base)
    expect(out.ok).toBe(true)
    if (out.ok) expect(out.spec.panels[0]).toMatchObject({ chart: 'bullet', format: 'number', span: 12 })
  })

  it('target 必填且有限', () => {
    expect(parse({ ...base, target: undefined }).ok).toBe(false)
    expect(parse({ ...base, target: Infinity }).ok).toBe(false)
  })
})

describe('sparkline（R3 组件④）', () => {
  const parse = (panel: unknown) => parseReportSpec({ panels: [panel] })
  const base = { chart: 'sparkline', title: '营业额趋势', metricId: 'm:sales' }

  it('缺省 compare=auto、format=number、span=6', () => {
    const out = parse(base)
    expect(out.ok).toBe(true)
    if (out.ok) expect(out.spec.panels[0]).toMatchObject({ chart: 'sparkline', compare: 'auto', format: 'number', span: 6 })
  })

  it('timeScoped=false 可关期间注入（字典/排行快照场景）', () => {
    expect(parse({ ...base, timeScoped: false }).ok).toBe(true)
  })
})

describe('堆叠（L4，R3 收尾）', () => {
  const parse = (panel: unknown) => parseReportSpec({ panels: [panel] })
  const bar = { chart: 'bar', title: '门店销售', metricId: 'm:sales', dims: ['bizday', 'branch_num'] }

  it('bar 接受 stack=true / false', () => {
    expect(parse({ ...bar, stack: true }).ok).toBe(true)
    expect(parse({ ...bar, stack: false }).ok).toBe(true)
  })

  it('★ 堆叠与对比基线互斥（本期+上期叠同一根会误读成合计）', () => {
    for (const extra of [{ compare: 'prev_period' }, { compare: 'prev_year' }, { compareYoY: true }]) {
      expect(parse({ ...bar, stack: true, ...extra })).toEqual({ ok: false, code: 'INVALID_SPEC' })
    }
    // 不堆叠时对比照常可用
    expect(parse({ ...bar, compare: 'prev_period' }).ok).toBe(true)
  })

  it('stack 只属柱状：折线写 stack 是白名单外键（拒）', () => {
    expect(parse({ ...bar, chart: 'line', stack: true })).toEqual({ ok: false, code: 'INVALID_SPEC' })
  })

  it('v2 chart 块：bar 可带 stack；line 带 stack ⇒ INVALID_SPEC', () => {
    const v2 = (stack: boolean, chart: 'bar' | 'line') => parseReportInput({
      ir: 2,
      datasets: [{ key: 'd', metricId: 'm:sales', dims: ['bizday', 'branch_num'] }],
      blocks: [{ type: 'chart', chart, dataset: 'd', title: 't', ...(stack ? { stack: true } : {}) }],
    })
    const okBar = v2(true, 'bar')
    expect(okBar.ok).toBe(true)
    if (okBar.ok) expect(okBar.spec.panels[0]).toMatchObject({ chart: 'bar', stack: true })
    expect(v2(true, 'line')).toEqual({ ok: false, code: 'INVALID_SPEC' })
  })
})

describe('目标线（L4）', () => {
  const parse = (panel: unknown) => parseReportSpec({ panels: [panel] })
  const line = { chart: 'line', title: '日销售', metricId: 'm:sales', dims: ['bizday'] }
  const bar = { chart: 'bar', title: '门店', metricId: 'm:sales', dims: ['branch_num'] }

  it('line / bar 接受有限目标值（与指标同量纲）', () => {
    for (const base of [line, bar]) {
      const out = parse({ ...base, target: 12000 })
      expect(out.ok).toBe(true)
      if (out.ok) expect(out.spec.panels[0]).toMatchObject({ target: 12000 })
    }
  })

  it('NaN / Infinity / 字符串 ⇒ 非法规格', () => {
    for (const bad of [Number.NaN, Infinity, -Infinity, '12000']) {
      expect(parse({ ...line, target: bad })).toEqual({ ok: false, code: 'INVALID_SPEC' })
    }
  })

  it('★ 堆叠 + 目标线互斥（y 轴是各系列之和，目标答非所问）', () => {
    expect(parse({ ...bar, stack: true, target: 100 })).toEqual({ ok: false, code: 'INVALID_SPEC' })
    // 不堆叠时目标线照常
    expect(parse({ ...bar, target: 100 }).ok).toBe(true)
  })

  it('v2 chart 块：target 归一进面板', () => {
    const out = parseReportInput({
      ir: 2,
      datasets: [{ key: 'd', metricId: 'm:sales', dims: ['bizday'] }],
      blocks: [{ type: 'chart', chart: 'line', dataset: 'd', title: 't', target: 500 }],
    })
    expect(out.ok).toBe(true)
    if (out.ok) expect(out.spec.panels[0]).toMatchObject({ chart: 'line', target: 500 })
  })
})

describe('颜色语义（L4，数据驱动）', () => {
  const parse = (panel: unknown) => parseReportSpec({ panels: [panel] })
  const bar = {
    chart: 'bar', title: '门店达标', metricId: 'm:sales',
    dims: ['branch_num'], target: 1000, colorSemantics: 'target',
  }

  it('柱状 + 目标 + 单系列 ⇒ 合法', () => {
    const out = parse(bar)
    expect(out.ok).toBe(true)
    if (out.ok) expect(out.spec.panels[0]).toMatchObject({ colorSemantics: 'target', target: 1000 })
  })

  it('缺 target ⇒ 拒（没有着色依据）', () => {
    const { target: _t, ...noTarget } = bar
    expect(parse(noTarget)).toEqual({ ok: false, code: 'INVALID_SPEC' })
  })

  it('★ 对比基线 ⇒ 拒（上期也会被染红，读者会误以为本期）', () => {
    expect(parse({ ...bar, compare: 'prev_period' })).toEqual({ ok: false, code: 'INVALID_SPEC' })
    expect(parse({ ...bar, compareYoY: true })).toEqual({ ok: false, code: 'INVALID_SPEC' })
  })

  it('★ 多系列 ⇒ 拒（颜色被达标/未达标占用，系列辨识丢失）', () => {
    expect(parse({ ...bar, dims: ['bizday', 'branch_num'] })).toEqual({ ok: false, code: 'INVALID_SPEC' })
    expect(parse({ ...bar, slice: { dimensions: ['bizday', 'branch_num'] } })).toEqual({ ok: false, code: 'INVALID_SPEC' })
  })

  it('折线不支持颜色语义（未知键拒；v2 line 也拒）', () => {
    expect(parse({ ...bar, chart: 'line' })).toEqual({ ok: false, code: 'INVALID_SPEC' })
    const out = parseReportInput({
      ir: 2,
      datasets: [{ key: 'd', metricId: 'm:sales', dims: ['branch_num'] }],
      blocks: [{ type: 'chart', chart: 'line', dataset: 'd', title: 't', target: 1, colorSemantics: 'target' }],
    })
    expect(out).toEqual({ ok: false, code: 'INVALID_SPEC' })
  })

  it('v2 柱状块归一', () => {
    const out = parseReportInput({
      ir: 2,
      datasets: [{ key: 'd', metricId: 'm:sales', dims: ['branch_num'] }],
      blocks: [{ type: 'chart', chart: 'bar', dataset: 'd', title: 't', target: 1000, colorSemantics: 'target' }],
    })
    expect(out.ok).toBe(true)
    if (out.ok) expect(out.spec.panels[0]).toMatchObject({ chart: 'bar', target: 1000, colorSemantics: 'target' })
  })
})

describe('AI 叙事通用小节（general）', () => {
  const parse = (panel: unknown) => parseReportSpec({ panels: [panel] })
  const base = {
    chart: 'ai_text', title: '分析', focus: 'general',
    sections: ['summary', 'actions'],
  }

  it('general + 白名单小节 ⇒ 合法并原样保留', () => {
    const out = parse(base)
    expect(out.ok).toBe(true)
    if (out.ok) expect(out.spec.panels[0]).toMatchObject({ focus: 'general', sections: ['summary', 'actions'] })
  })

  it('小节只属于 general：其它 focus 带 sections ⇒ 拒', () => {
    expect(parse({ ...base, focus: 'overview' })).toEqual({ ok: false, code: 'INVALID_SPEC' })
  })

  it('未知小节 / 重复小节 ⇒ 拒', () => {
    expect(parse({ ...base, sections: ['summary', 'nope'] })).toEqual({ ok: false, code: 'INVALID_SPEC' })
    expect(parse({ ...base, sections: ['summary', 'summary'] })).toEqual({ ok: false, code: 'INVALID_SPEC' })
  })

  it('general 可以不带 sections（服务端补默认三节）', () => {
    expect(parse({ chart: 'ai_text', focus: 'general', title: '分析' }).ok).toBe(true)
  })

  it('v2 ai_text 块：sections 归一', () => {
    const out = parseReportInput({
      ir: 2,
      datasets: [{ key: 'd', metricId: 'm:sales', dims: ['bizday'] }],
      blocks: [{ type: 'ai_text', focus: 'general', sections: ['summary', 'drivers'], title: '分析' }],
    })
    expect(out.ok).toBe(true)
    if (out.ok) expect(out.spec.panels[0]).toMatchObject({ focus: 'general', sections: ['summary', 'drivers'] })
  })
})

describe('多度量宽表（W1）', () => {
  const parse = (panel: unknown) => parseReportSpec({ panels: [panel] })
  const wide = {
    chart: 'table', title: '宽表', dims: ['branch_num'],
    measures: [{ metricId: 'm1', label: '销售额', format: 'currency' }, { metricId: 'm2' }],
  }

  it('measures 合法，逐列保留 label/format', () => {
    const out = parse(wide)
    expect(out.ok).toBe(true)
    if (out.ok) expect(out.spec.panels[0]).toMatchObject({
      chart: 'table', measures: [
        { metricId: 'm1', label: '销售额', format: 'currency' },
        { metricId: 'm2' },
      ],
    })
  })

  it('★ 互斥：measures 与 metricId/columns/expandable 同块 ⇒ 拒', () => {
    expect(parse({ ...wide, metricId: 'm0' })).toEqual({ ok: false, code: 'INVALID_SPEC' })
    expect(parse({ ...wide, columns: ['销售额'] })).toEqual({ ok: false, code: 'INVALID_SPEC' })
    expect(parse({ ...wide, expandable: { dimensions: ['branch_num'] } })).toEqual({ ok: false, code: 'INVALID_SPEC' })
  })

  it('既无 metricId 也无 measures ⇒ 拒（不给残缺面板）', () => {
    expect(parse({ chart: 'table', title: '空表' })).toEqual({ ok: false, code: 'INVALID_SPEC' })
  })

  it('重复度量列 ⇒ 拒', () => {
    expect(parse({ ...wide, measures: [{ metricId: 'm1' }, { metricId: 'm1' }] }))
      .toEqual({ ok: false, code: 'INVALID_SPEC' })
  })

  it('v2 measures 块：逐列解析 dataset → metricId；dataset 与 measures 同块 ⇒ 拒', () => {
    const v2 = (extra: Record<string, unknown>) => parseReportInput({
      ir: 2,
      datasets: [
        { key: 'd1', metricId: 'm1', dims: ['branch_num'] },
        { key: 'd2', metricId: 'm2', dims: ['branch_num'] },
      ],
      blocks: [{
        type: 'table', title: '宽表', dims: ['branch_num'],
        measures: [{ dataset: 'd1', label: '销售额', format: 'currency' }, { dataset: 'd2' }],
        ...extra,
      }],
    })
    const out = v2({})
    expect(out.ok).toBe(true)
    if (out.ok) {
      const p = out.spec.panels[0] as { measures?: Array<{ metricId: string }> }
      expect(p.measures?.map((m) => m.metricId)).toEqual(['m1', 'm2'])
    }
    expect(v2({ dataset: 'd1' })).toEqual({ ok: false, code: 'INVALID_SPEC' })
    expect(v2({ columns: ['销售额'] })).toEqual({ ok: false, code: 'INVALID_SPEC' })
  })
})

describe('表格条件格式（W2）', () => {
  const parse = (panel: unknown) => parseReportSpec({ panels: [panel] })
  const wide = {
    chart: 'table', title: '宽表', dims: ['branch_num'],
    measures: [{ metricId: 'm1', label: '销售额', target: 1000, colorSemantics: 'target' }, { metricId: 'm2' }],
  }

  it('度量列带 target + colorSemantics ⇒ 合法', () => {
    const out = parse(wide)
    expect(out.ok).toBe(true)
    if (out.ok) {
      const p = out.spec.panels[0] as { measures?: Array<{ target?: number; colorSemantics?: string }> }
      expect(p.measures?.[0]).toMatchObject({ target: 1000, colorSemantics: 'target' })
    }
  })

  it('★ colorSemantics 缺 target ⇒ 拒', () => {
    expect(parse({ ...wide, measures: [{ metricId: 'm1', colorSemantics: 'target' }, { metricId: 'm2' }] }))
      .toEqual({ ok: false, code: 'INVALID_SPEC' })
  })

  it('v2 度量列 target/colorSemantics 归一', () => {
    const out = parseReportInput({
      ir: 2,
      datasets: [
        { key: 'd1', metricId: 'm1', dims: ['branch_num'] },
        { key: 'd2', metricId: 'm2', dims: ['branch_num'] },
      ],
      blocks: [{
        type: 'table', title: '宽表', dims: ['branch_num'],
        measures: [{ dataset: 'd1', label: '销售额', target: 1000, colorSemantics: 'target' }, { dataset: 'd2' }],
      }],
    })
    expect(out.ok).toBe(true)
    if (out.ok) {
      const p = out.spec.panels[0] as { measures?: Array<{ metricId?: string; target?: number; colorSemantics?: string }> }
      expect(p.measures?.[0]).toMatchObject({ metricId: 'm1', target: 1000, colorSemantics: 'target' })
    }
  })
})

describe('交叉表多指标（W3）', () => {
  const parse = (panel: unknown) => parseReportSpec({ panels: [panel] })
  const base = {
    chart: 'cross_table', title: '门店×品类', rows: ['branch_num'], columns: 'category_name',
    measures: [{ metricId: 'm1', label: '销售额' }, { metricId: 'm2', label: '订单数' }],
  }

  it('measures 合法（1–8 列）', () => {
    expect(parse(base).ok).toBe(true)
  })

  it('与 metricId 互斥；两者皆无 ⇒ 拒', () => {
    expect(parse({ ...base, metricId: 'm0' })).toEqual({ ok: false, code: 'INVALID_SPEC' })
    expect(parse({ chart: 'cross_table', title: 't', rows: ['branch_num'], columns: 'category_name' }))
      .toEqual({ ok: false, code: 'INVALID_SPEC' })
  })

  it('重复度量列 ⇒ 拒', () => {
    expect(parse({ ...base, measures: [{ metricId: 'm1' }, { metricId: 'm1' }] }))
      .toEqual({ ok: false, code: 'INVALID_SPEC' })
  })
})

describe('层级表 hierarchy_table（P2，#3123）', () => {
  const lv = (level: string, dims: string[], m: (s: string) => string) => ({
    level, dims,
    measures: [
      { metricId: m('sale_actual'), label: '销售金额', format: 'currency' as const },
      { metricId: m('sale_rate'), label: '销售完成率', format: 'percent' as const, target: 1, colorSemantics: 'target' as const },
    ],
  })
  const tree = (levels: unknown[]) => ({
    panels: [{ chart: 'hierarchy_table', title: '门店战区', args: {}, levels }],
  })
  const issueCodes = (input: unknown): string[] => {
    const parsed = ReportSpecSchema.safeParse(input)
    return parsed.success ? [] : [...new Set(parsed.error.issues.map((i) => i.message))]
  }

  it('★ 合法三层树通过；层维度逐层变细、列形状逐层一致', () => {
    const spec = tree([
      lv('war_zone', ['region_l1'], (s) => `wz:${s}`),
      lv('region_l2', ['region_l1', 'region_name'], (s) => `rl:${s}`),
      lv('store', ['region_l1', 'region_name', 'system_book', 'branch_num'], (s) => `st:${s}`),
    ])
    expect(parseReportSpec(spec).ok).toBe(true)
    expect(CHART_TYPES).toContain('hierarchy_table')
  })

  it('★ 写侧 fail-closed：层重复 / 层序倒置 / 子层缺父层维度 / 列形状不一致 / 缺 label / 排序列越界', () => {
    expect(issueCodes(tree([lv('war_zone', ['region_l1'], (s) => s), lv('war_zone', ['region_l1'], (s) => s)]))).toContain('HIERARCHY_LEVEL_UNIQUE')
    expect(issueCodes(tree([lv('store', ['branch_num'], (s) => s), lv('war_zone', ['branch_num'], (s) => s)]))).toContain('HIERARCHY_LEVEL_ORDER')
    expect(issueCodes(tree([
      lv('war_zone', ['region_l1', 'system_book'], (s) => s),
      lv('region_l2', ['region_l1', 'region_name'], (s) => s),
    ]))).toContain('HIERARCHY_DIMS_PREFIX')
    expect(issueCodes(tree([
      lv('war_zone', ['region_l1'], (s) => s),
      { ...lv('region_l2', ['region_l1', 'region_name'], (s) => s), measures: [lv('x', ['x'], (s) => s).measures[0]!] },
    ]))).toContain('HIERARCHY_MEASURE_SHAPE')
    expect(issueCodes(tree([
      lv('war_zone', ['region_l1'], (s) => s),
      { ...lv('region_l2', ['region_l1', 'region_name'], (s) => s), measures: [{ metricId: 'a' }, { metricId: 'b', label: '完成率', format: 'percent' as const }] },
    ]))).toContain('HIERARCHY_MEASURE_LABEL_REQUIRED')
    expect(issueCodes(tree([
      { ...lv('war_zone', ['region_l1'], (s) => s), sortBy: 5 },
      lv('region_l2', ['region_l1', 'region_name'], (s) => s),
    ]))).toContain('HIERARCHY_SORT_MEASURE_RANGE')
    expect(issueCodes(tree([
      { ...lv('war_zone', ['region_l1'], (s) => s), mobileMeasures: [0, 9] },
      lv('region_l2', ['region_l1', 'region_name'], (s) => s),
    ]))).toContain('HIERARCHY_MOBILE_MEASURE_RANGE')
  })

  it('层内指标重复 ⇒ HIERARCHY_MEASURE_UNIQUE；层数 1 或 5、白名单外的键 ⇒ 不通过', () => {
    expect(issueCodes(tree([
      { ...lv('war_zone', ['region_l1'], () => 'same'), measures: [
        { metricId: 'same', label: 'A' }, { metricId: 'same', label: 'B' },
      ] },
      lv('region_l2', ['region_l1', 'region_name'], (s) => s),
    ]))).toContain('HIERARCHY_MEASURE_UNIQUE')
    expect(parseReportSpec(tree([lv('war_zone', ['region_l1'], (s) => s)])).ok).toBe(false)
    const five = Array.from({ length: 5 }, (_, i) => lv('total', [`d${i}`], (s) => s))
    expect(parseReportSpec(tree(five)).ok).toBe(false)
    expect(parseReportSpec({ panels: [{ ...tree([lv('war_zone', ['region_l1'], (s) => s), lv('store', ['region_l1', 'branch_num'], (s) => s)]).panels[0], selectSql: 'select 1' }] }).ok).toBe(false)
  })
})

describe('排行榜 topN（P3 S2）', () => {
  const base = {
    chart: 'table', title: '商品 TOP', dims: ['item_num'], args: {}, span: 24,
    measures: [{ metricId: 'm1', label: '销售额' }, { metricId: 'm2', label: '毛利' }],
  }
  it('多度量表 + topN 合法；无 measures / 与 expandable 同用 ⇒ 拒', () => {
    expect(parseReportSpec({ panels: [{ ...base, topN: 20 }] }).ok).toBe(true)
    const codesOf = (input: unknown) => {
      const r = ReportSpecSchema.safeParse(input)
      return r.success ? [] : r.error.issues.map((i) => i.message)
    }
    expect(codesOf({ panels: [{ chart: 'table', title: 't', dims: ['item_num'], topN: 5 }] })).toContain('TOPN_REQUIRES_MEASURES')
    expect(codesOf({ panels: [{ ...base, topN: 5, expandable: {} }] })).toContain('TOPN_CONFLICTS_WITH_EXPANDABLE')
  })
})

describe('呈现字段（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.1）', () => {
  const codesOf = (input: unknown): string[] => {
    const parsed = ReportSpecSchema.safeParse(input)
    return parsed.success ? [] : parsed.error.issues.map((i) => i.message)
  }
  const kpi = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    chart: 'kpi', title: '门店零售金额完成率', metricId: 'm:actual', denominatorMetricId: 'm:target', args: {},
    format: 'percent', decimals: 1, compare: 'none', goodDirection: 'none', span: 4, timeScoped: true,
    badge: true, hover: true, receipt: 'hover',
    subLine: '{{metric:m:actual|fmt:wan}} / {{metric:m:target|fmt:wan}} · 进度 {{metric:m:pace|fmt:percent|decimals:0}}',
    tone: { kind: 'pace', paceMetricId: 'm:pace' },
    ...extra,
  })

  it('KPI 的徽标 / 副行 / 着色 / 悬停通过，解析后原样保留', () => {
    const out = parseReportSpec({ panels: [kpi()] })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.spec.panels[0]).toMatchObject({
      badge: true, hover: true, receipt: 'hover', decimals: 1, tone: { kind: 'pace', paceMetricId: 'm:pace' },
    })
  })

  it('★ 副行 token 语法不合法 ⇒ KPI_SUBLINE_TOKEN_INVALID', () => {
    expect(codesOf({ panels: [kpi({ subLine: '{{metric:m:actual|fmt:money}}' })] }).some((c) => c.startsWith('KPI_SUBLINE_TOKEN_INVALID'))).toBe(true)
    expect(codesOf({ panels: [kpi({ subLine: '进度 {{pace}}' })] }).some((c) => c.startsWith('KPI_SUBLINE_TOKEN_INVALID'))).toBe(true)
  })

  it('★ 副行只能引用报表内的指标；时间进度经 tone 声明后才算在报表里', () => {
    expect(codesOf({ panels: [kpi({ tone: undefined })] })).toContain('KPI_SUBLINE_METRIC_NOT_IN_REPORT: m:pace')
    expect(parseReportSpec({ panels: [kpi()] }).ok).toBe(true)
  })

  const table = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    chart: 'table', title: '品牌×指标', dims: ['brand_name'], args: {}, span: 24, timeScoped: true,
    slice: { dimensions: ['brand_name'], total: true },
    columnLabels: { brand_name: '品牌' }, hide: ['system_book'], summary: 'total',
    measures: [
      { metricId: 'm:amt', label: '销售金额', format: 'currency_wan', decimals: 0, tone: { kind: 'pace', paceMetricId: 'm:pace' } },
      { metricId: 'm:ratio', label: '配销比', format: 'percent', decimals: 0, tone: { kind: 'vs_target', targetLabel: '配销比目标' } },
      { metricId: 'm:ratio_t', label: '配销比目标', format: 'percent', muted: true },
      { metricId: 'm:margin', label: '毛利率', format: 'percent', tone: { kind: 'below_floor', floor: 0.12 } },
      { metricId: 'm:margin2', label: '毛利率2', format: 'percent', tone: { kind: 'vs_floor', floor: 0.12 } },
      { metricId: 'm:rem', label: '剩余日均', format: 'currency_wan', tone: { kind: 'negative' }, hideAfterPeriodEnd: true },
    ],
    ...extra,
  })

  it('表格的列显示名 / 隐藏列 / 合计行 / 五种着色通过并保留', () => {
    const out = parseReportSpec({ panels: [table()] })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    const p = out.spec.panels[0]
    expect(p).toMatchObject({ columnLabels: { brand_name: '品牌' }, hide: ['system_book'], summary: 'total' })
    expect(parseReportSpec({ panels: [table({ rowOrder: ['甲', '乙'] })] }).ok).toBe(true)
    expect(codesOf({ panels: [table({ rowOrder: [] })] })).not.toEqual([])
  })

  it('★ vs_target 的目标列头必须是同表的另一列 ⇒ TONE_TARGET_LABEL_NOT_FOUND', () => {
    const t = table() as { measures: Array<Record<string, unknown>> }
    const measures = t.measures.map((m, i) => (i === 1 ? { ...m, tone: { kind: 'vs_target', targetLabel: '不存在的列' } } : m))
    expect(codesOf({ panels: [table({ measures })] })).toContain('TONE_TARGET_LABEL_NOT_FOUND')
  })

  it('★ footerRow 的列必须是分组维 ⇒ FOOTER_ROW_COLUMN_NOT_DIM；是分组维则通过', () => {
    expect(codesOf({ panels: [table({ footerRow: { column: '不是分组维', equals: '合计' } })] })).toContain('FOOTER_ROW_COLUMN_NOT_DIM')
    // 分组维上的表尾行合法
    expect(parseReportSpec({ panels: [table({ footerRow: { column: 'brand_name', equals: '合计' } })] }).ok).toBe(true)
    const cat = { chart: 'table', title: '类别', dims: ['category'], args: {}, footerRow: { column: 'category', equals: '合计' },
      measures: [{ metricId: 'm:amt', label: '出库金额', format: 'currency_wan' }] }
    expect(parseReportSpec({ panels: [cat] }).ok).toBe(true)
  })

  it('层级表的首列标题可改（labelColumn）', () => {
    const tree = {
      chart: 'hierarchy_table', title: '门店', args: {}, labelColumn: '大区名称',
      levels: [
        { level: 'war_zone', dims: ['region_l1'], measures: [{ metricId: 'm:amt', label: '销售金额', format: 'currency_wan' as const, tone: { kind: 'pace' as const, paceMetricId: 'm:pace' } }] },
        { level: 'store', dims: ['region_l1', 'branch_num'], measures: [{ metricId: 'm:amt', label: '销售金额', format: 'currency_wan' as const, tone: { kind: 'pace' as const, paceMetricId: 'm:pace' } }] },
      ],
    }
    const out = parseReportSpec({ panels: [tree] })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.spec.panels[0]).toMatchObject({ labelColumn: '大区名称' })
  })

  it('presentation：页头 / 关切换条 / 关打印 / 紧凑密度 / 空值文案', () => {
    const spec = {
      period: { mode: 'month', month: '2026-12' },
      presentation: {
        header: { badge: 'period', subtitle: ['range', 'data_updated', 'last_collected'], back: { label: '目标', href: '/console/goals' } },
        periodBar: false, print: false, monitor: 'header', density: 'compact', emptyText: '—',
      },
      panels: [kpi()],
    }
    expect(parseReportSpec(spec).ok).toBe(true)
    // 模板编译时还没有 period（期由生成器后挂）⇒ schema 不拦「副标题含 range 但暂无 period」；
    // 由语义 lint 在发布前给 warn（HEADER_RANGE_WITHOUT_PERIOD），见 report-lint.test.ts。
    expect(parseReportSpec({ ...spec, period: undefined }).ok).toBe(true)
  })

  it('★ presentation 的白名单：未知键、站外返回链接、未知徽标一律拒', () => {
    const base = { period: { mode: 'month', month: '2026-12' }, panels: [kpi()] }
    for (const bad of [
      { periodBar: false, css: 'body{}' },
      { density: 'ultra' },
      { monitor: 'sidebar' },
      { header: { badge: 'goal_state' } },
      { header: { back: { label: 'x', href: 'https://evil.example' } } },
      { header: { back: { label: 'x', href: '//evil.example' } } },
    ]) {
      expect(parseReportSpec({ ...base, presentation: bad }).ok, JSON.stringify(bad)).toBe(false)
    }
  })

  it('不带任何呈现字段的旧规格照常通过（新能力默认关闭）', () => {
    expect(parseReportSpec(ok).ok).toBe(true)
  })
})
