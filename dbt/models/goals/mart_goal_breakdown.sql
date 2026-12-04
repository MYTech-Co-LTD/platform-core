{{ config(materialized='table') }}

-- mart_goal_breakdown.sql — 目标 4 指标 × 4 层级（P1a，2026-12-04）。
--
-- 层级：total / war_zone / region_l2 / store；空维度键统一 __ALL__。
-- 目标：forms v3 提交（v1/v2 兼容：缺 level 按 store；target_outbound 回落 target_delivery）。
-- 实际：sale=fct_retail_sale；delivery/outbound_amt=fct_branch_indicator.transfer_money；
--       outbound_profit=mart_goal_outbound（3120 配送毛利 + 64188 体系内批发毛利）。
-- 战区：region_asof_intervals（as-of），禁止最新快照。
-- 口径细节见 spec 2026-12-04-goal-dashboard-parity-phase1-design.md。

with target_rows as (
    select distinct on (period, level, system_book, region_l1, region_name, branch_num)
        period, level, system_book, region_l1, region_name, branch_num,
        target_sale, target_delivery, target_outbound_amt, target_outbound_profit
    from {{ ref('stg_goal_breakdown_values') }}
    order by period, level, system_book, region_l1, region_name, branch_num, submitted_at desc
),

intervals as (
    {{ region_asof_intervals(ref('dim_lemeng_branch')) }}
),

region_names as (
    select system_book, region_id, region_l1, region_name
    from {{ ref('dim_region') }}
),

assessed as (
    select war_zone from {{ ref('dim_goal_assessed_war_zone') }}
),

target_store as (
    select
        t.period,
        'store'::text as level,
        t.system_book,
        coalesce(nullif(t.region_l1, '__ALL__'), rn.region_l1, '__ALL__') as region_l1,
        coalesce(nullif(t.region_name, '__ALL__'), rn.region_name, '__ALL__') as region_name,
        t.branch_num,
        t.target_sale, t.target_delivery, t.target_outbound_amt, t.target_outbound_profit
    from target_rows t
    left join intervals i
      on i.system_book = t.system_book
     and i.branch_num::text = t.branch_num
     and (t.period || '-01')::date >= i.valid_from
     and (i.valid_to is null or (t.period || '-01')::date < i.valid_to)
    left join region_names rn
      on rn.system_book = t.system_book
     and rn.region_id = i.region_id
    where t.level = 'store'
      and t.branch_num <> '__ALL__'
),

sale_store as (
    select
        to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period,
        f.system_book,
        coalesce(rn.region_l1, '__ALL__') as region_l1,
        coalesce(rn.region_name, '__ALL__') as region_name,
        f.branch_num::varchar as branch_num,
        sum(f.net_amount)::numeric(20,4) as sale_actual
    from {{ ref('fct_retail_sale') }} f
    join intervals i
      on i.system_book = f.system_book and i.branch_num = f.branch_num
     and f.bizday >= i.valid_from and (i.valid_to is null or f.bizday < i.valid_to)
    left join region_names rn
      on rn.system_book = f.system_book and rn.region_id = i.region_id
    where rn.region_l1 in (select war_zone from assessed)
    group by 1, 2, 3, 4, 5
),

delivery_store as (
    select
        to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period,
        f.system_book,
        coalesce(rn.region_l1, '__ALL__') as region_l1,
        coalesce(rn.region_name, '__ALL__') as region_name,
        f.branch_num::varchar as branch_num,
        sum(f.transfer_money)::numeric(20,4) as delivery_actual
    from {{ ref('fct_branch_indicator') }} f
    join intervals i
      on i.system_book = f.system_book and i.branch_num = f.branch_num
     and f.bizday >= i.valid_from and (i.valid_to is null or f.bizday < i.valid_to)
    left join region_names rn
      on rn.system_book = f.system_book and rn.region_id = i.region_id
    where rn.region_l1 in (select war_zone from assessed)
    group by 1, 2, 3, 4, 5
),

outbound_store as (
    select
        period,
        system_book,
        coalesce(region_l1, '__ALL__') as region_l1,
        coalesce(region_name, '__ALL__') as region_name,
        branch_num,
        -- 出库金额 = 门店配送（transfer_money）——它已含批发客户为战区内门店的部分；
        -- 再加 wholesale_amount 会重复计入（2026-11 实测 +1,145.26）。
        sum(delivery_amount)::numeric(20,4) as outbound_amt_actual,
        sum(delivery_profit + wholesale_profit)::numeric(20,4) as outbound_profit_actual
    from {{ ref('mart_goal_outbound') }}
    where region_l1 in (select war_zone from assessed)
    group by 1, 2, 3, 4, 5
),

