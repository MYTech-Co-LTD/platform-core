// discovery.ts —— 发现面四工具（spec §5 search/describe/sample 三行 + dataset 列）。
// 权限判定不自建：词表裁剪只走 visibleMetrics；sample 的主体过滤只走 authorizeCore（授权核心）。
// 仓库读一律 deps.wh（分析师面 = 只读池）。
import { authorizeCore, paramFaceOf, sqlQuote, visibleMetrics } from '../authz'
import { deptContextIfOwned } from '../metric-visibility'
import type { MetricRow } from '../metric-store'
import { loadMergedCatalog } from '../metric-store'
import { watermarkSqlFor } from '../query-service'
import { buildScopePlan, loadEffectiveScopes, scopeModeOf } from '../scope'
import { parseL1Select } from '../semantic-compiler'
import { SAMPLE_MAX_ROWS, type ToolImpl, type ToolImplResult, type ToolboxDeps } from './registry'

const SEARCH_LIMIT = 20
/** 数据集面不暴露的 schema（平台内部库表不属于分析师面）。 */
export const DATASET_SCHEMA_DENYLIST = ['pg_catalog', 'information_schema', 'data', 'platform']
const DATASET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/
/** 维度名 = 干净标识符（授权核心对 L1 grain 已保证；此处对**用户输入**的维度名再查一次）。 */
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const WATERMARK_RE = /^\d{4}-\d{2}-\d{2}$/

// 可信度分级消费读侧推导后的值（同 toolbox/query.ts 的 tierOf 注记——唯一收口在 metric-store）
const tierOf = (m: MetricRow): 'certified' | 'custom' => (m.certified === 'certified' ? 'certified' : 'custom')
const ownerOf = (m: MetricRow, org: string): string => (m.source === 'l1' ? 'data-platform' : org)
const oneLinerOf = (m: MetricRow): string => (m.description.split('\n')[0] ?? '').slice(0, 120)

const denied = (reason: string, detail: string | undefined, metricId: string): ToolImplResult => ({
  payload: { status: 'denied', reason, ...(detail !== undefined ? { detail } : {}), metricId },
  isError: true, auditMetricId: metricId, auditRowCount: null,
})

/** 可见词表（裁剪只走 visibleMetrics；requester null 的防御分支兜底 fail-closed）。 */
const visibleRows = async (deps: ToolboxDeps): Promise<MetricRow[]> => {
  if (deps.requester === null) return []
  const all = await loadMergedCatalog(deps.pool, deps.org)
  // 部门可见（P2 Task 4 接线）：search/describe 列表面与按 id 面同一守卫。
  const deptCtx = await deptContextIfOwned(deps.pool, deps.requester.tenantId, deps.requester, all)
  return visibleMetrics(all, deps.requester, deps.adoptedSources, deptCtx)
}

/** 指标链路水位（声明了 freshnessRelations 才查；查不到/未声明 ⇒ undefined，未知≠编造）。 */
async function watermarkOf(
  deps: ToolboxDeps, m: MetricRow,
): Promise<{ dataThrough: string; status: string } | undefined> {
  const relations = Array.isArray(m.freshnessRelations) ? m.freshnessRelations.filter((r) => r !== '') : []
  if (m.slaDays === null || relations.length === 0) return undefined
  try {
    const r = await deps.wh(watermarkSqlFor(relations))
    const w = r.rows[0]?.[0]
    if (typeof w !== 'string' || !WATERMARK_RE.test(w)) return undefined
    // status 判据与发布面对齐表同源（query-service 的 freshnessStatusOf 同一公式）：
    // 水位 ≥ 今天-sla normal / < 且 ≥ sla-2 late / 更早 alert。slaDays null 已在上面短路。
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format((deps.now ?? (() => new Date()))())
    const dayMs = (iso: string): number => {
      const [y, m2, d] = iso.split('-').map(Number)
      return Date.UTC(y, (m2 ?? 1) - 1, d ?? 1)
    }
    const lateBy = (dayMs(today) - dayMs(w)) / 86_400_000 - (m.slaDays ?? 0)
    const status = lateBy <= 0 ? 'normal' : lateBy <= 2 ? 'late' : 'alert'
    return { dataThrough: w, status }
  } catch {
    return undefined
  }
}

