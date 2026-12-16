-- 当日口径（P2 + 2026-12-16 现算）：参考日必须落在期内，且不晚于 min(今天, 期末)。
--   · 现算支（近期且未冻结的期，spec 2026-12-16-goal-live-compute-design.md §4.2）：参考日 = 该事实表在
--     期内不晚于 min(今天, 期末) 的**最新有数日**（零售有当天的数时就是今天 ⇒ 当日值 = 今天至今）；
--   · 活表（早于上月的未冻结期，最新完整日）：参考日还必须**早于**今天（原判据不变）。
--   · 冻结表：只要求 ≤ min(今天, 期末)。冻结快照取自关闭那一刻的生效视图——近期期即现算值，
--     当期中途关闭时参考日可能就是关闭当天；次日自然满足「早于今天」，不必为它立红。
-- 共同：有当日值必有参考日；期内还没有任何数 ⇒ 都为空，不许伪造 0；剩余天数下限 1。
with frozen as (
    select distinct period from goal_frozen_breakdown
),

b as (
    select x.*,
           ((x.period || '-01')::date + interval '1 month - 1 day')::date as period_end,
           (x.period < {{ recent_period_key() }}
            and x.period not in (select period from frozen)) as from_live_table
    from {{ ref('mart_goal_breakdown') }} x
    where x.level = 'total'
)

select b.period, b.sale_data_day, b.delivery_data_day
from b
where b.sale_data_day > least({{ shanghai_today() }}, b.period_end)
   or b.delivery_data_day > least({{ shanghai_today() }}, b.period_end)
   or b.sale_data_day < (b.period || '-01')::date
   or b.delivery_data_day < (b.period || '-01')::date
   -- 有当日值必须有参考日
   or (b.sale_data_day is null and b.daily_sale_actual is not null)
   or (b.delivery_data_day is null and b.daily_delivery_actual is not null)
   -- 活表支：参考日早于今天（完整日）
   or (b.from_live_table and (
          (b.sale_data_day is not null and b.sale_data_day >= {{ shanghai_today() }})
       or (b.delivery_data_day is not null and b.delivery_data_day >= {{ shanghai_today() }})
   ))
   or b.remaining_days is null or b.remaining_days < 1
