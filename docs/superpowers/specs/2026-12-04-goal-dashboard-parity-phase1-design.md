# 目标看板对齐 · P1（目标模型 4×4 + 数据面 + KPI/品牌）设计

> 日期：2026-12-04
> 关联：`2026-11-23-goal-plan-vs-actual-platform-design.md`（D13）、
> `2026-12-04-goals-console-design.md`、报表路线图 R3（IR v2 / 可折叠明细）。
> 状态：待评审。

## 背景

data-analysis 的目标看板是 7 板块 + 多级下钻；平台当前目标报表只有 5 个面板，且目标模型只有
sale/outbound 两个指标、门店一个层级。要对齐，先补**目标模型与数据面**，再补呈现原语。
P1 只做前者 + 能用现有组件交付的 KPI/品牌/战区平表；层级树与抽屉放 P2。

## 目标

1. 目标模型从「2 指标 × 门店」扩到「4 指标 × 4 层级」：
   - 指标：sale / delivery / outbound_amt / outbound_profit；
   - 层级：total / war_zone / region_l2 / store。
2. 复用现有维度与事实，不新建事实表：战区/小区由 `dim_lemeng_branch` 提供，品类/商品留 P2。
3. 用现有 KPI/多度量表交付第一切片：6 张 KPI + 品牌×指标 + 战区门店平表。

## 非目标（P1 不做）

- 战区→小区→门店的递归树（P2 的 `hierarchy_table`）；
- 商品 TOP、品类、供应链、外部批发板块（P2）；
- 抽屉式二级下钻（P2 的 `drill_drawer`）；
- 导出/图片/分享、相对进度着色（P3）。

## 复用清单（不重复造轮子）

| 需要的能力 | 复用 | 只补 |
|---|---|---|
| 目标存储 | `goals.goal_scheme` / `goal_period` + forms 提交 | 表单 v3 字段；scheme actuals 扩 4 指标 |
| 目标物化 | `scripts/gen-goal-achievement.mjs` + `dbt/models/goals/` | 生成器支持 level 与 4 指标；新增 `mart_goal_breakdown` |
| 门店战区属性 | `dim_lemeng_branch`（region_id/region_name/region_l1） | 生成器按 `region_asof` as-of join，不改事实表 |
| 品类/商品 | `dim_item_category`、`dim_item_latest`、`fct_retail_item_sale/profit` | P2 再接（P1 不涉及） |
| 出库/批发 | `fct_hq_outbound`、`fct_outbound_region` | 复用，不新建 |
| 比率聚合 | 迁移 060 的 `data.metrics.ratio` + authorize ratio 路径 | 声明比率 L1 指标 |
| KPI | 现有 `kpi` 面板（支持 denominatorMetricId） | 6 个 span=4 的 KPI 槽位 |
| 品牌表 | 现有多度量宽表 | 度量上限 4→8 |
| 权限/脱敏 | authorize + mask + dept-gate + asset ACL | 不新建 |

## 目标模型设计

### 表单 v3（`goal-monthly-store` 版本 3）

在 v2 的 `period / system_book / branch_num / target_sale / target_outbound` 基础上增加：

| 字段 | 说明 |
|---|---|
| `level` | `total` / `war_zone` / `region_l2` / `store` |
| `region_l1` | 一级战区名（level=war_zone/region_l2 必填；对应平台列 `region_l1`） |
| `region_name` | 小区名（level=region_l2 必填；对应平台列 `region_name`） |
| `target_delivery` | 配送目标（原 target_outbound 改名/并存，按兼容策略） |
| `target_outbound_amt` | 供应链出库金额目标 |
| `target_outbound_profit` | 供应链出库毛利目标 |

层级校验（表单提交侧 + 生成器双侧）：

- `store`：`branch_num` 必填，`region_l1/region_name` 可空（由门店维 as-of 回填）；
- `war_zone`：`region_l1` 必填，`branch_num` 必须为空；
- `region_l2`：`region_l1 + region_name` 必填；
- `total`：三个维度键全空，`system_book` 可填（品牌总目标）或空（全账套）。

兼容：v2 的 `target_outbound` 继续作为 `target_delivery` 的别名读取一版，避免历史提交失效。

### goal_scheme

`actuals` 扩为 4 个键：

```json
{
  "sale": "lemeng:retail:net_sales",
  "delivery": "lemeng:branch:transfer_money",
  "outbound_amt": "lemeng:branch:transfer_money",
  "outbound_profit": "lemeng:goal:outbound_profit"
}
```

`dimensions` 扩为 `[system_book, region_l1, region_name, branch_num]`；现有两条 scheme 走新版本，
旧 scheme 保留只读（当前报表仍可用），新看板用新 scheme。

### 物化：`mart_goal_breakdown`

一个 mart 覆盖 4 层级，粒度：