export const searchImpl: ToolImpl = async (deps, args) => {
  const q = typeof args.q === 'string' && args.q !== '' ? args.q.toLowerCase() : null
  // tier 过滤按**读侧推导后的可信度**（与 tierOf 同源，不再借 source 现推）：
  // 「certified」= 平台口径 + 管理员升过级的 L2；「custom」= 其余 L2。
  const wantCertified = args.tier === 'certified' ? true : args.tier === 'custom' ? false : null
  if (args.kind !== 'dataset') {
    // 匹配强度（2026-11-09 真机教训）：只过滤不排序会让「说明里顺带提过」的指标排到前面
    // ——问「外部批发金额」时 `branch:transfer_money`（说明里提到批发）压过了标题就叫
    // 「外部批发金额」的那条。排序规则：精确命中 > 标题/同义词命中 > id 命中 > 说明命中。
    const scoreOf = (m: MetricRow): number => {
      // 认证优先（#3086，2026-12-04）：同命中强度下 certified 排在草稿前。否则一条带通用
      // 同义词的 L2 草稿会和认证口径并列顶分——旧行为是报 ambiguous 或按 id 序静默取先，
      // 两种都可能把「门店订单数」路由到无 state/type 过滤的草稿（323,427 vs 315,449）。
      // ⚠️ **同名标题并列时不加**：两条都叫「营业额」时仍交给 ambiguous 让调用方问辨——
      //    租户自定义的同名指标必须可见，不能被「认证优先」静默吞掉。0.5 只拆同分，
      //    不改变 4/3/2/1 的档位语义。
      const certifiedBonus = m.certified === 'certified' ? 0.5 : 0
      if (q === null) return 1 + certifiedBonus
      const id = m.id.toLowerCase()
      const title = m.title.toLowerCase()
      const syns = m.synonyms.map((s) => s.toLowerCase())
      const exactTitle = title === q
      const base = (exactTitle || id === q || syns.some((s) => s === q)) ? 4
        : (title.includes(q) || syns.some((s) => s.includes(q))) ? 3
          : id.includes(q) ? 2 : 1
      return base + (exactTitle ? 0 : certifiedBonus)
    }
    const scored = (await visibleRows(deps))
      .filter((m) => wantCertified === null || (m.certified === 'certified') === wantCertified)
      .filter((m) => q === null || m.id.toLowerCase().includes(q)
        || m.title.toLowerCase().includes(q) || m.description.toLowerCase().includes(q)
        // 同义词（W0，031）：问数入口说「营业额」也要命中 net_sales。
        // MetricRow.synonyms 读侧恒数组（未声明 = []），不给 undefined 留门。
        || m.synonyms.some((s) => s.toLowerCase().includes(q)))
      .map((m) => ({ m, score: scoreOf(m) }))
      .sort((a, b) => b.score - a.score || a.m.id.localeCompare(b.m.id))
    // tie 检测（P3 Task 1 + 终审修复）：顶分集合（score === topScore）里 ≥2 条不同 id 的
    // 「精确命中面」相交 ⇒ ambiguous。命中面 = {lower(title)} ∪ {lower(synonyms) 中恰等于
    // q 的那些}——生产 L1 词表里 sales/net_sales 的 synonyms 都含「营业额」（title 不同，
    // #813 毛/净形态），只按 title 分组会把这条静默放行。title 共享是命中面相交的特例
    // （既有用例不破）；顶分并列但命中面不相交 ≠ 歧义（顶分+共享面双条件）。
    // q === null（浏览态）跳过：全体同分且命中面恒只含 title，标记无意义。
    // 判定在 slice **之前**（被切掉的顶分同样是歧义）；结果不再静默取先——稳定排序让
    // 同组候选都贴在 results 顶部，调用方见 ambiguous 即应问辨而非猜。
    let ambiguous = false
    const topScore = scored[0]?.score ?? 0
    if (q !== null) {
      const faceOwner = new Map<string, string>()
      for (const { m, score } of scored) {
        if (score !== topScore) break // 已按分数降序 ⇒ 顶分集合到此为止
        const faces = [m.title.toLowerCase(), ...m.synonyms.map((s) => s.toLowerCase()).filter((s) => s === q)]
        if (faces.some((f) => { const first = faceOwner.get(f); return first !== undefined && first !== m.id })) {
          ambiguous = true; break
        }
        for (const f of faces) faceOwner.set(f, m.id)
      }
    }
    const results = scored
      .slice(0, SEARCH_LIMIT)
      .map(({ m }) => ({
        id: m.id, title: m.title, tier: tierOf(m), owner: ownerOf(m, deps.org), oneLiner: oneLinerOf(m),
        // 口径速览（P3 Task 1）：归属部门与变体注记随行投影——同名候选可当场按口径辨析，
        // 不必逐条 describe。未声明 = null（MetricRow 恒有值，P1/P2 接线）。
        dept: m.ownerDept ?? null, variantNote: m.variantNote ?? null,
      }))
    // ambiguous 只在为真时出现（缺省 = 不歧义，旧消费者零破坏）。
    return { payload: { results, ...(ambiguous ? { ambiguous: true as const } : {}) }, isError: false, auditRowCount: null }
  }
  const r = await deps.wh('select table_schema, table_name from information_schema.tables order by table_schema, table_name')
  const results = r.rows
    .map((row) => ({ schema: String(row[0] ?? ''), name: String(row[1] ?? '') }))
    .filter((x) => !DATASET_SCHEMA_DENYLIST.includes(x.schema))
    .filter((x) => q === null || x.name.toLowerCase().includes(q))
    .slice(0, SEARCH_LIMIT)
    .map((x) => ({ id: `${x.schema}.${x.name}`, title: x.name, tier: 'raw', owner: '', oneLiner: `${x.schema} 关系` }))
  return { payload: { results }, isError: false, auditRowCount: null }
}

