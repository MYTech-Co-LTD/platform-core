// query-service.ts — 三通道**唯一**的执行入口。
//
// 通道差别到 Requester 为止：拿到 Requester 之后，会话/PAT/企微走的是同一条路径。
// 审计在**所有**结局都写（spec §5 约束 7）——包括被拒与出错，否则「为什么被拒」查不出来。
import type { Pool } from 'pg'
import { MAX_QUERY_ROWS, authorize, sqlQuote, visibleMetrics, type DenyReason, type Requester, type SlicingSpec } from './authz'
import { deptContextIfOwned } from './metric-visibility'
import { loadMergedCatalog } from './metric-store'
import { maskingAuditOf, writeAudit, type MaskingAudit, type ScopeAudit } from './audit-store'
import { analystPool, DATA_WAREHOUSE_UNCONFIGURED, runWarehouseSql, warehousePool } from './warehouse'
import { decorateWithLabels, loadDimensionLookup, type DimensionLookup } from './dimension-labels'
import { buildScopePlan, loadEffectiveScopes, scopeModeOf, type DataScopePlan } from './scope'
import { cacheGet, cacheKey, cacheSet } from './result-cache'
import { dataVersionOf } from './data-version'
import { singleFlight } from './single-flight'

/** 湖 ETag 竞态的**窄匹配**（#452 定案 spec §3.1：宁可漏判也不误判——只认这一形状，
 *  不扩大到一般 5xx/超时；那类由 statement_timeout / job retry 语义管）。 */
const LAKE_RACE_RE = /ETag on reading file/
/**
 * 新鲜度查询（spec §10.2）：load_log 最新一次**成功**物化的 materialized_at。
 * 同仓池上的一条主键级聚合——问数执行池就是仓（DATA_WAREHOUSE_URL），单跳；
 * 物化侧只写 status='ok' 行（materialize.sh，spec §10.1），这里也只认 ok。
 * drill.ts 共用：明细读面的 data_as_of 与主计划同一条 as-of 查询，不再各写一份 SQL。
 */
export const DATA_AS_OF_SQL = "select max(materialized_at) as data_as_of from data.load_log where status='ok'"
/**
 * data_as_of 呈现（spec §10.6）：不回裸 Date（JSON 序列化成 UTC ISO 串，模型/人都要自己换算），
 * 服务端格式化成**北京时间**确定性字符串 `YYYY-MM-DD HH:mm:ss +08:00`。Intl（Node 22+ full-ICU）
 * 按 IANA Asia/Shanghai 取钟点；en-CA 恰好给 YYYY-MM-DD 日期序；时:分:秒 hour12:false（午夜=00）。
 * +08:00 后缀硬编码：Asia/Shanghai 恒定正八区（无夏令时），偏移不会漂。
 */
const DATA_AS_OF_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
})
const DATA_AS_OF_TIME_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})
/** timestamptz（node-pg 回 Date）→ `YYYY-MM-DD HH:mm:ss +08:00`（spec §10.6 呈现定案）。drill.ts 共用。 */
export function formatDataAsOf(v: Date): string {
  return `${DATA_AS_OF_DATE_FMT.format(v)} ${DATA_AS_OF_TIME_FMT.format(v)} +08:00`
}

// ── 新鲜度链路面（spec §10.7.3/§10.7.4）：watermark → 状态转译 → 固定展示行 ──────────────

/** 新鲜度状态（spec §10.7.3）：水位距今天的业务转译；unknown = 没有 sla 可判（不捏造）。 */
export type FreshnessStatus = 'normal' | 'late' | 'alert' | 'unknown'

/** 水位查询（spec §10.7.3）：freshness_relations 各关系在 load_log 上 min(max_bizday)（木桶
 *  短板）+ 同一批 ok 行的最新物化时刻（固定行的 {t} 用）。status='ok' 且 relation 非空——
 *  旧「仓级」行（relation NULL）是历史，不进水位（spec §10.7.2）。关系字面量经 sqlQuote
 *  内联（值是服务端 sync 物化的关系名， quoting 与授权核心同一把尺）。
 *
 *  🔴 **2026-10-18 订正（issue #844）：先按关系取「最新一行」，再跨关系取 min。**
 *  `data.load_log` 是**追加式**的（每次物化按关系插一行）⇒ 原来直接
 *  `min(max_bizday) ... where relation in (...)` 取的是**历史上最差那一次**，不是当前水位：
 *  实测 outbound 三关系 45 行历史 / 15 次物化，报 10-14 而真实水位 10-16，且偏差随历史增长
 *  **只增不减**（`min` 只会往回走）⇒ 固定行永久显示「比平时慢了」。
 *  行业口径：水位是**当前指针**（dbt source freshness 用 max(loaded_at_field)、Dagster
 *  FreshnessPolicy 依据最近一次 materialization、Flink watermark 是分区级事件时间进度）；
 *  指标级用 min（木桶/最弱环）本身是对的 —— 前提是喂进去的是**每个关系的当前水位**。
 */
const WATERMARK_SQL_HEAD =
  "with latest as (select distinct on (relation) relation, max_bizday, materialized_at"
  + " from data.load_log where status = 'ok' and relation in ("

/** 见上：先闭合 `relation in (...)` 的括号（`HEAD` 以 `in (` 结尾），再闭合 CTE 并跨关系取木桶短板。 */
const WATERMARK_SQL_TAIL =
  ") order by relation, materialized_at desc)"
  + " select min(max_bizday)::text as watermark, max(materialized_at) as materialized_at from latest"

