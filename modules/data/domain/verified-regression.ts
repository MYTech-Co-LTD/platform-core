// verified-regression.ts — W1 Task 3：已验问答的**回归核心**（结构 + 相对容差）。
//
// 三件事：
//   1. `summarize(ok)`：把一次查询结果压成基线（列集 / 行数 / 每列数值摘要 + null 计数）；
//      `summarizeTotal(ok)`：显式合计（`args.total:true`）→ `basis:'total'` 基线；
//   2. `compare(baseline, current, tolerance)`：纯函数比较，五条规则见下方注释（**不许放宽**）；
//   3. `runRegression(deps, org, opts)`：按回归集逐条重放 `runQuery` 并记录结果。
//
// 口径边界（B11）：本文件**不新增业务口径**——只重放已声明指标、比结构与数值稳定性。
// 不做逐字 digest：结果集里的文本/时间值可以合法漂移，基线只钉「口径会不会被改动」。
//
// ⚠️ **截断 ≠ 完整结果**（2026-12-04，#1723）：明细结果超过 `MAX_QUERY_ROWS` 时，窗口是
// `ORDER BY bizday DESC` 的前 N 行——同一天内没有次序键，子集随执行计划漂移。拿它当基线
// 会让回归在「没变」的数据上反复红/绿。判据：
//   · 明细基线 + 当前截断 ⇒ `incomparable`（不判 pass，也不判 fail）；
//   · 要可比 ⇒ 基线用 `basis:'total'`（合计恒单行、无截断面；比率走 Σ分子/Σ分母）。
//
// **基线的唯一生产者是 `summarize`**：它给每列**恒写** `numeric`（true/false）。`summarize`
// 之外写入的基线（Task 1 时代的手工/旧数据）可能没有该标记——`compare` 对此做双向兼容，
// 规则见 `compare` 内注释（两侧都缺 = 按旧管的数值列比；仅一侧缺 = 只比 null 计数）。
//
// 租户隔离：回归集由 `listVerified(pool, org)` 读、`recordCheck(pool, org, …)` 写，全部带 org；
// 重放的 `runQuery` 也以同一个 org 作用域（词表 = 平台 L1 ∪ 本 org L2）。
import type { Pool } from 'pg'
import type { Requester, SlicingSpec } from './authz'
import { runQuery, type QueryDeps, type QueryOk, type QueryOutcome, type SqlExecutor } from './query-service'
import {
  listVerified,
  recordCheck,
  type Baseline,
  type CheckResult,
  type ColumnSummary,
  type VerifiedQuestion,
} from './verified-questions'

// ── 1. 结果 → 基线 ─────────────────────────────────────────────────────────────

/** pg 的 numeric/bigint 经 node-pg 回**字符串**（避免精度丢失的默认行为）⇒ 必须按数值认。 */
const NUMERIC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

/**
 * 值 → 有限数；不是数（含 `NaN` / `Infinity` / 空串 / 文字 / Date / 对象）⇒ null。
 *
 * 为什么字符串也认：`sum()`/`numeric` 列在 node-pg 里恒是字符串，不认它等于所有金额列
 * 都退化成「非数值列」（只比 null 计数）——那是**静默放宽**，比误判更危险。
 * 已知代价：纯数字的**文字**列（如门店号 `'3120'`）会被当成数值列比较三聚合。方向上
 * **更严**（不会漏掉漂移），且 QueryOk 只有列名没有类型，无从更精确地区分。
 */
function finiteNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string') {
    const t = v.trim()
    if (t === '' || !NUMERIC_RE.test(t)) return null
    const n = Number(t)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/**
 * 一次成功查询 → 基线。
 *
 * 列分类规则：**所有非 null 值都是有限数** ⇒ 数值列（记 sum/min/max、`numeric:true`）；否则
 * 非数值列（三值记 0、`numeric:false`，比较时只比 null 计数）。全 null / 0 行也按非数值列——
 * 没有值就没有依据说它是数，不猜。`numeric` **恒在场**（本函数是基线的唯一生产者）。
 *
 * ⚠️ **截断结果不是完整结果**（2026-12-04，#1723）：`ok.truncated` 为真时窗口是
 * `ORDER BY bizday DESC LIMIT 1000` 的前 1000 行，同一天内的次序不确定 ⇒ 求和会随执行计划
 * 漂移。这里仍然给出摘要（诊断用），但**必须**打 `incomparable` —— `compare` 见到它一律
 * 不判 pass。要可比就改走显式合计（`summarizeTotal`）。
 */
