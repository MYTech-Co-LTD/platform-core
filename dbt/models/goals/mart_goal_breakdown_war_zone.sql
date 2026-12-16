{{ config(materialized='view') }}
-- 只含 war_zone 层级：层级树（P2）的战区层按本表分组，比率聚合不会把其它层的行带进来（#3109）。
-- 2026-12-16 起是视图（原为日档表），理由同 mart_goal_breakdown_total.sql。
select * from {{ ref('mart_goal_breakdown') }} where level = 'war_zone'
