-- 守恒：store 行实际之和 = total 行实际（按 period，1 分容差）。
with s as (
    select period,
           sum(sale_actual) as sale, sum(delivery_actual) as delivery,
           sum(outbound_amt_actual) as outbound_amt, sum(outbound_profit_actual) as outbound_profit
    from {{ ref('mart_goal_breakdown') }} where level = 'store' group by 1
),
t as (
    select period, sale_actual as sale, delivery_actual as delivery,
           outbound_amt_actual as outbound_amt, outbound_profit_actual as outbound_profit
    from {{ ref('mart_goal_breakdown') }} where level = 'total'
)
select s.period
from s join t on t.period = s.period
where abs(coalesce(s.sale,0) - coalesce(t.sale,0)) > 1
   or abs(coalesce(s.delivery,0) - coalesce(t.delivery,0)) > 1
   or abs(coalesce(s.outbound_amt,0) - coalesce(t.outbound_amt,0)) > 1
   or abs(coalesce(s.outbound_profit,0) - coalesce(t.outbound_profit,0)) > 1
