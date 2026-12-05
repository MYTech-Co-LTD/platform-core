{{ config(materialized='table') }}

-- mart_goal_category_live.sql — 目标看板「类别出库」的期 × 类别（P3 S4，2026-12-05）。
--
-- 每期 4 行：水果 / 标品 / 耗材 / 合计（legacy CATEGORY_ORDER + 合计行）。
--   · 目标 = forms v4 的类别行（level='category'，管理员按月录）；
--   · 实际 = mart_outbound_category（出库口径两腿按品类）；
--   · 合计 = 三类之和（金额/毛利可加）；完成率/毛利率是 L1 ratio，按 Σ分子/Σ分母 在服务端算。
-- 「_live」= D9 封版的活表；对外读的是同名生效视图（冻结期读 goal_frozen_*）。
-- system_book 恒 '__ALL__'：类别是全公司口径（目标录在 ALL；两腿都记在 3120 的出库单据上，
-- 但板块没有门店维，不按账套拆）。与 total 级 breakdown 指标同一约定（lemeng 域 grain 必含账套）。

with cat_target as (
    select period, category,
           sum(target_outbound_amt)::numeric(20,4)    as target_amt,
           sum(target_outbound_profit)::numeric(20,4) as target_profit
    from {{ ref('stg_goal_breakdown_values') }}
    where level = 'category'
      and category <> '__ALL__'
    group by 1, 2
),

cat_actual as (
    select period, category,
           (delivery_amount + wholesale_amount)::numeric(20,4) as amount,
           (delivery_profit + wholesale_amount - wholesale_cost)::numeric(20,4) as profit
    from {{ ref('mart_outbound_category') }}
),

calendar as (
    select
        period,
        (period || '-01')::date as first_day,
        ((period || '-01')::date + interval '1 month - 1 day')::date as last_day
    from (
        select period from cat_target
        union
        select period from cat_actual
    ) p
),

rows as (
    select
        c.period,
        x.category,
        t.target_amt,
        t.target_profit,
        a.amount,
        a.profit,
        greatest(least({{ shanghai_today() }}, c.last_day) - c.first_day + 1, 0) as days_elapsed,
        c.last_day - c.first_day + 1                                          as total_days
    from calendar c
    cross join (values ('水果'), ('标品'), ('耗材')) as x(category)
    left join cat_target t on t.period = c.period and t.category = x.category
    left join cat_actual a on a.period = c.period and a.category = x.category
)

select
    {{ subject_org() }} as org,
    period,
    (period || '-01')::date as bizday,
    '__ALL__'::varchar     as system_book,
    category,
    target_amt            as target_outbound_amt,
    target_profit         as target_outbound_profit,
    amount                as actual_amount,
    profit                as actual_profit,
    days_elapsed,
    total_days,
    case
        when amount is null then 'missing'
        when days_elapsed = 0 then 'not_ready'
        else 'complete'
    end as data_status
from rows
union all
select
    {{ subject_org() }} as org,
    period,
    (period || '-01')::date as bizday,
    '__ALL__'::varchar,
    '合计',
    sum(target_amt),
    sum(target_profit),
    sum(amount),
    sum(profit),
    max(days_elapsed),
    max(total_days),
    case
        when sum(amount) is null then 'missing'
        when max(days_elapsed) = 0 then 'not_ready'
        else 'complete'
    end
from rows
group by period
