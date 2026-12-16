// report-query.ts — 报表面板 → /query 的 args / body 装配纯函数（计划 2026-10-26 Task 2）。
//
// 抽出来的原因：渲染器（console/reports/ReportView.tsx）与事实包构建（AI 文本的 narrative
// 事实面）必须**用同一套装配规则**——两处各写一份，args 的形状迟早漂移，且漂移是静默的
// （服务端 authorize 只会拒绝未知参数，配错值的查询照样回数）。
//
// 语义（逐条对应 ReportView 的既有行为，抽函数不改行为）：
//  · args 只有两个源头：规格 `panel.args` + 调用方覆盖；**期间窗口最后写入**——它是规格级
//    当前期间，优先于面板自带的 bizday 默认值。
//  · `branchNum` 只覆盖**声明过** `branch_num` 的面板：筛选栏的控件只因某个面板声明了这个键
//    才出现，没有声明的面板不该被静默加上一个它从未要过的过滤参数。
//  · 无 slice ⇒ body **只有** `{metricId, args}`：90% 的存量报表逐字节一致；也不把「没声明
//    分组」静默变成 `dimensions: []`（那是**显式合计**形态，语义完全不同）。
//  · `dimensions` 回退顺序 = `slice.dimensions` → 面板 `dims`；两者都空时**不发**。
//  · 多度量宽表（W1）声明了 `dims` 就下推 `dimensions`（宽表 = 聚合表；无 slice 时也下推，
//    #3127）；单度量表无 slice 时不发（原始明细形态是既有语义）。
//
// ⚠️ args 的开放键名（租户自定义过滤参数）安全性全押在服务端 `authorize` 那条链上
//    （unknown_param 拒绝 + 保留键闸 + literal/rangeLiteral 转义）——本文件只负责**原样转发**，
//    不做第三种加工，也不在前端「顺手」过滤未知键（那会让服务端的拒绝面变得不可观测）。
import type { SlicingSpec } from './authz'
import type { DateRange } from './report-period'
import { previousRangeOf, yearAgoRangeOf } from './report-period'
import type { KpiPanel, PeriodSpec, ReportFilter, ReportSpec } from './report-spec'

/** 有数据面的面板（text / ai_text 不查 /query）。 */
export type DataPanel = Exclude<ReportSpec['panels'][number], { chart: 'text' } | { chart: 'ai_text' }>

/**
 * 面板 args 的唯一装配点。
 *
 * 期间窗口**最后**写入：`period` 是规格级的当前期间，优先于面板自带的 `bizday` 默认值。
 * `timeScoped === false` 的面板（字典 / 排行快照）不注入期间。
 */
export function panelArgsOf(
  p: DataPanel,
  range: DateRange | null,
  branchNum?: string,
  filters?: { defs: readonly ReportFilter[]; values: Readonly<Record<string, unknown>> },
): Record<string, unknown> {
  // 优先级（V4，写进计划 §6）：面板 args < 报表共享筛选 < 请求期门店覆盖 < 当前期间。
  const args: Record<string, unknown> = { ...(p.args ?? {}) }
  if (filters !== undefined) {
    for (const f of filters.defs) {
      const v = filters.values[f.key]
      if (v === undefined || v === null || v === '') continue
      args[f.key] = v
    }
  }
  if (branchNum !== undefined && Object.hasOwn(p.args ?? {}, 'branch_num')) args.branch_num = branchNum
  if (range !== null && p.timeScoped !== false) args.bizday = range
  return args
}

/**
 * /query 的请求 body。
 *
 * · kpi ⇒ **显式合计**（`args.total = true`）：比率 = 分子/分母各自合计后再除，
 *   前端绝不对明细行求和（明细可能被 LIMIT 截断，求和就是错数）。
 * · 有 slice ⇒ 追加服务端分组/排序/截断/合计（`dimensions` 回落到面板 dims）。
 * · 无 slice ⇒ 一个键都不多（旧规格的 body 逐字节一致）。
 */
