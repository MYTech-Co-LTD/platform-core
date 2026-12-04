-- 与 mart_goal_outbound 的 transfer 腿逐月对账（同源同口径，1 分容差）：
-- 两表都来自 fct_hq_outbound.transfer + 3120 + as-of 战区；差异只可能来自实现漂移。
with a as (
    select to_char(bizday, 'YYYY-MM') as period, round(sum(delivery_amount), 2) as amount, round(sum(delivery_profit), 2) as profit
    from {{ ref('mart_outbound_breakdown') }} group by 1
),
b as (
    -- 只比**考核战区**：本表按 legacy 供应链口径已过滤；mart_goal_outbound 不过滤（含未归属门店），
    -- 不加这层过滤会拿两个不同总体对账（2026-12-05 首跑实测 25 期全红）。
    select period, round(sum(delivery_amount), 2) as amount, round(sum(delivery_profit), 2) as profit
    from {{ ref('mart_goal_outbound') }}
    where system_book = '3120'
      and region_l1 in (select war_zone from {{ ref('dim_goal_assessed_war_zone') }})
    group by 1
)
select a.period from a join b on b.period = a.period
where abs(a.amount - b.amount) > 0.01 or abs(a.profit - b.profit) > 0.01
