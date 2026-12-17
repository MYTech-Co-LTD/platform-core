// report-templates.ts — 报表模板与槽位（R2）：把「agent 自由写 spec」收窄成「选模板 + 填指标」。
//
// 为什么：自由 spec 的自由度太大，agent 容易产出「图表汤」；模板把**版式与分析结构**固定下来，
// 只把「用哪条指标」留给 agent/业务人员选。模板与槽位是**仓内数据**（不是 DB 配置）：
// 改模板走 PR、可评审、可回滚；租户差异用「选哪条指标」表达，而不是各自一份模板。
//
// 边界：模板只产出 **spec**，不落库、不发布（创建仍走 `POST /reports` 的既有校验/权限链）。
import {
  parseReportSpec, type HierarchyLevel, type MeasureTone, type PeriodSpec,
  type ReportPresentation, type ReportSpec,
} from './report-spec'
import type { ValueFormat } from './value-formats'

export type TemplateChart = 'kpi' | 'line' | 'bar' | 'table' | 'ai_text' | 'hierarchy_table'

export interface TemplateMeasure {
  /** 槽位键：调用方按它传 metricId。 */
  key: string
  /** 列头。 */
  label: string
  format?: ValueFormat
  /** 必填列：缺指标 ⇒ 编译失败；非必填且留空 ⇒ 该列省略。 */
  required?: boolean
  /**
   * 目标值（L4 的 static target，与 bullet/bar 同一口径）：示意「这一列相对什么算好」。
   * 达成率类指标填 `1`（100%）；`colorSemantics: 'target'` 才有意义（单系列达标着色）。
   */
  target?: number
  /** 颜色语义（L4）：`target` = 按是否达标着色（依赖同列的 `target`）。 */
  colorSemantics?: 'target'
  /** 小数位覆盖（P4-1）。 */
  decimals?: number
  /** 整列浅灰（P4-1，次要列）。 */
  muted?: boolean
  /** 期已结束就显示空值文案（P4-2）。 */
  hideAfterPeriodEnd?: boolean
  /** 按时间进度三色（P4-1）：给时间进度指标的**槽位键**，编译时换成指标 id（模板只引用、不写死 id）。 */
  paceKey?: string
  /** 其余着色规则（P4-1，静态声明，编译时原样带出）。 */
  tone?: Exclude<MeasureTone, { kind: 'pace' }>
}

export interface TemplateSlot {
  /** 槽位键：调用方按它传 metricId（ai_text 槽不需要）。 */
  key: string
  label: string
  chart: TemplateChart
  /** 必填槽：缺指标 ⇒ 编译失败（而不是产出一份残缺报表）。 */
  required?: boolean
  /** 面板标题（缺省用 label）。 */
  title?: string
  format?: ValueFormat
  compare?: 'none' | 'auto' | 'prev_period' | 'prev_month'
  compareYoY?: boolean
  dims?: string[]
  /**
   * 服务端切片（仅 line/bar）：比率指标的按轴聚合必须下推到服务端（Σ分子/Σ分母）。
   * 给 `dimensions` 即表示「这个轴要在服务端分组」；发布门对 ratio 图表要求它在场。
   */
  slice?: { dimensions?: string[]; orderBy?: Array<{ column: string; dir: 'asc' | 'desc' }>; limit?: number; total?: boolean }
  focus?: 'overview' | 'root_cause' | 'daily_review' | 'general'
  span: number
  /**
   * 多度量宽表（W1，仅 chart='table'）：一个槽展开成一张多列宽表。
   * 槽自身的 key/required 不参与（列的必填性由每个 measure 声明）。
   */
  measures?: TemplateMeasure[]
  /**
   * 层级槽（P2，仅 chart='hierarchy_table'）：自上而下的树层，每层每个度量列按 key 取 metricId。
   * 槽自身的 key 不取值（列的必填性由每个 measure 声明）。
   */
  levels?: TemplateLevel[]
  /** 多度量表的排行榜（P3 S2）：按首列降序取前 N 行。 */
  topN?: number
  // ── P4-1 呈现字段（设计 2026-12-16-goal-dashboard-ui-parity）：全部可选，编译时原样带出 ──
  /** KPI 的分母指标槽位键；给了 ⇒ 值 = 分子 ÷ 分母（两个显式合计）。 */
  denominatorKey?: string
  decimals?: number
  badge?: boolean
  hover?: boolean
  receipt?: 'link' | 'hover'
  /** KPI 副行（L2 token 文本）；指标用 `${槽位键}` 引用，编译时换成指标 id。 */
  subLine?: string
  paceKey?: string
  tone?: Exclude<MeasureTone, { kind: 'pace' }>
  columnLabels?: Record<string, string>
  hide?: string[]
  summary?: 'total'
  footerRow?: { column: string; equals: string }
  /** 行序（只影响展示）：首列维度取值的先后；没列出的排在其后、保持服务端顺序。 */
  rowOrder?: string[]
  /** 层级表首列（名称列）标题。 */
  labelColumn?: string
}