export function panelQueryBodyOf(
  p: DataPanel,
  args: Record<string, unknown>,
): Record<string, unknown> {
  // 层级表（P2）是自取面板：没有「面板级」的单条查询体，逐层逐度量走 hierarchyLevelBodiesOf。
  if (p.chart === 'hierarchy_table') {
    throw new Error('hierarchy_table 是自取面板：查询体请用 hierarchyLevelBodiesOf(panel, levelIndex, args)')
  }
  if (p.chart === 'kpi' || p.chart === 'bullet') return { metricId: p.metricId, args: { ...args, total: true } }
  // 迷你趋势：单维度（bizday）日粒度切片 + 显式合计（大字当前值）一次拿全。
  if (p.chart === 'sparkline') {
    return { metricId: p.metricId, args, dimensions: ['bizday'] }
  }
  // 交叉表：行维度 + 列维度一起下推，由服务端分组（≤4 维闭集由授权层再校验）。
  // 多度量（W3）：取第一个度量作为代表体；其余度量由渲染端各自发同形查询并按维度键合并。
  if (p.chart === 'cross_table') {
    const metricId = p.measures !== undefined ? p.measures[0]!.metricId : p.metricId
    return { metricId, args, dimensions: [...p.rows, p.columns] }
  }
  // 瀑布：单维度分组（对比期由调用方换 bizday 再查一次）。
  if (p.chart === 'waterfall') return { metricId: p.metricId, args, dimensions: p.dims }
  // 多度量宽表（W1）：facts / 单数取数通路取**第一个**度量；全部度量列的逐列查询在渲染端
  // 并行发起（同一切片形状），合并是纯展示级外连接。切片形状与单度量完全同键 ⇒ R4 去重生效。
  if (p.chart === 'table' && p.measures !== undefined) {
    const first = p.measures[0]!
    const mBody: Record<string, unknown> = { metricId: first.metricId, args }
    // 排行榜（P3 S2）：服务端按 value 降序取前 N——**必须下推**。分组查询默认 LIMIT 1000 且无序，
    // 商品月维度有数千行 ⇒ 只拉前 1000 行在客户端排序会漏掉真正的头部（错榜）。
    // `orderBy: value` 在授权白名单内（authz 的 orderColumns = 维度 + value）。
    if (p.topN !== undefined) {
      if (p.dims.length > 0) mBody.dimensions = p.dims
      mBody.orderBy = [{ column: 'value', dir: 'desc' }]
      mBody.limit = p.topN
      return mBody
    }
    const mSlice = p.slice
    if (mSlice === undefined) {
      // 宽表是「同一维度粒度上并排多个指标」的**聚合表**：声明了 dims 就必须服务端分组。
      // 不下推 = 按指标原始粒度返回明细 ⇒ 表里全是粒度键列、行数 = 明细行数
      // （2026-12-04 真机缺陷 #3127：目标看板「品牌×指标」出了 239 行门店而不是 2 行品牌）。
      // 与单度量表的有意差别：单度表的 `dims` 只用于行展开分组，原始明细形态是既有语义，不动。
      if (p.dims.length > 0) mBody.dimensions = p.dims
      if (p.summary === 'total') mBody.total = true
      return mBody
    }
    const mDims = mSlice.dimensions ?? p.dims
    if (mSlice.dimensions !== undefined || mDims.length > 0) mBody.dimensions = mDims
    if (mSlice.orderBy !== undefined) mBody.orderBy = mSlice.orderBy
    if (mSlice.limit !== undefined) mBody.limit = mSlice.limit
    // 合计行（P4-1）：面板要合计 ⇒ 每条度量查询都带 total（slice 没写时补 true；显式写了以 slice 为准）。
    if (mSlice.total !== undefined) mBody.total = mSlice.total
    else if (p.summary === 'total') mBody.total = true
    return mBody
  }
  const body: Record<string, unknown> = { metricId: p.metricId, args }
  const slice = p.slice
  // 合计行（P4-1）：面板要合计 ⇒ 带 total（slice 显式写了 total 时下面以 slice 为准）。
  if ('summary' in p && p.summary === 'total' && slice?.total === undefined) body.total = true
  if (slice === undefined) return body
  const dims = slice.dimensions ?? p.dims
  // 空数组 = 显式合计 ≠「没声明维度」——后者不发这个键
  if (slice.dimensions !== undefined || dims.length > 0) body.dimensions = dims
  if (slice.orderBy !== undefined) body.orderBy = slice.orderBy
  if (slice.limit !== undefined) body.limit = slice.limit
  if (slice.total !== undefined) body.total = slice.total
  return body
}

