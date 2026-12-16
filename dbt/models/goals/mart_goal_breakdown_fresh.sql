{{ config(materialized='view') }}

-- mart_goal_breakdown_fresh.sql — 目标看板主树的**现算视图**（2026-12-16；
-- spec 2026-12-16-goal-live-compute-design.md §4.1/§4.2）。
--
-- 完成率 = 实际 ÷ 目标。目标与门店归属基本不变（在骨架里，日档），实际值的事实表 10 分钟 / 小时就新一次
-- ⇒ 实际值在**查询时**从事实表现算，完成率与采集/物化新鲜度对齐，不新增任何物化调度。
--
-- 只服务**近期**的期（period ≥ 上月，编译期字面量 `recent_period_key()`）：
--   · 两张事实表是普通 PG 堆表（无索引，全史约 15 万 / 20 万行），每条查询都是一次顺序扫描；
--     带字面量下界时只有近期的行（约 1 万行）参与后面的聚合——真库实测带下界 ~46 ms/查询，不带 ~355 ms；
--   · 更早的未冻结期（历史期、管理员重开的旧期）由生效视图读活表 `mart_goal_breakdown_live`。
--
-- 列名/列序/类型与 `mart_goal_breakdown_live` 完全一致（生效视图 union all、冻结表列集校验）。
--
-- 当天口径（§4.2）：参考日 = 该事实表在期内、不晚于 min(今天, 期末) 的**最新有数日**，按期唯一
-- （两张事实表各取各的）⇒ 各层合计自洽。
--   · 零售有当天的数时，参考日就是今天 ⇒「当日销售」= 今天至今，随 10 分钟 tick 往上走；
--   · 还没有当天的数时（清晨、配送这种次日才到数的源）⇒ 取最新一天，与活表的「最新完整日」相同。
--   2026-12-16 执行器实测：严格的「今天至今」会让开着的期「当日配送」**整天为空**（配送源头 T-1 到数），
--   所以不取那个口径。已结束的期参考日 = 期末（或期末前最后一个有数日），与活表逐值相等。
--
-- 写法上的两条约束（都为「每条查询便宜」，2026-12-16 执行器实测）：
--   · 期键用**月初日期**（`date_trunc('month', bizday)::date`，直接对接骨架的 first_day）。不让事实行
--     去嵌套连接日历：那个写法的计划成本过了 jit_above_cost（10 万）⇒ 每条查询多一次 PG JIT 编译
--     （实测 ~186 ms/查询；压回线内是 ~46 ms）。也不逐行拼 'YYYY-MM' 字符串（逐行表达式贵得多）；
--   · 事实行只扫一次（CTE 物化一次），参考日、月初至今、当天值都从这一份行上来。

with skeleton as (
    select *
    from {{ ref('mart_goal_breakdown_skeleton') }}
    where period >= {{ recent_period_key() }}
),

-- 日历（按期）：已过天数与剩余天数。参考日的上界 = min(今天, 期末)，落在下面事实行的过滤里。
calendar as (
    select
        period,
        first_day,
        last_day,
        greatest(least({{ shanghai_today() }}, last_day) - first_day + 1, 0) as elapsed_days,
        greatest(
            (last_day - first_day + 1)
            - greatest(least({{ shanghai_today() }}, last_day) - first_day + 1, 0),
            1
        ) as remaining_days
    from (select distinct period, first_day, last_day from skeleton) c
),

-- ── 事实行：两张事实表各扫一次，只留近期窗口（字面量下界，且不晚于今天）──────────────────
-- 期键 = 月初日期（month_start）。门店键与 `_live` 同式（branch_num 转 varchar）。
sale_rows as (
    select
        date_trunc('month', f.bizday)::date as month_start,
        f.bizday,
        f.system_book,
        f.branch_num::varchar as branch_num,
        f.net_amount
    from {{ ref('fct_retail_sale') }} f
    where f.bizday >= {{ recent_period_start() }}
      and f.bizday <= {{ shanghai_today() }}
),

