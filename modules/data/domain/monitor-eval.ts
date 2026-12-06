// monitor-eval.ts — 业务监控判据求值（Wave 7 V1，spec §6/§8）。
//
// 两条判据都**复用既有面**，不新写查询语义：
//   · stale  ⇒ data.metrics.freshness_relations + watermarkSqlFor（读水位，不扫湖）
//   · missing ⇒ authorize(...).plan.sql 外层包 count(*)
// 任何一环判不了 ⇒ `unknown`（**不是** missing）：水位表缺席、词表读不到、编译/执行失败
// 都是「我们不知道」，压成 missing 就是系统性误报（spec §6 明文）。
import type { Pool } from 'pg'
import type { DateRange } from './report-period'
import type { MonitorRow } from './monitor-store'
import type { MonitorOutcome } from './monitor-spec'
import { staleThresholdOf, todayOf, windowOf } from './monitor-spec'
import { authorize, type MetricDef, type Requester } from './authz'
import { loadMergedCatalog, type MetricRow } from './metric-store'
import { watermarkSqlFor, type SqlExecutor } from './query-service'

export interface PanelTarget {
  metricId: string
  args: Record<string, unknown>
}

export interface MonitorEvalDeps {
  /** 仓库只读执行器（生产 = analystPool；测试注入假执行器）。 */
  wh: SqlExecutor
  /** 平台池：读指标词表与报表 spec。 */
  pool: Pool
  /** 面板 → 指标（可注入，默认读 data.reports.spec）。第 4 参 = 多度量面板的列。 */
  resolvePanel?: (
    org: string, reportId: string, panelIndex: number, measureMetricId: string | null,
  ) => Promise<PanelTarget | null>
  /** 词表加载（可注入；默认 loadMergedCatalog）。tick 按 org 复用同一份。 */
  loadCatalog?: (org: string) => Promise<MetricRow[]>
  now?: () => Date
}

/** 求值身份 = 创建者，但**只授予查询码**（监控不需要写面；spec §4.2）。 */
export function monitorRequester(org: string, createdBy: string): Requester {
  return {
    userId: createdBy,
    orgId: org,
    channel: 'pat',
    keyId: null,
    scopes: ['data:query'],
    hasScope: (code: string) => code === 'data:query',
  }
}

/**
 * 默认面板解析：data.reports.spec.panels[panelIndex]（文本/AI 面板没有数据面 ⇒ null）。
 *
 * 多度量面板（商品 TOP / 类别出库等）没有单一 `metricId`，只有 `measures[]`：
 * `measureMetricId` 指定要监控哪一列；未指定时取第一列（老监控的最大兼容面）。
 * 单指标面板若给了不一致的 measureMetricId ⇒ null（不静默换成另一列）。
 */
export async function panelTargetOf(
  pool: Pool, org: string, reportId: string, panelIndex: number,
  measureMetricId: string | null = null,
): Promise<PanelTarget | null> {
  const { rows } = await pool.query<{ spec: { panels?: Array<Record<string, unknown>> } | null }>(
    'select spec from data.reports where org = $1 and id = $2', [org, reportId],
  )
  const panels = rows[0]?.spec?.panels
  if (!Array.isArray(panels)) return null
  const p = panels[panelIndex]
  if (!p || typeof p !== 'object') return null
  if (p.chart === 'text' || p.chart === 'ai_text') return null
  const args = (p.args ?? {}) as Record<string, unknown>
  const single = typeof p.metricId === 'string' ? p.metricId : ''
  if (single !== '') {
    if (measureMetricId !== null && measureMetricId !== single) return null
    return { metricId: single, args }
  }
  const measures = Array.isArray(p.measures) ? p.measures : []
  if (measures.length === 0) return null
  const pick = measureMetricId === null
    ? measures[0]
    : measures.find((m) => typeof m === 'object' && m !== null
      && (m as { metricId?: unknown }).metricId === measureMetricId)
  if (pick === undefined || typeof pick !== 'object' || pick === null) return null
  const chosen = (pick as { metricId?: unknown }).metricId
  if (typeof chosen !== 'string' || chosen === '') return null
  return { metricId: chosen, args }
}