/**
 * 指标的数据覆盖区间（W8 P0 2026-11-09）：`{minBizday,maxBizday}`。
 *
 * 为什么加：真实会话里「最早的数据是什么时候」让模型按月回查了 **~30 次** query_data——
 * 因为 `get_freshness` 回 `no_load_log`（部分关系不在 load_log），没有单次可得的边界。
 * 覆盖区间直接对指标的关系跑一次 `min/max(bizday)`：一次问答，且不依赖 load_log。
 * 只在 grain 含 bizday 时尝试；查询失败 = 字段缺席（不编、不阻断 describe）。
 */
async function coverageOf(
  deps: ToolboxDeps, m: MetricRow,
): Promise<{ minBizday: string; maxBizday: string } | undefined> {
  const dims = m.groupBy.split(',').map((d) => d.trim())
  if (!dims.includes('bizday')) return undefined
  try {
    const { relation } = parseL1Select(m.selectSql)
    if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(relation)) return undefined
    const r = await deps.wh(`select min(bizday)::text, max(bizday)::text from ${relation}`)
    const min = r.rows[0]?.[0]
    const max = r.rows[0]?.[1]
    if (typeof min === 'string' && WATERMARK_RE.test(min) && typeof max === 'string' && WATERMARK_RE.test(max)) {
      return { minBizday: min, maxBizday: max }
    }
  } catch { /* 关系不可达 / 无 bizday 列 ⇒ 覆盖区间缺席 */ }
  return undefined
}