delivery_rows as (
    select
        date_trunc('month', f.bizday)::date as month_start,
        f.bizday,
        f.system_book,
        f.branch_num::varchar as branch_num,
        f.transfer_money
    from {{ ref('fct_branch_indicator') }} f
    where f.bizday >= {{ recent_period_start() }}
      and f.bizday <= {{ shanghai_today() }}
),

-- 参考日按期唯一：期内最新的有数日（两张事实表各取各的）。
sale_ref as (
    select month_start, max(bizday) as day
    from sale_rows
    group by 1
),

delivery_ref as (
    select month_start, max(bizday) as day
    from delivery_rows
    group by 1
),

-- 月初至今 + 参考日当天的值（参考日当天没有行的门店：ref_rows = 0 ⇒ 当日值为空，见 actual_by_store）。
sale as (
    select
        r.month_start,
        r.system_book,
        r.branch_num,
        sum(r.net_amount)::numeric(20,4) as sale_actual,
        coalesce(sum(r.net_amount) filter (where r.bizday = d.day), 0)::numeric(20,4) as daily_sale_actual,
        count(*) filter (where r.bizday = d.day) as ref_rows
    from sale_rows r
    join sale_ref d
      on d.month_start = r.month_start
    group by 1, 2, 3
),

delivery as (
    select
        r.month_start,
        r.system_book,
        r.branch_num,
        sum(r.transfer_money)::numeric(20,4) as delivery_actual,
        coalesce(sum(r.transfer_money) filter (where r.bizday = d.day), 0)::numeric(20,4) as daily_delivery_actual,
        count(*) filter (where r.bizday = d.day) as ref_rows
    from delivery_rows r
    join delivery_ref d
      on d.month_start = r.month_start
    group by 1, 2, 3
),

-- 出库毛利腿：as-of 归属较重，不现算——读 `mart_goal_outbound`（随上游小时车道建，设计 §4.4）。
outbound as (
    select
        (period || '-01')::date as month_start,
        system_book,
        branch_num,
        sum(delivery_profit + wholesale_profit)::numeric(20,4) as outbound_profit_actual
    from {{ ref('mart_goal_outbound') }}
    where period >= {{ recent_period_key() }}
    group by 1, 2, 3
),

actual_by_store as (
    select
        coalesce(s.month_start, d.month_start, o.month_start) as month_start,
        coalesce(s.system_book, d.system_book, o.system_book) as system_book,
        coalesce(s.branch_num, d.branch_num, o.branch_num) as branch_num,
        s.sale_actual,
        d.delivery_actual,
        o.outbound_profit_actual,
        case when s.ref_rows > 0 then s.daily_sale_actual end as daily_sale_actual,
        case when d.ref_rows > 0 then d.daily_delivery_actual end as daily_delivery_actual
    from sale s
    full outer join delivery d
      on d.month_start = s.month_start and d.system_book = s.system_book and d.branch_num = s.branch_num
    full outer join outbound o
      on o.month_start = coalesce(s.month_start, d.month_start)
     and o.system_book = coalesce(s.system_book, d.system_book)
     and o.branch_num = coalesce(s.branch_num, d.branch_num)
),

-- 实际值归到骨架的战区键；档案里没有、但事实里有数的门店单列一支（键 __ALL__），保证不丢行。
-- 用内连接：无目标又无实际的骨架行不会出现在结果里（行集与 `_live` 一致）。
attributed as (
    select
        k.first_day as month_start, k.system_book, k.region_l1, k.region_name, k.branch_num, k.has_target,
        a.sale_actual, a.delivery_actual,
        -- 出库金额 = 门店配送实际（与 `_live` 同口径）
        a.delivery_actual as outbound_amt_actual,
        a.outbound_profit_actual,
        a.daily_sale_actual, a.daily_delivery_actual
    from skeleton k
    join actual_by_store a
      on a.month_start = k.first_day
     and a.system_book = k.system_book
     and a.branch_num = k.branch_num
    where k.level = 'store'
    union all
    select
        a.month_start, a.system_book,
        '__ALL__'::varchar as region_l1,
        '__ALL__'::varchar as region_name,
        a.branch_num,
        false as has_target,
        a.sale_actual, a.delivery_actual,
        a.delivery_actual as outbound_amt_actual,
        a.outbound_profit_actual,
        a.daily_sale_actual, a.daily_delivery_actual
    from actual_by_store a
    where not exists (
        select 1
        from skeleton k
        where k.level = 'store'
          and k.first_day = a.month_start
          and k.system_book = a.system_book
          and k.branch_num = a.branch_num
    )
),