/** 层级槽的一层（P2）：与 spec 的 `HierarchyLevel` 同字段，度量列用槽位键引用指标。 */
export interface TemplateLevel {
  level: HierarchyLevel['level']
  dims: string[]
  measures: TemplateMeasure[]
  /** 同级排序的度量列下标（缺省保持服务端顺序）。 */
  sortBy?: number
  /** 窄屏只显示的度量列下标。 */
  mobileMeasures?: number[]
}

export interface ReportTemplate {
  id: string
  title: string
  description: string
  period?: PeriodSpec
  /** 报表级呈现选项（P4-1）；编译时原样放进 spec。 */
  presentation?: ReportPresentation
  slots: TemplateSlot[]
}

/** 副行里的 `${槽位键}` 换成指标 id（P4-1）。没有这个槽 ⇒ 记下来，编译失败并点名。 */
function expandSubLine(
  text: string, values: Readonly<Record<string, string>>, known: ReadonlySet<string>,
): { text: string; unknown?: undefined } | { unknown: string[] } {
  const unknown = new Set<string>()
  const out = text.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_m, key: string) => {
    if (!known.has(key)) { unknown.add(key); return '' }
    return values[key] ?? ''
  })
  return unknown.size === 0 ? { text: out } : { unknown: [...unknown] }
}

/**
 * 内置模板（仓内数据）。刻意少而稳：先覆盖「经营日报 / 门店对比 / 品类分析」三类，
 * 新增模板必须有真实使用案例（本仓规矩：无案例不立标准）。
 */

/** 目标达成模板的公共槽位；byStoreDims 决定门店表的维度（单账套/多账套复用同一套面板）。 */
function goalAchievementSlots(byStoreDims: string[]): TemplateSlot[] {
  return [
    { key: 'achievement', label: '销售达成率', chart: 'kpi', format: 'percent', required: true, compare: 'none', span: 12 },
    { key: 'progress', label: '时间进度', chart: 'kpi', format: 'percent', required: false, compare: 'none', span: 12 },
    {
      key: 'by_store', label: '门店达成', chart: 'table', dims: byStoreDims, span: 24,
      measures: [
        { key: 'sale_rate', label: '销售达成率', format: 'percent', required: true, target: 1, colorSemantics: 'target' },
        { key: 'outbound_rate', label: '配送达成率', format: 'percent', target: 1, colorSemantics: 'target' },
        { key: 'pace', label: '时间进度', format: 'percent' },
      ],
    },
    {
      key: 'rhythm', label: '达成节奏', chart: 'line', format: 'percent', dims: ['bizday'],
      // 比率折线必须服务端逐点重算（前端对 rate 求和 = 错数）；slice 把 bizday 分组下推。
      slice: { dimensions: ['bizday'] }, required: false, span: 24,
    },
    { key: 'analysis', label: '目标分析', chart: 'ai_text', title: '目标分析', focus: 'overview', span: 24 },
  ]
}


/** 目标看板的指标 id（约定：breakdown 的各层指标；目标值在独立命名空间 goal_target）。 */
const GOAL_DASH = {
  total: (m: string) => `lemeng:goal:monthly_store_breakdown_total_${m}`,
  totalTarget: (m: string) => `lemeng:goal_target:monthly_store_breakdown_total_${m}`,
  store: (m: string) => `lemeng:goal:monthly_store_breakdown_store_${m}`,
  // 目标值是独立命名空间 `goal_target`（不是 goal 的 <metric>_target）
  storeTarget: (m: string) => `lemeng:goal_target:monthly_store_breakdown_store_${m}`,
  warZone: (m: string) => `lemeng:goal:monthly_store_breakdown_war_zone_${m}`,
  warZoneTarget: (m: string) => `lemeng:goal_target:monthly_store_breakdown_war_zone_${m}`,
  regionL2: (m: string) => `lemeng:goal:monthly_store_breakdown_region_l2_${m}`,
  regionL2Target: (m: string) => `lemeng:goal_target:monthly_store_breakdown_region_l2_${m}`,
}

/** 时间进度：全页共用的一个指标（KPI 着色与副行、表格着色都引用它）。 */
const GOAL_PACE = 'lemeng:goal:monthly_store_breakdown_total_pace'

/**
 * 页头与全页呈现（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.2 / §6）：对齐 data-analysis 的页头——
 * 返回「目标」、进行中 / 已结束徽标、日期范围 + 数据更新 + 最近查询；去掉时间切换条与打印；
 * 挂监控收进页头「更多」；表格紧凑密度；空值文案「—」。
 */
const GOAL_PRESENTATION: ReportPresentation = {
  header: {
    badge: 'period',
    subtitle: ['range', 'data_updated', 'last_collected'],
    back: { label: '目标', href: '/console/goals' },
  },
  periodBar: false,
  print: false,
  monitor: 'header',
  density: 'compact',
  emptyText: '—',
}

/**
 * 层级树的一层（P2；P4-1 换装成 data-analysis「门店零售/配送数据报表」的 12 列）。
 * 同时产出该层的槽位（键）与槽位默认值（键 → 指标 id），两者不可能漂移。
 * 各层列头/格式必须一致（写侧 HIERARCHY_MEASURE_SHAPE）⇒ 列定义只写这一份。
 */
