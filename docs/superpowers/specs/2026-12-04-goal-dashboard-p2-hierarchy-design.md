# 目标看板 P2：层级树下钻（hierarchy_table）设计

> 2026-12-04。前置：P1b 看板已验收（acceptance §6）。用户已拍板走「新面板」路线
> （平表堆叠近似被否）。本文是 report-spec **接口级改动**的架构文档；按架构先行纪律，
> 合并本文后才能写码。

## 0. 订正（2026-12-04 晚，写码前复核 legacy 源码与真机）

下列 4 条与初版不同，**实施以本节为准**（依据：legacy `web/components/report-center/region-drill-table.tsx`、
`row-detail-drawer.tsx`、`database/generated/report_region_breakdown_gen.sql`；平台真机）：

| # | 初版 | 复核事实 | 处置 |
|---|---|---|---|
| 1 | §5 抽屉：store 行配 `expandable`，经 `runDetailQuery` 查事实明细，需给 store 指标声明 drill | legacy 的「二级下钻抽屉」是**移动端全字段 label-value sheet**，不做任何事实查询；对 breakdown 指标下钻到原子粒度 = 该行自身，无信息量 | 抽屉 = 窄屏行详情（纯呈现）；**不**声明 drill、**不**走 `runDetailQuery` |
| 2 | §6「measures 8 列沿用」与 §1「13 列」自相矛盾 | legacy 桌面 = 名称 + 12 个度量列 | 每层 13 个度量 = legacy 12 + 平台保留的「出库毛利」；「时间进度」不再作列（每期同值） |
| 3 | 未定义「当日」口径 | legacy：`latest_day = least(current_date, end_date)`（今天至今，实时视图） | 平台是日档物化（09:40）⇒ 参考日 = 期内**最新完整日**（`least(期末, 昨天)` 再取事实 ≤ 它的最大有数日；两张事实表各取各的）。差异写进列头 tooltip 与验收文档 |
| 4 | 每层查询进 `ReportView` 统一 jobs 循环 | 3 层 × 13 = 39 条查询，一次全发既慢又无必要 | 层级表是**自取面板**；按层加载（展开某层才查下一层）；查询经 `/query/batch` 按 `QUERY_BATCH_MAX` 分片 |

另：完成率着色沿用 L4 绝对达标（`colorSemantics:'target'` + `target: 1`）；相对进度三色是 §1 明示的 P3。

## 1. 目标与不做什么

对齐 legacy 目标看板的**三级树**（战区 → 小区 → 门店，13 列）与行级下钻：
- 树内每层一行、可折叠；每层用自己的层级指标族取数（不做跨层算术）；
- 窄屏点行看该行全部字段（行详情抽屉，见 §5）。

不做（留 P3 / 另线）：单品 TOP / 品类 / 供应链 / 批发板块、导出与图片分享、
月内日趋势抽屉（breakdown grain 是月，日曲线要另接日事实）、相对进度着色扩展。

## 2. 红线（全部继承 P1a）

- 不绕 `authorize()`：hierarchy 面板的每一层查询都走现有 table 查询路径
  （`buildSlicedPlan` + report-scope 门 + 审计），面板级门 = 各层全过；
- 不新建事实表：只加 L1 词表行与两个 level 视图（§3）；
- **声明即授权**：新面板进 `ReportSpecSchema` 即受写侧 fail-closed 校验，未知层级/超层/缺 dims 一律 INVALID_SPEC；
- 分析面只读湖（数据宪法 I1）；org/封版 as-of 边界与 P1a 相同，不在本波修。

## 3. 数据面（先于原语）

L1 现状：30 条 = total/store 两族 × 15。P2 共 +31 条（战区 13 / 小区 13 / 门店 5），合计 61：

- `lemeng:goal:monthly_store_breakdown_war_zone_*`、`lemeng:goal_target:monthly_store_breakdown_war_zone_*`
- `lemeng:goal:monthly_store_breakdown_region_l2_*`、`lemeng:goal_target:monthly_store_breakdown_region_l2_*`
- 三层共有的 5 个新列指标：`daily_sale_actual` / `daily_delivery_actual` / `remaining_daily_sale_target` /
  `remaining_daily_delivery_target` / `delivery_sale_ratio_target`（门店层新增这 5 条）

命名契约由 `scripts/goal-breakdown-metrics.test.ts` 钉死（id ↔ 层 ↔ 列）。

- `lemeng:goal:monthly_store_breakdown_war_zone_*`、`lemeng:goal_target:monthly_store_breakdown_war_zone_*`
- `lemeng:goal:monthly_store_breakdown_region_l2_*`、`lemeng:goal_target:monthly_store_breakdown_region_l2_*`

