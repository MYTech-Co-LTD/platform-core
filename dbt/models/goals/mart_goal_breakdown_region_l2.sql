{{ config(materialized='table') }}
-- 只含 region_l2 层级：层级树（P2）的小区层按本表分组（同 #3109 的每层一表）。
select * from {{ ref('mart_goal_breakdown') }} where level = 'region_l2'
