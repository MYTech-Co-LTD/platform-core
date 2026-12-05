-- 跨板块不变量（2026-12-05 立）：供应链树的金额按「期 × 战区」合计 = 主树的「配送金额」按「期 × 战区」合计。
-- 两者来源不同（供应链 = 出库单据两腿；主树 = 乐檬经营指标 transfer_money），业务上是同一个数；
-- legacy 两块板也是这个关系。首版供应链只算 3120 配送腿时，本测试会在 64188 门店所在的战区红。
-- 只比**已结束的月份**（当月两源落账时点不同会时序误红）；容差 0.1%（两源历史差异约 0.015%），下限 1 元。
with s as (
    select to_char(bizday, 'YYYY-MM') as period, region_l1,
           sum(delivery_amount + internal_amount) as amount
    from {{ ref('mart_outbound_breakdown') }}
    where bizday < date_trunc('month', {{ shanghai_today() }})
      and region_l1 <> '__ALL__'
    group by 1, 2
),
m as (
    select period, region_l1, sum(delivery_actual) as amount
    from {{ ref('mart_goal_breakdown') }}
    where level = 'war_zone'
      and (period || '-01')::date < date_trunc('month', {{ shanghai_today() }})
    group by 1, 2
)
select s.period, s.region_l1, s.amount as supply, m.amount as main_tree
from s join m on m.period = s.period and m.region_l1 = s.region_l1
where abs(s.amount - m.amount) > greatest(1, abs(m.amount) * 0.001)
