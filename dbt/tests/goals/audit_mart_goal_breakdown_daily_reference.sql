-- 当日口径（P2）：参考日必须是期内的**完整日**——不晚于期末（它由 ≤ latest_full_day 的最大有数日
-- 推出），且早于物化当天的「今天」；期内还没有任何完整日（月初第一天）⇒ 参考日与当日值都为空，
-- 不许伪造 0。剩余天数下限 1。
select b.period, b.sale_data_day, b.delivery_data_day
from {{ ref('mart_goal_breakdown') }} b
where b.level = 'total'
  and (
       (b.sale_data_day is not null and b.sale_data_day >= {{ shanghai_today() }})
    or (b.delivery_data_day is not null and b.delivery_data_day >= {{ shanghai_today() }})
    or (b.sale_data_day is null and b.daily_sale_actual is not null)
    or (b.delivery_data_day is null and b.daily_delivery_actual is not null)
    or (b.remaining_days is null or b.remaining_days < 1)
  )