/** 水位 SQL（先按关系取最新一行，再跨关系取木桶短板——#844 订正语义）。唯一拼装点，
 *  metrics 级消费方（query-service 本体）与 toolbox 的 health.ts 都从这里取。 */
export function watermarkSqlFor(relations: readonly string[]): string {
  return `${WATERMARK_SQL_HEAD}${relations.map((r) => sqlQuote(r)).join(', ')}${WATERMARK_SQL_TAIL}`
}

/** 北京时间 ISO 形态（spec §4 audit.ts 示例同区）：`YYYY-MM-DDTHH:mm:ss+08:00`。 */
export function formatAuditTs(v: Date): string {
  return `${DATA_AS_OF_DATE_FMT.format(v)}T${DATA_AS_OF_TIME_FMT.format(v)}+08:00`
}

/** 水位的日历形状（watermark 列经 ::text 出来必须是 `YYYY-MM-DD`；坏形状宁可缺席不外递）。 */
const WATERMARK_RE = /^\d{4}-\d{2}-\d{2}$/

const DAY_MS = 86_400_000

/** `YYYY-MM-DD` → 该日历日（UTC 零点）的 ms——水位差是**日历量**，不吃时区钟点。 */
const dayMsOf = (iso: string): number => {
  const [y, m, d] = iso.split('-').map(Number)
  return Date.UTC(y, (m ?? 1) - 1, d ?? 1)
}

/**
 * 水位 → 状态（spec §10.7.3：水位 ≥ 今天-sla ⇒ normal；< 且 ≥ 今天-sla-2 ⇒ late；更早 ⇒ alert）。
 * 纯函数：today 由调用方注入（Asia/Shanghai 的今天，`YYYY-MM-DD`）——测试不必改时钟。
 * 水位在未来/当天（差值 ≤ 0）按 normal：源端「今天已有部分天」是合法形态，不是迟到。
 */
export function freshnessStatusOf(watermark: string, slaDays: number, today: string): FreshnessStatus {
  const lateBy = (dayMsOf(today) - dayMsOf(watermark)) / DAY_MS - slaDays
  if (lateBy <= 0) return 'normal'
  if (lateBy <= 2) return 'late'
  return 'alert'
}

/** 北京的今天（`YYYY-MM-DD`）——水位的业务日基准（复用 §10.6 的 en-CA 上海格式器）。 */
export function beijingTodayOf(now: Date = new Date()): string {
  return DATA_AS_OF_DATE_FMT.format(now)
}

/** 指标行的新鲜度投影（移动卡片徽标消费；`unknown` 时视图层字段缺席——不捏造）。 */
export interface MetricFreshnessFace {
  status: FreshnessStatus
  /** 水位日（`YYYY-MM-DD`）；无自动水位/查不到 = null。 */
  watermark: string | null
}

/** 新鲜度面的输入行形状（`MetricRow` 的最小结构面——不拖整个存储行进来）。 */
export interface FreshnessFaceRow {
  id: string
  slaDays: number | null
  freshnessRelations: readonly string[] | null
}

/**
 * 指标集的新鲜度面（spec 2026-11-01 §10.4.2 新鲜度徽标的**读侧**；判据与 §10.7.3 同一份：
 * `watermarkSqlFor` + `freshnessStatusOf`，不另写第二套）。
 *
 * 为什么按「关系集」分组：词表页一次 N 条指标，而水位查询是**按关系集**算的——同组
 * 指标（同一批源关系的 L1）共享一次 load_log 查询，逐条查会把 load_log 打穿。
 * sla 缺席 / 关系集空（L2 行恒此形态）= `unknown`；声明了关系但 load_log 无 ok 行
 * （从没物化过/断流）也 = `unknown`——「没水位」与「水位迟到」可辨（§10.7.3 同口径），
 * 徽标上「未知」渲染成灰而不是红（红只留给 `alert`：有水位且确证超 SLA）。
 */
/** 水位执行器的最小结构面（pg Pool 的 query 重载全集太重；真池/假池都按这个面注入）。 */
export interface FreshnessExecutor {
  query(sql: string): Promise<{ rows: Record<string, unknown>[] }>
}

export async function freshnessFaceFor(
  pool: FreshnessExecutor, rows: readonly FreshnessFaceRow[], today: string,
): Promise<Map<string, MetricFreshnessFace>> {
  const unknownFace: MetricFreshnessFace = { status: 'unknown', watermark: null }
  const out = new Map<string, MetricFreshnessFace>()
  /** 关系集键（排序去重后 join）→ 该集的指标 id 列表 */
  const sets = new Map<string, { rels: string[]; ids: string[] }>()
  for (const r of rows) {
    // 显式标注（scripts/checkJs 教训同源）：三元假分支的裸 `[]` 会被推成 never[]
    const rels: string[] = Array.isArray(r.freshnessRelations)
      ? [...new Set(r.freshnessRelations)].sort()
      : []
    if (r.slaDays === null || r.slaDays === undefined || rels.length === 0) {
      out.set(r.id, unknownFace)
      continue
    }
    const key = rels.join('\n')
    const entry = sets.get(key) ?? { rels, ids: [] }
    entry.ids.push(r.id)
    sets.set(key, entry)
  }
  await Promise.all([...sets.keys()].map(async (key) => {
    const set = sets.get(key)
    if (set === undefined) return
    // ★ fail-open（spec §10.7.3 F1 同款纪律）：load_log 表缺席/旧形状/任何查询错误都只降级成
    //   unknown——新鲜度是词表页的**附加面**，它坏了不能反噬 GET /metrics 本身。
    let value: string | null = null
    try {
      const wm = await pool.query(watermarkSqlFor(set.rels))
      value = typeof wm.rows[0]?.watermark === 'string' && WATERMARK_RE.test(wm.rows[0].watermark)
        ? (wm.rows[0].watermark as string)
        : null
    } catch {
      value = null
    }
    for (const id of set.ids) {
      const sla = rows.find((r) => r.id === id)?.slaDays ?? null
      out.set(id, value === null || sla === null
        ? unknownFace
        // 共享同一关系集的指标 slaDays 可能不同 ⇒ 逐 id 算状态（status 是「水位 vs 各自 sla」）
        : { status: freshnessStatusOf(value, sla, today), watermark: value })
    }
  }))
  return out
}

