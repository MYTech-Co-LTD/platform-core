// authz.ts — 问数授权核心（**纯函数**，三通道共用，全仓唯一一份权限判定）。
//
// 不变量（spec §5）：
//   1. 词表裁剪：scopes 之外的指标对调用方**不可见**（不是报错）
//   2. 主体钉死：SQL 里的主体值只来自 Requester.orgId；请求参数里出现保留键一律拒
//   3. fail-closed：未声明 / 未授权 / 参数非法，一律拒并给出可解释 reason
//   4. 回包带钉死主体（plan.subject）——客户端能独立验证
//
// 原型实测 11/11：/tmp/iam-lab/mcp_authz_server.py + run_matrix.py（同序拒绝链）。
// 本文件**不得** import 任何 pool / env / Hono —— 它是纯的，才能被三通道共用且可单测。
// （`./metric-visibility` 在此纪律内：`pg` 只以 type 进入，其运行时依赖 `dept-gate` 同纯。）
import { effectiveMasks, maskedSelectSql } from './mask'
import { metricVisibleWithDept, type DeptContext } from './metric-visibility'

export type MetricParamType = 'date' | 'date_range' | 'string' | 'number'
export interface MetricParamDef {
  /** 参数落到 SQL 里的列名（参数名 ≠ 列名是常态，如 day_from → day） */
  column: string
  type: MetricParamType
  required?: boolean
}

/**
 * 值级脱敏的 kind 词表（spec 2026-10-17 §5.1「能选不能扩」）。P2 v1 只收 round / nullify：
 * `bucket` 的防护强度 = 桶宽（不是「安全」）且与 `total` 冲突（spec §5.1 附加约束 1），
 * 真要区间展示时再加（spec「已知边界」2）。**加 kind = 改这个常量 + 加 mask.ts 的展开分支
 * + 测试，走 PR。**
 *
 * ★ **唯一定义**：声明面门禁（scripts/sync-data-semantics.mjs 的 masksOf / check-data-models.mjs
 *   的形状核）与运行期展开（domain/mask.ts，T2）都从本文件 import，别两处各列一份——
 *   漂开的那份就是一条静默绕过口。
 */
export const MASK_KINDS = ['round', 'nullify'] as const
export type MaskKind = (typeof MASK_KINDS)[number]

/**
 * 默认档的豁免码（spec §4.1.1 裁决 A：专用码，不复用 `data:cost`）。
 *
 * ⚠️ 值必须**逐字**等于 `modules/data/manifest.yaml` 的 `permissions[].code`——
 * 声明了才发得出去（admin 端点校验码 ∈ 清单，否则 404 NO_SUCH_CODE）。
 * `scripts/check-column-scope-monotonicity.mjs` 有门禁（T4 ②）兜这条。
 * 写侧（sync 合成默认档）与门禁都从这里取，别各写一份字面量。
 */
export const DEFAULT_TIER_SCOPE = 'data:precise'

/**
 * 单条值级掩码声明（spec §5.2 声明链；库里 `data.metrics.mask_spec` jsonb 数组的元素）。
 *
 * `column === null` = **整值掩码**：运行期把 `… as value` 的表达式**整个**换成 typed NULL。
 * 为什么必须允许 null（spec §4.1.1 默认档的构造性缺口）：默认档读的敏感值来自**契约列**
 * （如 `lemeng.wholesale_out.cost_money`），而指标的 selectSql 引用的是 **marts 列**
 * （如 `fct_contribution.n_net`）——契约列根本不出现在 selectSql 里，按列替换一个都命中不了
 * ⇒ 掩码静默不生效。整值不给是 fail-closed 的正确语义：读了敏感列又没声明精细策略 ⇒
 * 整个值都别给。整值掩码 kind 只许 `nullify`（对一个整值做 round 没有语义）。
 *
 * ⚠️ **手写**整值声明（`column: null`）已被声明门禁**一律拒**（`maskItemError`，
 * scripts/sync-data-semantics.mjs；spec §5.3.1 R10 配套 2）——该形态**只由默认档合成**
 * （sync 的 applyDefaultMaskTier，不经该函数）。运行期类型仍须允许 null，别据此放宽声明面。
 */
export interface MaskSpec {
  /** 掩码目标的限定列引用（`关系.列`，须**逐字**出现在该指标 selectSql 里）；null = 整值掩码 */
  column: string | null
  kind: MaskKind
  /** round 专用：舍入步长（正整数），运行期展开成 `round(<列>, -step)`；nullify 无此概念 */
  step?: number
  /**
   * 豁免码：**持有它 ⇒ 看原值；否则套掩码**。与 requiredScope 的「默认拒绝」方向相反
   * （masking 与 hiding 的本质区别，spec §5.2）——别把两个字段合成一个。
   */
  grantedBy: string
}

/**
 * 比率指标结构（迁移 060）：声明的分子/分母**聚合表达式**（如 `sum(mart.actual_sale)`）。
 *
 * 为什么必须存：`select_sql` 是拼好的 `num / nullif(den, 0)`，合计路径拿它只能 `sum(value)`
 * ——把各粒度的比率相加。有了这两个表达式，合计可以下推成 `sum(num) / nullif(sum(den), 0)`。
 * 真值只来自 L1 物化路径（sync 从声明 `ratio` 原样搬运）；普通指标 / L2 行为 null。
 */
export interface MetricRatio {
  numerator: string
  denominator: string
}