function goalTreeLevel(
  level: HierarchyLevel['level'], dims: string[], prefix: string,
  actual: (m: string) => string, target: (m: string) => string,
): { level: TemplateLevel; values: Record<string, string> } {
  const values: Record<string, string> = {}
  const col = (
    key: string, label: string, format: ValueFormat, id: string,
    more: Pick<TemplateMeasure, 'required' | 'decimals' | 'muted' | 'paceKey' | 'tone' | 'hideAfterPeriodEnd'> = {},
  ): TemplateMeasure => {
    values[`${prefix}_${key}`] = id
    return { key: `${prefix}_${key}`, label, format, ...more }
  }
  const measures = [
    col('sale_target', '销售目标', 'currency_wan', target('sale'), { required: true }),
    col('sale_actual', '销售金额', 'currency_wan', actual('sale_actual')),
    col('sale_rate', '销售完成率', 'percent', actual('sale_rate'), { decimals: 1, paceKey: 'pace' }),
    col('delivery_target', '配送目标', 'currency_wan', target('delivery')),
    col('delivery_actual', '配送金额', 'currency_wan', actual('delivery_actual')),
    col('delivery_rate', '配送完成率', 'percent', actual('delivery_rate'), { decimals: 1, paceKey: 'pace' }),
    col('daily_sale', '当天销售金额', 'currency_wan', actual('daily_sale_actual'), { hideAfterPeriodEnd: true }),
    // 配送当天还没有数（事实表 T-1 才到，设计 §1.3 / §4）：标签如实写「最新一日」，不把昨天的数标成今天；
    // 等当天采集上线（待人裁 ⑦）再改回老系统的「当天配送金额」。
    col('daily_delivery', '最新一日配送金额', 'currency_wan', actual('daily_delivery_actual'), { hideAfterPeriodEnd: true }),
    // 当天 / 剩余日均只对进行中的期有意义：期已结束显示「—」（老系统如此）。
    col('remaining_daily_sale_target', '剩余日均销售目标', 'currency_wan', actual('remaining_daily_sale_target'), { tone: { kind: 'negative' }, hideAfterPeriodEnd: true }),
    col('remaining_daily_delivery_target', '剩余日均配送目标', 'currency_wan', actual('remaining_daily_delivery_target'), { tone: { kind: 'negative' }, hideAfterPeriodEnd: true }),
    col('delivery_sale_ratio_target', '配销比目标', 'percent', actual('delivery_sale_ratio_target'), { decimals: 0, muted: true }),
    col('delivery_sale_ratio', '配销比', 'percent', actual('delivery_sale_ratio'), { decimals: 0, tone: { kind: 'vs_target', targetLabel: '配销比目标' } }),
  ]
  // sortBy=2（销售完成率降序）；窄屏 3 列：销售完成率 / 配送完成率 / 当天销售金额。
  return { level: { level, dims, measures, sortBy: 2, mobileMeasures: [2, 5, 6] }, values }
}

const GOAL_TREE = [
  goalTreeLevel('war_zone', ['region_l1'], 't_wz', GOAL_DASH.warZone, GOAL_DASH.warZoneTarget),
  goalTreeLevel('region_l2', ['region_l1', 'region_name'], 't_rl', GOAL_DASH.regionL2, GOAL_DASH.regionL2Target),
  goalTreeLevel('store', ['region_l1', 'region_name', 'system_book', 'branch_num'], 't_st', GOAL_DASH.store, GOAL_DASH.storeTarget),
]

/**
 * 目标看板（P4-1 换装，对齐 data-analysis；设计 2026-12-16-goal-dashboard-ui-parity §4）：
 * 6 KPI + 品牌×指标 + 门店零售/配送 + 商品销售 TOP + 商品出库 TOP + 品类汇总 + 供应链 | 外部批发。
 * 板名里的 `{title}` / `{range}` 由渲染时替换；KPI 的值 = 分子 ÷ 分母两个显式合计（副行用同一份数）。
 */