export function summarize(ok: QueryOk): Baseline {
  const rowCount = ok.rows.length
  const summary: Record<string, ColumnSummary> = {}
  ok.columns.forEach((column, i) => {
    let nulls = 0
    const nums: number[] = []
    let numeric = true
    for (const row of ok.rows) {
      const v = row[i]
      if (v === null || v === undefined) {
        nulls += 1
        continue
      }
      const n = finiteNumber(v)
      if (n === null) numeric = false
      else nums.push(n)
    }
    // 没有非 null 值 ⇒ 无从判数值性（全 null / 空结果），按非数值列。
    // `numeric` **恒在场**（基线唯一生产者 = 本函数）：让新旧基线之间的类型翻转可判。
    if (nums.length === 0) numeric = false
    summary[column] = numeric
      ? { sum: nums.reduce((a, b) => a + b, 0), min: Math.min(...nums), max: Math.max(...nums), nulls, numeric: true }
      : { sum: 0, min: 0, max: 0, nulls, numeric: false }
  })
  const baseline: Baseline = { columns: [...ok.columns], rowCount, summary }
  if (ok.truncated) {
    baseline.incomparable = `truncated: 结果被截断到 ${rowCount} 行（窗口不是完整结果，求和随执行计划漂移）`
  }
  return baseline
}

/**
 * 显式合计（`args.total:true`）→ `basis:'total'` 基线。
 *
 * 为什么需要它：明细结果一旦超过 `MAX_QUERY_ROWS` 就没有可信的全量；合计路径恒单行、
 * 无截断面，且比率指标走 `Σ分子/Σ分母`（不是 Σ比率）。只有「可加 / 比率」指标才能用——
 * 不可加的去重计数合计是错数，调用方必须先确认指标声明（`totalable` 或 `ratio`）。
 */
export function summarizeTotal(ok: QueryOk): Baseline {
  const base = summarize(ok)
  const withBasis: Baseline = { ...base, basis: 'total' }
  if (ok.truncated) {
    // 合计路径 `truncated` 恒 false；真出现说明引擎契约变了，按不可比处理而不是静默接受。
    withBasis.incomparable = `truncated: 合计结果被截断（引擎契约异常，rowCount=${base.rowCount}）`
  }
  return withBasis
}

// ── 2. 基线 vs 当前（五条规则，逐条实现） ───────────────────────────────────────

export interface CompareResult {
  ok: boolean
  /** 人/日志可读的差异行；`ok` 时恒为空数组。 */
  diffs: string[]
  /**
   * 不可比（截断/基线无资格）：**既不是 pass 也不是 fail**。在场 ⇒ 调用方必须落
   * `incomparable`，不许把「比不了」说成「对上了」。
   */
  incomparable?: string
  /**
   * 非致命漂移（2026-11-07，spec `2026-11-07-tenant-selfdriving-design.md` §3.3）：
   * **`value` 列**是答案，其余数值列（`branch_num` / `system_book` 等标识列）的 sum/min/max
   * 只是「行集指纹」——行集变了不等于答案变，判红会让回归天天假红。这些进 `warns`，不进 `diffs`。
   *
   * fail-closed：基线**没有 `value` 列**时，所有数值列仍按 fail（不猜哪列是答案）。
   */
  warns: string[]
}

/** 列名列表的形状化输出（diff 文案用；空数组也显式可见）。 */
const listOf = (cols: readonly string[]): string => `[${cols.join(', ')}]`
/** 数值展示（String 天然区分 NaN/Infinity；判红是为了给人查，不是给报表看）。 */
const numOf = (n: number): string => String(n)

/** 单值容差判定：`|cur - base| <= max(abs(base) * tol, 1e-9)`（计划 Task 3 规则 3 逐字）。 */
function withinTolerance(base: number, cur: number, tolerance: number): boolean {
  if (!Number.isFinite(base) || !Number.isFinite(cur) || !Number.isFinite(tolerance)) return false
  return Math.abs(cur - base) <= Math.max(Math.abs(base) * tolerance, 1e-9)
}

