{{ config(materialized='view') }}
-- 只含 total 层级：比率指标的聚合按该视图分组时，不会把 store/war_zone 行带进来。
-- 2026-12-16 起是视图（原为日档表）：生效视图的近期期已改为查询时现算，层级表若仍是日档表，
-- L1 读到的实际值就还是昨天 09:40 的（spec 2026-12-16-goal-live-compute-design.md §4.1）。
select * from {{ ref('mart_goal_breakdown') }} where level = 'total'
