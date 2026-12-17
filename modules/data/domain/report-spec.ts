// report-spec.ts — 平台自绘的**声明式规格**（spec §3⑥；计划 6）。
//
// 两条硬约束写在类型里，不写在提示词里：
//  ① **每一层 `.strict()`**：白名单外的键一律 400。理由与 routes/metrics.ts 那句同款——
//     `.strict()` 是「禁任意 SQL」的**机检落点**：用 zod 默认的 strip，调用方塞一个 `selectSql`
//     会**静默无效**（spec §3⑥ 实测过：没有白名单时，规格里多塞一个可执行字段被**照单接受**）。
//  ② **图型白名单是代码常量**（人裁 2026-09-30）：租户与 agent 只能选、不能扩；
//     加图型 = 改这个常量 + 加渲染分支 + 测试，**走 PR**。做成 env/DB 可配会让
//     「渲染器能力」与「平台代码」脱钩 ⇒ 库里加了图型而渲染器不认 = **静默空白**。
import { z } from 'zod'
import { VALUE_FORMATS, type ValueFormat } from './value-formats'
import { parseTokens, tokenIssue } from './report-token-parse'

export const CHART_TYPES = ['line', 'bar', 'table', 'cross_table', 'waterfall', 'bullet', 'sparkline', 'kpi', 'text', 'ai_text', 'hierarchy_table'] as const
export const MAX_PANELS = 24
export const MAX_DIMS = 4
/** 多度量宽表列上限（P1b：目标品牌表 7 列；原为 4）。 */
export const MAX_TABLE_MEASURES = 8
/** 层级表（P2）单层的度量列上限：13 列 = legacy 12 列 + 出库毛利，留少量余量。 */
export const MAX_LEVEL_MEASURES = 16
/** 层级表的层名闭集（自上而下由粗到细）。 */
export const HIERARCHY_LEVELS = ['total', 'war_zone', 'region_l2', 'store'] as const
export const MAX_TEXT = 2000
export { VALUE_FORMATS, type ValueFormat }

/** 小数位覆盖（0–4）；不给 = 该格式的默认位数（旧报表逐字不变）。 */
const Decimals = z.number().int().min(0).max(4)
/** 多页上限（R3 多页/打印）：页数过多等于把「一篇报告」变成「一个站点」，导航与打印都失真。 */
export const MAX_PAGES = 12

const RangeValueSchema = z.object({
  from: z.string().min(1).max(32),
  to: z.string().min(1).max(32),
}).strict()
const ArgValue = z.union([z.string(), z.number(), z.boolean(), RangeValueSchema])
const ArgsSchema = z.record(ArgValue).default({})
const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const MonthStr = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)

export const PeriodSchema = z.object({
  mode: z.enum(['month', 'last_7_days', 'custom', 'day']),
  month: MonthStr.optional(),
  day: DateStr.optional(),
  from: DateStr.optional(),
  to: DateStr.optional(),
}).strict().superRefine((p, ctx) => {
  if (p.mode === 'month' && p.month === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['month'], message: 'mode=month 需要 month' })
  }
  if (p.mode === 'day' && p.day === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['day'], message: 'mode=day 需要 day' })
  }
  if (p.mode === 'custom') {
    if (p.from === undefined || p.to === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['from'], message: 'mode=custom 需要 from/to' })
    } else if (p.from > p.to) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['to'], message: 'from 必须 <= to' })
    }
  }
})

const SliceSchema = z.object({
  dimensions: z.array(z.string().min(1).max(64)).max(MAX_DIMS).optional(),
  orderBy: z.array(z.object({
    column: z.string().min(1).max(64),
    dir: z.enum(['asc', 'desc']),
  }).strict()).max(4).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  total: z.boolean().optional(),
}).strict()

const metricBase = {
  title: z.string().trim().min(1).max(120),
  metricId: z.string().min(1).max(128),
  args: ArgsSchema,
  span: z.number().int().min(1).max(24).default(12),
  timeScoped: z.boolean().default(true),
  /** 多页归属（1-based；缺省第 1 页）。只在报表声明 `pages` 时有意义（顶层 superRefine 校验）。 */
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
}

/** 图表的对比基线：`prev_*` 一条曲线，另可用 `compareYoY` 再叠去年同期。 */
const ChartCompare = z.enum(['none', 'prev_period', 'prev_month', 'prev_year']).optional()

/** 目标线（L4）：与指标同量纲的静态参考值（与 bullet 的 `target` 同一口径，不造第二套语义）。 */
const TargetLine = z.number().finite()

/**
 * 颜色语义（L4，数据驱动）：`target` = 按目标线着色（达标绿 / 未达标红）。
 * 只允许**柱状 + 单系列 + 无对比**：
 *  · 没有 target ⇒ 没有着色依据；
 *  · 有对比基线 ⇒ 对比系列也会被同一规则染色（上期不达标被染红，读者会误以为本期）；
 *  · 多系列（dims/slice 含系列维）⇒ 颜色被「达标/未达标」占用，系列辨识丢失；
 *  · 折线整条走势不能用一个颜色表达逐点达标 ⇒ 本期只开柱状（有案例再扩）。
 */
const ColorSemantics = z.enum(['target']).optional()

const LinePanel = z.object({
  chart: z.literal('line'), ...metricBase,
  dims: z.array(z.string().min(1).max(64)).max(MAX_DIMS).default([]),
  slice: SliceSchema.optional(),
  compare: ChartCompare,
  compareYoY: z.boolean().optional(),
  /** 目标线（L4）：画一条水平参考线；与指标同量纲（percent 时是比率，如 0.2 = 20%）。 */
  target: TargetLine.optional(),
}).strict()
const BarPanel = z.object({
  chart: z.literal('bar'), ...metricBase,
  dims: z.array(z.string().min(1).max(64)).max(MAX_DIMS).default([]),
  slice: SliceSchema.optional(),
  compare: ChartCompare,
  compareYoY: z.boolean().optional(),
  /**
   * 堆叠（L4，R3 收尾）：多系列柱叠加成一柱。**与对比基线互斥**（顶层 superRefine）——
   * 「本期堆叠 + 上期堆叠」画在同一 x 上无法区分两组，语义会骗人。
   * 组合（分组柱）是本图型多系列的**默认形态**，不需要开关。
   */
  stack: z.boolean().optional(),
  /** 目标线（L4）：同 line。 */
  target: TargetLine.optional(),
  /** 颜色语义（L4）：同 line。 */
  colorSemantics: ColorSemantics,
}).strict()

