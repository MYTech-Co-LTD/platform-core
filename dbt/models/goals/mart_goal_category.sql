{{ config(
    materialized='view',
    pre_hook="create table if not exists goal_frozen_goal_category as select * from {{ ref('mart_goal_category_live') }} where false"
) }}

-- mart_goal_category.sql — 生效视图（D9）：已封版的期读冻结表，其余期读活表。
-- 指标读的还是这个名字 ⇒ 封版对类别板块零改动。
select * from goal_frozen_goal_category
union all
select * from {{ ref('mart_goal_category_live') }}
 where period not in (select distinct period from goal_frozen_goal_category)