function goalDashboardSlots(): TemplateSlot[] {
  const wan = (key: string): string => `{{metric:\${${key}}|fmt:wan}}`
  const pacePct = '{{metric:${pace}|fmt:percent|decimals:0}}'
  const kpi = (key: string, label: string, denominatorKey: string, extra: Pick<TemplateSlot,
    'decimals' | 'badge' | 'hover' | 'receipt' | 'paceKey' | 'tone' | 'subLine'> = {}): TemplateSlot => ({
    key, label, chart: 'kpi', format: 'percent', required: true, compare: 'none', span: 4, denominatorKey, ...extra,
  })
  const achievement = (numKey: string, denKey: string): Pick<TemplateSlot, 'decimals' | 'badge' | 'hover' | 'receipt' | 'paceKey' | 'subLine'> => ({
    decimals: 1, badge: true, hover: true, receipt: 'hover', paceKey: 'pace',
    subLine: `${wan(numKey)} / ${wan(denKey)} · 进度 ${pacePct}`,
  })
  const itemTop = (key: string, title: string, amountKey: string, amountLabel: string, profitKey: string, profitLabel: string): TemplateSlot => ({
    // 商品 TOP（P3 S2 · 集团口径 2026-12-06）：item_code 为身份键合并两账套，品牌列记「这个商品在哪些品牌卖过」；
    // 按金额降序取前 20。身份键与品牌说明列是取数用的，不显示（P4-1）。
    key, label: title, chart: 'table', title, span: 24,
    dims: ['item_code', 'item_name', 'brand_names'], topN: 20,
    hide: ['item_code', 'brand_names'], columnLabels: { item_name: '商品名称' },
    measures: [
      { key: amountKey, label: amountLabel, format: 'currency_wan', required: true },
      { key: profitKey, label: profitLabel, format: 'currency_wan' },
    ],
  })
  return [
    kpi('sale_rate', '门店零售金额完成率', 'sale_target', achievement('sale_rate', 'sale_target')),
    kpi('delivery_rate', '门店配送金额完成率', 'delivery_target', achievement('delivery_rate', 'delivery_target')),
    kpi('outbound_amt_rate', '供应链出库目标完成率', 'outbound_amt_target', achievement('outbound_amt_rate', 'outbound_amt_target')),
    kpi('outbound_profit_rate', '供应链出库毛利完成率', 'outbound_profit_target', achievement('outbound_profit_rate', 'outbound_profit_target')),
    // 两张比率卡（老系统如此）：没有徽标与悬停内容，卡面也不放「计算过程」（入口进悬停卡 + 触屏兜底）；
    // 配销比不着色、0 位小数；毛利率 ÷ 12% 三色。
    kpi('ratio_delivery', '总配销比', 'ratio_sale', { decimals: 0, receipt: 'hover', subLine: `配送${wan('ratio_delivery')} / 销售${wan('ratio_sale')}` }),
    kpi('margin_profit', '毛利率', 'margin_amount', { decimals: 1, receipt: 'hover', tone: { kind: 'vs_floor', floor: 0.12 }, subLine: `毛利${wan('margin_profit')} / 出库${wan('margin_amount')} · 目标 12%` }),
    {
      key: 'brand', label: '品牌×指标', chart: 'table', title: '{title}·品牌×指标', dims: ['system_book'], span: 24,
      // 按账套号升序（老系统如此）；合计随同一条查询带回（服务端算）。
      slice: { dimensions: ['system_book'], orderBy: [{ column: 'system_book', dir: 'asc' }], total: true },
      hide: ['system_book'], columnLabels: { brand_name: '品牌' }, summary: 'total',
      measures: [
        { key: 'brand_sale_target', label: '销售目标', format: 'currency_wan', required: true },
        { key: 'brand_sale_actual', label: '销售金额', format: 'currency_wan' },
        { key: 'brand_sale_rate', label: '销售完成率', format: 'percent', decimals: 1, paceKey: 'pace' },
        { key: 'brand_delivery_actual', label: '配送金额', format: 'currency_wan' },
        { key: 'brand_delivery_sale_ratio', label: '配销比', format: 'percent', decimals: 0 },
        // 配送毛利是金额：不染色（只有毛利率拿去比 12%；2026-12-17 真机核对订正）
        { key: 'brand_outbound_profit', label: '配送毛利', format: 'currency_wan' },
        { key: 'brand_outbound_margin', label: '配送毛利率', format: 'percent', decimals: 1, tone: { kind: 'vs_floor', floor: 0.12 } },
      ],
    },
    {
      key: 'tree', label: '门店零售/配送数据报表', chart: 'hierarchy_table',
      title: '{title}·门店零售/配送数据报表', labelColumn: '大区名称', span: 24,
      levels: GOAL_TREE.map((lv) => lv.level),
    },
    itemTop('item_sale_top', '销售商品 TOP 榜', 'itc_sale_amount', '销售金额', 'itc_sale_profit', '销售毛利'),
    itemTop('item_out_top', '出库商品 TOP 榜', 'itc_out_amount', '出库金额', 'itc_out_profit', '出库毛利'),
    {
      // 类别出库（P3 S4）：出库口径的品类分组 × 目标（管理员按月在表单 level=category 录入）。
      // mart 自带「合计」行 ⇒ 挪到表尾（footerRow）；正文固定 水果 / 标品 / 耗材（老系统如此）。
      key: 'category', label: '供应链出库·品类汇总', chart: 'table', title: '{title}·供应链出库·品类汇总', span: 24,
      dims: ['category'], slice: { dimensions: ['category'], orderBy: [{ column: 'category', dir: 'asc' }] },
      columnLabels: { category: '类别' }, footerRow: { column: 'category', equals: '合计' }, rowOrder: ['水果', '标品', '耗材'],
      measures: [
        { key: 'cat_target_amt', label: '出库目标', format: 'currency_wan', required: true },
        { key: 'cat_amount', label: '出库金额', format: 'currency_wan' },
        { key: 'cat_rate', label: '出库完成率', format: 'percent', decimals: 1, paceKey: 'pace' },
        { key: 'cat_target_profit', label: '毛利目标', format: 'currency_wan' },
        { key: 'cat_profit', label: '出库毛利', format: 'currency_wan' },
        { key: 'cat_margin', label: '毛利率', format: 'percent', decimals: 1, tone: { kind: 'below_floor', floor: 0.12 } },
      ],
    },
    {
      // 供应链出库（P3 S1，口径订正 2026-12-05）：门店配送 + 发往体系内门店的批发（与主树配送同源），
      // 三层由同一组指标按不同 dims 聚合；与外部批发并排各占一半（老系统如此）。
      key: 'supply', label: '供应链出库数据报表', chart: 'hierarchy_table',
      title: '{range}供应链出库数据报表', labelColumn: '大区名称', span: 12,
      levels: [
        {
          level: 'war_zone', dims: ['region_l1'], sortBy: 0, mobileMeasures: [0, 2],
          measures: [
            { key: 'sc_amount', label: '出库金额', format: 'currency_wan', required: true },
            { key: 'sc_profit', label: '出库毛利', format: 'currency_wan' },
            { key: 'sc_margin', label: '毛利率', format: 'percent', decimals: 1 },
          ],
        },
        {
          level: 'region_l2', dims: ['region_l1', 'region_name'], sortBy: 0, mobileMeasures: [0, 2],
          measures: [
            { key: 'sc_amount', label: '出库金额', format: 'currency_wan', required: true },
            { key: 'sc_profit', label: '出库毛利', format: 'currency_wan' },
            { key: 'sc_margin', label: '毛利率', format: 'percent', decimals: 1 },
          ],
        },
        {
          level: 'store', dims: ['region_l1', 'region_name', 'system_book', 'branch_num'], sortBy: 0, mobileMeasures: [0, 2],
          measures: [
            { key: 'sc_amount', label: '出库金额', format: 'currency_wan', required: true },
            { key: 'sc_profit', label: '出库毛利', format: 'currency_wan' },
            { key: 'sc_margin', label: '毛利率', format: 'percent', decimals: 1 },
          ],
        },
      ],
    },
    {
      // 外部批发（P3 S3）：3120 批发域、客户非体系内门店，按日；日期升序。
      key: 'wholesale', label: '外部批发客户出库报表', chart: 'table', title: '{range}外部批发客户出库报表', span: 12,
      dims: ['bizday'], slice: { dimensions: ['bizday'], orderBy: [{ column: 'bizday', dir: 'asc' }] },
      columnLabels: { bizday: '时间' },
      measures: [
        { key: 'ws_amount', label: '出库金额', format: 'currency_wan', required: true },
        { key: 'ws_profit', label: '出库毛利', format: 'currency_wan' },
        { key: 'ws_margin', label: '毛利率', format: 'percent', decimals: 1 },
      ],
    },
  ]
}

