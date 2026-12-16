// report-view-result.ts — 报表渲染的**结局类型与纯函数**（2026-12-04 从 ReportView.tsx 抽出，P2）。
//
// 为什么抽出：层级表（HierarchyTable）与报表页共用同一套「/query 回包 → 渲染结局」的映射
// （ok/denied/error、多度量外连接）。两处各写一份，语义迟早漂移（W1 的教训）。
// 纯函数、无 React/无 IO。
/** 一条查询的信任信号面（/query 回包里能出现的那几个字段；缺席 = 不展示）。 */
import type { ValueFormat } from './value-formats'
export interface TrustSignals {
  truncated: boolean
  masking?: Record<string, string>
  data_as_of?: unknown
  freshness_line?: string
  total?: string | number | null
  /** 合计行（P4-1）：各度量列的合计，键 = 列头；该列没有合计 ⇒ null。只有声明了合计的多度量表才有。 */
  totals?: Record<string, number | string | null>
  /** 最新有数日（`YYYY-MM-DD`）；指标没声明来源时缺席。 */
  watermark?: string
  /** 该指标来源的最新物化时间（`YYYY-MM-DD HH:mm`，北京时间）；与 watermark 同进同出。 */
  materialized_at?: string
}

/** 一个面板的查询结局。denied 单列一类：它不是错误，是「这条口径对这个租户不可见」（spec：看不见）。 */
export type PanelResult =
  | ({ kind: 'ok'; columns: string[]; rows: unknown[][] } & TrustSignals)
  | { kind: 'denied' }
  | { kind: 'error'; text: string }

export type OkResult = Extract<PanelResult, { kind: 'ok' }>

/** /query 的 ok 回包 → 渲染结果（字段白名单；缺省不补假值）。 */
export function okResultOf(b: unknown): OkResult {
  const out = b as {
    columns?: string[]; rows?: unknown[][]; truncated?: boolean
    masking?: Record<string, string>; data_as_of?: unknown
    freshness_line?: string; total?: string | number | null
  }
  return {
    kind: 'ok',
    columns: out.columns ?? [],
    rows: out.rows ?? [],
    truncated: out.truncated === true,
    ...(out.masking !== undefined ? { masking: out.masking } : {}),
    ...(out.data_as_of !== undefined ? { data_as_of: out.data_as_of } : {}),
    ...(out.freshness_line !== undefined ? { freshness_line: out.freshness_line } : {}),
    ...(out.total !== undefined ? { total: out.total } : {}),
  }
}

/**
 * 多度量宽表（W1）：把各度量的分组结果**外连接**成一张合成表。
 *
 * 三条纪律：
 *  ① 纯展示拼接，**无任何算术**——每格的数都逐字来自它自己那次 /query（授权/掩码/审计同链）；
 *  ② 任一度量 denied ⇒ 整面板 denied（不泄露「其余列存在」之外的任何信息，与单度量同语义）；
 *  ③ 合计随各自回包的 `total`：非可加度量服务端本就不回 total ⇒ 该列显示 `-`（实测成立），
 *     全部列都无 total 时不显示合计（缺席 = 没有，不编）。
 */
