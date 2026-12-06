// report-templates.ts — 报表模板与槽位（R2）：把「agent 自由写 spec」收窄成「选模板 + 填指标」。
//
// 为什么：自由 spec 的自由度太大，agent 容易产出「图表汤」；模板把**版式与分析结构**固定下来，
// 只把「用哪条指标」留给 agent/业务人员选。模板与槽位是**仓内数据**（不是 DB 配置）：
// 改模板走 PR、可评审、可回滚；租户差异用「选哪条指标」表达，而不是各自一份模板。
//
// 边界：模板只产出 **spec**，不落库、不发布（创建仍走 `POST /reports` 的既有校验/权限链）。
import { parseReportSpec, type HierarchyLevel, type PeriodSpec, type ReportSpec } from './report-spec'

export type TemplateChart = 'kpi' | 'line' | 'bar' | 'table' | 'ai_text' | 'hierarchy_table'

export interface TemplateMeasure {
  /** 槽位键：调用方按它传 metricId。 */
  key: string
  /** 列头。 */
  label: string
  format?: 'currency' | 'number' | 'percent'
  /** 必填列：缺指标 ⇒ 编译失败；非必填且留空 ⇒ 该列省略。 */
  required?: boolean
  /**
   * 目标值（L4 的 static target，与 bullet/bar 同一口径）：示意「这一列相对什么算好」。
   * 达成率类指标填 `1`（100%）；`colorSemantics: 'target'` 才有意义（单系列达标着色）。
   */
  target?: number
  /** 颜色语义（L4）：`target` = 按是否达标着色（依赖同列的 `target`）。 */
  colorSemantics?: 'target'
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
  format?: 'currency' | 'number' | 'percent'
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
  slots: TemplateSlot[]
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


/** 目标看板 P1b 的指标 id（约定：breakdown 的各层指标；目标值在独立命名空间 goal_target）。 */
const GOAL_DASH = {
  total: (m: string) => `lemeng:goal:monthly_store_breakdown_total_${m}`,
  store: (m: string) => `lemeng:goal:monthly_store_breakdown_store_${m}`,
  // 目标值是独立命名空间 `goal_target`（不是 goal 的 <metric>_target）
  storeTarget: (m: string) => `lemeng:goal_target:monthly_store_breakdown_store_${m}`,
  warZone: (m: string) => `lemeng:goal:monthly_store_breakdown_war_zone_${m}`,
  warZoneTarget: (m: string) => `lemeng:goal_target:monthly_store_breakdown_war_zone_${m}`,
  regionL2: (m: string) => `lemeng:goal:monthly_store_breakdown_region_l2_${m}`,
  regionL2Target: (m: string) => `lemeng:goal_target:monthly_store_breakdown_region_l2_${m}`,
}

/**
 * 层级树的一层（P2）：13 个度量列 = legacy 的 12 列 + 出库毛利（平台保留）。
 * 同时产出该层的槽位（键）与槽位默认值（键 → 指标 id），两者不可能漂移。
 * 各层列头/格式必须一致（写侧 HIERARCHY_MEASURE_SHAPE）⇒ 列定义只写这一份。
 */
function goalTreeLevel(
  level: HierarchyLevel['level'], dims: string[], prefix: string,
  actual: (m: string) => string, target: (m: string) => string,
): { level: TemplateLevel; values: Record<string, string> } {
  const values: Record<string, string> = {}
  const col = (
    key: string, label: string, format: 'currency' | 'number' | 'percent', id: string,
    more: { required?: boolean; target?: number; colorSemantics?: 'target' } = {},
  ): TemplateMeasure => {
    values[`${prefix}_${key}`] = id
    return { key: `${prefix}_${key}`, label, format, ...more }
  }
  const measures = [
    col('sale_target', '销售目标', 'currency', target('sale'), { required: true }),
    col('sale_actual', '销售金额', 'currency', actual('sale_actual')),
    col('sale_rate', '销售完成率', 'percent', actual('sale_rate'), { target: 1, colorSemantics: 'target' }),
    col('delivery_target', '配送目标', 'currency', target('delivery')),
    col('delivery_actual', '配送金额', 'currency', actual('delivery_actual')),
    col('delivery_rate', '配送完成率', 'percent', actual('delivery_rate'), { target: 1, colorSemantics: 'target' }),
    col('daily_sale', '当日销售金额', 'currency', actual('daily_sale_actual')),
    col('daily_delivery', '当日配送金额', 'currency', actual('daily_delivery_actual')),
    col('remaining_daily_sale_target', '剩余日均销售目标', 'currency', actual('remaining_daily_sale_target')),
    col('remaining_daily_delivery_target', '剩余日均配送目标', 'currency', actual('remaining_daily_delivery_target')),
    col('delivery_sale_ratio_target', '配销比目标', 'percent', actual('delivery_sale_ratio_target')),
    col('delivery_sale_ratio', '配销比', 'percent', actual('delivery_sale_ratio')),
    col('outbound_profit', '出库毛利', 'currency', actual('outbound_profit_actual')),
  ]
  // sortBy=2（销售完成率降序）；窄屏 3 列：销售完成率 / 配送完成率 / 当日销售金额。
  return { level: { level, dims, measures, sortBy: 2, mobileMeasures: [2, 5, 6] }, values }
}

const GOAL_TREE = [
  goalTreeLevel('war_zone', ['region_l1'], 't_wz', GOAL_DASH.warZone, GOAL_DASH.warZoneTarget),
  goalTreeLevel('region_l2', ['region_l1', 'region_name'], 't_rl', GOAL_DASH.regionL2, GOAL_DASH.regionL2Target),
  goalTreeLevel('store', ['region_l1', 'region_name', 'system_book', 'branch_num'], 't_st', GOAL_DASH.store, GOAL_DASH.storeTarget),
]

/**
 * 目标看板（P1b）：6 KPI + 品牌×指标 + 战区门店表。
 * 与 data-analysis 的 KPI/品牌/战区三块对齐；完整层级树与抽屉在 P2。
 */
function goalDashboardSlots(): TemplateSlot[] {
  const kpi = (key: string, label: string, metric: string, required: boolean): TemplateSlot => ({
    key, label, chart: 'kpi', format: 'percent', required, compare: 'none', span: 4,
  })
  return [
    kpi('sale_rate', '销售达成率', GOAL_DASH.total('sale_rate'), true),
    kpi('delivery_rate', '配送达成率', GOAL_DASH.total('delivery_rate'), false),
    kpi('outbound_amt_rate', '出库金额达成率', GOAL_DASH.total('outbound_amt_rate'), false),
    kpi('outbound_profit_rate', '出库毛利达成率', GOAL_DASH.total('outbound_profit_rate'), false),
    kpi('delivery_sale_ratio', '配销比', GOAL_DASH.total('delivery_sale_ratio'), false),
    kpi('outbound_margin', '出库毛利率', GOAL_DASH.total('outbound_margin'), false),
    {
      key: 'brand', label: '品牌×指标', chart: 'table', dims: ['system_book'], span: 24,
      measures: [
        { key: 'brand_sale_target', label: '销售目标', format: 'currency', required: true },
        { key: 'brand_sale_actual', label: '销售金额', format: 'currency' },
        { key: 'brand_sale_rate', label: '销售完成率', format: 'percent' },
        { key: 'brand_delivery_actual', label: '配送金额', format: 'currency' },
        { key: 'brand_delivery_sale_ratio', label: '配销比', format: 'percent' },
        { key: 'brand_outbound_profit', label: '出库毛利', format: 'currency' },
        { key: 'brand_outbound_margin', label: '出库毛利率', format: 'percent' },
      ],
    },
    {
      key: 'tree', label: '门店战区', chart: 'hierarchy_table', title: '门店战区', span: 24,
      levels: GOAL_TREE.map((lv) => lv.level),
    },
    {
      // 商品销售 TOP（P3 S2 · 集团口径 2026-12-06）：item_code 为身份键合并两账套，
      // 品牌列记「这个商品在哪些品牌卖过」；按金额降序取前 20。
      key: 'item_sale_top', label: '商品销售 TOP', chart: 'table', title: '商品销售 TOP', span: 24,
      dims: ['item_code', 'item_name', 'brand_names'], topN: 20,
      measures: [
        { key: 'itc_sale_amount', label: '销售额', format: 'currency', required: true },
        { key: 'itc_sale_profit', label: '毛利', format: 'currency' },
      ],
    },
    {
      // 商品出库 TOP（P3 S2 · 集团口径 2026-12-06）：总仓配送出库，按 item_code 合并两账套。
      key: 'item_out_top', label: '商品出库 TOP', chart: 'table', title: '商品出库 TOP', span: 24,
      dims: ['item_code', 'item_name', 'brand_names'], topN: 20,
      measures: [
        { key: 'itc_out_amount', label: '出库金额', format: 'currency', required: true },
        { key: 'itc_out_profit', label: '出库毛利', format: 'currency' },
      ],
    },
    {
      // 外部批发（P3 S3）：3120 批发域、客户非体系内门店，按日；日期升序。
      key: 'wholesale', label: '外部批发', chart: 'table', title: '外部批发', span: 24,
      dims: ['bizday'], slice: { dimensions: ['bizday'], orderBy: [{ column: 'bizday', dir: 'asc' }] },
      measures: [
        { key: 'ws_amount', label: '出库金额', format: 'currency', required: true },
        { key: 'ws_profit', label: '出库毛利', format: 'currency' },
        { key: 'ws_margin', label: '毛利率', format: 'percent' },
      ],
    },
    {
      // 供应链出库（P3 S1，口径订正 2026-12-05）：门店配送 + 发往体系内门店的批发（与主树配送同源），
      // 三层由同一组指标按不同 dims 聚合。
      key: 'supply', label: '供应链出库', chart: 'hierarchy_table', title: '供应链出库', span: 24,
      levels: [
        {
          level: 'war_zone', dims: ['region_l1'], sortBy: 0, mobileMeasures: [0, 2],
          measures: [
            { key: 'sc_amount', label: '出库金额', format: 'currency', required: true },
            { key: 'sc_profit', label: '出库毛利', format: 'currency' },
            { key: 'sc_margin', label: '毛利率', format: 'percent' },
          ],
        },
        {
          level: 'region_l2', dims: ['region_l1', 'region_name'], sortBy: 0, mobileMeasures: [0, 2],
          measures: [
            { key: 'sc_amount', label: '出库金额', format: 'currency', required: true },
            { key: 'sc_profit', label: '出库毛利', format: 'currency' },
            { key: 'sc_margin', label: '毛利率', format: 'percent' },
          ],
        },
        {
          level: 'store', dims: ['region_l1', 'region_name', 'system_book', 'branch_num'], sortBy: 0, mobileMeasures: [0, 2],
          measures: [
            { key: 'sc_amount', label: '出库金额', format: 'currency', required: true },
            { key: 'sc_profit', label: '出库毛利', format: 'currency' },
            { key: 'sc_margin', label: '毛利率', format: 'percent' },
          ],
        },
      ],
    },
    {
      // 类别出库（P3 S4）：出库口径的品类分组 × 目标（管理员按月在表单 level=category 录入）。
      // 4 行 = 水果 / 标品 / 耗材 / 合计（mart 已含合计行）；按类别名升序（合计在前）。
      key: 'category', label: '类别出库', chart: 'table', title: '类别出库', span: 24,
      dims: ['category'], slice: { dimensions: ['category'], orderBy: [{ column: 'category', dir: 'asc' }] },
      measures: [
        { key: 'cat_target_amt', label: '出库目标', format: 'currency', required: true },
        { key: 'cat_amount', label: '出库金额', format: 'currency' },
        { key: 'cat_rate', label: '完成率', format: 'percent', target: 1, colorSemantics: 'target' },
        { key: 'cat_target_profit', label: '毛利目标', format: 'currency' },
        { key: 'cat_profit', label: '出库毛利', format: 'currency' },
        { key: 'cat_margin', label: '毛利率', format: 'percent' },
        { key: 'cat_pace', label: '时间进度', format: 'percent' },
      ],
    },
  ]
}

/** 目标看板槽位默认值（period 无指标，全部固定指标 id）。 */
export const GOAL_DASHBOARD_VALUES: Readonly<Record<string, string>> = {
  sale_rate: GOAL_DASH.total('sale_rate'),
  delivery_rate: GOAL_DASH.total('delivery_rate'),
  outbound_amt_rate: GOAL_DASH.total('outbound_amt_rate'),
  outbound_profit_rate: GOAL_DASH.total('outbound_profit_rate'),
  delivery_sale_ratio: GOAL_DASH.total('delivery_sale_ratio'),
  outbound_margin: GOAL_DASH.total('outbound_margin'),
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
  cat_pace: 'lemeng:goal:category_pace',
  // 外部批发（P3 S3）
  ws_amount: 'lemeng:wholesale:external_daily_amount',
  ws_profit: 'lemeng:wholesale:external_daily_profit',
  ws_margin: 'lemeng:wholesale:external_daily_margin',
  // 供应链出库（P3 S1）：三层共用同一组指标（按 dims 聚合出三层）
  sc_amount: 'lemeng:outbound:breakdown_amount',
  sc_profit: 'lemeng:outbound:breakdown_profit',
  sc_margin: 'lemeng:outbound:breakdown_margin',
  // 层级树三层（战区 / 小区 / 门店）的 39 个槽位键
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
    title: '目标看板（P1）',
    description: '6 张达成率 KPI + 品牌×指标 + 门店战区层级树（战区 → 小区 → 门店）；对齐 data-analysis 目标看板。',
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
    if (slot.levels !== undefined) { for (const lv of slot.levels) for (const m of lv.measures) known.add(m.key); continue }
    if (slot.measures !== undefined) { for (const m of slot.measures) known.add(m.key); continue }
    known.add(slot.key)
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
  if (missing.length > 0) return { ok: false, reason: 'MISSING_REQUIRED_SLOT', keys: missing }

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
        measures: lv.measures
          .filter((m) => (values[m.key] ?? '') !== '')
          .map((m) => ({
            metricId: values[m.key]!, label: m.label,
            ...(m.format === undefined ? {} : { format: m.format }),
            ...(m.target === undefined ? {} : { target: m.target }),
            ...(m.colorSemantics === undefined ? {} : { colorSemantics: m.colorSemantics }),
          })),
        ...(lv.sortBy === undefined ? {} : { sortBy: lv.sortBy }),
        ...(lv.mobileMeasures === undefined ? {} : { mobileMeasures: lv.mobileMeasures }),
      }))
      if (levels.some((lv) => lv.measures.length === 0)) continue
      panels.push({ chart: 'hierarchy_table', title: slot.title ?? slot.label, levels, span: slot.span })
      continue
    }
    // 多度量宽表（W1）：列按声明顺序组装；非必填列留空即省略；全列留空 ⇒ 省略整个面板。
    if (slot.chart === 'table' && slot.measures !== undefined) {
      const measures = slot.measures
        .filter((m) => (values[m.key] ?? '') !== '')
        .map((m) => ({
          metricId: values[m.key]!,
          label: m.label,
          ...(m.format === undefined ? {} : { format: m.format }),
          ...(m.target === undefined ? {} : { target: m.target }),
          ...(m.colorSemantics === undefined ? {} : { colorSemantics: m.colorSemantics }),
        }))
      if (measures.length === 0) continue
      panels.push({
        chart: 'table', title: slot.title ?? slot.label, dims: slot.dims ?? [],
        measures, span: slot.span,
        // 宽表也可以声明服务端排序（如按日升序）：切片键与单度量同形，渲染端照常下推。
        ...(slot.slice === undefined ? {} : { slice: slot.slice }),
        ...(slot.topN === undefined ? {} : { topN: slot.topN }),
      })
      continue
    }
    const metricId = values[slot.key]
    if (metricId === undefined || metricId === '') continue // 可选槽留空 ⇒ 省略面板
    const base = { title: slot.title ?? slot.label, metricId, span: slot.span }
    if (slot.chart === 'kpi') {
      panels.push({
        ...base, chart: 'kpi', format: slot.format ?? 'number',
        compare: slot.compare ?? 'auto', ...(slot.compareYoY === undefined ? {} : { compareYoY: slot.compareYoY }),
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
    panels,
  })
  if (!parsed.ok) return { ok: false, reason: 'INVALID_SPEC', detail: parsed.code }
  return { ok: true, spec: parsed.spec }
}