/**
 * 比较基线（规则与计划 Task 3 逐条对应，**不许放宽**）：
 *   1. `columns` **集合与顺序**任一不同 ⇒ fail；
 *   2. `rowCount` 不同 ⇒ fail；
 *   3. 每个数值列的 sum/min/max：`|cur-base| <= max(|base|*tol, 1e-9)`，否则 fail；
 *   4. 非数值列只比 null 计数；
 *   5. 非 ok 的重放结果不经过本函数——由 `runRegression` 直接判 fail（见下）。
 *
 * `numeric` 标记的兼容（基线唯一生产者是 `summarize`，它恒写 true/false）：
 *   · 两侧都在场 ⇒ 严格按标记比（false 只比 nulls；标记翻转 ⇒ fail）；
 *   · 两侧都缺席 ⇒ 旧基线/手写夹具时代，按**数值列**比（Task 3 brief 的夹具形状）；
 *   · **仅一侧缺席** ⇒ 类型不可比，只比 null 计数——否则旧基线里的文本列会被当数值列，
 *     与新版 `numeric:false` 形成「数值性变化」永久红。
 *
 * 补充的 fail-closed 判定（都不是放宽）：
 *   · 数值列也**同时**比 null 计数（null 数变化是结构信号，规则 3 没禁止多比）；
 *   · summary 缺列 / 非有限数值 / 非法容差 ⇒ fail，不给缺省值兜底。
 */
export function compare(baseline: Baseline, current: Baseline, tolerance: number): CompareResult {
  // 不可比优先：任一侧没有资格下结论，就不做数值比较（截断窗口的「相等」只是巧合）。
  const baselineIncomparable = typeof baseline.incomparable === 'string' ? baseline.incomparable : ''
  const currentIncomparable = typeof current.incomparable === 'string' ? current.incomparable : ''
  if (baselineIncomparable !== '' || currentIncomparable !== '') {
    const parts: string[] = []
    if (baselineIncomparable !== '') parts.push(`基线不可比（${baselineIncomparable}）`)
    if (currentIncomparable !== '') parts.push(`当前结果不可比（${currentIncomparable}）`)
    return { ok: false, diffs: [], warns: [], incomparable: parts.join('；') }
  }
  // 基线口径必须一致：total 基线只能与 total 结果比，否则是拿整月合计比截断明细。
  const basisOf = (b: Baseline): string => b.basis ?? 'detail'
  if (basisOf(baseline) !== basisOf(current)) {
    return {
      ok: false, diffs: [], warns: [],
      incomparable: `口径不一致：基线 basis=${basisOf(baseline)}，当前 basis=${basisOf(current)}`,
    }
  }
  const diffs: string[] = []
  const warns: string[] = []
  // 只有两侧都声明了 `value` 才敢把非 value 列当「行集指纹」降级；否则全部按 fail（见接口注释）。
  const valueColumnPresent = baseline.columns.includes('value') && current.columns.includes('value')

  if (!Number.isFinite(tolerance) || tolerance < 0) {
    diffs.push(`tolerance: 非法容差 ${numOf(tolerance)}（必须是非负有限数）`)
  }

  // 规则 1：集合**与顺序**都比（join 后逐字比即可同时覆盖两者）。
  if (listOf(baseline.columns) !== listOf(current.columns)) {
    diffs.push(`columns: 基线 ${listOf(baseline.columns)} ≠ 当前 ${listOf(current.columns)}`)
  }

  // 规则 2：行数。
  if (baseline.rowCount !== current.rowCount) {
    diffs.push(`rowCount: 基线 ${baseline.rowCount} ≠ 当前 ${current.rowCount}`)
  }

  // summary 里出现列集之外的键 = 基线与列集自相矛盾，结构 fail。
  const extraKeys = (b: Baseline): string[] =>
    Object.keys(b.summary).filter((k) => !b.columns.includes(k))
  for (const key of extraKeys(baseline)) diffs.push(`summary: 基线多出未声明列 '${key}'`)
  for (const key of extraKeys(current)) diffs.push(`summary: 当前多出未声明列 '${key}'`)

  // 规则 3/4：逐列比（以基线列集为准；列集不一致时仍逐列给出可读差异）。
  for (const column of baseline.columns) {
    const b = baseline.summary[column]
    const c = current.summary[column]
    if (b === undefined || c === undefined) {
      diffs.push(`summary: 列 '${column}' ${b === undefined ? '基线' : '当前'}缺摘要`)
      continue
    }
    if (b.nulls !== c.nulls) {
      diffs.push(`column '${column}': nulls 基线 ${b.nulls} ≠ 当前 ${c.nulls}`)
    }

    const bothMarked = b.numeric !== undefined && c.numeric !== undefined
    const bothUnmarked = b.numeric === undefined && c.numeric === undefined
    if (bothMarked) {
      if (b.numeric !== c.numeric) {
        diffs.push(`column '${column}': 数值性变化（基线 ${b.numeric === true ? '数值' : '非数值'}，当前 ${c.numeric === true ? '数值' : '非数值'}）`)
        continue
      }
      if (b.numeric === false) continue // 规则 4：非数值列到此为止
    } else if (!bothUnmarked) {
      // 仅一侧带标记 ⇒ 新旧基线混跑，类型不可比：只比 null 计数（已比）。
      continue
    }
    // 两侧都无标记（旧基线/手写夹具）或两侧 numeric:true ⇒ 按数值列比三聚合。

    for (const field of ['sum', 'min', 'max'] as const) {
      const base = b[field]
      const cur = c[field]
      if (!Number.isFinite(base) || !Number.isFinite(cur)) {
        // 非有限值不参与「容差内」判定——静默放过会让 NaN 基线永远绿。
        diffs.push(`column '${column}': ${field} 非有限值（基线 ${numOf(base)}，当前 ${numOf(cur)}）`)
        continue
      }
      if (!withinTolerance(base, cur, tolerance)) {
        const line = `column '${column}': ${field} 基线 ${numOf(base)} → 当前 ${numOf(cur)}`
          + ` 超出容差 ${numOf(tolerance)}（允许 ±${numOf(Math.max(Math.abs(base) * tolerance, 1e-9))}）`
        if (column === 'value' || !valueColumnPresent) diffs.push(line)
        else warns.push(line)
      }
    }
  }

  return { ok: diffs.length === 0, diffs, warns }
}