export type HierarchyTablePanel = Extract<DataPanel, { chart: 'hierarchy_table' }>

/**
 * 层级表某层的逐度量查询体（P2）：每条 = 一次现成的服务端分组查询（`dimensions` = 本层 dims）。
 * 与多度量宽表同形 ⇒ R4 去重与结果缓存照常命中；args 由调用方用 `panelArgsOf` 装配好传入。
 * @param p 层级表面板
 * @param levelIndex 层下标（0 = 最粗层）
 * @param args 已装配的面板 args（期间/门店/共享筛选都在里面）
 */
export function hierarchyLevelBodiesOf(
  p: HierarchyTablePanel,
  levelIndex: number,
  args: Record<string, unknown>,
): Array<{ body: Record<string, unknown>; measure: number }> {
  const level = p.levels[levelIndex]
  if (level === undefined) {
    throw new Error(`hierarchyLevelBodiesOf: 第 ${levelIndex} 层不存在（共 ${p.levels.length} 层）`)
  }
  return level.measures.map((m, mi) => ({ body: { metricId: m.metricId, args, dimensions: level.dims }, measure: mi }))
}

/**
 * KPI 的对比段：`auto` 依当前期间模式解析——月 → 上月同日期段（`prev_month`，按月末夹取）；
 * 其余 → 等长前移（`prev_period`）。显式指定的口径原样生效；`none` / 无期间 ⇒ null。
 */
export function compareRangeOf(
  p: KpiPanel,
  periodMode: PeriodSpec['mode'] | undefined,
  range: DateRange | null,
): DateRange | null {
  if (range === null || p.compare === 'none') return null
  const mode = p.compare === 'auto' ? (periodMode === 'month' ? 'prev_month' : 'prev_period') : p.compare
  return previousRangeOf(range, mode)
}

/** 图表的历史对比基线：`prev`（上期/上月）与可选的 `yoy`（去年同期）。 */
export interface ChartCompareRange {
  key: 'prev' | 'yoy'
  label: string
  range: DateRange
}

export function chartCompareRangesOf(
  p: Extract<DataPanel, { chart: 'line' | 'bar' | 'waterfall' }>,
  range: DateRange | null,
  periodMode: PeriodSpec['mode'] | undefined,
): ChartCompareRange[] {
  if (range === null || p.compare === undefined || p.compare === 'none') return []
  const mode = p.compare === 'prev_month'
    ? 'prev_month'
    : p.compare === 'prev_year' ? null : 'prev_period'
  const out: ChartCompareRange[] = []
  if (mode === null) {
    out.push({ key: 'prev', label: '去年同期', range: yearAgoRangeOf(range) })
  } else {
    out.push({ key: 'prev', label: mode === 'prev_month' ? '上月同期' : '上期', range: previousRangeOf(range, mode) })
  }
  if ('compareYoY' in p && p.compareYoY === true && p.compare !== 'prev_year') {
    out.push({ key: 'yoy', label: '去年同期', range: yearAgoRangeOf(range) })
  }
  // periodMode 目前不参与（auto 的月度语义已在 KPI 侧）；保留参数以便后续对齐。
  void periodMode
  return out
}

