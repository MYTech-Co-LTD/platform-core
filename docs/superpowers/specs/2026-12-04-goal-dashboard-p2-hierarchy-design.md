# 目标看板 P2：层级树下钻（hierarchy_table）设计

> 2026-12-04。前置：P1b 看板已验收（acceptance §6）。用户已拍板走「新面板」路线
> （平表堆叠近似被否）。本文是 report-spec **接口级改动**的架构文档；按架构先行纪律，
> 合并本文后才能写码。

## 1. 目标与不做什么

对齐 legacy 目标看板的**三级树**（战区 → 小区 → 门店，13 列）与行级下钻：
- 树内每层一行、可折叠；每层用自己的层级指标族取数（不做跨层算术）；
- 门店行可展开明细（复用 R1 明细下钻唯一入口 `runDetailQuery`）。

不做（留 P3 / 另线）：单品 TOP / 品类 / 供应链 / 批发板块、导出与图片分享、
月内日趋势抽屉（breakdown grain 是月，日曲线要另接日事实）、相对进度着色扩展。

## 2. 红线（全部继承 P1a）

- 不绕 `authorize()`：hierarchy 面板的每一层查询都走现有 table 查询路径
  （`buildSlicedPlan` + report-scope 门 + 审计），面板级门 = 各层全过；
- 不新建事实表：只加 L1 词表行与两个 level 视图（§3）；
- **声明即授权**：新面板进 `ReportSpecSchema` 即受写侧 fail-closed 校验，未知层级/超层/缺 dims 一律 INVALID_SPEC；
- 分析面只读湖（数据宪法 I1）；org/封版 as-of 边界与 P1a 相同，不在本波修。

## 3. 数据面（先于原语）

L1 现状：30 条 = total/store 两族 × 15。补两族（命名与语义对齐现有条目）：

- `lemeng:goal:monthly_store_breakdown_war_zone_*`、`lemeng:goal_target:monthly_store_breakdown_war_zone_*`
- `lemeng:goal:monthly_store_breakdown_region_l2_*`、`lemeng:goal_target:monthly_store_breakdown_region_l2_*`

dbt：#3109 教训（比率被跨层 GROUP BY 污染出 `__ALL__` 空组）⇒ **每层一个视图**：
新增 `mart_goal_breakdown_war_zone.sql` / `mart_goal_breakdown_region_l2.sql`
（对 `mart_goal_breakdown` 按 level 过滤，同 `_total/_store` 形态），`data.dbt_goals` 的
`path:models/goals` 选择器自动纳入，无需改排班。

## 4. 原语：`hierarchy_table` 面板

v1 spec 新分支（`.strict()`，进 `CHART_TYPES` 与 discriminatedUnion）：

```ts
const HierarchyLevel = z.object({
  level: z.enum(['total', 'war_zone', 'region_l2', 'store']),
  /** 该层的分组维（钉住哨兵；必须 ⊆ 该层指标的 grain）。 */
  dims: z.array(z.string().min(1).max(64)).min(1).max(MAX_DIMS),
  measures: z.array(TableMeasure).min(1).max(MAX_TABLE_MEASURES),
}).strict()

const HierarchyTablePanel = z.object({
  chart: z.literal('hierarchy_table'),
  title: z.string().trim().min(1).max(120),
  args: ArgsSchema,
  span: z.number().int().min(1).max(24).default(24),
  timeScoped: z.boolean().default(true),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  /** 自上而下的树层；2..4 层，level 不得重复；首层通常是 war_zone 或 total。 */
  levels: z.array(HierarchyLevel).min(2).max(4),
}).strict()
```

顶层 superRefine 追加三条（写侧人话报错）：
- `HIERARCHY_LEVEL_UNIQUE`：level 重复；
- `HIERARCHY_DIMS_PREFIX`：下一层的 dims 必须包含上一层的 dims（否则父子对不上）；
- `HIERARCHY_MEASURE_SHAPE`：各层 measures 的 label/format 集合必须一致（树里同列同义）。

### 查询与授权（零新查询路径）

渲染时每层一次**现成的 table 查询**（同 metricId/args/dims 语义，走 `authorize` 与审计）；
面板数据 = `{ levels: [{level, rows}], tree: 层序 }`。父行与子行的匹配键 = 两层 dims 的
交集列取值相等（哨兵 `__ALL__` 参与匹配）。比率列不跨层重算——每层比率由该层自己的
ratio 聚合给出（Σnum/Σden），树内不做父子相加。

### 前端

新 `HierarchyTablePanel.tsx`：折叠树，默认展开到第 1 层；
列头/格式/`colorSemantics:'target'`（达标绿/未达标红）沿用 L4 语义；
移动端无横向滚动（沿用 R3 约束）。折叠状态不落库（个人视图态，与版式编辑同一原则）。

## 5. 下钻抽屉（第二增量）

- 仅 `store` 层行配 `expandable`（复用 R3 `TableExpand` 语义：`dimensions`/`limit`）；
- 明细只经 `runDetailQuery` ⇒ 需要 store 族指标声明 drill（drill 闭集 =
  `mart_goal_breakdown_store` 列集，migration 加 drill 声明；未声明时写侧拒 expandable）；
- war_zone / region_l2 行的下钻 = 树内展开下一层，不再给抽屉（避免两条下钻语义并存）。

## 6. 模板与看板升级

- `goal_dashboard_p1` 模板：战区门店平表槽位 → `hierarchy_table` 槽位
  （levels = war_zone / region_l2 / store；measures 8 列沿用）；6 KPI 与品牌表不动；
- `goal.period_report` 无需改：脚本 `--republish` 一轮即重发新形状
  （`goal-dashboard-p1.mjs` 的 republish 路径复用）；
- 回滚：模板槽位回退平表（旧面板类型保留，不删 chart type）。

## 7. 测试与验收

- schema 单测：三条 superRefine 各有人话码；`MAX_PANELS`/多页规则覆盖新类型；
- 每层查询走 table 路径的授权单测（未授权指标 ⇒ 该层 403，面板整体报错不静默降级）；
- dbt：两视图 PASS；`check-data-models` 绿；`sync --check` 无漂移（60 条 breakdown）；
- 真机：republish 后树形状与 legacy 对齐（4 战区 → 小区 → 239 门店；2026-12 KPI 与 P1b 数值逐分一致）；
- 抽屉：store 行展开 ≤limit 行；未声明 drill 的指标配 expandable ⇒ 写侧拒。

## 8. 已知边界（照抄 P1a，不另立）

封版后更正会改写历史月达成率（无 as-of）；outbound_profit 无品类过滤（63.16 差异仍在）；
total 行取自 `mart_goal_breakdown_total`，与 store 合计可能不等（legacy 原始数据如此）。