// ── 3. 回归集重放 ──────────────────────────────────────────────────────────────

/**
 * 平台回归特权身份（**不是租户会话**）。
 *
 * 为什么能这样：回归是平台侧对「已验问答」的稳定性巡检——回归集本身已按 org 隔离
 * （`listVerified(pool, org)`），词表也按 org 加载（平台 L1 ∪ 本 org L2），所以这里不给
 * 它任何跨租户能力；`hasScope: () => true` 只用于让重放不受「某个租户用户恰好缺某个
 * scope」影响——**回归测的是口径稳定性，不是权限**。不可复用到用户通道。
 *
 * 导出给 Task 5 的摄入重放复用：摄入侧生成基线同样是平台侧重放，不能借用租户会话；
 * 两处必须是同一身份形状（同一重放口径，不另造第二套）。
 */
export function regressionRequester(org: string): Requester {
  return {
    userId: '(regression)',
    orgId: org,
    channel: 'pat',
    keyId: null,
    scopes: [],
    hasScope: () => true,
  }
}

export interface RegressionDeps {
  /** 平台池：读回归集 + 重放的词表/审计（`runQuery` 需要）。 */
  pool: Pool
  /**
   * 本租户已接入的源（`QueryDeps.adoptedSources` **必填**）。
   *
   * 装配在**平台侧**：`scripts/tenant-sources.ts` 的 `loadAdoptedSources(pool, org)`。
   * 为什么不放在本文件：B1（三同纪律）禁止 `modules/<id>/` 引用 `platform.*` 的物理表
   * （`scripts/lint-architecture.test.ts` 的 B1 反例就是 `select id from platform.tenant`），
   * 而 `platform.tenant` / `platform.tenant_source` 是宿主表。回归 CLI 是平台侧工具，
   * 没有请求上下文可拿宿主投影（`TENANT_SOURCES`），故由平台侧脚本自己解析后注入。
   */
  adoptedSources: ReadonlySet<string>