// ── 对比的数据覆盖度（issue #1078）──────────────────────────────────────────────
//
// 判据不是「对比期查询得数」：对比期只被数据覆盖了一部分时**也会得数**，于是算出假环比
// （现场：10-01..19 的对比期 9-12..30，零售数据从 9-23 起 ⇒ 只有 8/19 天）。
// 正确判据 = 对比期**整段**落在指标已有数据范围内：
//   prev.from >= 最早有数日   且   prev.to <= 水位（数据完整到哪天）
// 覆盖探测复用 `/query`（同一授权/掩码/审计通道，不新写 SQL 通道）：
//   明细形态（**不发 dimensions**）+ `orderBy bizday asc` + `limit 1` ⇒ 第一行即最早一天。
//   ⚠️ 子集聚合形态（发 dimensions）的 `orderBy` 会被组装器丢掉，LIMIT 1 变成任意一天，
//      所以这里刻意不发 `dimensions`；指标无 bizday 粒度时查询失败 ⇒ 覆盖未知（不出对比）。

/** 指标在某组过滤条件下的数据覆盖：最早有数日 + 水位（未知 ⇒ null）。 */
export interface CoverageInfo {
  /** 最早有数的一天（YYYY-MM-DD）。 */
  from: string
  /** 数据完整到哪一天（`/query` 的 watermark）；未声明新鲜度关系时缺席。 */
  to: string | null
}

const DAY_PREFIX = /^(\d{4}-\d{2}-\d{2})/

/**
 * 覆盖探测的 args：去掉期间窗口与 `total`——探测要的是**全历史**最早一天，
 * 带上期间窗口就只会看到窗口内的最早值（正是要避开的偏差）。
 */
export function coverageArgsOf(args: Record<string, unknown>): Record<string, unknown> {
  const { bizday: _bizday, total: _total, ...rest } = args
  return rest
}

/** 覆盖探测的切片：明细形态 + bizday 升序 + 1 行（第一行 = 最早一天）。 */
export function coverageSlicing(): SlicingSpec {
  return { orderBy: [{ column: 'bizday', dir: 'asc' }], limit: 1 }
}

/** `/query` 的覆盖探测 body（console 侧直接 POST）。 */
export function coverageQueryBodyOf(metricId: string, args: Record<string, unknown>): Record<string, unknown> {
  const slicing = coverageSlicing()
  return { metricId, args: coverageArgsOf(args), orderBy: slicing.orderBy, limit: slicing.limit }
}

/**
 * 从 `/query` 回包解析覆盖度。任何「读不出可信形状」的情形一律 null（调用方据此不出对比）：
 * 失败状态、空集、没有 bizday 列、日期不是 `YYYY-MM-DD` 开头——都不猜。
 */
export function coverageOfQueryResult(body: unknown): CoverageInfo | null {
  if (typeof body !== 'object' || body === null) return null
  const b = body as { status?: unknown; columns?: unknown; rows?: unknown; watermark?: unknown }
  if (b.status !== 'ok') return null
  if (!Array.isArray(b.columns) || !Array.isArray(b.rows) || b.rows.length === 0) return null
  const idx = b.columns.indexOf('bizday')
  if (idx < 0) return null
  const row = b.rows[0]
  if (!Array.isArray(row)) return null
  const raw = row[idx]
  if (typeof raw !== 'string') return null
  const m = DAY_PREFIX.exec(raw)
  if (m === null) return null
  const from = m[1]!
  const to = typeof b.watermark === 'string' && DAY_PREFIX.test(b.watermark)
    ? b.watermark.slice(0, 10)
    : null
  return { from, to }
}

/** 对比期是否**整段**可覆盖。覆盖未知（null）⇒ false：宁可不出对比，不出假数。 */
export function comparisonCovered(prev: DateRange, coverage: CoverageInfo | null): boolean {
  if (coverage === null) return false
  if (prev.from < coverage.from) return false
  if (coverage.to !== null && prev.to > coverage.to) return false
  return true
}