/** 目标看板槽位默认值（period 无指标，全部固定指标 id）。 */
export const GOAL_DASHBOARD_VALUES: Readonly<Record<string, string>> = {
  // KPI（P4-1）：键 = 分子指标；分母、时间进度各自成键（副行与取数同源）
  sale_rate: GOAL_DASH.total('sale_actual'),
  sale_target: GOAL_DASH.totalTarget('sale'),
  delivery_rate: GOAL_DASH.total('delivery_actual'),
  delivery_target: GOAL_DASH.totalTarget('delivery'),
  outbound_amt_rate: GOAL_DASH.total('outbound_amt_actual'),
  outbound_amt_target: GOAL_DASH.totalTarget('outbound_amt'),
  outbound_profit_rate: GOAL_DASH.total('outbound_profit_actual'),
  outbound_profit_target: GOAL_DASH.totalTarget('outbound_profit'),
  ratio_delivery: GOAL_DASH.total('delivery_actual'),
  ratio_sale: GOAL_DASH.total('sale_actual'),
  margin_profit: GOAL_DASH.total('outbound_profit_actual'),
  margin_amount: GOAL_DASH.total('outbound_amt_actual'),
  pace: GOAL_PACE,
  brand_sale_target: GOAL_DASH.storeTarget('sale'),
  brand_sale_actual: GOAL_DASH.store('sale_actual'),
  brand_sale_rate: GOAL_DASH.store('sale_rate'),
  brand_delivery_actual: GOAL_DASH.store('delivery_actual'),
  brand_delivery_sale_ratio: GOAL_DASH.store('delivery_sale_ratio'),
  brand_outbound_profit: GOAL_DASH.store('outbound_profit_actual'),
  brand_outbound_margin: GOAL_DASH.store('outbound_margin'),
  // 商品 TOP（P3 S2）
  itc_sale_amount: 'lemeng:item_code:sale_amount',
  itc_sale_profit: 'lemeng:item_code:sale_profit',
  itc_out_amount: 'lemeng:item_code:out_amount',
  itc_out_profit: 'lemeng:item_code:out_profit',
  // 类别出库（P3 S4）
  cat_target_amt: 'lemeng:goal_target:category_outbound_amt',
  cat_amount: 'lemeng:goal:category_outbound_amount',
  cat_rate: 'lemeng:goal:category_outbound_rate',
  cat_target_profit: 'lemeng:goal_target:category_outbound_profit',
  cat_profit: 'lemeng:goal:category_outbound_profit',
  cat_margin: 'lemeng:goal:category_outbound_margin',
  // 外部批发（P3 S3）
  ws_amount: 'lemeng:wholesale:external_daily_amount',
  ws_profit: 'lemeng:wholesale:external_daily_profit',
  ws_margin: 'lemeng:wholesale:external_daily_margin',
  // 供应链出库（P3 S1）：三层共用同一组指标（按 dims 聚合出三层）
  sc_amount: 'lemeng:outbound:breakdown_amount',
  sc_profit: 'lemeng:outbound:breakdown_profit',
  sc_margin: 'lemeng:outbound:breakdown_margin',
  // 层级树三层（战区 / 小区 / 门店）的槽位键
  ...Object.assign({}, ...GOAL_TREE.map((lv) => lv.values)),
}

