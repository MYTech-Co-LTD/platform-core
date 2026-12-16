{{ config(
    materialized='view',
    pre_hook="create table if not exists goal_frozen_breakdown as select * from {{ ref('mart_goal_breakdown_live') }} where false"
) }}

-- mart_goal_breakdown.sql — **生效视图**（D9 封版不可变，spec 2026-12-05-goal-period-freeze-design.md）：
-- 已封版的期读冻结表 `goal_frozen_breakdown`，其余期按「近期」分流（spec 2026-12-16-goal-live-compute-design.md §4.1）：
--   · 近期（period ≥ 上月，编译期字面量 `recent_period_key()`）且未冻结 ⇒ 读现算视图 `mart_goal_breakdown_fresh`
--     （实际值查询时从事实表算，完成率与采集/物化新鲜度对齐；「当天」口径见现算视图头注）；
--   · 更早且未冻结（历史期、管理员重开的旧期）⇒ 读活表 `mart_goal_breakdown_live`（日档）。
-- 冻结表由数据面收敛器 `scripts/lemeng/goal-period-freeze.mjs` 在期关闭后**从本视图**取数写入，写定不再更新。
-- 两支都排除冻结期 ⇒ 任一期只有一个来源（双计断言 assert_goal_frozen_views_do_not_double_count）。
-- 三者列名/列序/列类型完全一致（现算视图与活表对齐；冻结表建表时取活表的列）。
-- 指标/报表/授权链读的还是这个名字 ⇒ 零改动。
select * from goal_frozen_breakdown
union all
select * from {{ ref('mart_goal_breakdown_live') }}
 where period < {{ recent_period_key() }}
   and period not in (select distinct period from goal_frozen_breakdown)
union all
select * from {{ ref('mart_goal_breakdown_fresh') }}
 where period not in (select distinct period from goal_frozen_breakdown)
