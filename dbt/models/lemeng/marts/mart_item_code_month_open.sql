{{ config(
    materialized='incremental',
    unique_key=['period', 'item_code'],
    incremental_strategy='delete+insert',
    on_schema_change='sync_all_columns',
    post_hook="delete from {{ this }} where period < {{ recent_period_key() }}"
) }}

-- mart_item_code_month_open.sql — 集团商品月榜的**近两个月增量**（2026-12-16，人裁 B；
-- spec 2026-12-16-goal-live-compute-design.md §9.2）。
--
-- 为什么要它：商品 TOP 榜原先只读每天 02:30 全量重建的 `mart_item_code_monthly`，金额最多滞后一天。
-- 「当月做成视图、查询时算」实测不可行（`fct_retail_item_sale` 773 万行、无索引：首次 5.3 s、再跑 0.68 s），
-- 所以改成**每小时把近两个月重算一遍**，查询照旧读表。
--
-- 口径与日档全史表是同一个宏 `item_code_monthly()`，这里多传一个下界（上月 1 号，编译期字面量）：
-- 四条腿只让近两个月的行进聚合。每次运行按 (period, item_code) 删了重插，post_hook 再删掉窗口之外的期
-- ⇒ 表里始终只有上月与当月。
--
-- 调度：挂 `nonretail_1h.retail_derived` 车道的 item_sale 块（每小时 :07），与 `fct_retail_item_sale`
-- 同一次 dbt 调用、排在其后；不新增 job。首次运行建表（也只有近两个月），之后都是增量。
--
-- 指标不直接读本表：读生效视图 `mart_item_code_monthly_effective`
-- （早于上月的期读日档全史表，上月与当月读本表）。
-- ⚠️ 改口径改宏，别在本文件里写 SQL（主体列那一层包装除外）。

-- 主体列 org 在这里加，不藏在宏里（门禁规则 ⑩：模型文件里要看得见 `as org`）。
select {{ subject_org() }} as org, q.*
from (
    {{ item_code_monthly(lower_bound=recent_period_start()) }}
) q
