{{ config(materialized='table') }}
-- 只含 store 层级：品牌/战区表按门店行分组，避免 total/region 行产生 __ALL__ 空组。
select * from {{ ref('mart_goal_breakdown') }} where level = 'store'
