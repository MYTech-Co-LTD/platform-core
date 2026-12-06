# 目标看板 P3：其余板块（供应链 / 商品 TOP / 批发 / 类别）设计

> 2026-12-05。前置：P1b/P2 已验收（`2026-12-04-goal-dashboard-p*-acceptance.md`）。
> legacy 口径来源：`data-analysis/web/lib/report-center/{supply-chain-outbound,item-breakdown,category-summary,wholesale-daily}.ts`
> 与 `boards/*/manifest.ts`。

## 0. 与 legacy 的差距（先裁决，再实现）

| 板块 | legacy 口径 | 平台现状 | 裁决 |
|---|---|---|---|
| 供应链出库 | 战区→小区→门店树：配送金额 / 毛利 / 毛利率（周期 + 当日） | `fct_hq_outbound`（transfer 域）有金额/成本；`mart_goal_outbound` 有 store 级配送额/毛利 + as-of 战区；**无「当日」列** | **S1**：先做金额/毛利/毛利率三级树（P3.1）；「当日」两列随统一「参考日」机制在 P3.2 补 |
| 商品 TOP | 4 张 Top20：月销售 / 日销售 / 月出库 / 日出库（金额、毛利、占比） | `fct_retail_item_sale` / `fct_retail_item_profit`（门店×日×商品）/ `fct_transfer_item`（**仅日×商品，无门店**）；维度名称层没有 item 标签 | **S2**：先做「月销售 / 月出库」两张 Top20 + 商品名标签；日榜要日选择器（前端新交互），列为 P3.3 |
| 外部批发 | 按日时序：金额 / 毛利 / 毛利率 | `fct_hq_outbound` wholesale 域 + `dim_lemeng_client.client_kind`；`fct_outbound_region.channel_type='外部批发'` | **S3**：折线图（金额）+ 毛利率（口径指标），无需新事实 |
| 类别出库 | 水果/标品/耗材/合计：目标、实际、完成率、毛利、日均 | 平台目标表单只有 store 级目标（legacy 21 条类别目标在 P1a 明确 **unmapped**） | **S4（待定）**：无类别目标 ⇒ 只能出「实际 + 毛利」，完成率留空并标注缺口；是否补表单 v4 类别目标需业务确认，**本波不做** |

导出 / 图片 / 分享、相对时间进度着色：仍留 P3 后段，单独切片。

## 1. S1 供应链出库树（本波实现）

- 新 mart `mart_outbound_breakdown`：`fct_hq_outbound` **transfer 域**（= 门店配送），按
  `(system_book, bizday, branch_num)` 聚合 `r_net` / `g_gross`，战区/小区走 `region_asof_intervals`（唯一取法）。
  grain：`(system_book, bizday, region_l1, region_name, branch_num)`；只保留考核战区
  （`dim_goal_assessed_war_zone`，与目标看板一致）。
- L1 三条（同一表达式族，按 dims 聚合，**不钉 level**——store 级事实按不同 dims 分组即得三层）：
  - `lemeng:outbound:breakdown_amount`：`sum(mart_outbound_breakdown.r_net)`
  - `lemeng:outbound:breakdown_profit`：`sum(mart_outbound_breakdown.g_gross)`
  - `lemeng:outbound:breakdown_margin`（ratio）：`Σg_gross / Σr_net`
  grain：`[system_book, bizday, region_l1, region_name, branch_num]`。
- 呈现：`goal_dashboard_p1` 新面板 `hierarchy_table`「供应链出库」：
  levels = war_zone `[region_l1]` / region_l2 `[region_l1, region_name]` / store
  `[region_l1, region_name, system_book, branch_num]`；每层 3 列（配送金额 / 配送毛利 / 毛利率），
  sortBy = 金额列，窄屏 `mobileMeasures=[0,2]`。
- 授权：三条指标同源 `lemeng`，与其余面板一致（页门/发布门自动覆盖）。

## 2. 测试与验收

- dbt：粒度唯一 + `assert` 与 `mart_goal_outbound` 的 transfer 腿逐月对账（同源同口径，容差 0.01）；
- 契约测试：三条指标存在且表达式指向新 mart；
- 组件：模板编译出 9 个面板、供应链层 3 列、查询体下推各层 dims；
- 真机：浏览器打开 2026-12 看板，供应链树三层展开，战区合计 = 门店合计（树上逐层相加）；
  数值抽一店与 SQL 对账。

## 3. 已知边界

- 「当日」两列（金额/毛利）P3.2 补；类别板块缺目标（见 §0）；商品日榜需日选择器（P3.3）。
- 供应链只含 transfer 域（与 legacy 一致）；外部批发在 S3 单独呈现，不混进供应链树。

---

## 附：S2 商品榜改集团口径（2026-12-06）

业务裁决：商品榜不再分账套。原因与做法（实测见 #3187）：

- `item_num` 是**账套内编号**——两账套重叠的 1,909 个编号商品名 100% 不同，按号合并即串号；
- 跨账套共享的是 `item_code`（重叠 15,877，99.98% 同名）；
- 新表 `mart_item_code_monthly`：四条腿按 `(月, 账套, 商品号)` 聚合后以 `item_code` 合并；
  主数据缺失的商品用 `#num:<item_num>` 兜底（不丢行，名称显示「未登记商品」）；
- 面板多一列 `brand_names`（该商品当月有数据的品牌，顿号分隔）；金额仍是按 item_code 合并后的集团口径；
- 原分账套指标（`lemeng:retail:item_net_amount` 等）保留不动，供其它读面使用。