/**
 * table 的**渲染期列投影**（设计 §7.3.1）：只影响展示，不进 `/query`。
 * 非可加指标不能做子集聚合（`authorize` 拒），但原始 grain 明细会把内部列摊给用户；
 * 用这个只读投影收口。列名唯一、1..32 个。
 */
const TableColumnsSchema = z.array(z.string().trim().min(1).max(64)).min(1).max(32)
  .refine((cols) => new Set(cols).size === cols.length, { message: 'DUPLICATE_COLUMN' })

/**
 * 着色规则（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.4）：只染「状态量」，判定在
 * `report-format.ts` 的 `threeToneOf`（一个实现）。模板只**引用**参照（时间进度指标 / 同表另一列 / 内联阈值），
 * 不重声明口径（路线图硬规则 1）。阈值内联与 `bullet` 的内联 `target` 同一先例。
 */
export const ToneSchema = z.discriminatedUnion('kind', [
  /** ÷ 时间进度（另一个指标）三色：≥1 绿、≥0.8 琥珀、其余红。 */
  z.object({ kind: z.literal('pace'), paceMetricId: z.string().min(1).max(128) }).strict(),
  /** ÷ 同表另一列（按列头找）三色，如配销比 ÷ 配销比目标。 */
  z.object({ kind: z.literal('vs_target'), targetLabel: z.string().min(1).max(60) }).strict(),
  /** ÷ 固定阈值三色，如毛利率 ÷ 12%。 */
  z.object({ kind: z.literal('vs_floor'), floor: z.number().finite() }).strict(),
  /** 低于阈值标红，其余不着色。 */
  z.object({ kind: z.literal('below_floor'), floor: z.number().finite() }).strict(),
  /** 负数标红。 */
  z.object({ kind: z.literal('negative') }).strict(),
])
export type MeasureTone = z.infer<typeof ToneSchema>

const TableMeasure = z.object({
  metricId: z.string().min(1).max(128),
  /** 列头（缺省 = 词表指标标题）。 */
  label: z.string().trim().min(1).max(60).optional(),
  /** 列格式（缺省 = 原样展示）。 */
  format: z.enum(VALUE_FORMATS).optional(),
  decimals: Decimals.optional(),
  /** 目标值（W2 条件格式与未来参考线共用；与指标同量纲）。 */
  target: z.number().finite().optional(),
  /** 条件格式（W2）：按 target 达标绿/未达标红；必须带 target（superRefine）。 */
  colorSemantics: z.enum(['target']).optional(),
  /** 着色规则（P4-1）：声明后优先于 W2 的 `colorSemantics`。 */
  tone: ToneSchema.optional(),
  /** 整列浅灰（次要列，如配销比目标）。 */
  muted: z.boolean().optional(),
  /**
   * 期已结束就显示空值文案（P4-2）：老系统在已结束的期里，「当天 / 剩余日均」这类只对进行中的期有意义的列显示 `—`。
   * 「已结束」= 期间全跨度的期末早于今天（纯日期）。
   */
  hideAfterPeriodEnd: z.boolean().optional(),
}).strict()

/** 交叉表（R3 组件①）：行维度（1–2）+ 列维度（1），单元格 = 指标合计。 */
const CrossTablePanel = z.object({
  chart: z.literal('cross_table'),
  title: z.string().trim().min(1).max(120),
  /** 单度量形态（既有）。带 measures 时必须缺席。 */
  metricId: z.string().min(1).max(128).optional(),
  args: ArgsSchema,
  /** 行维度：1–2 个（多值时按 ` / ` 连接成行标签）。 */
  rows: z.array(z.string().min(1).max(64)).min(1).max(2),
  /** 列维度：1 个。 */
  columns: z.string().min(1).max(64),
  format: z.enum(VALUE_FORMATS).default('number'),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  span: z.number().int().min(1).max(24).default(24),
  timeScoped: z.boolean().default(true),
  /** 多度量形态（W3）：1–8 个度量，单元格按指标分组并排。 */
  measures: z.array(TableMeasure).min(1).max(MAX_TABLE_MEASURES).optional(),
}).strict()

/**
 * 瀑布图（R3 组件②）：**环比的差异分解**。每根 = 某维度值对「本期 − 上期」的贡献，
 * 最后一根 = 合计变化（校验位）。维度固定 1 个（多维度会让贡献不可读）。
 */
const SparklinePanel = z.object({
  chart: z.literal('sparkline'),
  title: z.string().trim().min(1).max(120),
  metricId: z.string().min(1).max(128),
  args: ArgsSchema,
  format: z.enum(VALUE_FORMATS).default('number'),
  compare: z.enum(['auto', 'prev_period', 'prev_month', 'none']).default('auto'),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  span: z.number().int().min(1).max(24).default(6),
  timeScoped: z.boolean().default(true),
}).strict()

/**
 * 目标对比卡（R3 组件③）：当前合计 vs 声明的目标值。目标先内联声明（\`target\`），
 * P2 的租户/门店参数化目标上线后可作为**覆盖源**接入（读取顺序：请求参数 > 租户配置 > 内联声明）。
 */
const BulletPanel = z.object({
  chart: z.literal('bullet'),
  title: z.string().trim().min(1).max(120),
  metricId: z.string().min(1).max(128),
  args: ArgsSchema,
  /** 目标值（与指标同量纲：format=percent 时是比率，如 0.2 = 20%）。 */
  target: z.number().finite(),
  format: z.enum(VALUE_FORMATS).default('number'),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  span: z.number().int().min(1).max(24).default(12),
  timeScoped: z.boolean().default(true),
}).strict()

const WaterfallPanel = z.object({
  chart: z.literal('waterfall'),
  title: z.string().trim().min(1).max(120),
  metricId: z.string().min(1).max(128),
  args: ArgsSchema,
  dims: z.array(z.string().min(1).max(64)).length(1),
  compare: z.enum(['prev_period', 'prev_month']).default('prev_period'),
  format: z.enum(VALUE_FORMATS).default('number'),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  span: z.number().int().min(1).max(24).default(24),
  timeScoped: z.boolean().default(true),
}).strict()

