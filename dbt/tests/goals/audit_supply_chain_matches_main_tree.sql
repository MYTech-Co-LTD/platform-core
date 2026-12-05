-- 跨板块不变量（2026-12-05 立）：供应链树的金额 = 主树的「配送金额」。两者来源不同
-- （供应链 = 出库单据两腿；主树 = 乐檬经营指标 transfer_money），业务上是同一个数；legacy 两块板
-- 也是这个关系。首版供应链只算 3120 配送腿时，本测试在 64188 门店所在的战区红（−24%）。
--
-- 两层判据（只比**已结束的月份**——当月两源落账时点不同会时序误红）：
--   ① 期合计：容差 0.1% —— 真·不变量（2026-07..12 实测最大偏差 0.015%）；
--   ② 期 × 战区：容差 1% —— 归属方式不同带来千分之一级差异是合法的：7 月早于战区维历史起点
--      （2026-09-26），供应链按「最早快照」归战区，主树按目标行的战区归；换过战区的门店落在不同层
--      （2026-07 西部战区实测 0.109%）。1% 仍远小于口径错误的量级。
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
),
zone_diff as (
    select 'zone' as grain, s.period, s.region_l1 as bucket, s.amount as supply, m.amount as main_tree
    from s join m on m.period = s.period and m.region_l1 = s.region_l1
    where abs(s.amount - m.amount) > greatest(1, abs(m.amount) * 0.01)
),
period_diff as (
    select 'period' as grain, s.period, '(all)' as bucket, sum(s.amount) as supply, sum(m.amount) as main_tree
    from s join m on m.period = s.period and m.region_l1 = s.region_l1
    group by s.period
    having abs(sum(s.amount) - sum(m.amount)) > greatest(1, abs(sum(m.amount)) * 0.001)
)
select * from zone_diff
union all
select * from period_diff
