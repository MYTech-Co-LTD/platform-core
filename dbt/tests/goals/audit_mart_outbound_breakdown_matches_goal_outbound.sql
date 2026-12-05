-- 与 mart_goal_outbound 逐月对账（同两条腿、同 as-of 取法；1 分容差）：
--   delivery  = fct_hq_outbound transfer（3120）
--   internal  = fct_hq_outbound wholesale 且客户为体系内门店（归属客户主门店）
-- 首版本表只有 transfer 腿、且拿「transfer 腿」当基线自证（2026-12-05 首跑实测少 188 万）⇒ 现在比**两腿合计**。
-- 只比**已结束的月份**：当月两表落账时点可能不同（fct_hq_outbound 夜间档晚于 goals 物化时，
-- 2026-12-05 实测 mart_goal_outbound 停在前一天），拿当月对账会时序误红；当月数值由真机验收覆盖。
with a as (
    select to_char(bizday, 'YYYY-MM') as period,
           round(sum(delivery_amount) + sum(internal_amount), 2) as amount,
           round(sum(delivery_profit) + sum(internal_profit), 2) as profit
    from {{ ref('mart_outbound_breakdown') }}
    where bizday < date_trunc('month', {{ shanghai_today() }})
    group by 1
),
b as (
    -- mart_goal_outbound 不过滤考核战区（含未归属门店）；本表按 legacy 供应链口径已过滤 ⇒ 同口径再比。
    select period,
           round(sum(delivery_amount) + sum(wholesale_amount), 2) as amount,
           round(sum(delivery_profit) + sum(wholesale_profit), 2) as profit
    from {{ ref('mart_goal_outbound') }}
    where region_l1 in (select war_zone from {{ ref('dim_goal_assessed_war_zone') }})
      and (period || '-01')::date < date_trunc('month', {{ shanghai_today() }})
    group by 1
)
select a.period
from a join b on b.period = a.period
where abs(a.amount - b.amount) > 0.01
   or abs(a.profit - b.profit) > 0.01