/**
 * 可折叠明细（R3 组件⑤）：table 面板的行展开。只声明「展开时看什么」——
 * 具体取数走明细下钻唯一入口 `runDetailQuery`（授权/掩码/审计/行数闸同一份），
 * 版式参数不在这里。**必须**配分组（`slice.dimensions` 或 `dims` 非空），
 * 未分组的 surface 是原子行，没有「展开这一组」的语义（顶层 superRefine 拒绝）。
 */
const TableExpand = z.object({
  /** 展开区展示的维度（缺省 = 指标的下钻原子粒度全集）。服务端再校验 ⊆ drill 闭集。 */
  dimensions: z.array(z.string().min(1).max(64)).min(1).max(MAX_DIMS).optional(),
  /** 单次展开最多返回的行数（1..500；缺省 50，与下钻面默认值一致）。 */
  limit: z.number().int().min(1).max(500).optional(),
}).strict()

/**
 * 多度量列（类 Excel 宽表，2026-11-17 开发地图 W1）：一张表并排多个指标。
 * 合并是**纯展示级外连接**（无算术）；每列各自的授权/掩码/审计由各自 `/query` 保证。
 * 「计算列」（客单价这类派生口径）**不在这里**——走 L2 变更单提案，这是地图 §1 红线。
 */


const TablePanel = z.object({
  chart: z.literal('table'),
  title: z.string().trim().min(1).max(120),
  /** 单度量形态（既有行为）。带 `measures` 时必须缺席（互斥由顶层 superRefine 判）。 */
  metricId: z.string().min(1).max(128).optional(),
  args: ArgsSchema,
  span: z.number().int().min(1).max(24).default(12),
  timeScoped: z.boolean().default(true),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  dims: z.array(z.string().min(1).max(64)).max(MAX_DIMS).default([]),
  slice: SliceSchema.optional(),
  columns: TableColumnsSchema.optional(),
  expandable: TableExpand.optional(),
  /** 多度量形态（W1）：1–8 个度量列，按声明顺序并排。 */
  measures: z.array(TableMeasure).min(1).max(MAX_TABLE_MEASURES).optional(),
  /**
   * 排行榜（P3 S2）：多度量表按**第一列度量**降序取前 N 行。纯展示级排序截断（不做算术），
   * 取全量分组结果在渲染端排序 ⇒ 不依赖服务端「按度量排序」（授权边界未放开）。
   * 只允许与 `measures` 同用（单度量表的行是原始粒度，排序截断没有「榜」的语义）。
   */
  topN: z.number().int().min(1).max(100).optional(),
  /** 列显示名（P4-1）：键 = 回包列名或度量列头；只影响展示。 */
  columnLabels: z.record(z.string().trim().min(1).max(64), z.string().trim().min(1).max(60)).optional(),
  /** 不渲染的列（P4-1）：如键列 `system_book`、辅助列。 */
  hide: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  /** 合计行（P4-1）：末行「合计」，各度量列显示回包的 `total`（服务端算，渲染层不做算术）。 */
  summary: z.literal('total').optional(),
  /** 行序（P4-1，只影响展示）：第一个维度列取值的先后；没列出的排其后、保持服务端顺序。 */
  rowOrder: z.array(z.string().trim().min(1).max(64)).min(1).max(50).optional(),
  /** 表尾行（P4-1）：把 `column = equals` 的那一行数据（如 mart 自带的「合计」）挪到表尾。 */
  footerRow: z.object({ column: z.string().trim().min(1).max(64), equals: z.string().trim().min(1).max(64) }).strict().optional(),
}).strict()

/**
 * 层级表（P2，spec 2026-12-04-goal-dashboard-p2-hierarchy-design.md）：一张可折叠的树，
 * 每层是「按本层 dims 服务端分组」的多度量宽表（N 个度量 = N 条 /query，授权/审计同链）。
 * 树的拼装是纯展示（父层维度值相等即父子），**不做任何算术**：比率列来自本层自己的 ratio 指标。
 */
const HierarchyLevel = z.object({
  level: z.enum(HIERARCHY_LEVELS),
  /** 本层分组维（必须 ⊆ 本层指标的 grain）。子层必须包含父层的全部维度（父子按它们匹配）。 */
  dims: z.array(z.string().min(1).max(64)).min(1).max(MAX_DIMS),
  measures: z.array(TableMeasure).min(1).max(MAX_LEVEL_MEASURES),
  /** 同级排序：按该度量列降序（下标；缺省保持服务端顺序）。 */
  sortBy: z.number().int().min(0).max(MAX_LEVEL_MEASURES - 1).optional(),
  /** 窄屏只显示的度量列下标（其余列进行详情抽屉）。 */
  mobileMeasures: z.array(z.number().int().min(0).max(MAX_LEVEL_MEASURES - 1)).min(1).max(4).optional(),
}).strict()

const HierarchyTablePanel = z.object({
  chart: z.literal('hierarchy_table'),
  title: z.string().trim().min(1).max(120),
  args: ArgsSchema,
  span: z.number().int().min(1).max(24).default(24),
  timeScoped: z.boolean().default(true),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  /** 自上而下的树层（2–4 层，由粗到细）。 */
  levels: z.array(HierarchyLevel).min(2).max(4),
  /** 首列（名称列）标题；缺省「战区 / 小区 / 门店」（P4-1）。 */
  labelColumn: z.string().trim().min(1).max(60).optional(),
}).strict()

