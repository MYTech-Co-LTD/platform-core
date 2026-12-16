{{ config(materialized='view') }}

-- mart_item_code_monthly_effective.sql — 集团商品月榜的**生效视图**（2026-12-16，人裁 B；
-- spec 2026-12-16-goal-live-compute-design.md §9.2）。
--
--   · 早于上月的期 ⇒ 日档全史表 `mart_item_code_monthly`（每天 02:30 全量重建，历史回填靠它自愈）；
--   · 上月与当月   ⇒ 近两个月增量 `mart_item_code_month_open`（每小时随 retail_derived 车道重建）。
--
-- 分界用**运行期**表达式（`prev_month_key_runtime()`），不用编译期字面量：本视图一天才重建一次，
-- 而增量模型的窗口在跨月后第一次小时车道运行时就前移了——用建视图那一刻的字面量，上上个月会空窗到 02:30。
--
-- 列名 / 列序 / 列类型与两张表完全一致（两边出自同一个宏）。
-- `lemeng:item_code:*` 4 条指标读本视图。

select * from {{ ref('mart_item_code_monthly') }}
 where period < {{ prev_month_key_runtime() }}
union all
select * from {{ ref('mart_item_code_month_open') }}
 where period >= {{ prev_month_key_runtime() }}