export function mergeMeasureResults(
  measures: ReadonlyArray<{ metricId: string; label?: string; format?: ValueFormat }>,
  parts: PanelResult[],
): PanelResult {
  if (parts.some((r) => r.kind === 'denied')) return { kind: 'denied' }
  const err = parts.find((r) => r.kind === 'error')
  if (err !== undefined) return err
  const oks = parts as OkResult[]
  const first = oks[0]!
  // 维度列 = 首个结果里除 `value` 外的列（服务端分组查询的列形 = [dims..., value]）。
  const dimCols = first.columns.filter((c) => c !== 'value')
  const labels = measures.map((m) => m.label ?? m.metricId)
  const columns = [...dimCols, ...labels]
  const rows: unknown[][] = []
  const rowIndex = new Map<string, number>()
  for (let mi = 0; mi < oks.length; mi++) {
    const part = oks[mi]!
    const vCol = part.columns.indexOf('value')
    for (const row of part.rows) {
      const key = dimCols.map((c) => String(row[part.columns.indexOf(c)])).join('\u0000')
      let target = rowIndex.get(key)
      if (target === undefined) {
        target = rows.length
        rowIndex.set(key, target)
        // 度量位先填 null：缺该度量/该行的格由下游按「无值」处理（不出现 undefined 空洞）。
        rows.push([...dimCols.map((c) => row[part.columns.indexOf(c)]), ...measures.map(() => null)])
      }
      const raw = row[vCol]
      rows[target]![dimCols.length + mi] =
        raw === null || raw === undefined || raw === '' ? null : raw
    }
  }
  // 信任信号合并：truncated 任一真；masking 并集；data_as_of 取最早（ISO 形字符串可直接比）；
  // freshness_line 取首个声明；total 逐列拼接（缺该列 total ⇒ `-`）。
  const truncated = oks.some((p) => p.truncated)
  const masking: Record<string, string> | undefined = oks.some((p) => p.masking !== undefined)
    ? Object.assign({}, ...oks.map((p) => p.masking ?? {}))
    : undefined
  const asOfList = oks.map((p) => p.data_as_of).filter((v) => v !== undefined)
  const dataAsOf = asOfList.length === 0 ? undefined : [...asOfList].sort((a, b) => String(a).localeCompare(String(b)))[0]
  const freshness = oks.find((p) => p.freshness_line !== undefined)?.freshness_line
  const totals = oks.map((p) => p.total)
  const total = totals.every((t) => t === undefined)
    ? undefined
    : measures.map((_m, i) => `${labels[i]} ${totals[i] === undefined || totals[i] === null ? '-' : String(totals[i])}`).join('、')
  return {
    kind: 'ok',
    columns,
    rows,
    truncated,
    ...(masking !== undefined ? { masking } : {}),
    ...(dataAsOf !== undefined ? { data_as_of: dataAsOf } : {}),
    ...(freshness !== undefined ? { freshness_line: freshness } : {}),
    // 合计行（P4-1）：结构化 totals 与给信任行用的 total 字符串同进同出——数逐字来自各列自己的回包，这里只重排。
    ...(total !== undefined
      ? { total, totals: Object.fromEntries(measures.map((_m, i) => [labels[i]!, totals[i] === undefined ? null : totals[i]])) }
      : {}),
  }
}

/** `/query/batch` 的一条回包 → 渲染结局（缺席/未知 status 一律按错误，不猜）。 */
export function batchResultOf(res: Record<string, unknown> | undefined): PanelResult {
  if (res === undefined) return { kind: 'error', text: '查询缺失' }
  if (res.status === 'ok') return okResultOf(res)
  if (res.status === 'denied') return { kind: 'denied' }
  return { kind: 'error', text: `查询失败（${String(res.reason ?? 'unknown')}）` }
}

/**
 * 排行榜行（P3 S2）：按 `measureIndex` 列的原始值**降序**取前 `n` 行（缺值排末）。
 * 纯展示级排序截断——不聚合、不计算，数仍逐字来自各自 /query。
 */
export function topRowsOf(rows: readonly unknown[][], measureIndex: number, n: number): unknown[][] {
  const score = (row: unknown[]): number => {
    const v = row[measureIndex]
    const num = typeof v === 'number' ? v : Number(v)
    return v === null || v === undefined || v === '' || !Number.isFinite(num) ? -Infinity : num
  }
  return [...rows].sort((a, b) => score(b) - score(a)).slice(0, n)
}

/** 多度量表的排行榜截断（P3 S2）；非多度量/未声明 topN ⇒ 原样返回（fail-open 到普通表）。 */
export function applyTopN(
  panel: { topN?: number; measures?: ReadonlyArray<{ metricId: string; label?: string }> },
  result: PanelResult,
): PanelResult {
  if (panel.topN === undefined || panel.measures === undefined || panel.measures.length === 0) return result
  if (result.kind !== 'ok') return result
  const first = panel.measures[0]!
  const idx = result.columns.indexOf(first.label ?? first.metricId)
  if (idx < 0) return result
  return { ...result, rows: topRowsOf(result.rows, idx, panel.topN) }
}
