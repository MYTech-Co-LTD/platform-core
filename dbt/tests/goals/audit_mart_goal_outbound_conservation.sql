-- 守恒：mart 的 3120 配送金额 = fct_hq_outbound transfer 3120 **同窗口**金额（1 分容差）。
--
-- ⚠️ 窗口必须两侧同源、且只比**已封版月份**（2026-12-08，#3200 后续）：
--   本测试原先两侧都不设窗口 —— mart 是每天 09:40 重建的**日快照**，而 fct 整天在被
--   增量写入 ⇒ 当月（未封版）必然出现「fact > mart」的日差。实测 2026-12-08：
--   已闭合月份两侧逐分相等，当月差 211,264.66，**恰等于 12-07 一天的金额**
--   （mart 覆盖到 12-06，fact 含 12-07）⇒ 不是数据问题，是拿快照比活数据。
--   同族惯例（audit_lemeng__goal__*）：period < sealed_period_cutoff() / bizday < audit_until_date()。
with mart as (
    select sum(delivery_amount) as v
    from {{ ref('mart_goal_outbound') }}
    where period < {{ sealed_period_cutoff() }}
),
fact as (
    select sum(r_net) as v
    from {{ ref('fct_hq_outbound') }}
    where domain = 'transfer' and system_book = '3120'
      and bizday < {{ audit_until_date() }}
      and strftime(date_trunc('month', bizday), '%Y-%m') < {{ sealed_period_cutoff() }}
)
select mart.v as mart_delivery, fact.v as fact_delivery
from mart, fact
where abs(mart.v - fact.v) > 1