const KpiPanel = z.object({
  chart: z.literal('kpi'),
  title: z.string().trim().min(1).max(120),
  metricId: z.string().min(1).max(128),
  denominatorMetricId: z.string().min(1).max(128).optional(),
  args: ArgsSchema,
  format: z.enum(VALUE_FORMATS),
  decimals: Decimals.optional(),
  /** 数据状态徽标（P4-1）：已完成 / 部分 / 缺失 / 未就绪。 */
  badge: z.boolean().optional(),
  /** 副行（P4-1）：L2 token 文本，如 `{{metric:a|fmt:wan}} / {{metric:b|fmt:wan}} · 进度 {{metric:p|fmt:percent|decimals:0}}`。 */
  subLine: z.string().trim().min(1).max(400).optional(),
  /** 大数字着色（P4-1）。 */
  tone: ToneSchema.optional(),
  /** 悬停卡（P4-1）：总目标 / 总完成 / 完成率。 */
  hover: z.boolean().optional(),
  /** 「计算过程」入口的位置：`link` = 卡面链接（既有）；`hover` = 进悬停卡。 */
  receipt: z.enum(['link', 'hover']).optional(),
  compare: z.enum(['auto', 'prev_period', 'prev_month', 'none']).default('auto'),
  /** 额外展示「去年同期」对比（同比）；默认关闭，避免所有 KPI 多一倍查询。 */
  compareYoY: z.boolean().optional(),
  goodDirection: z.enum(['up', 'down', 'none']).default('none'),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  span: z.number().int().min(1).max(24).default(12),
  timeScoped: z.boolean().default(true),
}).strict()

const TextPanel = z.object({
  chart: z.literal('text'),
  title: z.string().trim().min(1).max(120).optional(),
  content: z.string().min(1).max(MAX_TEXT),
  /** 渲染格式（R3）：plain = 原样纯文本；markdown = 受限富文本（粗体/斜体/代码/链接/列表/小标题）。 */
  format: z.enum(['plain', 'markdown']).default('plain'),
  span: z.number().int().min(1).max(24).default(24),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
}).strict()

/**
 * `ai_text`：观看时按当前期间/门店**服务端生成**的分析文本（结论/异常/行动）。
 *
 * ⚠️ 只声明「生成什么」，不声明「说什么」——没有 `content`（那是静态 `text` 的事），
 *    写侧也不接受任何自由文本键：`.strict()` 下多一个 `content` 即 INVALID_SPEC。
 * ⚠️ `focus` 是**代码常量白名单**：加口径 = 改这里 + 事实包 + 提示词，走 PR。
 *   · `overview`：结论/异常/行动（既有行为）；
 *   · `root_cause`：在事实包之外跑确定性的下钻/配方探针，输出「根因」段（不做对话）；
 *   · `daily_review`：目标日 + 昨天/MTD 日均/去年同月日均 + 毛利/净毛利/MTD 驱动与建议。
 */
/**
 * AI 叙事的**通用小节白名单**（2026-11-17）：agent 可在任意报表里按需选节。
 * 每节对应固定的提示词片段与事实切片——**不接受自由提示词**（叙事只能引用事实包）。
 */
export const AI_NARRATIVE_SECTIONS = ['summary', 'anomaly', 'drivers', 'actions', 'data_quality'] as const
export type AiNarrativeSection = typeof AI_NARRATIVE_SECTIONS[number]
export const AI_NARRATIVE_FOCUS = ['overview', 'root_cause', 'daily_review', 'general'] as const

const AiTextPanel = z.object({
  chart: z.literal('ai_text'),
  title: z.string().trim().min(1).max(120).default('AI 分析'),
  focus: z.enum(AI_NARRATIVE_FOCUS),
  /** 通用小节（仅 focus='general'）：缺省 = summary/anomaly/actions（服务端补默认，schema 不填默认值）。 */
  sections: z.array(z.enum(AI_NARRATIVE_SECTIONS)).min(1).max(AI_NARRATIVE_SECTIONS.length).optional(),
  span: z.number().int().min(1).max(24).default(24),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
}).strict()

/** 报表级共享筛选（R3 V4）：声明一次，运行时把值并入每个面板的 args（面板 args 会被覆盖）。 */
export const ReportFilterSchema = z.object({
  key: z.string().min(1).max(64),
  column: z.string().min(1).max(128),
  label: z.string().trim().min(1).max(64),
  type: z.enum(['string', 'number', 'date_range']),
}).strict()

export type ReportFilter = z.infer<typeof ReportFilterSchema>

/** 库里可能存的两种形态（V5 起新写入保留 v2）。读面必须用 `parseStoredSpec` 归一。 */
export type StoredReportSpec = ReportSpec | ReportSpecV2

/** 多页（R3 多页/打印）：页清单只声明「有哪些页、每页叫什么」；面板用 `page` 归属。 */
const ReportPageSchema = z.object({
  title: z.string().trim().min(1).max(60).optional(),
}).strict()

/**
 * 报表级呈现选项（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.2）。全部可选：不声明 = 既有样子。
 * 只有版式与文案，不含任何口径（路线图硬规则 1 / 5：版式走模板 + 槽位，L5 任意 HTML/CSS 永不做）。
 */
const PresentationSchema = z.object({
  header: z.object({
    /** 徽标：按期初 / 末期与今天比给「进行中 / 已结束」（纯日期，不读目标期状态）。 */
    badge: z.literal('period').optional(),
    /** 副标题的组成（按顺序）：日期范围 / 数据更新 / 最近查询。 */
    subtitle: z.array(z.enum(['range', 'data_updated', 'last_collected'])).min(1).optional(),
    /** 返回入口；只允许站内路径（不做开放跳转）。 */
    back: z.object({
      label: z.string().trim().min(1).max(20),
      href: z.string().trim().min(1).max(200).refine((h) => h.startsWith('/') && !h.startsWith('//'), { message: 'BACK_HREF_MUST_BE_LOCAL' }),
    }).strict().optional(),
  }).strict().optional(),
  /** false = 不渲染时间切换条与「当前视图」说明（期间仍按 `period` 生效）。 */
  periodBar: z.boolean().optional(),
  /** false = 不渲染「打印」按钮（浏览器菜单仍可打印）。 */
  print: z.boolean().optional(),
  /** 「挂监控」入口的位置：`panel` = 各面板头（既有）；`header` = 收进页头「更多」菜单（面板头不放）。 */
  monitor: z.enum(['panel', 'header']).optional(),
  /** 表格密度：`compact` = 行高 33px、字号 12（DESIGN.md 决策记录 2026-12-16）。 */
  density: z.enum(['compact']).optional(),
  /** 空值文案（缺省 `-`）。 */
  emptyText: z.string().trim().min(1).max(4).optional(),
}).strict()
export type ReportPresentation = z.infer<typeof PresentationSchema>