dbt：#3109 教训（比率被跨层 GROUP BY 污染出 `__ALL__` 空组）⇒ **每层一个视图**：
新增 `mart_goal_breakdown_war_zone.sql` / `mart_goal_breakdown_region_l2.sql`
（对 `mart_goal_breakdown` 按 level 过滤，同 `_total/_store` 形态），`data.dbt_goals` 的
`path:models/goals` 选择器自动纳入，无需改排班。

## 4. 原语：`hierarchy_table` 面板

v1 spec 新分支（`.strict()`，进 `CHART_TYPES` 与 discriminatedUnion）：

```ts
export const HIERARCHY_LEVELS = ['total', 'war_zone', 'region_l2', 'store'] as const
export const MAX_LEVEL_MEASURES = 16

const HierarchyLevel = z.object({
  level: z.enum(HIERARCHY_LEVELS),
  /** 本层分组维（⊆ 本层指标 grain）。子层必须包含父层全部维度（父子按它们的取值匹配）。 */
  dims: z.array(z.string().min(1).max(64)).min(1).max(MAX_DIMS),
  measures: z.array(TableMeasure).min(1).max(MAX_LEVEL_MEASURES),
  /** 同级排序：按该度量列降序（下标）。 */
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
}).strict()
```
顶层 superRefine 追加（写侧人话报错）：
- `HIERARCHY_LEVEL_UNIQUE`：level 重复；`HIERARCHY_LEVEL_ORDER`：层序必须由粗到细；
- `HIERARCHY_DIMS_PREFIX`：下一层的 dims 必须包含上一层的 dims（否则父子对不上）；
- `HIERARCHY_MEASURE_SHAPE`：各层 measures 的 (label, format) 序列必须一致（树里同列同义）；
- `HIERARCHY_MEASURE_LABEL_REQUIRED` / `HIERARCHY_MEASURE_UNIQUE`：列必须有 label、层内指标不重复；
- `HIERARCHY_SORT_MEASURE_RANGE` / `HIERARCHY_MOBILE_MEASURE_RANGE`：下标越界。

### 查询与授权（零新查询路径）

每层一次「按本层 dims 服务端分组」的多度量宽表：N 个度量 = N 条现成的 `/query`（`{metricId, args, dimensions: 层 dims}`，
经 `/query/batch`、按 `QUERY_BATCH_MAX` 分片）；授权/掩码/审计/report-scope 门与单条 `/query` 同一条链。
面板数据 = 各层合并后的宽表结果；父子匹配 = 父层 dims 在两行上的取值相等。比率列不跨层重算——每层比率由该层
自己的 ratio 指标给出（Σ分子/Σ分母），树内不做父子相加。**按层加载**：首屏只查第 1 层，展开某层才查下一层。
事实包（AI 叙事）不纳入层级表（与交叉表同理：呈现型的多层组合，混入会污染驱动项）。

### 前端

新 `HierarchyTablePanel.tsx`：折叠树，默认展开到第 1 层；
列头/格式/`colorSemantics:'target'`（达标绿/未达标红）沿用 L4 语义；
移动端无横向滚动（沿用 R3 约束）。折叠状态不落库（个人视图态，与版式编辑同一原则）。

## 5. 窄屏行详情抽屉

- 窄屏（<768px）只显示 `mobileMeasures` 指定的列，行末「详情」打开抽屉，label-value 列出该层全部度量；
- 纯呈现，不发任何查询：**不**声明 drill、**不**走 `runDetailQuery`（理由见 §0-1）；
- 战区 / 小区 / 门店各层的「下钻」= 树内展开下一层。

## 6. 模板与看板升级

- `goal_dashboard_p1` 模板：战区门店平表槽位 → `hierarchy_table` 槽位
  （levels = war_zone / region_l2 / store；每层 13 列）；6 KPI 与品牌表不动；
- `goal.period_report` 无需改：脚本 `--republish` 一轮即重发新形状
  （`goal-dashboard-p1.mjs` 的 republish 路径复用）；
- 回滚：模板槽位回退平表（旧面板类型保留，不删 chart type）。

## 7. 测试与验收

- schema 单测：三条 superRefine 各有人话码；`MAX_PANELS`/多页规则覆盖新类型；
- 每层查询走 table 路径的授权单测（未授权指标 ⇒ 该层 403，面板整体报错不静默降级）；
- dbt：两张 level 表与守恒/参考日测试 PASS；`check-data-models` 绿；`sync --check` 无漂移（61 条 breakdown）；
- 真机：republish 后树形状与 legacy 对齐（战区 → 小区 → 239 门店；2026-12 KPI 与 P1b 数值逐分一致）；
- 窄屏抽屉以组件测试为准（真机不做视口模拟，验收文档如实写明）。

## 8. 已知边界（照抄 P1a，不另立）

封版后更正会改写历史月达成率（无 as-of）；outbound_profit 无品类过滤（63.16 差异仍在）；
total 行取自 `mart_goal_breakdown_total`，与 store 合计可能不等（legacy 原始数据如此）。