export const describeMetricImpl: ToolImpl = async (deps, args) => {
  const id = typeof args.id === 'string' ? args.id : ''
  const m = id === '' ? undefined : (await visibleRows(deps)).find((x) => x.id === id)
  if (m === undefined) {
    // 404 语义（spec §5：未接入源指标 = 源投影裁剪后「看不见」）——isError 供客户端可辨
    return { payload: { status: 'not_found', metricId: id }, isError: true, auditMetricId: id, auditRowCount: null }
  }
  const asOf = await watermarkOf(deps, m)
  // 覆盖区间是**按需**的：它要对指标关系跑一次 min/max（大表不是免费），
  // 普通 describe 不付这个成本；问「最早/到几号」时显式 coverage:true。
  const coverage = args.coverage === true ? await coverageOf(deps, m) : undefined
  const grain = m.groupBy.split(',').map((d) => d.trim()).filter((d) => d !== '')
  // 能力位（2026-11-09）：让模型**提前选路**——明细能不能下钻、能不能直接 Top-N，
  // 而不是先撞 NO_DETAIL_BINDING 再改。detail 以存储里真实存在的 drill 绑定为准。
  const capabilities = {
    detail: m.drill !== undefined,
    topN: m.totalable && grain.some((d) => d !== 'bizday'),
  }
  return {
    payload: {
      status: 'ok', id, title: m.title, definition: m.description,
      grain,
      capabilities,
      params: paramFaceOf(m.params),
      owner: ownerOf(m, deps.org), tier: tierOf(m), version: m.version,
      // 实体与同义词（W0，031）：**未声明 = 字段缺席**（与 asOf/scopeNote 同一口径）——
      // 空实体/空数组不是「有值」，把它们抛给消费方等于让它猜。
      ...(m.entity !== null ? { entity: m.entity } : {}),
      ...(m.synonyms.length > 0 ? { synonyms: m.synonyms } : {}),
      // 租户口径覆盖（W8，041）：true ⇒ 该 id 在本租户被覆盖（回答须标注「本租户口径」）。
      ...(m.overrideOf != null ? { override: true } : {}),
      ...(asOf !== undefined ? { asOf } : {}),
      // 数据覆盖区间（W8 P0）：「最早/最晚哪天有数据」一次答完，禁止按月回查。
      ...(coverage !== undefined ? { coverage } : {}),
    },
    isError: false, auditMetricId: id, auditRowCount: null,
  }
}

export const describeDatasetImpl: ToolImpl = async (deps, args) => {
  const dataset = typeof args.dataset === 'string' ? args.dataset : ''
  const parts = dataset.split('.')
  if (parts.length !== 2 || !DATASET_NAME_RE.test(dataset) || DATASET_SCHEMA_DENYLIST.includes(parts[0]!)) {
    return { payload: { status: 'not_found', dataset }, isError: true, auditRowCount: null }
  }
  const [schema, table] = parts as [string, string]
  const r = await deps.wh(
    `select column_name, data_type from information_schema.columns`
    + ` where table_schema = ${sqlQuote(schema)} and table_name = ${sqlQuote(table)} order by ordinal_position`)
  const columns = r.rows.map((row) => ({ name: String(row[0] ?? ''), dataType: String(row[1] ?? '') }))
  if (columns.length === 0) return { payload: { status: 'not_found', dataset }, isError: true, auditRowCount: null }
  let freshness: { dataThrough: string } | undefined
  try {
    const w = await deps.wh(`select max(max_bizday)::text as watermark from data.load_log where status = 'ok' and relation = ${sqlQuote(table)}`)
    const v = w.rows[0]?.[0]
    if (typeof v === 'string' && WATERMARK_RE.test(v)) freshness = { dataThrough: v }
  } catch { /* 缺席：新鲜度未知（未知 ≠ 编造） */ }
  return {
    payload: { status: 'ok', dataset, org: deps.org, columns, ...(freshness !== undefined ? { freshness } : {}) },
    isError: false, auditRowCount: null,
  }
}

