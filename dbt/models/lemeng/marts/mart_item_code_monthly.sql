{{ config(materialized='table') }}

-- mart_item_code_monthly.sql — **集团商品月榜**的商品粒度事实（2026-12-06，P3 S2 合并口径）。
--
-- 为什么需要：原商品 TOP 榜按 `(system_book, item_num)` 分组——`item_num` 是**账套内编号**，
-- 两账套重叠的 1,909 个编号里商品名 100% 不同（实测 2026-12-06），按号合并会全部串号。
-- 商品维里跨账套共享的是 `item_code`（重叠 15,877，99.98% 同名），所以集团榜以 item_code 为身份键。
--
-- 口径：
--   · sale_amount  = Σ fct_retail_item_sale.net_amount（行级净额，≠ fct_retail_sale 的订单级净销售额）
--   · sale_profit  = Σ fct_retail_item_profit.profit_money_no_coupon
--   · out_amount   = Σ fct_transfer_item.r_net（总仓配送出库）
--   · out_profit   = Σ fct_transfer_item.g_gross
--   · brand_names  = 该商品**当月有数据**的账套品牌（熊喵鲜生 / 品品甜），顿号分隔
--
-- 身份键：`item_code` 优先；主数据里没有的商品（已删除/未登记）用 `#num:<item_num>` 兜底，
-- 名称显示「未登记商品 <item_num>」——**绝不因为查不到档案就丢行**（丢行 = 金额静默少）。
-- 两账套同一 item_code 合并为一行；品牌列保留「这个商品在哪些品牌卖过」。
--
-- 粒度：(period, item_code)。bizday = 当月 1 号，供报表期间窗口过滤复用既有机制。
--
-- 【2026-12-16 起的分工，spec 2026-12-16-goal-live-compute-design.md §9.2】本表是**全史日档**：
-- 每天由 data.dbt_tables（CST 02:30）全量重建，历史回填靠它自愈。口径实现搬进了宏
-- `item_code_monthly()`（上面那几条腿只写那一处）；近两个月另有一份小时级增量
-- `mart_item_code_month_open`（同一个宏、带下界）。指标读的是两者的生效视图
-- `mart_item_code_monthly_effective`，不直接读本表。
-- ⚠️ 改口径改宏，别在本文件里写 SQL（主体列那一层包装除外）。

-- 主体列 org 在这里加，不藏在宏里（门禁规则 ⑩：模型文件里要看得见 `as org`）。
select {{ subject_org() }} as org, q.*
from (
    {{ item_code_monthly() }}
) q