export const ReportSpecSchema = z.object({
  period: PeriodSchema.optional(),
  presentation: PresentationSchema.optional(),
  filters: z.array(ReportFilterSchema).max(20).optional(),
  pages: z.array(ReportPageSchema).min(1).max(MAX_PAGES).optional(),
  panels: z.array(z.discriminatedUnion('chart', [LinePanel, BarPanel, TablePanel, CrossTablePanel, WaterfallPanel, BulletPanel, SparklinePanel, KpiPanel, TextPanel, AiTextPanel, HierarchyTablePanel])).max(MAX_PANELS),
}).strict().superRefine((spec, ctx) => {
  // 可折叠明细的分组前提：未分组 = 原子行，展开语义不存在（写侧拒绝，不留到观看时才发现）。
  spec.panels.forEach((p, i) => {
    if (p.chart !== 'table' || p.expandable === undefined) return
    if ((p.slice?.dimensions ?? p.dims).length > 0) return
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ['panels', i, 'expandable'],
      message: 'EXPANDABLE_REQUIRES_GROUPING',
    })
  })
  // 堆叠与对比基线互斥（R3/L4）：本期堆叠 + 上期堆叠在同一 x 上无法区分两组，图会骗人。
  spec.panels.forEach((p, i) => {
    if (p.chart !== 'bar' || p.stack !== true) return
    if (p.compare === undefined || p.compare === 'none') {
      if (p.compareYoY !== true) {
        // 堆叠 + 目标线同样禁止：y 轴是各系列之和，目标线画上去答非所问（合计目标 / 单系列目标
        // 无法在规格里区分）。需要合计目标时用 bullet 组件，它只有单一合计值。
        if (p.target !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom, path: ['panels', i, 'target'],
            message: 'STACK_CONFLICTS_WITH_TARGET',
          })
        }
        return
      }
    }
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ['panels', i, 'stack'],
      message: 'STACK_CONFLICTS_WITH_COMPARE',
    })
  })
  // 颜色语义（L4，数据驱动）：只在「柱状 + 有目标 + 单系列 + 无对比」时成立（理由见 ColorSemantics）。
  spec.panels.forEach((p, i) => {
    if (p.chart !== 'bar') return
    if (p.colorSemantics !== 'target') return
    if (p.target === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ['panels', i, 'colorSemantics'],
        message: 'COLOR_SEMANTICS_REQUIRES_TARGET',
      })
    }
    if ((p.compare !== undefined && p.compare !== 'none') || p.compareYoY === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ['panels', i, 'colorSemantics'],
        message: 'COLOR_SEMANTICS_CONFLICTS_WITH_COMPARE',
      })
    }
    const effectiveDims = p.slice?.dimensions ?? p.dims
    if (effectiveDims.length > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ['panels', i, 'colorSemantics'],
        message: 'COLOR_SEMANTICS_REQUIRES_SINGLE_SERIES',
      })
    }
  })
  // 通用小节（ai_text，2026-11-17）：只属于 focus='general'，且不得重复（重复会让提示词/回退模板自相矛盾）。
  spec.panels.forEach((p, i) => {
    if (p.chart !== 'ai_text' || p.sections === undefined) return
    if (p.focus !== 'general') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ['panels', i, 'sections'],
        message: 'SECTIONS_REQUIRE_GENERAL_FOCUS',
      })
      return
    }
    if (new Set(p.sections).size !== p.sections.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ['panels', i, 'sections'],
        message: 'DUPLICATE_SECTION',
      })
    }
  })
  // 多度量宽表（W1）的形态互斥与必填：拼错在写侧给人话，不留到观看时才发现。
  spec.panels.forEach((p, i) => {
    if (p.chart !== 'table' && p.chart !== 'cross_table') return
    if (p.measures !== undefined) {
      if (p.chart === 'cross_table' && p.rows.length === 0) {
        // 交叉表必须有行维度（schema 已 min(1)，这里只是防御未来放宽）
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['panels', i, 'rows'], message: 'CROSS_TABLE_REQUIRES_ROWS' })
      }
      if (p.metricId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: ['panels', i, 'measures'],
          message: 'MEASURES_CONFLICTS_WITH_METRIC_ID',
        })
      }
      // columns/expandable 只属 table（cross_table 没有这两个字段）。
      if (p.chart === 'table' && p.columns !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: ['panels', i, 'measures'],
          message: 'MEASURES_CONFLICTS_WITH_COLUMNS',
        })
      }
      if (p.chart === 'table' && p.expandable !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: ['panels', i, 'measures'],
          message: 'MEASURES_CONFLICTS_WITH_EXPANDABLE',
        })
      }
      if (p.chart === 'table' && p.topN !== undefined) {
        // topN 与 expandable 互斥：榜只取前 N 行，展开明细的行定位会越出「这一组」的语义。
        if (p.expandable !== undefined) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['panels', i, 'topN'], message: 'TOPN_CONFLICTS_WITH_EXPANDABLE' })
        }
      }
      if (new Set(p.measures.map((m) => m.metricId)).size !== p.measures.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: ['panels', i, 'measures'],
          message: 'DUPLICATE_MEASURE',
        })
      }
      p.measures.forEach((m, mi) => {
        if (m.colorSemantics === 'target' && m.target === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom, path: ['panels', i, 'measures', mi, 'colorSemantics'],
            message: 'COLOR_SEMANTICS_REQUIRES_TARGET',
          })
        }
      })
    } else if (p.metricId === undefined) {
      if (p.chart === 'table' && p.topN !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['panels', i, 'topN'], message: 'TOPN_REQUIRES_MEASURES' })
      }
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ['panels', i, 'metricId'],
        message: 'METRIC_ID_REQUIRED',
      })
    }
  })
  // 多页归属：`page` 只在声明了 `pages` 时有意义，且不得越界（否则面板永远不显示 = 静默丢失）。
  const pageCount = spec.pages?.length
  spec.panels.forEach((p, i) => {
    if (p.page === undefined) return
    if (pageCount === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ['panels', i, 'page'],
        message: 'PAGE_REQUIRES_PAGES',
      })
    } else if (p.page > pageCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ['panels', i, 'page'],
        message: 'PAGE_OUT_OF_RANGE',
      })
    }
  })
  // L2 语义内嵌（R3）：文本里的 token 只能引用本报表已出现过的指标（引用即授权面）。
  const metricIds = new Set<string>()
  for (const p of spec.panels) {
    if (p.chart === 'text' || p.chart === 'ai_text') continue
    // 度量宽表（W1）：每个度量列都是可被文本引用的指标。
    if (p.chart === 'table' && p.measures !== undefined) {
      for (const m of p.measures) metricIds.add(m.metricId)
      continue
    }
    // 层级表（P2）：各层每个度量列同样可被文本引用。
    if (p.chart === 'hierarchy_table') {
      for (const lv of p.levels) for (const m of lv.measures) metricIds.add(m.metricId)
      continue
    }
    if (p.metricId !== undefined) metricIds.add(p.metricId)
    if (p.chart === 'kpi' && p.denominatorMetricId !== undefined) metricIds.add(p.denominatorMetricId)
  }
  // P4-1：着色与副行引用的时间进度指标，同样是「报表内已声明的指标」——声明即引用，引用即授权面。
  for (const p of spec.panels) {
    const tones: MeasureTone[] = []
    if (p.chart === 'table' && p.measures !== undefined) for (const m of p.measures) if (m.tone !== undefined) tones.push(m.tone)
    if (p.chart === 'hierarchy_table') for (const lv of p.levels) for (const m of lv.measures) if (m.tone !== undefined) tones.push(m.tone)
    if (p.chart === 'kpi' && p.tone !== undefined) tones.push(p.tone)
    for (const t of tones) if (t.kind === 'pace') metricIds.add(t.paceMetricId)
  }
  spec.panels.forEach((p, i) => {
    if (p.chart !== 'text') return
    const issue = tokenIssue(p.content, metricIds)
    if (issue !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ['panels', i, 'content'],
        message: `TOKEN_INVALID: ${issue}`,
      })
    }
  })
  // P4-1：KPI 副行 = L2 token 文本，与 text 面板同一条纪律（语法合法 + 只引用报表内指标）。
  spec.panels.forEach((p, i) => {
    if (p.chart !== 'kpi' || p.subLine === undefined) return
    const parsed = parseTokens(p.subLine)
    if (!parsed.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['panels', i, 'subLine'], message: `KPI_SUBLINE_TOKEN_INVALID: ${parsed.detail}` })
      return
    }
    for (const t of parsed.tokens) {
      if (!metricIds.has(t.metricId)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['panels', i, 'subLine'], message: `KPI_SUBLINE_METRIC_NOT_IN_REPORT: ${t.metricId}` })
        return
      }
    }
  })
  // P4-1：着色与表尾行的引用完整性。
  spec.panels.forEach((p, i) => {
    if (p.chart === 'table' && p.measures !== undefined) {
      const labels = new Set(p.measures.map((m) => m.label ?? m.metricId))
      p.measures.forEach((m, mi) => {
        if (m.tone?.kind === 'vs_target' && !labels.has(m.tone.targetLabel)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['panels', i, 'measures', mi, 'tone'], message: 'TONE_TARGET_LABEL_NOT_FOUND' })
        }
      })
    }
    if (p.chart === 'table' && p.footerRow !== undefined) {
      const dims = p.slice?.dimensions ?? p.dims
      if (!dims.includes(p.footerRow.column)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['panels', i, 'footerRow'], message: 'FOOTER_ROW_COLUMN_NOT_DIM' })
      }
    }
  })
  // 层级表（P2）：层序 / 父子维度衔接 / 各层列形状——写侧给人话，不留到观看时才发现整棵树对不上。
  spec.panels.forEach((p, i) => {
    if (p.chart !== 'hierarchy_table') return
    const issue = (tail: Array<string | number>, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['panels', i, ...tail], message })
    }
    const order = p.levels.map((lv) => HIERARCHY_LEVELS.indexOf(lv.level))
    if (new Set(order).size !== order.length) issue(['levels'], 'HIERARCHY_LEVEL_UNIQUE')
    if (order.some((o, k) => k > 0 && o <= order[k - 1]!)) issue(['levels'], 'HIERARCHY_LEVEL_ORDER')
    const shapeOf = (lv: HierarchyLevel): string =>
      lv.measures.map((m) => `${m.label ?? ''}\u0000${m.format ?? 'number'}`).join('\u0001')
    p.levels.forEach((lv, li) => {
      if (new Set(lv.measures.map((m) => m.metricId)).size !== lv.measures.length) {
        issue(['levels', li, 'measures'], 'HIERARCHY_MEASURE_UNIQUE')
      }
      // 树的列头取自首层声明、且各层按列下标对齐 ⇒ 列必须有稳定的 label（不拿各层不同的指标标题顶替）。
      const unlabeled = lv.measures.findIndex((m) => m.label === undefined)
      if (unlabeled >= 0) issue(['levels', li, 'measures', unlabeled, 'label'], 'HIERARCHY_MEASURE_LABEL_REQUIRED')
      if (lv.sortBy !== undefined && lv.sortBy >= lv.measures.length) issue(['levels', li, 'sortBy'], 'HIERARCHY_SORT_MEASURE_RANGE')
      for (const mi of lv.mobileMeasures ?? []) {
        if (mi >= lv.measures.length) { issue(['levels', li, 'mobileMeasures'], 'HIERARCHY_MOBILE_MEASURE_RANGE'); break }
      }
      if (li === 0) return
      const parent = p.levels[li - 1]!
      // 父子按「父层 dims 的取值」匹配 ⇒ 子层必须带上父层的全部维度。
      if (!parent.dims.every((d) => lv.dims.includes(d))) issue(['levels', li, 'dims'], 'HIERARCHY_DIMS_PREFIX')
      if (shapeOf(parent) !== shapeOf(lv)) issue(['levels', li, 'measures'], 'HIERARCHY_MEASURE_SHAPE')
    })
  })
})