/**
 * 人话日期（spec §10.7.4 固定行的 {d}）：`YYYY-MM-DD` → `M月D日`。不给 ISO——固定行的
 * 硬约束是行内零工程术语、零换算负担，日期按人读的说法给。
 */
export function formatHumanDay(iso: string): string {
  const [, m, d] = iso.split('-')
  return `${Number(m)}月${Number(d)}日`
}

/** 更新钟点（固定行的 {t}）：timestamptz → `MM-DD HH:mm`（北京时间，复用 §10.6 的格式化器）。 */
function formatMatClock(v: Date): string {
  return `${DATA_AS_OF_DATE_FMT.format(v).slice(5)} ${DATA_AS_OF_TIME_FMT.format(v).slice(0, 5)}`
}

/**
 * 固定展示行（spec §10.7.4，ec16eeb 订正版）：服务端按状态拼**业务大白话**，模型原样附在答案
 * 末尾。硬约束：行内不出现任何工程术语（承诺/水位/物化/业务日/T+N 一律不许出现）——
 * sla_days 只驱动 normal/late 的判定，不出现在任何用户可见文案里。
 *
 * `today`（Asia/Shanghai 的今天，`YYYY-MM-DD`，与 freshnessStatusOf 同一注入法）只服务
 * normal 分支的**当日部分天**变体（fix round 2）：水位恰为今天 ⇒ 该日还没过完（零售 tick
 * 的当日分区是部分天），「该日数据完整」是错误陈述 ⇒ 改口「今日数据仍在累计中」。
 * 状态判定不受影响（d=0 ≤ sla 恒 normal）；过去日期维持「该日数据完整」逐字不变。
 * late/alert 不会撞上水位=今天（d=0 对任何 sla ≥ 0 都判 normal），无需变体。
 */
export function freshnessLineOf(
  status: FreshnessStatus, watermark: string, materializedAt: Date | null, today: string,
): string {
  switch (status) {
    case 'normal': {
      const dayNote = watermark === today ? '今日数据仍在累计中' : '该日数据完整'
      return `📅 数据已更新至 ${formatHumanDay(watermark)}（${dayNote}）｜更新于 ${materializedAt === null ? '' : formatMatClock(materializedAt)}`
    }
    case 'late':
      return `📅 数据已更新至 ${formatHumanDay(watermark)}，比平时慢了，还在处理中`
    case 'alert':
      return `📅 数据更新停在 ${formatHumanDay(watermark)}，可能有问题，我们正在检查`
    case 'unknown':
      return '📅 数据更新情况未知'
  }
}

/**
 * 词表行的新鲜度关系集（**防坏形状归一**：只认非空字符串、保序去重；jsonb 落库值理论上恒是
 * sync 物化的字符串数组，但读侧不信任存储形状——坏值宁可判成「无链路」（字段缺席），
 * 不让垃圾进 SQL。空集 = 无自动水位，三字段全缺席。
 */
export function freshnessRelationsOf(row: { freshnessRelations?: string[] | null }): string[] {
  const out: string[] = []
  for (const r of Array.isArray(row.freshnessRelations) ? row.freshnessRelations : []) {
    if (typeof r === 'string' && r !== '' && !out.includes(r)) out.push(r)
  }
  return out
}
/** 退避：写入是原子 PUT，撞上时新文件多半已就绪，~1s 后重试恰一次足够（spec §3.1）。 */
const LAKE_RACE_RETRY_DELAY_MS = 1_000

