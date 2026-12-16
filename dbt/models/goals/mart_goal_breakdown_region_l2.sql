{{ config(materialized='view') }}
-- 只含 region_l2 层级：层级树（P2）的小区层按本表分组（同 #3109 的每层一表）。
-- 2026-12-16 起是视图（原为日档表），理由同 mart_goal_breakdown_total.sql。
select * from {{ ref('mart_goal_breakdown') }} where level = 'region_l2'