export interface MetricDef {
  id: string
  title: string
  description: string
  /** null = 拿到本模块即可见 */
  requiredScope: string | null
  subjectColumn: string
  /** 不含 WHERE / GROUP BY / LIMIT 的 SELECT */
  selectSql: string
  /** 不含前导空格；空串 = 不分组 */
  groupBy: string
  params: Record<string, MetricParamDef>
  /**
   * 值级脱敏声明（P2，spec §5.2）：**可选可空**（undefined / null / 空数组 = 无掩码，三态同义
   * ——存储行的 null 就是「未声明」，消费侧统一按 falsy 兜）。真值只来自 L1 物化路径（sync
   * 从声明 `mask` 物化，声明侧已拦「列不在 selectSql 里」的静默失效形态）；L2 行恒 null。
   * ⚠️ 它**不进 select_sql**：运行期在 authorize() 里对 select_sql 做列引用定点替换（T2 接线）
   * ——占位符/掩码进 select_sql 会被 L2 编译（parseL1Select）原样带出去，spec §5.3 订正块。
   */
  masks?: MaskSpec[] | null
  /**
   * 可加指标（spec §8.4）：`expression` 以 `sum(` 开头 ⇒ 任何查询的响应自动附 `total` 合计值。
   * **可选**（缺省 = false = 无自动合计）：合成契约（L2 编译、测试夹具）可以不带——
   * 只有 sync 从声明推导出的 L1 行才带真值；保守缺省不会给不明口径的指标编一个合计。
   */
  totalable?: boolean
  /**
   * 可信度（#3086，2026-12-04）：`certified` = 平台 L1 口径（或管理员升过级的 L2），
   * `draft` = 其余 L2。可选——合成契约/测试夹具可以不带；`list_metrics` 有值时透出，
   * 让模型在两条都命中时按认证优先选路（否则草稿可以靠同义词抢走认证口径的通用词）。
   */
  certified?: 'certified' | 'draft'
  /**
   * 同义词（#3086）：问数入口的同义说法。可选；`list_metrics` 非空时透出，
   * 模型可按同义词匹配（此前只有 toolbox 的 search 消费它，agent 面看不到）。
   */
  synonyms?: string[]
  /**
   * 口径射程与排除项（消费面 spec 2026-10-17 §12.6，迁移 020）：空串/缺省 = 未声明射程
   * ⇒ 响应**不带** `scope_line`（未知 ≠ 编一句）。真值只来自 L1 物化路径（sync 从声明
   * `scope_note` 物化）；L2 行恒 ''。
   */
  scopeNote?: string
  /** 明细下钻绑定（下钻 spec 2026-10-21 §2.3），形状见 DrillBinding；未声明 = 字段缺席。 */
  drill?: DrillBinding
  /**
   * 部门归属（047 迁移，P1 Task 3）与显式共享（047 `visible_depts`，P2 消费）。
   * **可选**，与 `scopeNote?` 同一条理由：合成契约与历史夹具可以不带；缺席与 null 同义，
   * 判定侧（`metricVisibleWithDept`）统一按 null 收口 = 平台通用桶（全租户可见）。
   * 真值只来自存储行（`MetricRow.ownerDept`；`visible_depts` 的读侧接线在 P2 Task 4）。
   */
  ownerDept?: string | null
  visibleDepts?: string[] | null
  /**
   * 比率结构（迁移 060）：只有 L1 率类声明才带。合计/分组必须用它重算
   * （`Σ分子 / Σ分母`），不能对外层 `value` 再求和。缺省/null = 非比率指标。
   */
  ratio?: MetricRatio | null
}

/** 下钻的条件列（spec 2026-10-22 §2.3）：持 `grantedBy` 才投影；无码 ⇒ 该列**不在场**。 */
export interface DrillColumn {
  col: string
  grantedBy: string
}

/** 明细下钻绑定（spec 2026-10-21 §2.3）：sync 从声明 compose/dimensions/detail 物化；未声明 = 字段缺席。 */
export interface DrillBinding {
  /** 原子粒度值表达式（compose 的组件引用替换产物）。 */
  expr: string
  /** 原子粒度维度闭集：请求 dimensions 必须是其子集（只许变粗，不许加列）。 */
  dims: string[]
  /** 直读湖关系（PG 可见；Phase 1 只放 vw_*）。 */
  relation: string
  /** 行域过滤（声明 detail.filter 逐字进 WHERE）。 */
  filter: string
  /** 条件列（spec 2026-10-22 §2.3）：缺省 = 无（**字段缺席**，不是空数组）。 */
  columns?: DrillColumn[]
}

/**
 * 带**源维度**的词表行 = 授权契约 + `sourceSystem`（裁剪时读的第三维）。
 *
 * 为什么是这里的**结构化最小形状**，而不是直接 import `metric-store` 的 `MetricRow`：
 *   · 本文件是**纯的**（头注：不得 import pool / env / Hono），不认识存储层；
 *   · `MetricRow` 还带 `source`（l1/l2 分层）——那是「谁写的、谁能改」，与授权判定无关；
 *   · 用泛型（见 `visibleMetrics`）保子类型：传 `MetricRow[]` 出去仍是 `MetricRow[]`，
 *     调用方不需要任何断言。
 *
 * `sourceSystem` 的语义（spec §3⑧）：**L1 行** = 声明的 `source`（如 `lemeng`）；
 * **L2 行** = `null`（本租户自己写的，没有源维度 ⇒ 不受裁剪影响）。
 */
export interface SourceTaggedMetric extends MetricDef {
  sourceSystem: string | null
}

export type Channel = 'session' | 'pat' | 'wecom'