// ── IR v2（R3 / V1）：datasets + blocks（+ filters，V4 前不支持非空）─────────────────
// 存储仍写**规范化后的 v1**（flattenV2）：渲染/facts/版本通路在 V2/V3 迁移前零改动。
// 判别唯一：`ir === 2` ⇒ v2；否则按 v1。两套键同时出现 ⇒ INVALID_SPEC（v1 的 strict 会拒）。

const V2Dataset = z.object({
  key: z.string().min(1).max(64),
  metricId: z.string().min(1).max(128),
  dims: z.array(z.string().min(1).max(64)).max(MAX_DIMS).default([]),
  args: ArgsSchema,
  timeScoped: z.boolean().default(true),
}).strict()

const V2KpiBlock = z.object({
  type: z.literal('kpi'), dataset: z.string().min(1).max(64),
  title: z.string().trim().min(1).max(120),
  format: z.enum(VALUE_FORMATS),
  compare: z.enum(['auto', 'prev_period', 'prev_month', 'none']).default('auto'),
  compareYoY: z.boolean().optional(),
  goodDirection: z.enum(['up', 'down', 'none']).default('none'),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  span: z.number().int().min(1).max(24).default(12),
}).strict()

const V2ChartBlock = z.object({
  type: z.literal('chart'), chart: z.enum(['line', 'bar']), dataset: z.string().min(1).max(64),
  title: z.string().trim().min(1).max(120),
  slice: SliceSchema.optional(),
  compare: z.enum(['none', 'prev_period', 'prev_month', 'prev_year']).optional(),
  compareYoY: z.boolean().optional(),
  /** 堆叠（L4）：仅 bar 有意义；与 compare/compareYoY 互斥（归一后由 v1 顶层规则判）。 */
  stack: z.boolean().optional(),
  /** 目标线（L4）：与指标同量纲的静态参考值。 */
  target: z.number().finite().optional(),
  /** 颜色语义（L4）：同 v1。 */
  colorSemantics: z.enum(['target']).optional(),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  span: z.number().int().min(1).max(24).default(12),
}).strict()

