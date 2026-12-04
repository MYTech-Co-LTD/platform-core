{{ config(materialized='table') }}
-- 只含 total 层级：比率指标的聚合按该视图分组时，不会把 store/war_zone 行带进来。
select * from {{ ref('mart_goal_breakdown') }} where level = 'total'
