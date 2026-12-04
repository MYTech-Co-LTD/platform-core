-- 守恒：mart 的 3120 配送金额 = fct_hq_outbound transfer 3120 同窗口金额（1 分容差）。
with mart as (
    select sum(delivery_amount) as v from {{ ref('mart_goal_outbound') }}
),
fact as (
    select sum(r_net) as v
    from {{ ref('fct_hq_outbound') }}
    where domain = 'transfer' and system_book = '3120'
)
select mart.v as mart_delivery, fact.v as fact_delivery
from mart, fact
where abs(mart.v - fact.v) > 1
