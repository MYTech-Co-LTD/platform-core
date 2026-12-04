{{ config(materialized='table') }}
-- 只含 war_zone 层级：层级树（P2）的战区层按本表分组，比率聚合不会把其它层的行带进来（#3109）。
select * from {{ ref('mart_goal_breakdown') }} where level = 'war_zone'
