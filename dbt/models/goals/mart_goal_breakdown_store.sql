{{ config(materialized='view') }}
-- 只含 store 层级：品牌/战区表按门店行分组，避免 total/region 行产生 __ALL__ 空组。
-- 2026-12-16 起是视图（原为日档表），理由同 mart_goal_breakdown_total.sql。
select * from {{ ref('mart_goal_breakdown') }} where level = 'store'