export interface Requester {
  userId: string
  /**
   * 正式态账户身份（Casdoor name；宿主 Identity 的 `acct` 投影）。中间态/旧形状会话不设。
   *
   * 为什么授权判定需要它：部门归属（`platform.org_membership.user_name`）是按 **Casdoor name**
   * 灌的，而 `userId` 在微信 OA 访客通道下是 openid、在企微通道下才是 name——两键不同源。
   * 消费方取「`accountName` 优先，缺失回退 `userId`」（见 `domain/dept-gate.ts` 的 `deptNamesOf`）。
   */
  accountName?: string
  /** 主体值（SQL 里 WHERE <subjectColumn> = '<orgId>'）——**只**来自身份解析 */
  orgId: string
  /**
   * 租户数字 id（`platform.tenant.id`）。**只给**部门闭包用（`platform.v_org_membership.tenant_id`），
   * 由路由侧 `requesterOf(c)` 从 `c.get('tenant').id` 注入。
   * 测试夹具可缺省——缺省时 dept 主体不参与（并记 structured warn），见 scope.ts。
   */
  tenantId?: number
  channel: Channel
  /** 仅 pat 通道 */
  keyId: number | null
  /** 会话键（企微通道由 `x-session-id` 带入）；无会话概念的通道不设。 */
  sessionId?: string
  scopes: string[]
  hasScope: (code: string) => boolean
  /**
   * 角色短名（Casdoor Role.Users 反查结果）。会话通道 Phase 2 才写入；PAT/渠道 C 已带。
   * 数据范围 scope 的 role-level assignment 用它；缺省 [] ⇒ 只走 user-level assignment。
   */
  roles?: string[]
}

/**
 * 数据范围计划（spec 2026-11-10 §5）：由 `scope.ts` 在请求期计算，`authorizeCore` 只消费。
 * `denial` 非空 ⇒ 拒绝（`range_denied`）；否则 `filters` 追加到 WHERE。
 */
export interface ScopePlan {
  filters: readonly string[]
  denial: string | null
}

/** 单次查询行数上界（原型用 10 是演示；产品面 1000，超出即 truncated）。 */
export const MAX_QUERY_ROWS = 1000

/**
 * 主体保留键：请求参数里出现即拒。
 * 这是**唯一**保证「客户端无法指定主体」的地方——DB 连接是跨主体的（pg_duckdb 一条连接
 * 看得到所有租户），SQL 的正确性全靠这里。
 */
export const SUBJECT_RESERVED_KEYS = [
  'org', 'subject', 'tenant', 'tenant_id', 'org_id', 'casdoor_org',
] as const

export type DenyReason =
  | 'metric_not_declared'
  | 'metric_not_authorized'
  | 'subject_pinned_by_platform'
  | 'bad_param'
  // 数据范围门拒绝（spec 2026-11-10 §5）：detail 携带 no_store_scope / range_dimension_missing…
  | 'range_denied'
  // 能力陈述不是权限拒绝——该指标未声明下钻（spec §2.6），消费面必须据此换措辞
  | 'no_detail_binding'

export type AuthzResult =
  | {
      ok: true
      plan: {
        sql: string; metricId: string; subject: string; total: boolean
        /**
         * 自动合计计划（spec §8.4）：`metric.totalable === true` 且**非**显式合计模式时在场，
         * 形状与显式合计同一句（`SELECT sum(value) AS total FROM ( <whereAndGroup> ) t`，无
         * LIMIT——截断求和 = 错数）。执行归 query-service；值附到响应 `total` 字段。
         * 显式合计模式（`args.total === true`）不附：plan.sql 本身就是合计，再附 = 重复执行。
         */
        totalSql?: string
        /**
         * 值级掩码展开记录（spec §5.3，P2 T2）：`列 → 记号`（`round:1000` / `nullify`；
         * 整值掩码键为 `<value>`）。**恒在场**（可能为空对象）——空 = 无掩码生效（未声明 /
         * 全部豁免 / 目标未命中）。执行层（query-service）只透传：非空才回包 `masking`。
         */
        applied: Record<string, string>
        /**
         * 值级掩码**豁免**记录（spec §4.4.1 三态，T7 #823）：本次查询里「持码看原值」的列
         * （整值掩码被豁免时记 `<value>`）。**恒在场**（可能为空数组）——空 = 没有列被豁免。
         * 与 `applied` 同源、同一次展开的产物：被豁免 = 声明命中了但 `grantedBy` 在手上
         * ⇒ 掩码**没生效**，与「未声明掩码」在审计里必须区分（前者 = 这个人这次看的是原值）。
         */
        exempted: string[]
      }
    }
  | { ok: false; reason: DenyReason; metricId: string; detail?: string }

/**
 * 词表裁剪：**看不见**，不是调了报错（spec §5 约束 3）。
 *
 * 三个维度**都要**过才可见（`&&`，不是二选一）：
 *   ① `requiredScope`：无门槛（null）或调用方持有该码；
 *   ② `sourceSystem`（spec §3⑧ 的源维度）：**L1 行**只在「本租户已接入该源」时可见；
 *      **L2 行**（`sourceSystem === null`）**恒可见**——它是本租户自己写的声明，没有源维度。
 *   ③ 部门可见（P2，spec 2026-11-12 §8.2 的 AND）：`ownerDept` 空 = 平台通用桶恒过；
 *      否则归属在观看者部门链上、或 `visible_depts` 共享命中其**直属**——判定只经纯谓词
 *      `metricVisibleWithDept`（单一实现，authz.test.ts 静态断言钉住），本文件不自写第二份。
 *
 * 第三参**必填**（不是可选 + 默认空集）：漏传是编译错。若给它一个「恒空 / 不裁」的默认值，
 * 「某个消费通道忘了接投影」就退化成**静默错答**——而它的两种错法都不可观测：
 * 默认空集 ⇒ 该通道整片平台指标消失（fail-closed 但仍无声）；默认不裁 ⇒ 放行未接入源的指标
 * （fail-open，正是 spec 要堵的）。故这里没有默认值这个选项。
 *
 * 第四参 `deptCtx` **可选**，缺省 `undefined` ⇒ owned 行（`ownerDept` 非空）一律不可见
 * （fail-closed：未接线的调用点宁可少给、不可多给；方向与第三参相反——这里缺省只会**多拒**，
 * 不会静默放行）。且 owner_dept 空的行不受影响：现网 57 行全 null ⇒ 接线与否生产行为零变化。
 * 六个调用点在 P2 Task 4 接线（`loadDeptContext` 一次解析、各咽喉透传）。
 *
 * 收口一处：四个消费方（`routes/metrics.ts`、`routes/mcp.ts`、`domain/agent-loop.ts`、
 * `domain/query-service.ts`）**都**经本函数；机器判据在 `catalog-consumers.test.ts`
 * （来源守卫 + 四通道行为一致，防将来新增第五个消费方绕开）。
 */