export const REPORT_TEMPLATES: readonly ReportTemplate[] = [
  {
    id: 'daily_ops',
    title: '门店经营日报',
    description: '营业额/订单/客单三卡 + 日趋势 + 经营分析；对比上一区间与去年同期。',
    period: { mode: 'last_7_days' },
    slots: [
      { key: 'revenue', label: '营业额', chart: 'kpi', required: true, format: 'currency', compare: 'auto', compareYoY: true, span: 8 },
      { key: 'orders', label: '订单数', chart: 'kpi', required: true, format: 'number', compare: 'auto', compareYoY: true, span: 8 },
      { key: 'aov', label: '客单价', chart: 'kpi', required: false, format: 'currency', compare: 'auto', compareYoY: true, span: 8 },
      { key: 'trend', label: '营业额趋势', chart: 'line', required: true, dims: ['bizday'], compare: 'prev_period', compareYoY: true, span: 24 },
      { key: 'analysis', label: '经营分析', chart: 'ai_text', title: '经营分析', focus: 'daily_review', span: 24 },
    ],
  },
  {
    id: 'store_compare',
    title: '门店对比',
    description: '按门店看营业额与订单，并给出结论；适合周会/月度复盘。',
    period: { mode: 'last_7_days' },
    slots: [
      { key: 'revenue', label: '销售额', chart: 'bar', required: true, dims: ['branch_num'], span: 12 },
      { key: 'orders', label: '订单数', chart: 'bar', required: true, dims: ['branch_num'], span: 12 },
      { key: 'analysis', label: '结论', chart: 'ai_text', title: '结论', focus: 'overview', span: 24 },
    ],
  },
  {
    id: 'store_monthly_analysis',
    title: '门店经营分析（宽表）',
    description: '一张表看全部门店：销售额/订单数/毛利/毛利率并排（类 Excel 分析表）+ 通用经营分析。',
    period: { mode: 'last_7_days' },
    slots: [
      {
        key: 'wide', label: '门店分析表', chart: 'table', dims: ['branch_num'], span: 24,
        measures: [
          { key: 'revenue', label: '销售额', format: 'currency', required: true },
          { key: 'orders', label: '订单数', format: 'number', required: true },
          { key: 'gross', label: '毛利', format: 'currency' },
          { key: 'margin', label: '毛利率', format: 'percent' },
        ],
      },
      { key: 'analysis', label: '经营分析', chart: 'ai_text', title: '经营分析', focus: 'general', span: 24 },
    ],
  },
  {
    // 目标件内置模板（件② #2708 / 计划 C2）：零报表引擎改动——达成率/时间进度都是**普通指标**，
    // 目标对报表不可见（spec D2 的核心决策）。槽位只让调用方选「哪条达成率/进度指标」。
    // 达标着色 = 表格列 `target: 1` + `colorSemantics: 'target'`（≥100% 绿 / <80% 红的三色由渲染层
    // 按 report-spec 既有语义给，不在模板里造第二套阈值）。
    id: 'goal_achievement',
    title: '目标达成',
    description: '达成率与时间进度（单行表）+ 按门店达标表（≥100% 着色）+ 周期节奏 + 经营分析；适合月度经营会。',
    // 刻意**不声明默认 period**：目标关系的日期列 `bizday` = 周期首日，按天/近 7 天兜底会过滤成空表；
    // 期间由使用者在建报表时显式选（月区间覆盖周期首日即可）。lint 会提示 MISSING_PERIOD（warn 级）。
    //
    // 达成率/进度是**比率**（`ratio` 声明，迁移 060）：KPI 的合计 = Σ分子/Σ分母、折线逐点
    // 同理（authorize 的 ratio 路径），因此可以放 kpi/line —— 呈现与 data-analysis 一致。
    // 若无 `ratio` 声明（普通不可加指标），写入侧仍会拒（KPI_NOT_TOTALABLE / CHART_REQUIRES_ADDITIVE）。
    slots: goalAchievementSlots(['branch_num']),
  },
  {
    // 多账套变体：同一套槽位，只把门店表维度扩成 [system_book, branch_num]；
    // 两账套重叠店号靠 system_book 区分，总量面板仍跨账套自动汇总。
    id: 'goal_achievement_all',
    title: '目标达成（全账套）',
    description: '达成率与时间进度 + 按账套/门店达标表（≥100% 着色）+ 周期节奏 + 经营分析；对齐 data-analysis ALL 总目标看板。',
    slots: goalAchievementSlots(['system_book', 'branch_num']),
  },
  {
    id: 'category_analysis',
    title: '品类分析',
    description: '按品类看销售额与毛利，识别结构问题。',
    period: { mode: 'last_7_days' },
    slots: [
      { key: 'revenue', label: '销售额', chart: 'bar', required: true, dims: ['category_name'], span: 12 },
      { key: 'gross', label: '毛利', chart: 'bar', required: false, dims: ['category_name'], span: 12 },
      { key: 'detail', label: '品类明细', chart: 'table', required: true, dims: ['category_name'], span: 24 },
    ],
  },
  {
    id: 'goal_dashboard_p1',
    title: '目标看板',
    description: '6 张 KPI + 品牌×指标 + 门店零售/配送数据报表 + 商品销售 / 出库 TOP 榜 + 品类汇总 + 供应链 | 外部批发；呈现对齐 data-analysis（P4-1）。',
    presentation: GOAL_PRESENTATION,
    slots: goalDashboardSlots(),
  },
]