  /** 主计划执行器（缺省 = 真仓库，惰性连接）。测试注入假执行器。 */
  execute?: SqlExecutor
  /** 湖 ETag 竞态退避毫秒（缺省 1000；测试注入 0 免等待）。 */
  raceRetryDelayMs?: number
  /**
   * 重放注入（测试用）。缺省 = `query-service` 的真 `runQuery`。
   * 形状与 `runQuery` 一致 ⇒ 替身与真实现走同一条编排，不在测试里另写一遍循环。
   */
  replay?: typeof runQuery
  /**
   * 「基线最近一次确立之后，该问题的窗口内数据是否被**重写**过」——用来区分
   *   **真回归**（口径/代码变了）与 **基线过期**（数据被修正过，基线该重验）。
   *
   * 为什么不塞进本层直接查：判据要读**仓库库**（`data.lemeng_daily_sealed.sealed_at`），
   * 而本文件只持有平台池；由调用方注入（脚本里用 `analystPool`），测试里给假实现。
   * 缺省不注入 ⇒ 行为与今天完全一致（fail 就是 fail），不会静默改变既有语义。
   *
   * @param window 该问题的 bizday 窗口（`params.bizday` 的 `{from,to}`；无窗口时为空）
   * @param since 基线**最近一次确立**的时间（RFC3339；见 `baselineEstablishedAt`）
   */
  dataRewrittenSince?: (
    window: { from: string; to: string } | null,
    since: string,
  ) => Promise<boolean>
}

/**
 * 「基线最近一次确立」的时间 = `verified_at` 与 `baseline_refreshed_at` 中**较晚**者；两者都缺 = null。
 *
 * 为什么不能只看 `verified_at`（#3143）：重绑基线（`refreshBaseline`）只换数值、写
 * `baseline_refreshed_at`，**不动** `verified_at`。若仍拿 `verified_at` 当参照点，重绑之前
 * 早已被吸收的那次重写会永远「晚于参照」⇒ 今后任何 fail 都被标 stale（WARN 而不是红），
 * 而照提示去重验，会把真回归的错值固化成新基线——方向恰好相反。
 *
 * 真机形状（2026-12-05，#1712/#1713/#1716/#1717，窗口 2026-10）：`verified_at` 11-06，窗口内
 * 62 个封版行全在 11-10，基线 12-04 重绑，重绑后零次重封 ⇒ 参照点应是 12-04，而不是 11-06。
 */
export function baselineEstablishedAt(
  q: Pick<VerifiedQuestion, 'verifiedAt' | 'baselineRefreshedAt'>,
): string | null {
  const candidates = [q.verifiedAt, q.baselineRefreshedAt]
    .filter((v): v is string => typeof v === 'string' && v !== '')
    .map((v) => ({ v, ms: Date.parse(v) }))
    .filter((c) => Number.isFinite(c.ms))
  if (candidates.length === 0) return null
  // 同为 iso() 产出的 UTC RFC3339，字符串序本就可用；仍按数值比，不依赖格式。
  return candidates.reduce((latest, c) => (c.ms > latest.ms ? c : latest)).v
}

export interface RunRegressionOptions {
  /** 只跑这些 id（CLI `--ids`）。 */
  ids?: readonly number[]
  /** 最多跑前 N 条（CLI `--limit`）。 */
  limit?: number
}

export interface RegressionResult {
  id: number
  metricId: string
  question: string
  /** pass/fail/error/incomparable —— 与 `data.verified_questions.last_check_result` 同域。 */
  result: CheckResult
  /** 判红/出错的原因；pass 恒为空数组。 */
  diffs: string[]
  /** 非致命漂移（维度/标识列的行集指纹）；**pass 行也可能非空**（见 `CompareResult.warns`）。 */
  warns: string[]
  /**
   * **基线过期**（不是回归）：判定为 fail，但失败的同时发现「基线验证后该窗口的数据被重写过」。
   * 语义 = 「先重验基线，再说是不是真回归」——告警面按 WARN 投，不按 ERR 投（见 verify-regression.mjs）。
   * 只在**确实得出了 fail** 时才可能为 true；pass 不受影响。
   */
  stale?: boolean
}

/**
 * 跑本 org 的回归集，逐条重放并把结果写回 `last_checked_at` / `last_check_result`。
 *
 * 规则 5：重放**非 ok**（denied/error）⇒ `fail`，把 `reason` 记进 diffs。
 * 重放**抛异常**（不是 `QueryOutcome` 的出错，例如池断开）⇒ `error`——两者要可辨：
 * 「指标口径变了」和「根本没跑成」在运维上是两件事。
 *
 * 返回顺序 = 回归集顺序（`listVerified` 的 created_at desc），`ids`/`limit` 在重放前裁剪。
 */