const V2TableBlock = z.object({
  type: z.literal('table'),
  /** 单度量形态（既有）。带 `measures` 时必须缺席。 */
  dataset: z.string().min(1).max(64).optional(),
  title: z.string().trim().min(1).max(120),
  dims: z.array(z.string().min(1).max(64)).max(MAX_DIMS).optional(),
  columns: TableColumnsSchema.optional(),
  expandable: TableExpand.optional(),
  /** 多度量形态（W1）：引用多个 dataset，列头用 label（缺省 = dataset 对应指标标题由 v1 层补）。 */
  measures: z.array(z.object({
    dataset: z.string().min(1).max(64),
    label: z.string().trim().min(1).max(60).optional(),
    format: z.enum(VALUE_FORMATS).optional(),
    target: z.number().finite().optional(),
    colorSemantics: z.enum(['target']).optional(),
  }).strict()).min(1).max(MAX_TABLE_MEASURES).optional(),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  span: z.number().int().min(1).max(24).default(12),
}).strict()

const V2TextBlock = z.object({
  type: z.literal('text'),
  title: z.string().trim().min(1).max(120).optional(),
  content: z.string().min(1).max(MAX_TEXT),
  format: z.enum(['plain', 'markdown']).default('plain'),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  span: z.number().int().min(1).max(24).default(24),
}).strict()

const V2AiTextBlock = z.object({
  type: z.literal('ai_text'),
  title: z.string().trim().min(1).max(120).default('AI 分析'),
  focus: z.enum(AI_NARRATIVE_FOCUS),
  /** 通用小节（仅 focus='general'）：同 v1。 */
  sections: z.array(z.enum(AI_NARRATIVE_SECTIONS)).min(1).max(AI_NARRATIVE_SECTIONS.length).optional(),
  dataset: z.string().min(1).max(64).optional(),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  span: z.number().int().min(1).max(24).default(24),
}).strict()

export const ReportSpecV2Schema = z.object({
  ir: z.literal(2),
  period: PeriodSchema.optional(),
  /** 报表级呈现选项与 IR 版本无关 ⇒ v2 原样透传（面板级的呈现字段暂只在 v1 面板上，v2 块需要时再加）。 */
  presentation: PresentationSchema.optional(),
  filters: z.array(ReportFilterSchema).max(20).optional(),
  pages: z.array(ReportPageSchema).min(1).max(MAX_PAGES).optional(),
  datasets: z.array(V2Dataset).min(1).max(MAX_PANELS),
  blocks: z.array(z.discriminatedUnion('type', [
    V2KpiBlock, V2ChartBlock, V2TableBlock, V2TextBlock, V2AiTextBlock,
  ])).min(1).max(MAX_PANELS),
}).strict()

export type ReportSpecV2 = z.infer<typeof ReportSpecV2Schema>