export const sampleDimensionValuesImpl: ToolImpl = async (deps, args) => {
  const metricId = typeof args.metricId === 'string' ? args.metricId : ''
  const dimension = typeof args.dimension === 'string' ? args.dimension : ''
  if (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit <= 0)) {
    return denied('bad_param', 'invalid_limit', metricId)
  }
  const limit = Math.min(typeof args.limit === 'number' ? args.limit : SAMPLE_MAX_ROWS, SAMPLE_MAX_ROWS)
  if (deps.requester === null) return denied('unauthenticated', undefined, metricId)
  // 词表裁剪 + 主体钉死全部出自 authorizeCore：本文件不拼任何 WHERE 主语（授权核心单实现）。
  const all = await loadMergedCatalog(deps.pool, deps.org)
  // 部门可见（P2 Task 4 接线）：与 visibleRows 同一守卫——sample 不得比 search 多看一行。
  const deptCtx = await deptContextIfOwned(deps.pool, deps.requester.tenantId, deps.requester, all)
  const catalog = visibleMetrics(all, deps.requester, deps.adoptedSources, deptCtx)
  const toolArgs = typeof args.args === 'object' && args.args !== null && !Array.isArray(args.args)
    ? args.args as Record<string, unknown> : {}
  // 数据范围门（spec 2026-11-10）：与 /query 同一份 plan；sample 也不能绕过范围。
  const scopeMode = scopeModeOf(process.env)
  let scopePlan: ReturnType<typeof buildScopePlan> | undefined
  if (scopeMode !== 'off') {
    const metric = catalog.find((m) => m.id === metricId)
    if (metric !== undefined) {
      try {
        const effective = await loadEffectiveScopes(deps.pool, deps.org, deps.requester)
        const plan = buildScopePlan(metric, effective, deps.org, deps.requester, scopeMode)
        if (scopeMode === 'shadow') {
          console.warn(JSON.stringify({
            event: 'data_scope_shadow', org: deps.org, userId: deps.requester.userId,
            metricId, tool: 'sample_dimension_values', filters: plan.filters,
            denial: plan.denial, applied: plan.applied,
          }))
        } else {
          scopePlan = plan
        }
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e)
        if (scopeMode === 'enforce') return denied('range_denied', 'scope_unavailable', metricId)
        console.warn(JSON.stringify({
          event: 'data_scope_unavailable', org: deps.org, metricId, error: detail,
        }))
      }
    }
  }
  const core = authorizeCore(catalog, deps.requester, metricId, toolArgs, all, [], scopePlan)
  if (!core.ok) return denied(core.reason, core.detail, metricId)
  const grain = core.metric.groupBy.split(',').map((d) => d.trim()).filter((d) => d !== '')
  if (!grain.includes(dimension) || !IDENT_RE.test(dimension)) {
    return denied('bad_param', `unknown_dimension:${dimension}`, metricId)
  }
  const q = typeof args.q === 'string' && args.q !== '' ? `%${args.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null
  // ★ 外层别名不得与内层列名相撞（#991）。内层 select 的固定度量列名就叫 `value`
  //   （buildSelectSql 给 expression 的别名），而本查询原先把维度别名也起成 `value` ⇒
  //   `group by value` 被 PG 解析为**输入列** t.value（PG 在别名与输入列同名时优先输入列），
  //   于是维度列既不在 GROUP BY 也不在聚合里 ⇒ 真库执行必炸
  //   `column "t.<dim>" must appear in the GROUP BY clause or be used in an aggregate function`。
  //   同源次生错：`where value like '%q%'` 过滤的是**度量值**而非维度值。
  //   修法三条：①维度列一律写原名（不带别名）；②输出别名改 `dim_value`（不与内层任何列名相撞）；
  //   ③ORDER BY 用列位号（2=count desc, 1=维度 asc），彻底不与列名/别名争解析。
  const sql = `select ${dimension} as dim_value, count(*) as n from ( ${core.inner} ) t`
    + (q !== null ? ` where cast(${dimension} as text) like ${sqlQuote(q)}` : '')
    + ` group by ${dimension} order by 2 desc, 1 limit ${limit}`
  const r = await deps.wh(sql)
  // 响应保证 ≤50（spec §5「行数≤50」）：SQL LIMIT 之外响应侧再截一次（工程保护，防执行器不守约）。
  const values = r.rows.slice(0, limit).map((row) => ({ value: row[0], n: Number(row[1] ?? 0) }))
  return {
    payload: { status: 'ok', metricId, dimension, values, truncated: values.length === limit, limit },
    isError: false, auditMetricId: metricId, auditRowCount: values.length,
  }
}
