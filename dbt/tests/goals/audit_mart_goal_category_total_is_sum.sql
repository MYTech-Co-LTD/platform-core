-- 合计行 = 三类之和（目标金额/目标毛利/实际金额/实际毛利；1 分容差）。
-- 完成率/毛利率不在这里：它们是 L1 ratio，按 Σ分子/Σ分母 在服务端算，不由行相加。
with x as (
    select period, category, target_outbound_amt, target_outbound_profit, actual_amount, actual_profit
    from {{ ref('mart_goal_category') }}
)
select t.period
from x t
join (
    select period,
           sum(target_outbound_amt) t_amt, sum(target_outbound_profit) t_profit,
           sum(actual_amount) a_amt, sum(actual_profit) a_profit
    from x where category <> '合计' group by 1
) s on s.period = t.period
where t.category = '合计'
  and (
       abs(coalesce(t.target_outbound_amt, 0) - coalesce(s.t_amt, 0)) > 0.01
    or abs(coalesce(t.target_outbound_profit, 0) - coalesce(s.t_profit, 0)) > 0.01
    or abs(coalesce(t.actual_amount, 0) - coalesce(s.a_amt, 0)) > 0.01
    or abs(coalesce(t.actual_profit, 0) - coalesce(s.a_profit, 0)) > 0.01
  )
