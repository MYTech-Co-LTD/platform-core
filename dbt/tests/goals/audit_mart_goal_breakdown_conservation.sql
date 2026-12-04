-- 守恒（P2 扩）：store / region_l2 / war_zone 三层的实际之和 = total 行实际（按 period，1 分容差）。
-- 目标类列**不**跨 total 断言：legacy 的 total 目标与门店目标之和本就不等（P1a 验收 §4-4）。
-- 当日两列逐层守恒的前提：同一期内参考日唯一（sale_day / delivery_day 按期取、不按店取）。
with s as (
    select period, level,
           sum(sale_actual) as sale, sum(delivery_actual) as delivery,
           sum(outbound_amt_actual) as outbound_amt, sum(outbound_profit_actual) as outbound_profit,
           sum(daily_sale_actual) as daily_sale, sum(daily_delivery_actual) as daily_delivery
    from {{ ref('mart_goal_breakdown') }}
    where level in ('store', 'region_l2', 'war_zone')
    group by 1, 2
),
t as (
    select period, sale_actual as sale, delivery_actual as delivery,
           outbound_amt_actual as outbound_amt, outbound_profit_actual as outbound_profit,
           daily_sale_actual as daily_sale, daily_delivery_actual as daily_delivery
    from {{ ref('mart_goal_breakdown') }} where level = 'total'
)
select s.period, s.level
from s join t on t.period = s.period
where abs(coalesce(s.sale, 0) - coalesce(t.sale, 0)) > 1
   or abs(coalesce(s.delivery, 0) - coalesce(t.delivery, 0)) > 1
   or abs(coalesce(s.outbound_amt, 0) - coalesce(t.outbound_amt, 0)) > 1
   or abs(coalesce(s.outbound_profit, 0) - coalesce(t.outbound_profit, 0)) > 1
   or abs(coalesce(s.daily_sale, 0) - coalesce(t.daily_sale, 0)) > 1
   or abs(coalesce(s.daily_delivery, 0) - coalesce(t.daily_delivery, 0)) > 1