```
(period, level, system_book, region_l1, region_name, branch_num)
```

列：

- 目标：`sale_target / delivery_target / outbound_amt_target / outbound_profit_target`
- 实际：`sale_actual / delivery_actual / outbound_amt_actual / outbound_profit_actual`
- 时间：`days_elapsed / total_days`
- 当天/剩余日均：`daily_sale / daily_delivery / remaining_daily_sale_target / remaining_daily_delivery_target`
- 状态：`data_status`（complete/partial/missing）

生成方式：扩 `gen-goal-achievement.mjs`，按 `level` 分四段 UNION ALL：

- `store`：门店目标 × 门店实际（现有逻辑）；
- `war_zone`：战区目标（表单 level=war_zone 行）× 门店实际按战区汇总；
- `region_l2`：小区目标 × 门店实际按小区汇总；
- `total`：总目标 × 全部门店实际。

**不新建事实表**：实际值仍来自 `fct_retail_sale` / `fct_branch_indicator` / `fct_hq_outbound`，
只在生成器里按新维度聚合。战区/小区名由生成器用 **`region_asof` 宏**按业务日 as-of 取
（禁止最新快照：会把历史期战区变动回溯改写），不修改事实表 grain。

### 指标口径（2026-11 对账后定案）

- `sale`：平台 `net_sales`（净额为准；legacy `total_sale` 差 +849.46，已知）。
- `delivery` = `outbound_amt` = `transfer_money`：
  **自有配送 + 批发中客户为战区内门店的金额**。`transfer_money` 已含 64188 批发客户
  按门店映射的部分，因此数值上等于 legacy 的 delivery/outbound_amt（差 +1,336.26，0.017%）。
  ⚠️ 不能用 `lemeng:outbound:amount`：它是「自有配送 + 外部批发」，会多 35%。
- `outbound_profit` = **自有配送毛利（3120 transfer）+ 批发客户为战区内门店的毛利
  （64188 `client_kind='体系内门店'`）**；2026-11 实算 752,935.84，legacy 752,861.10（差 74.74）。
  需要 `fct_hq_outbound` 带 `client_kind`/客户归属门店退化维（来自 `dim_lemeng_client`），
  **不新建事实**；批发行按客户归属门店/战区下钻，不按 `branch_num=99`。
- 区域/门店下钻：批发客户行用 `dim_lemeng_client.home_system_book/home_branch_num/region`
  归属到门店/战区；配送行按调入门店归属。

### L1 指标（`dbt/semantics/l1_metrics.yml`）

在 `mart_goal_breakdown` 上声明：

- 4 个实际 + 4 个目标（金额类，`sum(...)`，可加）；
- 4 个完成率（`ratio`，分子/分母分别为 actual/target）；
- `delivery_sale_ratio`（delivery_actual / sale_actual）、`outbound_margin`（outbound_profit_actual / outbound_amt_actual）；

**level 防双计（P0）**：每条 L1 指标用 `case when level = '<级>' then ... end` 钉级，
跨级求和只会命中本级行，不依赖调用方记得 filter。P1 只声明 `total_*` 与 `store_*` 两套；
P2 的层级树再补 `war_zone_*` / `region_l2_*`。命名
`lemeng:goal:<scheme>_<level>_<metric>`，例如 `lemeng:goal:monthly_store_sale_total_sale_rate`。
- 时间进度 `pace`（days_elapsed::numeric / total_days）。

grain 统一为 `[period, level, system_book, region_l1, region_name, branch_num]`；
比率指标沿用迁移 060 的 ratio 聚合路径（Σ分子/Σ分母）。

## 报表组合（P1）

用现有 IR v1/v2 组件，不新增图型：

1. **KPI 行**：6 个 `kpi` 面板，`span=4`（桌面一行 6 卡；移动端两列三行）：
   - 门店零售完成率（sale_rate）
   - 门店配送完成率（delivery_rate）
   - 供应链出库金额完成率（outbound_amt_rate）
   - 供应链出库毛利完成率（outbound_profit_rate）
   - 配销比（delivery_actual / sale_actual，`denominatorMetricId`）
   - 出库毛利率（outbound_profit_actual / outbound_amt_actual，`denominatorMetricId`）
2. **品牌×指标**：多度量 `table`，`dims=[system_book]`，8 列：
   销售目标/销售金额/销售完成率/配送金额/配销比/配送毛利/配送毛利率（+品牌列）；
   合计行 P1 只做**金额列**合计（table footer，通用能力）；比率列 footer 必须 Σ分子/Σ分母，放 P3。
3. **战区门店平表**：`table`，`dims=[region_l1, region_name, branch_num]`，先只放 `level=store` 行；
   P1 先出 8 个关键列（销售目标/实际/完成率、配送目标/实际/完成率、当天销售、剩余日均销售目标），
   完整 13 列与三级树在 P2 由 `hierarchy_table` 替换。

