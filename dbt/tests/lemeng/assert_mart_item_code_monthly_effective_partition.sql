{{ config(tags=['audit']) }}
-- 生效视图分区（spec 2026-12-16-goal-live-compute-design.md §9.2）：任一期**恰好一个来源**——
--   早于上月的期 = 日档全史表 `mart_item_code_monthly`；上月及以后 = 近两个月增量 `mart_item_code_month_open`。
-- 期望集合（按规则显式拼出）与视图实际输出做双向 EXCEPT：少行 = 某一支没接上；多行 = 某一支的期条件失效。
-- 重复键由 assert_mart_item_code_monthly_effective_grain_unique 另守。
with expected as (
    select * from {{ ref('mart_item_code_monthly') }}
     where period < {{ prev_month_key_runtime() }}
    union all
    select * from {{ ref('mart_item_code_month_open') }}
     where period >= {{ prev_month_key_runtime() }}
),

actual as (
    select * from {{ ref('mart_item_code_monthly_effective') }}
)

select 'missing' as diff, x.* from (select * from expected except select * from actual) x
union all
select 'extra' as diff, y.* from (select * from actual except select * from expected) y
