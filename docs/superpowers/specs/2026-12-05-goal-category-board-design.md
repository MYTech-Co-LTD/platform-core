# 目标看板 S4：类别出库板块设计

> 2026-12-05。业务裁决：类别目标由**管理员通过表单录入**；封版不可变已由 D9 覆盖。
> 前置事实：legacy `report_category_summary_gen` 的类别 = **出库口径的品类分组**（水果/标品/耗材），
> 不是零售品类；目标在 legacy 里按月录入（2026-07..12 每月 3 类 × 金额/毛利）。

## 1. 口径

| 项 | 定义 |
|---|---|
| 类别 | `dim_item_latest.category_group ∈ {水果, 标品, 耗材}`（`dim_category_group_map` 映射） |
| 实际金额 | 门店配送（transfer 域，3120）+ 发往体系内门店的批发（归属客户门店），按**商品类别**聚合 |
| 实际毛利 | 同上两腿的 `g_gross` |
| 目标 | 管理员按月录：每类 `outbound_amt` 与 `outbound_profit`（`system_book='ALL'`，即两账套合计） |
| 完成率 | Σ实际 / Σ目标（比率由服务端 Σ分子/Σ分母 聚合） |

与 legacy 的差异：legacy 目标挂在「总目标」下（`parent_target_id`），平台挂在**期**上（`goal_period`），
语义相同；实际值口径一致（两腿 + 品类）。

## 2. 表单 v4（`goal-monthly-store` 新版本）

新增字段（其余 v3 字段不变，保持向后兼容）：

- `category`：单选，`水果 | 标品 | 耗材`；`level='category'` 时必填，其余层可空；
- `target_outbound_amt` / `target_outbound_profit`：已有字段，类别行使用它们（不新增数值字段）。

发布方式：走 forms 现有发布通道（与 v3 相同），**不手写 DB**；契约
`contracts/forms/data-plane/goal-monthly-store.json` 加 `category` 字段，`gen-forms-data-projection` 重生成
staging；回填：legacy `targets` 里 `category is not null` 的 18 行（3 类 × 6 个月）按 `--apply` 迁入 v4。

## 3. 数据面

- `stg_goal_breakdown_values`：补 `category`（空 → `__ALL__`）；
- 新 mart `mart_outbound_category`：`fct_hq_outbound` 两腿 + `dim_item_latest` 的 `category_group`，
  按 `(period, system_book, category)` 聚合金额/毛利；只保留三类；
- 新 mart `mart_goal_category`：期 × 类别目标（forms v4 的 category 行）+ 实际（上面 mart 按 ALL 账套汇总）
  + 完成率所需分子分母；**按 period 一表**，与主树同受 D9 冻结保护（加入 FROZEN_TABLES 清单）。

## 4. 指标与看板

- L1：类别目标金额/毛利（`lemeng:goal_target:category_*`）、类别实际金额/毛利（`lemeng:goal:category_*`）、
  完成率两条（ratio）；
- 看板第 11 面板「类别出库」：4 行（水果/标品/耗材/合计）× 列：销售目标(类别出库目标) / 出库金额 /
  完成率 / 毛利目标 / 出库毛利 / 毛利率 / 时间进度；合计行 = 三类相加（金额）与 Σ分子/Σ分母（比率）。

## 5. 实施顺序

1. 表单 v4 发布 + 契约/生成物 + legacy 18 行回填（幂等）；
2. 数据面两个 mart + 指标 + 审计 + 契约测试；
3. 模板面板 + 组件测试；
4. 真机：类别行与 legacy 2026-11 对账（目标逐分、实际按两腿口径说明差异）。

## 5.1 数据可行性补记（2026-12-05 实施时逐分核实）

- 配送侧：`fct_transfer_item` 有 `(system_book, item_num)`，join `dim_item_latest` 得品类；
- 批发侧：`stg_lemeng_wholesale_out` 是订单**行**粒度（有 `item_num`）：
  - 金额：行级 `money` 合计 = 单头总额（2026-11：1,880,022.38，逐分相等）；
  - 成本：行级**自身成本** = `quantity × cost`，合计与单头成本差 306.28（0.018%：
    单位成本只留 8 位小数的舍入 + 1 张单的 306.00 单头调整）。**不是**把单头成本分摊给商品
    （客户文档 01-01 明令禁止分摊）；残差由带容差测试钉住；
  - `cost_money` 是**单头成本随行冗余**（每行同值），行级直接相加会放大 ⇒ 不能用。
- 商品维关联：按**流水账套**（3120）join `dim_item_latest`，金额口径匹配率 100%；
  按客户主账套（64188）只匹配 58/639 个商品——**不要按客户主账套关联**。
- 结论：类别实际值（两腿）可做，不需要新采集。

## 6. 边界

- 类别只做出库口径（与 legacy 一致），不做零售品类分析；
- 合计行的「时间进度」与主树同源（期天数），不是三类相加；
- 若某期没有类别目标 ⇒ 完成率显示 `-`（不伪造 0）。