export function visibleMetrics<T extends SourceTaggedMetric>(
  catalog: readonly T[],
  requester: Requester,
  adoptedSources: ReadonlySet<string>,
  deptCtx?: DeptContext,
): T[] {
  return catalog.filter((m) =>
    (m.requiredScope === null || requester.hasScope(m.requiredScope)) &&
    (m.sourceSystem === null || adoptedSources.has(m.sourceSystem)) &&
    metricVisibleWithDept(m, deptCtx))
}

/**
 * 词表参数面投影（spec 2026-10-15 §2.4）：`{<参数名>: { type, required }}`。
 *
 * **两个消费方共用这一份实现**：HTTP 词表（`routes/metrics.ts` 的 `publicView`）与 agent
 * 工具 `list_metrics`（`domain/agent-loop.ts`）——spec §2.4「list_metrics 与 HTTP 词表共用
 * 该投影」的落点。各写一份的后果可预见：将来给参数面加字段/加类型时漂开一边，模型从
 * 工具面拿到的参数说明与词表接口不一致，臆造键名（spec §1 实测的 `biz_date` 就是这么来的）。
 * `column` 是 SQL 内部面（参数名 ≠ 列名是常态），**不**进投影；`required` 缺省投成显式
 * `false`（声明侧恒缺省 = 空参全量），客户端不用处理「字段缺失」这一态。
 */
export type MetricParamFace = Record<string, { type: MetricParamType; required: boolean }>

export function paramFaceOf(
  params: Record<string, MetricParamDef> | undefined | null,
): MetricParamFace {
  const face: MetricParamFace = {}
  for (const [name, p] of Object.entries(params ?? {})) {
    face[name] = { type: p.type, required: p.required ?? false }
  }
  return face
}

/** 单引号双写（SQL 标准转义）。**只**用于已通过类型校验的值。 */
export function sqlQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const NUMBER_RE = /^-?\d+(\.\d+)?$/

/** 参数值 → SQL 字面量；非法返回 null（调用方转 bad_param）。 */
function literal(param: MetricParamDef, value: unknown): string | null {
  switch (param.type) {
    case 'date':
      return typeof value === 'string' && DATE_RE.test(value) ? `${sqlQuote(value)}::date` : null
    case 'number': {
      const s = typeof value === 'number' ? String(value) : value
      return typeof s === 'string' && NUMBER_RE.test(s) ? s : null
    }
    case 'string':
      return typeof value === 'string' ? sqlQuote(value) : null
    default:
      // 越界 type 必须在这里显式收口（fail-closed），不能指望「union 已闭合 + 无 default」兜底：
      // 穿透 switch 会返回 **`undefined`**，而调用方的判据是 `lit === null` ——
      // `undefined === null` 为 false ⇒ 越界值被**当合法值放行**，拼出 `AND <col> = undefined`：
      // 结果是 `ok: true` + 一条必然报错的 SQL（线上表现为 500 + 误导性 Postgres 语法错误），
      // 而不是可解释的 `bad_param`。类型层（闭合 union）只能挡编译期字面量，挡不住运行时数据——
      // 词表若来自未校验的外部输入（如 T3 `loadOrgCatalog` 读到的 `type: 'DATE'`）就会走到这里。
      return null
  }
}

/**
 * date_range 参数值校验：{from,to} 闭区间。形状坏与顺序错**分开报**——
 * from>to 是 T2「恒空集且不报错」老坑的结构化修复，必须给可解释 detail（range_invalid）。
 */
function rangeLiteral(
  value: unknown,
): { ok: true; from: string; to: string } | { ok: false; detail: 'shape' | 'order' } {
  if (typeof value !== 'object' || value === null) return { ok: false, detail: 'shape' }
  const { from, to } = value as { from?: unknown; to?: unknown }
  if (typeof from !== 'string' || typeof to !== 'string' || !DATE_RE.test(from) || !DATE_RE.test(to)) {
    return { ok: false, detail: 'shape' }
  }
  if (from > to) return { ok: false, detail: 'order' }   // YYYY-MM-DD 字典序即日历序
  return { ok: true, from, to }
}

/** 参数 → WHERE 连接词（` AND col op lit` 数组）。authorize 与下钻（drill.ts）共用同一判据。 */
export type ParamFiltersResult =
  | { ok: true; filters: string[] }
  | { ok: false; reason: 'bad_param'; detail: string }