/** 阈值比较（导出供真值表测试）。未知算子恒 false（创建期已拦，这里是防御）。 */
export function thresholdHit(value: number, operator: string, threshold: number): boolean {
  switch (operator) {
    case 'gt': return value > threshold
    case 'gte': return value >= threshold
    case 'lt': return value < threshold
    case 'lte': return value <= threshold
    case 'eq': return value === threshold
    default: return false
  }
}

function errText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.slice(0, 500)
}

/**
 * 求值一条监控。
 *
 * 顺序（spec §4 的优先级）：先 `stale`（读水位，便宜），再 `missing`（要跑指标查询，贵）。
 * 但**判据是监控自己选的**：`verdict='stale'` 的规则不做 missing 判定（反之亦然）——
 * 一条规则只回答它被创建时问的那个问题。
 */
export async function evaluateMonitor(deps: MonitorEvalDeps, m: MonitorRow): Promise<MonitorOutcome> {
  const now = (deps.now ?? (() => new Date()))()
  const window = windowOf(m, now)

  // ① 目标解析
  let metricId: string
  let extraArgs: Record<string, unknown> = {}
  try {
    if (m.targetKind === 'metric') {
      metricId = m.metricId ?? ''
      if (metricId === '') return { verdict: 'unknown', error: 'metric_id_missing', watermarkRef: null }
    } else {
      const resolve = deps.resolvePanel
        ?? ((o, r, i, mm) => panelTargetOf(deps.pool, o, r, i, mm))
      const target = m.reportId === null || m.panelIndex === null
        ? null
        : await resolve(m.org, m.reportId, m.panelIndex, m.measureMetricId)
      if (target === null) return { verdict: 'unknown', error: 'panel_target_missing', watermarkRef: null }
      metricId = target.metricId
      extraArgs = target.args
    }
  } catch (err) {
    return { verdict: 'unknown', error: errText(err), watermarkRef: null }
  }

  // ② 词表（一次加载，尺寸可控；tick 按 org 共享）
  let catalog: MetricRow[]
  try {
    catalog = await (deps.loadCatalog ?? ((org) => loadMergedCatalog(deps.pool, org)))(m.org)
  } catch (err) {
    return { verdict: 'unknown', error: errText(err), watermarkRef: null }
  }
  const metric = catalog.find((r) => r.id === metricId)
  if (!metric) return { verdict: 'unknown', error: `metric_not_declared:${metricId}`, watermarkRef: null }

  // ③ stale：读水位（表缺席 / 无行 / 坏形状一律 unknown）
  if (m.verdict === 'stale') {
    const relations = metric.freshnessRelations ?? []
    if (relations.length === 0) {
      return { verdict: 'unknown', error: 'no_freshness_relations', watermarkRef: null }
    }
    try {
      const out = await deps.wh(watermarkSqlFor(relations))
      const raw = out.rows[0]?.[0]
      const watermark = typeof raw === 'string' ? raw : null
      if (watermark === null || !/^\d{4}-\d{2}-\d{2}$/.test(watermark)) {
        return { verdict: 'unknown', error: 'watermark_unavailable', watermarkRef: null }
      }
      const ref = `load_log:${relations.join(',')}`
      return watermark < staleThresholdOf(todayOf(now), m.windowDays)
        ? { verdict: 'stale', value: null, watermarkRef: ref }
        : { verdict: 'ok', watermarkRef: ref }
    } catch (err) {
      return { verdict: 'unknown', error: errText(err), watermarkRef: null }
    }
  }

  // ③′ threshold：窗口聚合值与阈值比较。
  //    · 未分组（groupBy=null）：用 authorize 给的 totalSql（合计 = 全量行的和，不被 LIMIT 骗过）；
  //    · 分组（groupBy 有值）：按该维度切片查询，**逐组**比较——每个门店/战区/品类各自判，
  //      只把越界的组记进 outcome.groups（通知里只带组名，不带数值，spec §9）。
  if (m.verdict === 'threshold') {
    const threshold = m.threshold === null ? Number.NaN : Number(m.threshold)
    const operator = m.operator ?? ''
    if (!Number.isFinite(threshold)) {
      return { verdict: 'unknown', error: 'threshold_not_configured', watermarkRef: null }
    }
    const bizdayT: DateRange = { from: window.start, to: window.end }
    const argsT: Record<string, unknown> = { ...extraArgs, ...m.filters, bizday: bizdayT }

    if (m.groupBy !== null) {
      try {
        const defsT = catalog as MetricDef[]
        const auth = authorize(
          defsT, monitorRequester(m.org, m.createdBy), metricId, argsT, defsT,
          { dimensions: [m.groupBy] },
        )
        if (!auth.ok) return { verdict: 'unknown', error: `authz:${auth.reason}`, watermarkRef: null }
        const out = await deps.wh(auth.plan.sql)
        const gIdx = out.columns.indexOf(m.groupBy)
        const vIdx = out.columns.indexOf('value')
        if (gIdx < 0 || vIdx < 0) {
          return { verdict: 'unknown', error: 'grouped_shape_unexpected', watermarkRef: null }
        }
        /** @type {Array<{ group: string, value: number }>} */
        const breaches: Array<{ group: string; value: number }> = []
        for (const row of out.rows) {
          const raw = row[vIdx]
          const v = raw === null || raw === undefined ? Number.NaN : Number(raw)
          if (!Number.isFinite(v)) continue
          if (!thresholdHit(v, operator, threshold)) continue
          breaches.push({ group: String(row[gIdx] ?? ''), value: v })
        }
        // 越界多的排前面（等值用组名兜底，保证台账可复现）。
        breaches.sort((a, b) => (b.value - a.value) || a.group.localeCompare(b.group))
        return breaches.length > 0
          ? { verdict: 'threshold', value: breaches[0]!.value, groups: breaches, watermarkRef: null }
          : { verdict: 'ok', value: null, watermarkRef: null }
      } catch (err) {
        return { verdict: 'unknown', error: errText(err), watermarkRef: null }
      }
    }

    let totalSql: string | undefined
    try {
      const defsT = catalog as MetricDef[]
      const auth = authorize(defsT, monitorRequester(m.org, m.createdBy), metricId, argsT, defsT)
      if (!auth.ok) return { verdict: 'unknown', error: `authz:${auth.reason}`, watermarkRef: null }
      totalSql = auth.plan.totalSql
    } catch (err) {
      return { verdict: 'unknown', error: errText(err), watermarkRef: null }
    }
    // 比率/去重类指标没有可加合计 ⇒ 判不了，绝不拿明细行求和冒充。
    if (totalSql === undefined) return { verdict: 'unknown', error: 'not_additive', watermarkRef: null }
    try {
      const out = await deps.wh(totalSql)
      const raw = out.rows[0]?.[0]
      const value = raw === null || raw === undefined ? Number.NaN : Number(raw)
      if (!Number.isFinite(value)) {
        return { verdict: 'unknown', error: 'threshold_value_unavailable', watermarkRef: null }
      }
      return thresholdHit(value, operator, threshold)
        ? { verdict: 'threshold', value, watermarkRef: null }
        // ok 也带值：影子期要能量化「离阈值有多远」，否则只能看到没触发。
        : { verdict: 'ok', value, watermarkRef: null }
    } catch (err) {
      return { verdict: 'unknown', error: errText(err), watermarkRef: null }
    }
  }

  // ④ missing：跑指标查询，窗口内 0 行即 missing
  const bizday: DateRange = { from: window.start, to: window.end }
  const args: Record<string, unknown> = { ...extraArgs, ...m.filters, bizday }
  let sql: string
  try {
    // 第 5 参 = 掩码词表：监控用全量词表（与查询面同源），否则 authorize 内部遍历 catalog 会炸。
    const defs = catalog as MetricDef[]
    const auth = authorize(defs, monitorRequester(m.org, m.createdBy), metricId, args, defs)
    if (!auth.ok) return { verdict: 'unknown', error: `authz:${auth.reason}`, watermarkRef: null }
    // 外层 count：plan.sql 可能有 GROUP BY / ORDER BY，直接看 rows.length 会被 LIMIT/分组骗过。
    sql = `select count(*)::bigint as n from (${auth.plan.sql}) t`
  } catch (err) {
    return { verdict: 'unknown', error: errText(err), watermarkRef: null }
  }
  try {
    const out = await deps.wh(sql)
    const n = Number(out.rows[0]?.[0] ?? 0)
    if (!Number.isFinite(n)) return { verdict: 'unknown', error: 'bad_rowcount', watermarkRef: null }
    return n === 0
      ? { verdict: 'missing', value: 0, watermarkRef: null }
      : { verdict: 'ok', watermarkRef: null }
  } catch (err) {
    return { verdict: 'unknown', error: errText(err), watermarkRef: null }
  }
}