/** drill.ts 共用：竞态窄匹配的判定出口（LAKE_RACE_RE 经此间接导出，正则本体不外泄）。 */
export function isLakeRaceError(err: unknown): boolean {
  return LAKE_RACE_RE.test(err instanceof Error ? err.message : String(err))
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * 湖 ETag 竞态的统一处置（#452 定案 A）：撞重写窗 ⇒ 退避 ~1s 重试恰一次。
 * 本通路全为只读 SELECT，天然幂等。runQuery 与 runDetailQuery 共用 ⇒ 重试纪律只有一份。
 */
export async function execWithLakeRaceRetry(
  exec: () => Promise<{ columns: string[]; rows: unknown[][] }>,
  delayMs: number,
): Promise<{ result: { columns: string[]; rows: unknown[][] }; retried: boolean }> {
  try {
    return { result: await exec(), retried: false }
  } catch (err) {
    if (!isLakeRaceError(err)) throw err
    await sleep(delayMs)
    return { result: await exec(), retried: true }
  }
}

/** 见 Interfaces 块：命名出来，供 T6 的 RouteCtx 与 T8/T9 的 deps 共同引用。 */
export type SqlExecutor = (sql: string) => Promise<{ columns: string[]; rows: unknown[][] }>

export interface QueryDeps {
  pool: Pool
  /** 缺省 = 真仓库（惰性连接）。测试注入假执行器。 */
  execute?: SqlExecutor
  /** 湖 ETag 竞态重试的退避毫秒数（缺省 1000）。测试注入 0 免等待。 */
  raceRetryDelayMs?: number
  /**
   * 维度名称解析（issue #857）：缺省走真仓库池现取（品牌 seed + 门店最新快照）。
   * 返回 `null` = 该次查询不做名称解析（维度缺席/失败）——名称列缺席，主查询照常交付。
   * 测试可注入固定快照，免去建维表夹具。
   */
  dimensionLookup?: () => Promise<DimensionLookup | null>
  /**
   * 本租户**已接入的源**（宿主投影 `TENANT_SOURCES`；计划 5）。
   *
   * **必填**（不是可选 + 默认空集）：本函数是 `query_metric` 的解析路径，不裁源就等于放行
   * 「agent 记住 id ⇒ 硬编码绕过」那条路（spec §3⑧：只装裁剪这一道本来就不够，但少了它更糟）。
   * 两个来源：路由（`routes/query.ts` / `routes/mcp.ts`）直接读投影；agent loop 把自己的
   * `deps.adoptedSources` 透传下来（同一份事实，不再读一次投影）。
   */
  adoptedSources: ReadonlySet<string>
  /** 审计工具名（分析师面 / MCP legacy 面 = 被调工具名；HTTP/chat 不带 ⇒ 审计 tool 列 null）。 */
  tool?: string
  /**
   * 辅助读执行器（data_as_of / 水位 / 维度名称解析）。缺省 = 仓写池（现状行为）。
   * 分析师面注入只读池执行器 ⇒ 主计划与辅助读**全部**只读（计划决策 D5）。
   */
  warehouseExec?: SqlExecutor
}

export interface QueryOk {
  status: 'ok'; subject: string; metricId: string
  columns: string[]; rows: unknown[][]; truncated: boolean
  /** 本次执行的授权计划 SQL（授权确定性：同参数同 SQL）。信封 query 节的来源（spec §4）。 */
  sql?: string
  /** 审计回执（writeAudit returning）：信封 audit 节 = {id, ts}，可独立核对 data.query_audit。 */
  audit?: { id: number; ts: string }
  /**
   * 合计值（spec §8.4 修订二：`total` 字段 = 合计值，#699 的布尔标记已废——同日契约变更）。
   * 两种在场方式：**自动伴随**（totalable 指标的任何查询，plan.totalSql 执行结果）与
   * **显式合计**（`args.total === true`，恒单行 `columns:['total']`，`truncated` 恒 false）。
   * 数值经 node-pg 常以 numeric 字符串回（与 rows 同源）；空集合计为 null。缺省 = 不可加
   * 指标（比率/去重计数）不出该字段——「没有合计」必须可辨，模型不得跨行求和。
   */
  total?: string | number | null
  /**
   * 新鲜度面（spec §10.2）：仓库 load_log 最新一次成功物化的 materialized_at。
   * 呈现为**北京时间确定性字符串** `YYYY-MM-DD HH:mm:ss +08:00`（spec §10.6：服务端
   * Intl 格式化，不教模型换算）。load_log 缺席/空 ⇒ **字段缺席**——「新鲜度
   * 未知 ≠ 捏造」，消费方（汇报纪律，spec §10.4）必须把缺席如实转述为「数据截止未知」。
   */
  data_as_of?: unknown
  /**
   * 新鲜度水位（spec §10.7.3）：freshness_relations 各关系在 load_log 上 min(max_bizday)
   * （木桶短板），`YYYY-MM-DD`。链路未声明（L2 行 / L1 未声明 sources）或水位缺失 ⇒
   * **三字段全缺席**——「未知 ≠ 捏造」，不凭空造一个日期。
   */
  watermark?: string
  /** 水位的业务转译（spec §10.7.3）：≤sla normal / ≤sla+2 late / 更早 alert / 无 sla 可判 unknown。 */
  freshness_status?: FreshnessStatus
  /**
   * 服务端预拼的**固定展示行**（spec §10.7.4 业务大白话模板）：模型**原样**附在答案末尾、
   * 单独一行、不混入正文、不改写。预拼 = 消灭 flash 级模型的格式遵从风险。
   */
  freshness_line?: string
  /**
   * 该指标来源的最新物化时间（P4-1：`YYYY-MM-DD HH:mm`，北京时间）。与上面三字段同进同出（同一行里带出）：
   * 报表页头的「数据更新 / 最近查询」用它，不为它另发请求。
   */
  materialized_at?: string
  /**
   * 值级脱敏面（spec §5.3，P2 T2）：本响应中生效的「列 → 记号」（`round:1000` / `nullify`；
   * 整值掩码键为 `<value>`）。**仅当有掩码实际生效才在场**（空则不出现该键，与
   * `total?` / `freshness_*?` 同风格——缺席 = 原值）。消费方据此如实说明「这个数是脱敏后的」，
   * 不得当精确值转述；记号与 SQL 里实际展开的掩码一一对应（授权层同一份 applied 透传）。
   */
  masking?: Record<string, string>
  /** 结果来自进程内缓存（R4）：只用于观测，语义同真跑。 */
  cached?: true
}
export interface QueryDenied {
  status: 'denied'; metricId: string
  reason: DenyReason | 'unauthenticated'; detail?: string
}
export interface QueryError {
  status: 'error'; metricId: string
  // warehouse_transient（#452 定案 §3.2）：湖 ETag 竞态重试仍撞——「活跃写入窗内的暂时性
  // 读冲突，等几秒重试大概率成功」，不是仓库坏了；detail 保留 DuckDB 原文供排障。
  reason: 'warehouse_unconfigured' | 'warehouse_transient' | 'warehouse_error'; detail: string
}
export type QueryOutcome = QueryOk | QueryDenied | QueryError

// 同请求内并发去重（R4）：键 = 主/合计计划 SQL + 数据版本。只在真执行器（可缓存）路径使用。
type FlightAgg = { columns: string[]; rows: unknown[][]; retried: boolean }
const mainFlight = new Map<string, Promise<FlightAgg>>()
const totalFlight = new Map<string, Promise<string | number | null | undefined>>()

export async function runQuery(
  deps: QueryDeps,
  org: string,
  requester: Requester | null,
  metricId: string,
  args: Record<string, unknown>,
  slicing?: SlicingSpec,
): Promise<QueryOutcome> {
  // 数据范围判定（spec 2026-11-10 §5.4）：在下方的 scope 计算处赋值；audit 闭包读它。
  // shadow 也落（查询没被裁），——对照期要能按人/按指标聚合「本来会裁成什么样」。
  let scopeAudit: ScopeAudit | null = null
  // R4 p95 基线：审计行补墙钟耗时（旧行 NULL，不猜）。
  const startedAt = Date.now()
  const audit = (
    verdict: 'ok' | 'denied' | 'error', reason: string | null, rowCount: number | null,
    // 值级脱敏审计（spec §4.4 / §4.4.1 三态）：只有真的展开过掩码才带记录；未展开传 **null**（不是 {}）。
    // 被拒/出错/未认证一律 null——查询没在掩码下执行过，「看过原值还是掩码值」无从谈起。
    masking: MaskingAudit | null,
  ) => writeAudit(deps.pool, {
    // 隔离键 `org` 就是审计里的主体值——**同一列**（见 T1 的 001_init.sql 注记）。
    // 值取 `org` 形参（= 路由传进来的 `identity.orgId`，宿主注入的权威值），
    // **不是** `requester.orgId`——那是通道解析出来的；生产上两者同值，但隔离键必须认宿主那一份。
    org,
    durationMs: Date.now() - startedAt,
    userId: requester?.userId ?? '(anonymous)',
    channel: requester?.channel ?? 'session',
    keyId: requester?.keyId ?? null,
    // 会话键只来自身份解析（企微通道的 x-session-id）；没有就落 NULL，绝不按时间猜。
    sessionId: requester?.sessionId ?? null,
    metricId,
    params: args,
    rowCount,
    verdict,
    reason,
    masking,
    scopePlan: scopeAudit,
    scopeDenial: scopeAudit?.denial ?? null,
    ...(deps.tool !== undefined ? { tool: deps.tool } : {}),
  })

  if (!requester) {
    await audit('denied', 'unauthenticated', null, null)
    return { status: 'denied', metricId, reason: 'unauthenticated' }
  }

  // 辅助读执行器（缺省 = 仓写池 = 现状行为）；主计划/合计仍走 deps.execute ?? 真写池（既有语义）。
  const whExec = deps.warehouseExec ?? ((sql: string) => runWarehouseSql(warehousePool(), sql))

  // 词表 = L1（平台）∪ L2（本 org）——**合并加载器**，与 `GET /metrics`/MCP/chat 同一落点
  // （T8 评审 C1：这里曾用只回本 org 的加载器 ⇒ 平台指标在 /query 上 403「未声明」，
  //  而 console 把它列了出来——同一 id 在两条通道上胜负相反且无任何可观测信号）。
  //
  // ★ 裁剪（scope **与** 源维度）**必须在 authorize 之前**（计划 5 §3⑧ 把裁剪收口在
  //   `visibleMetrics` 一处，本文件不自建第二份判定）：
  //   · 未接入源的指标被裁掉 ⇒ `authorize` 看到的是「这个词表里没有这个 id」⇒
  //     `metric_not_declared`（看不见，不是报错，与约束 3 一致）。硬编码 id 也绕不过。
  //   · **顺带**把 scope 不够的指标的 reason 也从 `metric_not_authorized` 变成
  //     `metric_not_declared`：另外三条消费面（GET /metrics、MCP tools/list、chat 的
  //     list_metrics）**本来就**看不见它，只有 /query 会回「存在但你没权限」——那是个存在性
  //     探针，与三条面自相矛盾。`authorize` 自身的 `metric_not_authorized` 分支未变
  //     （authz.test.ts C2 仍钉着它：它是本核心的契约，只是消费面在它之前已把词表收窄）。
  // 全量 catalog 同时供两个用途：① 裁剪出可见集（问数面）；② 掩码按列解析的输入。
  // ② 刻意用**未裁剪**的：掩码只减信息，用看不见的行上的掩码掩自己 = fail-closed。
  const allMetrics = await loadMergedCatalog(deps.pool, org)
  // 部门可见（P2 Task 4 接线）：词表含归属行才加载 ctx（懒加载）；tenantId 来自 requester
  // （requesterOf 注入的租户数字 id）。无归属行/无 tenantId ⇒ undefined ⇒ owned 行隐藏（fail-closed）。
  const deptCtx = await deptContextIfOwned(deps.pool, requester.tenantId, requester, allMetrics)
  const catalog = visibleMetrics(allMetrics, requester, deps.adoptedSources, deptCtx)
  // 数据范围门（spec 2026-11-10）：off 不裁；shadow 只记录；enforce 传入 authorize。
  const scopeMode = scopeModeOf(process.env)
  let scopePlan: DataScopePlan | undefined
  if (scopeMode !== 'off') {
    const metric = catalog.find((m) => m.id === metricId)
    if (metric !== undefined) {
      try {
        const effective = await loadEffectiveScopes(deps.pool, org, requester)
        const plan = buildScopePlan(metric, effective, org, requester, scopeMode)
        scopeAudit = {
          mode: scopeMode, applied: plan.applied, filters: [...plan.filters], denial: plan.denial,
        }
        if (scopeMode === 'shadow') {
          console.warn(JSON.stringify({
            event: 'data_scope_shadow', org, userId: requester.userId, metricId,
            filters: plan.filters, denial: plan.denial, applied: plan.applied,
          }))
        } else {
          scopePlan = plan
        }
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e)
        if (scopeMode === 'enforce') {
          scopeAudit = { mode: 'enforce', applied: [], filters: [], denial: 'scope_unavailable' }
          await audit('denied', 'range_denied:scope_unavailable', null, null)
          return { status: 'denied', metricId, reason: 'range_denied', detail: 'scope_unavailable' }
        }
        console.warn(JSON.stringify({ event: 'data_scope_unavailable', org, metricId, error: detail }))
      }
    }
  }
  const authz = authorize(catalog, requester, metricId, args, allMetrics, slicing, scopePlan)
  if (!authz.ok) {
    await audit('denied', authz.reason, null, null)
    return { status: 'denied', metricId, reason: authz.reason, detail: authz.detail }
  }

  // 结果缓存（R4）：键 = 计划 SQL + 本租户数据版本（封版/月文件一变即失效），只在**真执行器**
  // 上启用（测试注入 `deps.execute` 时不缓存，保证调用次数断言确定——与 drill 同一条纪律）。
  // 缓存只替代「仓库执行 + 维度名装饰」这一步；鉴权、参数校验、审计、新鲜度每次照走。
  const cacheable = deps.execute === undefined
  const dataVer = cacheable ? await dataVersionOf(analystPool()).catch(() => '') : ''
  const mainKey = cacheable ? cacheKey(authz.plan.sql, '', dataVer) : ''

  // 湖 ETag 竞态（#452 定案 A）：tick 在上海 08:00–24:00 每 5 分钟重写当天 cur/prev 两个分区，
  // 任意时刻的读可能撞上重写窗 ⇒ 咽喉处退避 ~1s 重试**恰一次**（本通路全为只读 SELECT，天然幂等）。
  // 重试成功也把 `lake_race_retry` 写进审计 reason——那是 spec §3.5「重试是否长期够用」的数据源。
  // 自动伴随（spec §8.4）的 totalSql 是同一条通道上的第二只读查询 ⇒ 共用同一套竞态处置。
  // 处置本体已提为模块级 `execWithLakeRaceRetry`（drill 的明细读面共用 ⇒ 重试纪律只有一份）；
  // 这里只留两件本地事：绑定执行缝（deps.execute 测试缝 / 真仓池）与把 retried 累计进审计标志。
  const execOnce = (sql: string) =>
    deps.execute ? deps.execute(sql) : runWarehouseSql(warehousePool(), sql)
  const race = (sql: string) =>
    execWithLakeRaceRetry(() => execOnce(sql), deps.raceRetryDelayMs ?? LAKE_RACE_RETRY_DELAY_MS)
  let result: { columns: string[]; rows: unknown[][] }
  let raceRetried = false
  // raceRetried 需要在多处累计（主计划 + totalSql）：小 helper 把 retried 并进本地标志。
  const execWithRaceRetry = async (sql: string) => {
    const r = await race(sql)
    if (r.retried) raceRetried = true
    return r.result
  }
  const toError = async (err: unknown): Promise<QueryError> => {
    const detail = err instanceof Error ? err.message : String(err)
    const reason =
      detail === DATA_WAREHOUSE_UNCONFIGURED ? 'warehouse_unconfigured'
      : isLakeRaceError(err) ? 'warehouse_transient'
      : 'warehouse_error'
    await audit('error', reason, null, null)
    return { status: 'error', metricId, reason, detail }
  }

  // 命中缓存 ⇒ 连维度名装饰一并复用（存的是**装饰后**的结果）；未命中 ⇒ 执行 + 装饰 + 回填。
  type CachedAgg = { columns: string[]; rows: unknown[][]; retried: boolean }
  let fromCache = false
  const cachedMain = mainKey === '' ? null : cacheGet<CachedAgg>(mainKey)
  if (cachedMain !== null) {
    result = { columns: cachedMain.columns, rows: cachedMain.rows }
    if (cachedMain.retried) raceRetried = true
    fromCache = true
  } else {
    // 执行 + 装饰 + 回填缓存收进一个闭包：它同时是「单飞」的执行体（并发同键只跑一次）。
    const loadMain = async (): Promise<CachedAgg> => {
      const r = await execWithRaceRetry(authz.plan.sql)
      // 维度名称解析（issue #857）：事实表只存键，名称在**展示层**贴——把 `brand_name` 插在
      // `system_book` 之后、`branch_name` 插在 `branch_num` 之后，**原 key 保留**（可追溯/可下钻）。
      // 只作用于明细行：`args.total` 的单行 `['total']` 没有键列，天然跳过。
      // 维度缺席/查询失败 ⇒ 名称列缺席，主查询照常交付（fail-soft，与新鲜度面同一姿态）。
      // 走真仓库池而非 `deps.execute`：后者是主计划 SQL 的测试缝，假执行器认不得这两条小查询。
      const lookup = await (deps.dimensionLookup ?? (() => loadDimensionLookup(whExec)))()
      const decorated = lookup === null ? r : decorateWithLabels(r, lookup)
      const value: CachedAgg = { columns: decorated.columns, rows: decorated.rows, retried: raceRetried }
      if (mainKey !== '') cacheSet(mainKey, value)
      return value
    }
    let main: CachedAgg
    try {
      main = mainKey === '' ? await loadMain() : await singleFlight(mainFlight, mainKey, loadMain)
    } catch (err) {
      return await toError(err)
    }
    result = { columns: main.columns, rows: main.rows }
    if (main.retried) raceRetried = true
  }

  // 自动伴随（spec §8.4）：plan.totalSql 在场 ⇒ 再执行合计计划，把值附到响应 total 字段。
  // sum() 对空集也回一行（NULL）⇒ rows[0][0] 即值；合计失败与主查询同一错误面（warehouse_*）。
  let totalValue: string | number | null | undefined
  if (authz.plan.totalSql !== undefined) {
    const totalKey = cacheable ? cacheKey(authz.plan.totalSql, '', dataVer) : ''
    const cachedTotal = totalKey === '' ? null : cacheGet<{ value: string | number | null }>(totalKey)
    if (cachedTotal !== null) {
      totalValue = cachedTotal.value
    } else {
      const loadTotal = async (): Promise<string | number | null | undefined> => {
        const t = await execWithRaceRetry(authz.plan.totalSql!)
        const v = (t.rows[0]?.[0] as string | number | null | undefined) ?? null
        if (totalKey !== '') cacheSet(totalKey, { value: v })
        return v
      }
      try {
        totalValue = totalKey === '' ? await loadTotal() : await singleFlight(totalFlight, totalKey, loadTotal)
      } catch (err) {
        return await toError(err)
      }
    }
  }

  // 新鲜度面（spec §10.2）：主计划（与自动合计）执行成功后，同仓池补一条主键级查询。
  // 表缺席/空表/仓库未配/任何失败 ⇒ **字段缺席**——「新鲜度未知 ≠ 捏造」，且缺账绝不
  // 反噬主查询（try/catch 包死，不是 error 出口）。直接走真仓库池：deps.execute 是主计划
  // SQL 的测试缝，假执行器认不得这条 SQL；生产路径（不注入 execute）本来就是这条池。
  let dataAsOf: unknown
  try {
    const fresh = await whExec(DATA_AS_OF_SQL)
    const v = fresh.rows[0]?.[0]
    // timestamptz 经 node-pg 回 Date——在此处换成北京时间字符串（spec §10.6）；
    // 非预期形状（不该发生）宁可缺席也不把坏值递出去。
    if (v instanceof Date) dataAsOf = formatDataAsOf(v)
  } catch {
    // load_log 缺席 / 仓库未配 ⇒ data_as_of 缺席（新鲜度未知，主查询结果照常交付）
  }

  // 新鲜度链路面（spec §10.7.3/§10.7.4）：指标声明了 freshness_relations 才查——关系集上的
  // min(max_bizday)（木桶短板）+ 服务端按 sla_days 状态转译 + 预拼固定展示行。缺链路
  // （L2 行 / 未声明 sources）、水位缺失（无对应 relation 行）、load_log 还是旧形状
  // （materialize 未升级，列不在 ⇒ 查询报错）⇒ 三字段**全缺席**——未知 ≠ 捏造，且缺账
  // 绝不反噬主查询（try/catch 包死，同 data_as_of）。metric 从已加载的合并词表取（同一行
  // 已过授权与裁剪，这里只是把它的链路声明读出来）。
  let freshnessFace:
    | { watermark: string; freshness_status: FreshnessStatus; freshness_line: string; materializedAt: string }
    | undefined
  const metricRow = catalog.find((m) => m.id === metricId)
  const relations = metricRow === undefined ? [] : freshnessRelationsOf(metricRow)
  if (relations.length > 0) {
    try {
      const wm = await whExec(watermarkSqlFor(relations))
      const w = wm.rows[0]?.[0]
      const matAt = wm.rows[0]?.[1]
      if (typeof w === 'string' && WATERMARK_RE.test(w) && matAt instanceof Date) {
        // 无 sla 可判（sla_days 为 null 的理论态：库内旧行 sync 未刷）⇒ unknown，不捏造状态；
        // 「今天」与 data_as_of 同一格式化通道（Asia/Shanghai 的日历日，spec §10.6），
        // 状态判定与固定行的当日变体（fix round 2）共用同一份，不各算各的钟。
        const today = DATA_AS_OF_DATE_FMT.format(new Date())
        const status = typeof metricRow?.slaDays === 'number'
          ? freshnessStatusOf(w, metricRow.slaDays, today)
          : 'unknown'
        // P4-1：同一行里顺手带出物化时间（`YYYY-MM-DD HH:mm`，北京时间）——报表页头的「数据更新 / 最近查询」用，
        // 不为它另发请求。
        freshnessFace = {
          watermark: w, freshness_status: status, freshness_line: freshnessLineOf(status, w, matAt, today),
          materializedAt: `${DATA_AS_OF_DATE_FMT.format(matAt)} ${DATA_AS_OF_TIME_FMT.format(matAt).slice(0, 5)}`,
        }
      }
    } catch {
      // load_log 缺表/缺列 / 仓库未配 ⇒ 链路三字段缺席（新鲜度未知，主查询结果照常交付）
    }
  }

  // 口径射程与排除项（消费面 spec 2026-10-17 §12.6）：声明了 `scope_note` 才回包。
  // 为什么必须由平台给：只报「5 家」会被读成「全部门店都没问题」，而「靠模型自觉复述」
  // 已被参数面 spec §8.4 证伪（SKILL 对 flash 级模型是弱引导）⇒ 平台自动附、插件钉在末尾。
  // 未声明（''）= 响应不带该字段——未知 ≠ 编一句。
  const scopeNote = typeof metricRow?.scopeNote === 'string' ? metricRow.scopeNote.trim() : ''
  const scopeLine = scopeNote === '' ? undefined : `📐 口径：${scopeNote}`

  // 审计掩码（spec §4.4.1 三态）与回包 masking 同源：都从 authz.plan 派生，一处构造。
  // ⚠️ 两者**不同尺是刻意的**：回包契约是 `Record<string,string>`，装不下 `__exempted__`
  //   （那是运营侧信息，不该喂给模型/前端）；反过来审计要记「豁免了谁」。
  //   ⇒ 判据只有一份 `hasMasking`（回包用）；审计那份的 null 判据在 maskingAuditOf 内部。
  const hasMasking = Object.keys(authz.plan.applied).length > 0
  const auditMasking = maskingAuditOf(authz.plan.applied, authz.plan.exempted)
  const auditRow = await audit('ok', raceRetried ? 'lake_race_retry' : null, result.rows.length, auditMasking)
  // 显式合计模式（spec §8）：plan.sql 已是 `SELECT sum(value) …`（无外层 LIMIT）⇒ 恒单行，
  // total 字段 = 该行的合计值；`truncated` 恒 false（合计无截断面）。
  // 自动伴随：明细 rows/truncated 语义不变，只多附一个 total 值。
  // 非合计且不可加的路径逐字段不变（无 total 字段）。data_as_of（spec §10.2）任何 ok 形态
  // 都附（合计/明细与新鲜度正交），唯独 load_log 缺账时缺席。
  return {
    status: 'ok',
    subject: authz.plan.subject,
    metricId,
    columns: result.columns,
    rows: result.rows,
    truncated: authz.plan.total ? false : result.rows.length >= MAX_QUERY_ROWS,
    sql: authz.plan.sql,
    ...(auditRow !== undefined ? { audit: { id: auditRow.id, ts: formatAuditTs(auditRow.createdAt) } } : {}),
    ...(authz.plan.total
      ? { total: (result.rows[0]?.[0] as string | number | null | undefined) ?? null }
      : totalValue !== undefined ? { total: totalValue } : {}),
    ...(dataAsOf !== undefined ? { data_as_of: dataAsOf } : {}),
    ...(freshnessFace !== undefined
      ? {
          watermark: freshnessFace.watermark,
          freshness_status: freshnessFace.freshness_status,
          freshness_line: freshnessFace.freshness_line,
          materialized_at: freshnessFace.materializedAt,
        }
      : {}),
    // 口径射程（spec §12.6）：声明了才带。插件据此把该行钉在答案末尾（与 freshness_line 同一套
    // 传输层确定性机制——剥模型自写、再附正典行）。
    ...(scopeLine !== undefined ? { scope_line: scopeLine } : {}),
    // 租户口径覆盖（W8，041）：true ⇒ 本次用的是本租户覆盖的平台口径（HTTP 面须能标注）。
    ...(metricRow?.overrideOf != null ? { override: true } : {}),
    // 值级脱敏面（spec §5.3）：授权层展开记录非空才回包——空对象不出现该键（缺席 = 原值）。
    // total（显式/自动合计）读的是同一个被掩的内层 select，天然与明细行同一套掩码值。
    // ★ 与上面审计同源（T7，#823）：**判据一份（`hasMasking`）、形状两份、输入同源**。
    //   回包契约是 `Record<string,string>`，装不下审计的三态（`__exempted__` 是运营侧信息，
    //   不该喂给模型/前端）⇒ 形状必须分家；但「有没有掩码」这个判据仍只有一份实现
    //   （`hasMasking`），#824 要防的「同一判据两处各写一遍、将来漂开」仍被防住。
    ...(hasMasking ? { masking: authz.plan.applied } : {}),
    // 缓存命中标记（R4）：只用于观测/排障，不改变语义。缺席 = 本次真跑。
    ...(fromCache ? { cached: true } : {}),
  }
}