export function paramFilters(
  params: Record<string, MetricParamDef>,
  args: Record<string, unknown>,
  wantTotal: boolean,
): ParamFiltersResult {
  const filters: string[] = []
  for (const [name, value] of Object.entries(args)) {
    if (wantTotal && name === 'total') continue   // 已消费的保留键不再进参数校验（下钻面 wantTotal=false ⇒ total 是未知键，fail-closed）
    const param = params[name]
    if (!param) return { ok: false, reason: 'bad_param', detail: `unknown_param:${name}` }
    if (value === undefined || value === null || value === '') continue
    if (param.type === 'date_range') {
      const r = rangeLiteral(value)
      if (!r.ok) return { ok: false, reason: 'bad_param', detail: (r.detail === 'order' ? 'range_invalid:' : 'invalid_value:') + name }
      filters.push(` AND ${param.column} BETWEEN ${sqlQuote(r.from)}::date AND ${sqlQuote(r.to)}::date`)
      continue
    }
    const lit = literal(param, value)
    if (lit === null) return { ok: false, reason: 'bad_param', detail: `invalid_value:${name}` }
    filters.push(` AND ${param.column} = ${lit}`)
  }
  return { ok: true, filters }
}

// ── 切片化（spec 2026-10-21 §5）——授权核心的唯一扩展点 ─────────────────────────────
export interface SliceOrderBy { column: string; dir?: 'asc' | 'desc' }
export interface SlicingSpec {
  dimensions?: string[]
  filters?: Record<string, unknown>
  orderBy?: SliceOrderBy[]
  limit?: number
  total?: boolean
}

/** 粒度维度（与 semantic-compiler 的 dimensionNamesOf 同义；authz 零内依赖故自实现）。 */
function grainDimsOf(metric: MetricDef): string[] {
  return metric.groupBy.split(',').map((d) => d.trim()).filter((d) => d !== '')
}

/**
 * L1 `select_sql` 的关系名（sync 的 `buildSelectSql` 形状：`select <expr> as value[, 维度] from <关系>`）。
 *
 * 为什么在这里本地解析而不是 import `parseL1Select`：`semantic-compiler` 运行期 import 本文件的
 * `sqlQuote`，反向 import 会成环。形状契约两侧同源由测试锁住（authz.test.ts 的 ratio 段）。
 * 解析不到 ⇒ null（调用方按非比率指标走，绝不拼一条猜出来的 FROM）。
 */