/** v2 → v1 扁平化（存储/渲染的统一形态）。数据集字段内联进面板，块顺序即面板顺序。 */
export function flattenReportSpecV2(v2: ReportSpecV2): { ok: true; spec: ReportSpec } | { ok: false; code: SpecErrorCode } {
  const datasets = new Map(v2.datasets.map((d) => [d.key, d]))
  const panels: unknown[] = []
  for (const b of v2.blocks) {
    if (b.type === 'text') {
      panels.push({
        chart: 'text', title: b.title, content: b.content, format: b.format, span: b.span,
        ...(b.page === undefined ? {} : { page: b.page }),
      })
      continue
    }
    if (b.type === 'ai_text') {
      panels.push({
        chart: 'ai_text', title: b.title, focus: b.focus, span: b.span,
        ...(b.sections === undefined ? {} : { sections: b.sections }),
        ...(b.page === undefined ? {} : { page: b.page }),
      })
      continue
    }
    // 多度量宽表（W1）：表块可以不挂单一 dataset，改用 measures 引用多个 dataset。
    if (b.type === 'table' && b.measures !== undefined) {
      // 互斥（与 v1 同一套语义，fail-closed）：dataset/columns/expandable 都不能与 measures 同块。
      if (b.dataset !== undefined || b.columns !== undefined || b.expandable !== undefined) {
        return { ok: false, code: 'INVALID_SPEC' }
      }
      const resolved: Array<{
        metricId: string; label?: string; format?: ValueFormat
        target?: number; colorSemantics?: 'target'
      }> = []
      for (const m of b.measures) {
        const ds = datasets.get(m.dataset)
        if (ds === undefined) return { ok: false, code: 'INVALID_SPEC' }
        if (m.colorSemantics === 'target' && m.target === undefined) return { ok: false, code: 'INVALID_SPEC' }
        resolved.push({
          metricId: ds.metricId,
          ...(m.label === undefined ? {} : { label: m.label }),
          ...(m.format === undefined ? {} : { format: m.format }),
          ...(m.target === undefined ? {} : { target: m.target }),
          ...(m.colorSemantics === undefined ? {} : { colorSemantics: m.colorSemantics }),
        })
      }
      panels.push({
        chart: 'table', title: b.title, measures: resolved,
        args: {}, span: b.span, timeScoped: true,
        dims: b.dims ?? [],
        ...(b.page === undefined ? {} : { page: b.page }),
      })
      continue
    }
    if (b.dataset === undefined) return { ok: false, code: 'INVALID_SPEC' }
    const dataset = datasets.get(b.dataset)
    if (dataset === undefined) return { ok: false, code: 'INVALID_SPEC' }
    const base = {
      title: b.title, metricId: dataset.metricId, args: dataset.args,
      span: b.span, timeScoped: dataset.timeScoped,
      ...(b.page === undefined ? {} : { page: b.page }),
    }
    if (b.type === 'kpi') {
      panels.push({
        ...base, chart: 'kpi', format: b.format, compare: b.compare,
        ...(b.compareYoY === undefined ? {} : { compareYoY: b.compareYoY }),
        goodDirection: b.goodDirection,
      })
    } else if (b.type === 'chart') {
      // 堆叠/颜色语义只属柱状（L4）：折线声明它们是写错的规格，fail-closed 而不是静默忽略。
      if (b.chart === 'line' && (b.stack !== undefined || b.colorSemantics !== undefined)) {
        return { ok: false, code: 'INVALID_SPEC' }
      }
      panels.push({
        ...base, chart: b.chart, dims: dataset.dims,
        ...(b.slice === undefined ? {} : { slice: b.slice }),
        ...(b.compare === undefined ? {} : { compare: b.compare }),
        ...(b.compareYoY === undefined ? {} : { compareYoY: b.compareYoY }),
        ...(b.stack === undefined ? {} : { stack: b.stack }),
        ...(b.target === undefined ? {} : { target: b.target }),
        ...(b.colorSemantics === undefined ? {} : { colorSemantics: b.colorSemantics }),
      })
    } else {
      const dims = b.dims ?? dataset.dims
      panels.push({
        ...base, chart: 'table', dims,
        ...(b.columns === undefined ? {} : { columns: b.columns }),
        // 可折叠明细（R3 ⑤）：v2 的 table 块没有独立 slice，分组维度就是块的 dims；
        // 展开语义要求分组 ⇒ 只有声明 expandable 时才把它落成 v1 的 slice（其余形态不变）。
        ...(b.expandable === undefined ? {} : { expandable: b.expandable, slice: { dimensions: dims } }),
      })
    }
  }
  return parseReportSpec({
    ...(v2.period === undefined ? {} : { period: v2.period }),
    ...(v2.presentation === undefined ? {} : { presentation: v2.presentation }),
    ...(v2.filters === undefined ? {} : { filters: v2.filters }),
    ...(v2.pages === undefined ? {} : { pages: v2.pages }),
    panels,
  })
}

/**
 * 写入侧统一入口：v1 原样、v2 扁平化后按 v1 校验。
 * `ir` 只用于观测/审计，存储与下游消费在 V2/V3 迁移前一概是 v1。
 */
/** 读已存储的 spec（v1 或 v2）⇒ 统一 v1 规范形态。读面专用：挂库数据可能是 v2。 */
export function parseStoredSpec(input: unknown): { ok: true; spec: ReportSpec; ir: 1 | 2; raw: StoredReportSpec } | { ok: false; code: SpecErrorCode } {
  return parseReportInput(input)
}

export function parseReportInput(input: unknown): { ok: true; spec: ReportSpec; ir: 1 | 2; raw: StoredReportSpec } | { ok: false; code: SpecErrorCode } {
  const ir = (input as { ir?: unknown } | null)?.ir
  if (ir === 2) {
    const parsed = ReportSpecV2Schema.safeParse(input)
    if (!parsed.success) return { ok: false, code: 'INVALID_SPEC' }
    const flat = flattenReportSpecV2(parsed.data)
    return flat.ok ? { ok: true, spec: flat.spec, ir: 2, raw: parsed.data } : flat
  }
  const v1 = parseReportSpec(input)
  return v1.ok ? { ok: true, spec: v1.spec, ir: 1, raw: v1.spec } : v1
}

export type ReportSpec = z.infer<typeof ReportSpecSchema>
export type PeriodSpec = z.infer<typeof PeriodSchema>
export type HierarchyTablePanel = z.infer<typeof HierarchyTablePanel>
export type HierarchyLevel = z.infer<typeof HierarchyLevel>
export type MetricPanel = z.infer<typeof LinePanel> | z.infer<typeof BarPanel> | z.infer<typeof TablePanel>
export type KpiPanel = z.infer<typeof KpiPanel>
export type TextPanel = z.infer<typeof TextPanel>
export type AiTextPanel = z.infer<typeof AiTextPanel>
export type SpecErrorCode = 'INVALID_SPEC' | 'UNKNOWN_CHART_TYPE' | 'UNKNOWN_AI_FOCUS' | 'SPEC_TOO_LARGE' | 'IR_V2_FILTERS_UNSUPPORTED'

export function parseReportSpec(input: unknown): { ok: true; spec: ReportSpec } | { ok: false; code: SpecErrorCode } {
  const panels = (input as { panels?: unknown })?.panels
  if (Array.isArray(panels) && panels.length > MAX_PANELS) return { ok: false, code: 'SPEC_TOO_LARGE' }
  const parsed = ReportSpecSchema.safeParse(input)
  if (parsed.success) return { ok: true, spec: parsed.data }
  const bad = parsed.error.issues.find((i) => i.path.at(-1) === 'chart')
  if (bad !== undefined) return { ok: false, code: 'UNKNOWN_CHART_TYPE' }
  // focus 越界单列一码：这是「图型认得、口径不认得」（前端出人话：可选值有哪些），
  // 与未知图型/白名单外键混成一个码会让人去改图型。
  const badFocus = parsed.error.issues.find((i) => i.path.at(-1) === 'focus' && i.code === 'invalid_enum_value')
  if (badFocus !== undefined) return { ok: false, code: 'UNKNOWN_AI_FOCUS' }
  return { ok: false, code: 'INVALID_SPEC' }
}