export async function runRegression(
  deps: RegressionDeps,
  org: string,
  opts: RunRegressionOptions = {},
): Promise<RegressionResult[]> {
  let questions = await listVerified(deps.pool, org)
  if (opts.ids !== undefined) {
    const wanted = new Set(opts.ids.map(Number))
    questions = questions.filter((q) => wanted.has(q.id))
  }
  if (opts.limit !== undefined) {
    // NaN / 小数 / 负数都会让 slice 静默产出空集（CLI 再据此报「回归集为空」——把配置错误
    // 伪装成业务状态）。入口直接抛错，fail-fast。
    if (!Number.isInteger(opts.limit) || opts.limit < 0) {
      throw new Error(`runRegression: 非法 limit=${String(opts.limit)}（必须是非负整数）`)
    }
    questions = questions.slice(0, opts.limit)
  }

  const queryDeps: QueryDeps = {
    pool: deps.pool,
    adoptedSources: deps.adoptedSources,
    ...(deps.execute !== undefined ? { execute: deps.execute } : {}),
    ...(deps.raceRetryDelayMs !== undefined ? { raceRetryDelayMs: deps.raceRetryDelayMs } : {}),
  }
  const replay = deps.replay ?? runQuery

  const results: RegressionResult[] = []
  for (const q of questions) {
    let result: CheckResult
    let diffs: string[]
    let warns: string[] = []
    try {
      // 合计基线只走合计重放（恒单行、无截断面）；明细基线走明细重放。
      const totalBasis = q.baseline.basis === 'total'
      const replayArgs = totalBasis
        ? { ...(q.params as Record<string, unknown>), total: true }
        : q.params
      const outcome = await replay(
        queryDeps, org, regressionRequester(org), q.metricId, replayArgs, q.slicing as SlicingSpec,
      )
      if (outcome.status !== 'ok') {
        result = 'fail'
        diffs = [`重放未成功: ${outcome.status}/${outcome.reason}${outcome.detail !== undefined ? `（${outcome.detail}）` : ''}`]
      } else {
        const current = totalBasis ? summarizeTotal(outcome) : summarize(outcome)
        const cmp = compare(q.baseline, current, q.tolerance)
        if (cmp.incomparable !== undefined) {
          // 明细基线 + 截断结果（或口径不一致）：比不了，落 incomparable。
          result = 'incomparable'
          diffs = [cmp.incomparable]
        } else {
          result = cmp.ok ? 'pass' : 'fail'
          diffs = cmp.diffs
          warns = cmp.warns
        }
      }
    } catch (err) {
      result = 'error'
      diffs = [`重放异常: ${err instanceof Error ? err.message : String(err)}`]
    }
    // 基线过期 vs 真回归（2026-11-21 定案，#2632）：只在**已经 fail** 时才多做一步判断——
    // 「基线**最近一次确立**之后，这个问题的窗口内数据被重写过吗？」（`sealed_at > 参照点`）
    // ⇒ 是的话，fail 更可能是**基线该重验**（例如 #1872 双算修复改写了历史），不是口径回归。
    // 参照点 = verified_at 与 baseline_refreshed_at 取较晚（#3143）：重绑已吸收的重写不算数，
    // 否则重绑过的题今后任何 fail 都被标 stale，真回归被 WARN 掩盖。
    // ⚠️ **不改变 result**（仍如实落 `fail`，台账口径不变），只加标记；告警面据此投 WARN。
    // ⚠️ **且不改变判定阈值**：pass 不受影响，绝不因为「可能过期」就把 fail 说成 pass。
    let stale = false
    const probe = deps.dataRewrittenSince
    const since = result === 'fail' && probe ? baselineEstablishedAt(q) : null
    if (since !== null && probe) {
      const from = (q.params as { bizday?: { from?: unknown } } | null)?.bizday?.from
      const to = (q.params as { bizday?: { to?: unknown } } | null)?.bizday?.to
      const window = typeof from === 'string' && typeof to === 'string' ? { from, to } : null
      try {
        stale = await probe(window, since)
      } catch (e) {
        // 探测失败不改判定（fail 仍是 fail），但**留痕**：探测坏了不能静默降级成「无过期」。
        warns = [...warns, `基线过期探测失败：${e instanceof Error ? e.message : String(e)}`]
      }
    }
    // 结果如实落库（Task 1 的 recordCheck 是本层唯一写入口；stale 判定不在这里发明）。
    await recordCheck(deps.pool, org, q.id, result)
    results.push({
      id: q.id, metricId: q.metricId, question: q.question, result, diffs, warns,
      ...(stale ? { stale: true } : {}),
    })
  }
  return results
}