function relationOfL1Select(selectSql: string): string | null {
  const m = /\bfrom\s+([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?)\s*$/i.exec(selectSql.trim())
  return m === null ? null : m[1]!
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * 维度等值/IN 过滤的**唯一渲染器**：切片 filters（`authorize`）与明细行展开
 * （`runDetailQuery` 的 `detail.filters`）共用——两处各写一份校验，就是第二个事实源。
 *
 * `allowedDims` = 该面允许过滤的维度闭集（切片 = 指标粒度；明细 = 下钻原子粒度）。
 * `paramKeys` = 由声明参数处理、不在这里渲染的键（切片面用；明细面传空——明细没有「并入 args」
 * 这一步，静默跳过等于静默放宽）。
 *
 * 值只接受 string / string[]（`sqlQuote` 转义后拼入 WHERE；键先过 IDENT_RE 再拼，注入面为零）。
 */
export function dimensionFilterFragments(
  allowedDims: readonly string[],
  filters: Record<string, unknown>,
  paramKeys: readonly string[] = [],
): { ok: true; fragments: string[] } | { ok: false; detail: string } {
  const fragments: string[] = []
  for (const [key, value] of Object.entries(filters)) {
    if (paramKeys.includes(key)) continue
    if (!allowedDims.includes(key) || !IDENT_RE.test(key)) return { ok: false, detail: `unknown_dimension:${key}` }
    if (Array.isArray(value)) {
      if (value.length === 0) return { ok: false, detail: `empty_in_filter:${key}` }
      const lits = value.map((v) => (typeof v === 'string' ? sqlQuote(v) : null))
      if (lits.some((l) => l === null)) return { ok: false, detail: `invalid_value:${key}` }
      fragments.push(` AND ${key} in (${lits.join(', ')})`)
    } else if (typeof value === 'string') {
      fragments.push(` AND ${key} = ${sqlQuote(value)}`)
    } else {
      return { ok: false, detail: `invalid_value:${key}` }
    }
  }
  return { ok: true, fragments }
}

/**
 * 切片 filters 的**前置校验 + 字面量渲染**（authorize 里调，产物交 authorizeCore 拼进 WHERE）。
 * 维度过滤与声明参数过滤落在**同一段** whereAndGroup 里（spec：filters = 已声明参数 + 维度等值/IN），
 * 故必须经 `extraFilters` 在 authorizeCore 组装 filters 数组时追加，而不是事后拼字符串——
 * GROUP BY 在 inner 尾部，事后追加会拼到 GROUP BY 之后（SQL 语法错）。
 * 声明参数键不在这里处理（authorizeCore 的既有循环按类型走 literal/rangeLiteral）。
 */
function sliceFilterFragments(
  metric: MetricDef, slicing: SlicingSpec,
): { ok: true; fragments: string[] } | { ok: false; detail: string } {
  return dimensionFilterFragments(grainDimsOf(metric), slicing.filters ?? {}, Object.keys(metric.params))
}

/**
 * authorize 的**内核**：声明/scope/保留键/参数校验 + 内层 whereAndGroup（掩码展开后）。
 * 实现 = 原 authorize 函数体逐字保留，仅两处差异：
 *   ① 保留键检查的键集 = 调用方合并后的 args（切片 filters 已并入——见 authorize）；
 *   ② 函数末尾不再组装 detail sql，改为返回组装材料（inner = whereAndGroup）。
 * `extraFilters` = 切片维度过滤的已渲染片段（sliceFilterFragments 产物），在既有
 * filters 循环之后、`filters.join('')` 之前 push——与声明参数同一位置拼装；
 * 主体钉死那行不变（`WHERE subjectColumn = subject` 值只来自 requester.orgId）。
 *
 * 消费方：authorize（全形态）与 toolbox 的 sample_dimension_values（拿 inner 包 distinct 计数）。
 */
export function authorizeCore(
  catalog: MetricDef[], requester: Requester, metricId: string,
  args: Record<string, unknown>, maskCatalog: MetricDef[], extraFilters: string[],
  scopePlan?: ScopePlan,
): {
  ok: true; inner: string; subject: string; metric: MetricDef; applied: Record<string, string>; exempted: string[]
  wantTotal: boolean
  /**
   * 比率指标的分组聚合 SQL 生成器（迁移 060）：`dims=[]` ⇒ 单行合计；否则按 dims 分组。
   * 非比率指标 / 关系名解析不到 ⇒ 缺省（调用方走原有 `sum(value)` 路径，逐字节不变）。
   */
  ratioDimsSql?: (dims: readonly string[]) => string
}
  | { ok: false; reason: DenyReason; metricId: string; detail?: string } {
  const metric = catalog.find((m) => m.id === metricId)
  if (!metric) return { ok: false, reason: 'metric_not_declared', metricId }
  if (metric.requiredScope !== null && !requester.hasScope(metric.requiredScope)) {
    return { ok: false, reason: 'metric_not_authorized', metricId }
  }
  // 数据范围门：scope 不够/维度不可用 ⇒ 拒绝；detail 保留可解释原因（不静默放行）。
  if (scopePlan?.denial !== undefined && scopePlan.denial !== null) {
    return { ok: false, reason: 'range_denied', metricId, detail: scopePlan.denial }
  }

  for (const key of Object.keys(args)) {
    if ((SUBJECT_RESERVED_KEYS as readonly string[]).includes(key)) {
      return { ok: false, reason: 'subject_pinned_by_platform', metricId }
    }
  }

  // 合计形态（spec §8.1）：`total` 是查询面**保留键**，**仅**布尔 true 被消费；
  // 其余任何值（含字符串 "true"）不消费 → 落进下方参数循环 → `unknown_param:total`（fail-closed）。
  // 它只是聚合形态开关：subject 钉死逻辑不受影响（下方 subject 仍只来自 requester.orgId）。
  const wantTotal = args.total === true

  // 参数 → 过滤词抽取（下钻共用同一判据，参数→SQL 判据单源）；拒绝形状回填 metricId。
  const pf = paramFilters(metric.params, args, wantTotal)
  if (!pf.ok) return { ok: false, reason: pf.reason, metricId, detail: pf.detail }
  const filters = pf.filters
  // 切片维度过滤（sliceFilterFragments 产物）与声明参数同一位置拼装（spec §5：filters = 声明参数 + 维度等值/IN）。
  filters.push(...extraFilters)
  // 数据范围 filters（spec 2026-11-10）：与声明参数/切片维度同一位置，绝不事后拼到 GROUP BY 之后。
  if (scopePlan?.filters !== undefined) filters.push(...scopePlan.filters)
  for (const [name, param] of Object.entries(metric.params)) {
    const v = args[name]
    if (param.required && (v === undefined || v === null || v === '')) {
      return { ok: false, reason: 'bad_param', metricId, detail: `missing_param:${name}` }
    }
  }

  // 主体值只来自 requester.orgId —— 本行是本文件存在的理由
  const subject = requester.orgId
  // 值级掩码定点展开（spec §5.3，P2 T2）：授权时刻对内层 select 的**副本**做列引用替换——
  // 掩码包在聚合内部（sum(round(x,-n))，不是 round(sum(x))）。放在 whereAndGroup 拼装之前，
  // 故明细、显式合计、自动合计**读的是同一个内层 select** ⇒ total 与明细行用同一套掩码值
  // （spec §3.2 不变量 2：合计与明细不得一个掩一个不掩）。
  // ★ 按**列**解析（spec §5.3.1 R10 裁决 C，堵 #820）：掩码集从**全量** catalog 取，不再只读
  //   本行 `metric.masks`——L2 行 masks 恒 null，只读本行 ⇒ L2 恒不掩（fail-open 洞）。
  const masks = effectiveMasks(maskCatalog, metric)
  const masked = maskedSelectSql(metric.selectSql, masks, requester.hasScope)
  const where =
    ` WHERE ${metric.subjectColumn} = ${sqlQuote(subject)}` +
    filters.join('')
  const inner = `${masked.sql}${where}` + (metric.groupBy ? ` GROUP BY ${metric.groupBy}` : '')
  // 比率（060）：`select_sql` 已把 num/den 拼死，外层 sum(value) 是「把各粒度比率相加」。
  // 有 `ratio` 时另建一份**同一过滤面**的聚合 select（可选维度），合计 = Σ分子/Σ分母。
  // 掩码走同一次展开（声明相同 ⇒ 分子/分母列上的掩码与明细一致）。
  const ratioDimsSql = ratioDimsSqlOf(metric, masks, requester.hasScope, where)
  return {
    ok: true, inner, subject, metric, applied: masked.applied, exempted: masked.exempted, wantTotal,
    ...(ratioDimsSql === undefined ? {} : { ratioDimsSql }),
  }
}

/**
 * 比率指标的聚合 select（迁移 060）。`dims` 为空 ⇒ 无 GROUP BY（单行合计）：
 *   `select <num> / nullif(<den>, 0) as value[, dims] from <relation> WHERE …[ GROUP BY dims]`
 *
 * ⚠️ 空分母 → NULL（与声明侧 `nullif` 同一口径），绝不产出 0/0 或 0。
 * ⚠️ 关系名取自 `select_sql` 的**同一个** FROM（ratio 表达式就写在这个关系上）——不引入第二个数据源。
 */
function ratioDimsSqlOf(
  metric: MetricDef,
  masks: MaskSpec[] | null,
  hasScope: (scope: string) => boolean,
  where: string,
): ((dims: readonly string[]) => string) | undefined {
  if (metric.ratio == null) return undefined
  const relation = relationOfL1Select(metric.selectSql)
  if (relation === null) return undefined
  const { numerator, denominator } = metric.ratio
  return (dims) => {
    const sel = dims.length === 0
      ? `select ${numerator} / nullif(${denominator}, 0) as value from ${relation}`
      : `select ${numerator} / nullif(${denominator}, 0) as value, ${dims.join(', ')} from ${relation}`
    // 掩码在「值表达式内」展开（与 select_sql 同一条定点替换）；关系/维度不参与掩码。
    const sql = maskedSelectSql(sel, masks, hasScope).sql
    return `${sql}${where}${dims.length === 0 ? '' : ` GROUP BY ${dims.join(', ')}`}`
  }
}

/**
 * SQL 组装**单函数**（spec：切片 SQL 只在这一处组装；三形态共用同一 inner——
 * 主体值只存在于 inner 那段 WHERE，本函数不引入任何第二主体来源）。
 * `slicing === undefined` 的输出与重构前的三段组装**逐字节一致**（authz.test.ts 既有段是回归锁）。
 */
function buildSlicedPlan(p: {
  metric: MetricDef; inner: string; slicing: SlicingSpec | undefined; wantTotal: boolean
  ratioDimsSql?: (dims: readonly string[]) => string
}): { sql: string; totalSql?: string } {
  const { metric, inner, slicing, wantTotal, ratioDimsSql } = p
  const dims = grainDimsOf(metric)
  const limit = slicing?.limit === undefined ? MAX_QUERY_ROWS : Math.min(slicing.limit, MAX_QUERY_ROWS)
  const selDims = slicing?.dimensions === undefined ? null : [...new Set(slicing.dimensions)]
  const isFullSet = selDims === null || (selDims.length === dims.length && dims.every((d) => selDims.includes(d)))

  if (wantTotal || (selDims !== null && selDims.length === 0)) {
    // 显式合计 / dimensions=[]：无外层 LIMIT——合计必须作用于全量匹配行（截断求和 = 错数）。
    // `value` 是 sync 编译器给指标 expression 的固定别名（buildSelectSql：`select <expr> as value, …`）。
    // 比率（060）：合计 = Σ分子/Σ分母，**不是** Σvalue（那是把各粒度比率相加）。
    if (ratioDimsSql !== undefined) return { sql: `SELECT value AS total FROM ( ${ratioDimsSql([])} ) t` }
    return { sql: `SELECT sum(value) AS total FROM ( ${inner} ) t` }
  }
  if (isFullSet) {
    // 明细形态（dimensions 缺省）：确定性截断（spec §10.3）——GROUP BY 与 LIMIT 之间补
    // `ORDER BY bizday DESC`，截断集最新优先；切片给了 orderBy 则以它为准（列已在 authorize 校验）。
    //
    // ⚠️ **必须补满次序键**（2026-12-04，#1723）：只按 bizday 排，同一天内的行序由执行计划
    // 决定 ⇒ 截断边界落在某天中间时，取到的是**任意子集**，求和随计划漂移（实测同一查询
    // 三次 30,516 / 30,255 / 29,257）。把除 bizday 外的粒度维按 grain 顺序追加为 tie-break，
    // 截断窗口才可复现。
    const ob = slicing?.orderBy
    const tieBreak = dims.filter((d) => d !== 'bizday')
    const detailOrder = ob !== undefined && ob.length > 0
      ? ` ORDER BY ${ob.map((o) => `${o.column} ${o.dir === 'asc' ? 'asc' : 'desc'}`).join(', ')}`
      : (/\bbizday\b/.test(metric.groupBy)
        ? ` ORDER BY bizday DESC${tieBreak.length > 0 ? `, ${tieBreak.join(', ')}` : ''}`
        : '')
    const sql = `${inner}${detailOrder} LIMIT ${limit}`
    // 自动合计（spec §8.4）仅「未切片」（slicing === undefined = 现状行为）；
    // 切片形态只在显式 total=true 时给 totalSql——切片后的部分合计不是全局合计，缺省即「未请求」。
    const totalSql = !wantTotal && metric.totalable === true && (slicing === undefined || slicing.total === true)
      ? `SELECT sum(value) AS total FROM ( ${inner} ) t`
      : (!wantTotal && ratioDimsSql !== undefined && slicing?.total === true
        ? `SELECT value AS total FROM ( ${ratioDimsSql([])} ) t`
        : undefined)
    return { sql, ...(totalSql !== undefined ? { totalSql } : {}) }
  }
  // 真子集 = 外层再聚合（掩码先于聚合不变量：掩码已在内层列引用处展开）。
  // 要求 totalable（不可加指标的子集再聚合 = 错数），该拒绝在 authorize 的前置校验里给出。
  // 显式 total=true ⇒ 附 totalSql（过滤范围的部分合计；缺省不带——部分合计≠全局合计）。
  // 比率（060）：分组逐点各自 Σ分子/Σ分母；totalSql 同理。
  const totalSql = slicing !== undefined && slicing.total === true
    ? (ratioDimsSql !== undefined
      ? `SELECT value AS total FROM ( ${ratioDimsSql([])} ) t`
      : `SELECT sum(value) AS total FROM ( ${inner} ) t`)
    : undefined
  // 子集聚合也要吃 orderBy（Top-N）：外层输出列 = selDims + value，按 value/dim 排。
  const ob = slicing?.orderBy ?? []
  const orderSql = ob.length > 0
    ? ` ORDER BY ${ob.map((o) => `${o.column} ${o.dir === 'asc' ? 'asc' : 'desc'}`).join(', ')}`
    : ''
  if (ratioDimsSql !== undefined) {
    return { sql: `${ratioDimsSql(selDims)}${orderSql} LIMIT ${limit}`, ...(totalSql !== undefined ? { totalSql } : {}) }
  }
  return {
    sql: `select ${selDims.join(', ')}, sum(value) as value from ( ${inner} ) t group by ${selDims.join(', ')}${orderSql} LIMIT ${limit}`,
    ...(totalSql !== undefined ? { totalSql } : {}),
  }
}

/**
 * 授权 + 出计划（对外签名不变，第 6 参可选）。拒绝链顺序照原型：
 * 未声明 → 未授权 → 保留键（args ∪ slicing.filters）→ 切片形状 → 参数/内核。
 */
export function authorize(
  catalog: MetricDef[], requester: Requester, metricId: string,
  args: Record<string, unknown>, maskCatalog: MetricDef[], slicing?: SlicingSpec,
  scopePlan?: ScopePlan,
): AuthzResult {
  const metric = catalog.find((m) => m.id === metricId)
  if (!metric) return { ok: false, reason: 'metric_not_declared', metricId }
  if (metric.requiredScope !== null && !requester.hasScope(metric.requiredScope)) {
    return { ok: false, reason: 'metric_not_authorized', metricId }
  }
  // 切片 filters 里**声明参数键**并入 args（authorizeCore 的参数循环按类型校验它们）；
  // 维度键不并入——它们已被 sliceFilterFragments 渲染成 extraFilters，进 args 会撞 unknown_param。
  const declaredSliceFilters = slicing === undefined
    ? {}
    : Object.fromEntries(Object.entries(slicing.filters ?? {}).filter(([k]) => metric.params[k] !== undefined))
  const mergedArgs = slicing === undefined ? args : { ...args, ...declaredSliceFilters }
  if (slicing !== undefined) {
    // 保留键检查覆盖 args ∪ 全部 filters（维度键也不例外——主体钉死唯一检查点仍是这一个循环语义）
    for (const key of Object.keys({ ...args, ...(slicing.filters ?? {}) })) {
      if ((SUBJECT_RESERVED_KEYS as readonly string[]).includes(key)) {
        return { ok: false, reason: 'subject_pinned_by_platform', metricId }
      }
    }
    const grain = grainDimsOf(metric)
    if (slicing.dimensions !== undefined) {
      for (const d of slicing.dimensions) {
        if (!grain.includes(d) || !IDENT_RE.test(d)) {
          return { ok: false, reason: 'bad_param', metricId, detail: `unknown_dimension:${d}` }
        }
      }
      const sel = [...new Set(slicing.dimensions)]
      // 真子集 / 空集都要做外层再聚合 ⇒ 不可加指标拒绝（fail-closed，spec §5「totalable」约束）。
      // 比率指标例外（060）：它的再聚合是 Σ分子/Σ分母（不是 Σvalue），语义合法。
      if ((sel.length === 0 || sel.length < grain.length) && metric.totalable !== true && metric.ratio == null) {
        return { ok: false, reason: 'bad_param', metricId, detail: 'slicing_not_additive' }
      }
    }
    const orderScope = slicing.dimensions !== undefined
      ? (slicing.dimensions.length === 0 ? grain : [...new Set(slicing.dimensions)])
      : grain
    // `value` 是聚合值的固定别名（内外层都叫它）——Top-N 必须能按它排序。
    // 2026-11-09 真机：只允许维度列 ⇒ 「按供应商前 5」的 orderBy:[{column:'value'}] 被拒，
    // 模型退化成 limit:500 拉回来自行排序。
    const orderColumns = [...orderScope, 'value']
    for (const o of slicing.orderBy ?? []) {
      if (!orderColumns.includes(o.column) || !IDENT_RE.test(o.column)) {
        return { ok: false, reason: 'bad_param', metricId, detail: `unknown_order_column:${o.column}` }
      }
      if (o.dir !== undefined && o.dir !== 'asc' && o.dir !== 'desc') {
        return { ok: false, reason: 'bad_param', metricId, detail: `invalid_order_dir:${o.column}` }
      }
    }
    if (slicing.limit !== undefined && (typeof slicing.limit !== 'number' || !Number.isInteger(slicing.limit) || slicing.limit <= 0)) {
      return { ok: false, reason: 'bad_param', metricId, detail: 'invalid_limit' }
    }
    const fragments = sliceFilterFragments(metric, slicing)
    if (!fragments.ok) return { ok: false, reason: 'bad_param', metricId, detail: fragments.detail }
    const core = authorizeCore(catalog, requester, metricId, mergedArgs, maskCatalog, fragments.fragments, scopePlan)
    if (!core.ok) return core
    return {
      ok: true,
      plan: {
        ...buildSlicedPlan({
          metric, inner: core.inner, slicing, wantTotal: core.wantTotal,
          ...(core.ratioDimsSql === undefined ? {} : { ratioDimsSql: core.ratioDimsSql }),
        }),
        metricId, subject: core.subject, total: core.wantTotal,
        applied: core.applied, exempted: core.exempted,
      },
    }
  }
  // slicing 缺省：与现状同一条路径（buildSlicedPlan 对 undefined 的输出 = 旧三段逐字节）
  const core = authorizeCore(catalog, requester, metricId, args, maskCatalog, [], scopePlan)
  if (!core.ok) return core
  return {
    ok: true,
    plan: {
      ...buildSlicedPlan({
        metric, inner: core.inner, slicing: undefined, wantTotal: core.wantTotal,
        ...(core.ratioDimsSql === undefined ? {} : { ratioDimsSql: core.ratioDimsSql }),
      }),
      metricId, subject: core.subject, total: core.wantTotal,
      applied: core.applied, exempted: core.exempted,
    },
  }
}