actual_store as (
    select
        coalesce(s.period, d.period, o.period) as period,
        coalesce(s.system_book, d.system_book, o.system_book) as system_book,
        coalesce(s.region_l1, d.region_l1, o.region_l1, '__ALL__') as region_l1,
        coalesce(s.region_name, d.region_name, o.region_name, '__ALL__') as region_name,
        coalesce(s.branch_num, d.branch_num, o.branch_num) as branch_num,
        s.sale_actual,
        d.delivery_actual,
        coalesce(d.delivery_actual, o.outbound_amt_actual) as outbound_amt_actual,
        o.outbound_profit_actual
    from sale_store s
    full outer join delivery_store d
      on d.period = s.period and d.system_book = s.system_book
     and d.region_l1 = s.region_l1 and d.region_name = s.region_name
     and d.branch_num = s.branch_num
    full outer join outbound_store o
      on o.period = coalesce(s.period, d.period)
     and o.system_book = coalesce(s.system_book, d.system_book)
     and o.region_l1 = coalesce(s.region_l1, d.region_l1)
     and o.region_name = coalesce(s.region_name, d.region_name)
     and o.branch_num = coalesce(s.branch_num, d.branch_num)
),

actual_levels as (
    select 'store' as level, period, system_book, region_l1, region_name, branch_num,
           sum(sale_actual) as sale_actual, sum(delivery_actual) as delivery_actual,
           sum(outbound_amt_actual) as outbound_amt_actual, sum(outbound_profit_actual) as outbound_profit_actual
    from actual_store group by 1, 2, 3, 4, 5, 6
    union all
    select 'region_l2', period, system_book, region_l1, region_name, '__ALL__',
           sum(sale_actual), sum(delivery_actual), sum(outbound_amt_actual), sum(outbound_profit_actual)
    from actual_store group by 1, 2, 3, 4, 5
    union all
    select 'war_zone', period, system_book, region_l1, '__ALL__', '__ALL__',
           sum(sale_actual), sum(delivery_actual), sum(outbound_amt_actual), sum(outbound_profit_actual)
    from actual_store group by 1, 2, 3, 4
    union all
    select 'total', period, '__ALL__', '__ALL__', '__ALL__', '__ALL__',
           sum(sale_actual), sum(delivery_actual), sum(outbound_amt_actual), sum(outbound_profit_actual)
    from actual_store group by 1, 2
),

target_levels as (
    select period, level, system_book, region_l1, region_name, branch_num,
           target_sale, target_delivery, target_outbound_amt, target_outbound_profit
    from target_store
    union all
    select period, level, system_book, region_l1, region_name, branch_num,
           target_sale, target_delivery, target_outbound_amt, target_outbound_profit
    from target_rows
    where level in ('total', 'war_zone', 'region_l2')
),

calendar as (
    select distinct period from target_rows
),

calendar_days as (
    select
        period,
        (period || '-01')::date as first_day,
        ((period || '-01')::date + interval '1 month - 1 day')::date as last_day
    from calendar
),

final as (
    select
        coalesce(t.period, a.period) as period,
        (coalesce(t.period, a.period) || '-01')::date as bizday,
        coalesce(t.level, a.level) as level,
        coalesce(t.system_book, a.system_book) as system_book,
        coalesce(t.region_l1, a.region_l1) as region_l1,
        coalesce(t.region_name, a.region_name) as region_name,
        coalesce(t.branch_num, a.branch_num) as branch_num,
        t.target_sale,
        t.target_delivery,
        t.target_outbound_amt,
        t.target_outbound_profit,
        a.sale_actual,
        a.delivery_actual,
        a.outbound_amt_actual,
        a.outbound_profit_actual,
        greatest(least({{ shanghai_today() }}, c.last_day) - c.first_day + 1, 0) as days_elapsed,
        c.last_day - c.first_day + 1 as total_days,
        case
            when a.sale_actual is null and a.delivery_actual is null
                 and a.outbound_amt_actual is null and a.outbound_profit_actual is null then 'missing'
            when greatest(least({{ shanghai_today() }}, c.last_day) - c.first_day + 1, 0) = 0 then 'not_ready'
            else 'complete'
        end as data_status
    from target_levels t
    full outer join actual_levels a
      on t.period = a.period and t.level = a.level
     and t.system_book = a.system_book and t.region_l1 = a.region_l1
     and t.region_name = a.region_name and t.branch_num = a.branch_num
    left join calendar_days c on c.period = coalesce(t.period, a.period)
)

select * from final