actual_levels as (
    select 'store' as level, month_start, system_book, region_l1, region_name, branch_num,
           sum(sale_actual) as sale_actual, sum(delivery_actual) as delivery_actual,
           sum(outbound_amt_actual) as outbound_amt_actual, sum(outbound_profit_actual) as outbound_profit_actual,
           sum(daily_sale_actual) as daily_sale_actual, sum(daily_delivery_actual) as daily_delivery_actual
    from attributed
    where region_l1 in (select war_zone from {{ ref('dim_goal_assessed_war_zone') }})
    group by 1, 2, 3, 4, 5, 6
    union all
    select 'region_l2', month_start, system_book, region_l1, region_name, '__ALL__',
           sum(sale_actual), sum(delivery_actual), sum(outbound_amt_actual), sum(outbound_profit_actual),
           sum(daily_sale_actual), sum(daily_delivery_actual)
    from attributed
    where region_l1 in (select war_zone from {{ ref('dim_goal_assessed_war_zone') }})
    group by 1, 2, 3, 4, 5
    union all
    select 'war_zone', month_start, system_book, region_l1, '__ALL__', '__ALL__',
           sum(sale_actual), sum(delivery_actual), sum(outbound_amt_actual), sum(outbound_profit_actual),
           sum(daily_sale_actual), sum(daily_delivery_actual)
    from attributed
    where region_l1 in (select war_zone from {{ ref('dim_goal_assessed_war_zone') }})
    group by 1, 2, 3, 4
    union all
    select 'total', month_start, '__ALL__', '__ALL__', '__ALL__', '__ALL__',
           sum(sale_actual), sum(delivery_actual), sum(outbound_amt_actual), sum(outbound_profit_actual),
           sum(daily_sale_actual), sum(daily_delivery_actual)
    from attributed
    where region_l1 in (select war_zone from {{ ref('dim_goal_assessed_war_zone') }})
    group by 1, 2
),

target_levels as (
    select period, first_day, level, system_book, region_l1, region_name, branch_num,
           target_sale, target_delivery, target_outbound_amt, target_outbound_profit
    from skeleton
    where has_target
),

final as (
    select
        {{ subject_org() }} as org,
        coalesce(t.period, c.period) as period,
        coalesce(t.first_day, a.month_start) as bizday,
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
        a.daily_sale_actual,
        a.daily_delivery_actual,
        sday.day as sale_data_day,
        dday.day as delivery_data_day,
        c.elapsed_days as days_elapsed,
        c.last_day - c.first_day + 1 as total_days,
        c.remaining_days,
        case when t.target_sale is null then null
             else (t.target_sale - coalesce(a.sale_actual, 0)) / c.remaining_days
        end as remaining_daily_sale_target,
        case when t.target_delivery is null then null
             else (t.target_delivery - coalesce(a.delivery_actual, 0)) / c.remaining_days
        end as remaining_daily_delivery_target,
        case
            when a.sale_actual is null and a.delivery_actual is null
                 and a.outbound_amt_actual is null and a.outbound_profit_actual is null then 'missing'
            when c.elapsed_days = 0 then 'not_ready'
            else 'complete'
        end as data_status
    from target_levels t
    full outer join actual_levels a
      on t.first_day = a.month_start and t.level = a.level
     and t.system_book = a.system_book and t.region_l1 = a.region_l1
     and t.region_name = a.region_name and t.branch_num = a.branch_num
    left join calendar c on c.first_day = coalesce(t.first_day, a.month_start)
    left join sale_ref sday on sday.month_start = coalesce(t.first_day, a.month_start)
    left join delivery_ref dday on dday.month_start = coalesce(t.first_day, a.month_start)
)

select * from final
