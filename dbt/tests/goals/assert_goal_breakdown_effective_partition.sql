-- 生效视图分区（spec 2026-12-16-goal-live-compute-design.md §4.1/§6）：任一期**恰好一个来源**——
--   冻结期 = 冻结表；近期且未冻结（period ≥ 上月）= 现算视图；更早且未冻结 = 活表。
-- 期望集合（按上面规则显式拼出）与视图实际输出做双向 EXCEPT：少行 = 某一支没接上，多行 = 某一支的
-- 期条件失效（例如活表支漏了「早于上月」⇒ 近期期同时来自活表与现算，值不同就是多行）。
-- 重复键由 assert_mart_goal_breakdown_grain_unique 另守；冻结期双计由 assert_goal_frozen_views_do_not_double_count 另守。
with frozen_periods as (
    select distinct period from goal_frozen_breakdown
),

expected as (
    select * from goal_frozen_breakdown
    union all
    select * from {{ ref('mart_goal_breakdown_live') }}
     where period < {{ recent_period_key() }}
       and period not in (select period from frozen_periods)
    union all
    select * from {{ ref('mart_goal_breakdown_fresh') }}
     where period >= {{ recent_period_key() }}
       and period not in (select period from frozen_periods)
),

actual as (
    select * from {{ ref('mart_goal_breakdown') }}
)

select 'missing' as diff, x.* from (select * from expected except select * from actual) x
union all
select 'extra' as diff, y.* from (select * from actual except select * from expected) y