## 权限与脱敏

- 指标级 `requiredScope` 沿用：金额/毛利类挂 `data:cost` 的仍走既有掩码；
- 部门门/资产 ACL 沿用报表发布门，不新增权限码；
- 表单 v3 的提交权限沿用 forms 模块；
> **战区归属（2026-12-04 修订，计划侧）**：目标看板是 plan vs actual，归属单位是**目标行**。
> 实际值按该门店当期目标行上的 `region_l1/region_name` 归集；目标行没有战区时，用**期末快照**
> （period_end）的 `region_asof` 兜底。不再按事实逐日 as-of 归集——那会把月中迁区拆成两个战区，
> 导致「战区合计 ≠ 门店合计」，并让报表随组织调整漂移。legacy store 目标 1723/1726 自带战区，
> 回填 v3 时一并写入。总目标仍覆盖全部考核战区门店（无目标行也用期末 as-of 纳入）。

- **战区/小区 scope（P0）**：mart 与 L1 grain 同时带 `branch_num`、`region_l1`、`region_name`，
  复用现有 `ScopeKind='store'`（brand / region_l1 / region_name / branch_num）：
  门店级 scope 的用户看不到区域行（区域行 `branch_num='__ALL__'` 被 `IN (...)` 过滤），
  区域级 scope 按 `region_l1/region_name` 过滤；不新建 scope 子系统。

## P1 拆分（降低风险）

- **P1a（模型/数据，可独立验收）**：表单 v3 + legacy 目标回填 + `mart_goal_breakdown`
  + `total_*`/`store_*` L1 指标 + 四指标逐期对账；不出报表。
- **P1b（呈现切片）**：KPI 6 卡 + 品牌表 + 战区门店平表 + 新模板/报表生成；
  依赖 P1a 的指标与 mart。

## 迁移细节

- **历史提交兼容**：v1/v2 表单提交缺 `level/region_l1/region_name` ⇒ 生成器按 `level='store'`
  处理，战区/小区由 `region_asof` 从 `branch_num` 回填；不得静默丢行。
- **`target_outbound` 别名**：v2 的 `target_outbound` 继续读作 `target_delivery`；
  v3 新提交写 `target_delivery`。
- **未映射目标**：legacy `breakdown_level` 为空的 21 条先按 `target_type/category` 映射；
  映射不了的进对账报告并排除，不猜。
- **total 行 sentinel**：`system_book`/`branch_num` 为空时统一写 `__ALL__`；
  报表层过滤哨兵，指标按 level 钉死不受影响。
- **目标值指标命名**：`lemeng:goal_target:<scheme>_<level>_<metric>`，
  definition 明确「计划值，不是实际」；实际值 `lemeng:goal:<scheme>_<level>_<metric>_actual`，
  完成率 `..._rate`。

## 报表生成与退役

- 新模板 `goal_dashboard_p1`（槽位：6 KPI + 品牌表 + 战区门店表）；
  `goal-period-report.mjs` 增加模板选择，按 scheme 生成新报表实例。
- 旧 `goal_achievement` / `goal_achievement_all` 报表在 P1b 验收通过后停用，
  避免两套目标报表长期并行（重蹈“两个表单”的覆辙）。

## 性能

- P1b 首屏 ≈ 6 KPI + 8 列品牌 + 8 列战区 = 22 次查询；先量 p95，
  超过 3s 则在 P1b 内先做批量查询端点（复用 R4 方案），不把慢留到 P3。

## 迁移

- legacy `targets` / `target_metric_values` 的 4 指标 × 4 层级按现有 `legacy` schema 迁移，
  逐期×指标×层级对账（与之前 1871/3758/506 的迁移同一套方法）；
- **历史目标值要回填进 forms v3 提交**（`goal-monthly-store` v3），否则 `mart_goal_breakdown`
  读不到历史期；回填用现有 `forms.submit` 通道，按 level/维度键去重，保留 submitted_at 顺序。

## 测试与验收

- 生成器单测：4 层级 × 4 指标的 spine/actual/coverage 输出形状；`--check` 生成物一致；
- L1：`check-data-models` 绿；`sync --check` 无漂移；ratio 行回读；
- 报表：KPI 6 卡数字 = mart 聚合；品牌表 3 行 × 8 列与 legacy 对账；
- 战区平表：`level=store` 行数与 legacy store 行一致；
- 真机：新报表发布、页面可见、数字与 legacy 截图逐格对账。

## 风险

- 目标层级/指标扩容会改变现有 goal 生成器的输出形状：旧 mart 保留、新 mart 并行，当前报表不动；
- `target_outbound → target_delivery` 改名需兼容读取，避免历史提交静默变 0；
- 4 指标中 outbound_amt/outbound_profit 的 legacy 目标只有 29 条，部分期会显示「—」，与 legacy 一致。