export function templateById(id: string): ReportTemplate | undefined {
  return REPORT_TEMPLATES.find((t) => t.id === id)
}

export type CompileResult =
  | { ok: true; spec: ReportSpec }
  | { ok: false; reason: 'MISSING_REQUIRED_SLOT' | 'INVALID_SPEC' | 'UNKNOWN_SLOT'; keys?: string[]; detail?: string }

/**
 * 槽位填充 → spec。只做组装与 schema 校验；指标是否存在/可加/权限仍由写入侧与查询侧判。
 * 指标缺失的**可选槽**直接省略该面板（不给残缺面板），必填槽缺失则失败并列出键。
 */
export function compileTemplate(
  template: ReportTemplate,
  values: Readonly<Record<string, string>>,
): CompileResult {
  // 已知键 = 普通槽位键 + 宽表槽的各列键（宽表槽自身的 key 不取值）。
  const known = new Set<string>()
  for (const slot of template.slots) {
    if (slot.chart === 'ai_text') continue
    if (slot.levels !== undefined) {
      for (const lv of slot.levels) for (const m of lv.measures) { known.add(m.key); if (m.paceKey !== undefined) known.add(m.paceKey) }
      continue
    }
    if (slot.measures !== undefined) { for (const m of slot.measures) { known.add(m.key); if (m.paceKey !== undefined) known.add(m.paceKey) } continue }
    known.add(slot.key)
    if (slot.denominatorKey !== undefined) known.add(slot.denominatorKey)
    if (slot.paceKey !== undefined) known.add(slot.paceKey)
  }
  const unknown = Object.keys(values).filter((k) => !known.has(k))
  if (unknown.length > 0) return { ok: false, reason: 'UNKNOWN_SLOT', keys: unknown }

  const missing = template.slots
    .filter((s) => s.chart !== 'ai_text' && s.measures === undefined && s.required === true && (values[s.key] ?? '') === '')
    .map((s) => s.key)
  for (const slot of template.slots) {
    for (const lv of slot.levels ?? []) {
      missing.push(...lv.measures.filter((m) => m.required === true && (values[m.key] ?? '') === '').map((m) => m.key))
    }
    if (slot.measures === undefined) continue
    missing.push(...slot.measures.filter((m) => m.required === true && (values[m.key] ?? '') === '').map((m) => m.key))
  }
  // KPI 的分母 / 时间进度是取数的组成部分（不是可选装饰）：引用了却没有取值 ⇒ 同必填槽处理。
  for (const slot of template.slots) {
    if (slot.chart !== 'kpi') continue
    for (const key of [slot.denominatorKey, slot.paceKey]) {
      if (key !== undefined && (values[key] ?? '') === '') missing.push(key)
    }
  }
  if (missing.length > 0) return { ok: false, reason: 'MISSING_REQUIRED_SLOT', keys: [...new Set(missing)] }

  // 度量列的组装只有这一份（宽表与层级树共用）：口径键 + P4-1 呈现字段；缺的字段不出键（spec 逐字稳定）。
  const measureOf = (m: TemplateMeasure): Record<string, unknown> => ({
    metricId: values[m.key]!,
    label: m.label,
    ...(m.format === undefined ? {} : { format: m.format }),
    ...(m.decimals === undefined ? {} : { decimals: m.decimals }),
    ...(m.target === undefined ? {} : { target: m.target }),
    ...(m.colorSemantics === undefined ? {} : { colorSemantics: m.colorSemantics }),
    ...(m.muted === undefined ? {} : { muted: m.muted }),
    ...(m.hideAfterPeriodEnd === undefined ? {} : { hideAfterPeriodEnd: m.hideAfterPeriodEnd }),
    ...(m.paceKey === undefined ? {} : { tone: { kind: 'pace', paceMetricId: values[m.paceKey]! } }),
    ...(m.paceKey !== undefined || m.tone === undefined ? {} : { tone: m.tone }),
  })

  const panels: unknown[] = []
  for (const slot of template.slots) {
    if (slot.chart === 'ai_text') {
      panels.push({ chart: 'ai_text', title: slot.title ?? slot.label, focus: slot.focus ?? 'overview', span: slot.span })
      continue
    }
    // 层级槽（P2）：每层每列按 key 取指标；任一层一列都解析不出 ⇒ 省略整个面板（不给一棵缺层的树）。
    if (slot.chart === 'hierarchy_table' && slot.levels !== undefined) {
      const levels = slot.levels.map((lv) => ({
        level: lv.level, dims: lv.dims,
        measures: lv.measures.filter((m) => (values[m.key] ?? '') !== '').map(measureOf),
        ...(lv.sortBy === undefined ? {} : { sortBy: lv.sortBy }),
        ...(lv.mobileMeasures === undefined ? {} : { mobileMeasures: lv.mobileMeasures }),
      }))
      if (levels.some((lv) => lv.measures.length === 0)) continue
      panels.push({
        chart: 'hierarchy_table', title: slot.title ?? slot.label, levels, span: slot.span,
        ...(slot.labelColumn === undefined ? {} : { labelColumn: slot.labelColumn }),
      })
      continue
    }
    // 多度量宽表（W1）：列按声明顺序组装；非必填列留空即省略；全列留空 ⇒ 省略整个面板。
    if (slot.chart === 'table' && slot.measures !== undefined) {
      const measures = slot.measures.filter((m) => (values[m.key] ?? '') !== '').map(measureOf)
      if (measures.length === 0) continue
      panels.push({
        chart: 'table', title: slot.title ?? slot.label, dims: slot.dims ?? [],
        measures, span: slot.span,
        // 宽表也可以声明服务端排序（如按日升序）：切片键与单度量同形，渲染端照常下推。
        ...(slot.slice === undefined ? {} : { slice: slot.slice }),
        ...(slot.topN === undefined ? {} : { topN: slot.topN }),
        ...(slot.columnLabels === undefined ? {} : { columnLabels: slot.columnLabels }),
        ...(slot.hide === undefined ? {} : { hide: slot.hide }),
        ...(slot.summary === undefined ? {} : { summary: slot.summary }),
        ...(slot.footerRow === undefined ? {} : { footerRow: slot.footerRow }),
        ...(slot.rowOrder === undefined ? {} : { rowOrder: slot.rowOrder }),
      })
      continue
    }
    const metricId = values[slot.key]
    if (metricId === undefined || metricId === '') continue // 可选槽留空 ⇒ 省略面板
    const base = { title: slot.title ?? slot.label, metricId, span: slot.span }
    if (slot.chart === 'kpi') {
      // 副行里的槽位键换成指标 id（P4-1）；引用了没有的槽 ⇒ 编译失败并点名，不把 `${…}` 原样放进 spec。
      let subLine: string | undefined
      if (slot.subLine !== undefined) {
        const expanded = expandSubLine(slot.subLine, values, known)
        if (expanded.unknown !== undefined) return { ok: false, reason: 'UNKNOWN_SLOT', keys: expanded.unknown }
        subLine = expanded.text
      }
      const paceMetricId = slot.paceKey === undefined ? undefined : values[slot.paceKey]
      panels.push({
        ...base, chart: 'kpi', format: slot.format ?? 'number',
        compare: slot.compare ?? 'auto', ...(slot.compareYoY === undefined ? {} : { compareYoY: slot.compareYoY }),
        ...(slot.decimals === undefined ? {} : { decimals: slot.decimals }),
        ...(slot.denominatorKey === undefined ? {} : { denominatorMetricId: values[slot.denominatorKey] }),
        ...(slot.badge === undefined ? {} : { badge: slot.badge }),
        ...(subLine === undefined ? {} : { subLine }),
        ...(paceMetricId === undefined
          ? (slot.tone === undefined ? {} : { tone: slot.tone })
          : { tone: { kind: 'pace', paceMetricId } }),
        ...(slot.hover === undefined ? {} : { hover: slot.hover }),
        ...(slot.receipt === undefined ? {} : { receipt: slot.receipt }),
      })
    } else {
      panels.push({
        ...base, chart: slot.chart, dims: slot.dims ?? [],
        ...(slot.slice === undefined ? {} : { slice: slot.slice }),
        ...(slot.compare === undefined ? {} : { compare: slot.compare }),
        ...(slot.compareYoY === undefined ? {} : { compareYoY: slot.compareYoY }),
      })
    }
  }

  const parsed = parseReportSpec({
    ...(template.period === undefined ? {} : { period: template.period }),
    ...(template.presentation === undefined ? {} : { presentation: template.presentation }),
    panels,
  })
  if (!parsed.ok) return { ok: false, reason: 'INVALID_SPEC', detail: parsed.code }
  return { ok: true, spec: parsed.spec }
}
