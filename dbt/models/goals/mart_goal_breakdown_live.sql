{{ config(materialized='table') }}

-- mart_goal_breakdown.sql — 目标 4 指标 × 4 层级（P1a，2026-12-04；计划侧归属 2026-12-04）。
--
-- 层级：total / war_zone / region_l2 / store；空维度键统一 __ALL__。
-- 目标：forms v3 提交（v1/v2 兼容：缺 level 按 store；target_outbound 回落 target_delivery）。
-- 实际：sale=fct_retail_sale；delivery/outbound_amt=fct_branch_indicator.transfer_money；
--       outbound_profit=mart_goal_outbound（3120 配送毛利 + 64188 体系内批发毛利）。
--
-- 【归属规则：计划侧】实际值按**该门店当期目标行上的战区**归集；目标行没有战区时，
-- 用**期末快照**（period_end）的 as-of 兜底。理由见 spec “战区归属”：目标看板是 plan vs actual，
-- 归属单位是目标行；按事实逐日 as-of 会把月中迁区拆成两个战区，导致「战区合计 ≠ 门店合计」，
-- 且报表会随组织调整漂移。总目标仍覆盖全部考核战区门店（无目标行也用期末 as-of 纳入）。
--
-- 口径细节见 spec 2026-12-04-goal-dashboard-parity-phase1-design.md。
--
-- 当日与剩余日均（P2，2026-12-04；spec …p2-hierarchy-design.md §0-3）：
--   · 当日销售/配送 = 期内**最新完整日**的金额（参考日上界 = 期末与「昨天」取小，再取该事实 ≤ 上界的
--     最大有数日；两张事实表各取各的）。legacy 取「今天至今」——它是实时视图；本 mart 是日档物化
--     （09:40），今天的行只有半天 ⇒ 不取今天。参考日按期唯一 ⇒ 各层合计自洽。
--   · 剩余日均目标 = (目标 − 实际) ÷ max(总天数 − 已过天数, 1)；没有目标行 ⇒ NULL。
--
-- 【2026-12-16 起的分工，spec 2026-12-16-goal-live-compute-design.md §4.1】本模型在生效视图里只给
-- 「早于上月的未冻结期」（历史期、管理员重开的旧期）兜底，并在期关闭时经生效视图供冻结快照取数；
-- 近期的未冻结期读现算视图 `mart_goal_breakdown_fresh`（目标与归属取自日建的骨架
-- `mart_goal_breakdown_skeleton`，实际值查询时算）。本文件逻辑**一字未动**。
-- ⚠️ 改口径（目标行去重 / 归属规则 / 指标列）时三处必须一起改：这里、骨架、现算视图——
--    现算视图的列名/列序/列类型必须与本表完全一致（生效视图 union all + 冻结表列集校验）。

-- store 目标同一 (period, 账套, 门店) 可能有两份：历史 v2 提交（无战区）与本次回填的 v3
-- （带战区）。按门店去重，**优先带战区的行**（region_l1 <> '__ALL__' 排前），否则会重复。
with store_rows as (
    select distinct on (period, system_book, branch_num)
        period, 'store'::text as level, system_book, region_l1, region_name, branch_num,
        target_sale, target_delivery, target_outbound_amt, target_outbound_profit
    from {{ ref('stg_goal_breakdown_values') }}
    where level = 'store'
      and branch_num <> '__ALL__'
    order by period, system_book, branch_num,
             (case when region_l1 = '__ALL__' then 1 else 0 end),
             submitted_at desc
),

other_rows as (
    select distinct on (period, level, system_book, region_l1, region_name, branch_num)
        period, level, system_book, region_l1, region_name, branch_num,
        target_sale, target_delivery, target_outbound_amt, target_outbound_profit
    from {{ ref('stg_goal_breakdown_values') }}
    where level in ('total', 'war_zone', 'region_l2')
    order by period, level, system_book, region_l1, region_name, branch_num, submitted_at desc
),

target_rows as (
    select * from store_rows
    union all
    select * from other_rows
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

calendar_days as (
    select
        period,
        (period || '-01')::date as first_day,
        ((period || '-01')::date + interval '1 month - 1 day')::date as last_day,
        least(
            ((period || '-01')::date + interval '1 month - 1 day')::date,
            {{ shanghai_today() }}
        ) as period_end,
        -- 当日口径（P2）：参考日上界 = 期末与「昨天」取小 ⇒ 开着的期取**昨天**（完整日），已结束的期取期末日。
        -- 不取今天：本 mart 是日档物化（data.dbt_goals，CST 09:40），今天的行是半天的数。
        least(
            ((period || '-01')::date + interval '1 month - 1 day')::date,
            {{ shanghai_days_ago(1) }}
        ) as latest_full_day
    from (select distinct period from target_rows) c
),

-- 期末快照的 as-of：每个 (period, 门店) 取 period_end 当天的战区，用作无目标行门店的兜底。
region_at_end as (
    select
        c.period,
        i.system_book,
        i.branch_num::text as branch_num,
        rn.region_l1,
        rn.region_name
    from calendar_days c
    join intervals i
      on c.period_end >= i.valid_from
     and (i.valid_to is null or c.period_end < i.valid_to)
    left join region_names rn
      on rn.system_book = i.system_book
     and rn.region_id = i.region_id
),

target_store as (
    select
        t.period,
        'store'::text as level,
        t.system_book,
        coalesce(nullif(t.region_l1, '__ALL__'), r.region_l1, '__ALL__') as region_l1,
        coalesce(nullif(t.region_name, '__ALL__'), r.region_name, '__ALL__') as region_name,
        t.branch_num,
        t.target_sale, t.target_delivery, t.target_outbound_amt, t.target_outbound_profit
    from store_rows t
    left join region_at_end r
      on r.period = t.period
     and r.system_book = t.system_book
     and r.branch_num = t.branch_num
    where t.level = 'store'
      and t.branch_num <> '__ALL__'
),

-- 事实按门店聚合，**不带地区**；地区由目标行（或期末 as-of）决定。
sale_store as (
    select
        to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period,
        f.system_book,
        f.branch_num::varchar as branch_num,
        sum(f.net_amount)::numeric(20,4) as sale_actual
    from {{ ref('fct_retail_sale') }} f
    group by 1, 2, 3
),

delivery_store as (
    select
        to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period,
        f.system_book,
        f.branch_num::varchar as branch_num,
        sum(f.transfer_money)::numeric(20,4) as delivery_actual
    from {{ ref('fct_branch_indicator') }} f
    group by 1, 2, 3
),

-- ── 当日口径（P2）：期内**最新完整日**的销售额 / 配送额 ───────────────────────────────
-- 参考日按**事实自己的到数**取（两张事实表水位不同步，各取各的「≤ latest_full_day 的最大有数日」）；
-- 期内所有行共用同一个参考日 ⇒ 各层合计自洽（Σ门店当日 = 战区当日）。当天没有行的门店当日为 NULL。
sale_day as (
    select to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period, max(f.bizday) as day
    from {{ ref('fct_retail_sale') }} f
    join calendar_days c
      on to_char(date_trunc('month', f.bizday), 'YYYY-MM') = c.period
     and f.bizday >= c.first_day
     and f.bizday <= c.latest_full_day
    group by 1
),

delivery_day as (
    select to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period, max(f.bizday) as day
    from {{ ref('fct_branch_indicator') }} f
    join calendar_days c
      on to_char(date_trunc('month', f.bizday), 'YYYY-MM') = c.period
     and f.bizday >= c.first_day
     and f.bizday <= c.latest_full_day
    group by 1
),

sale_store_daily as (
    select
        to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period,
        f.system_book,
        f.branch_num::varchar as branch_num,
        sum(f.net_amount)::numeric(20,4) as daily_sale_actual
    from {{ ref('fct_retail_sale') }} f
    join sale_day d
      on d.period = to_char(date_trunc('month', f.bizday), 'YYYY-MM')
     and d.day = f.bizday
    group by 1, 2, 3
),

delivery_store_daily as (
    select
        to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period,
        f.system_book,
        f.branch_num::varchar as branch_num,
        sum(f.transfer_money)::numeric(20,4) as daily_delivery_actual
    from {{ ref('fct_branch_indicator') }} f
    join delivery_day d
      on d.period = to_char(date_trunc('month', f.bizday), 'YYYY-MM')
     and d.day = f.bizday
    group by 1, 2, 3
),

-- 日历派生量只算一次：已过天数与 final 的 days_elapsed 同式；剩余天数下限 1（同 legacy 的 greatest(…, 1)）。
calendar_elapsed as (
    select
        c.*,
        greatest(least({{ shanghai_today() }}, c.last_day) - c.first_day + 1, 0) as elapsed_days,
        greatest(
            ((c.period || '-01')::date + interval '1 month - 1 day')::date - c.first_day + 1
            - greatest(least({{ shanghai_today() }}, c.last_day) - c.first_day + 1, 0),
            1
        ) as remaining_days
    from calendar_days c
),

outbound_store as (
    select
        period,
        system_book,
        branch_num,
        sum(delivery_profit + wholesale_profit)::numeric(20,4) as outbound_profit_actual
    from {{ ref('mart_goal_outbound') }}
    group by 1, 2, 3
),

actual_by_store_base as (
    select
        coalesce(s.period, d.period, o.period) as period,
        coalesce(s.system_book, d.system_book, o.system_book) as system_book,
        coalesce(s.branch_num, d.branch_num, o.branch_num) as branch_num,
        s.sale_actual,
        d.delivery_actual,
        -- 出库金额 = 门店配送实际（transfer_money，含两账套；不再叠加批发腿）
        d.delivery_actual as outbound_amt_actual,
        o.outbound_profit_actual
    from sale_store s
    full outer join delivery_store d
      on d.period = s.period and d.system_book = s.system_book and d.branch_num = s.branch_num
    full outer join outbound_store o
      on o.period = coalesce(s.period, d.period)
     and o.system_book = coalesce(s.system_book, d.system_book)
     and o.branch_num = coalesce(s.branch_num, d.branch_num)
),

-- 门店实际 + 当日两列（P2）：当日按 (期, 账套, 门店) 左连接，当天没有行的门店为 NULL。
actual_by_store as (
    select
        base.period, base.system_book, base.branch_num,
        base.sale_actual, base.delivery_actual, base.outbound_amt_actual, base.outbound_profit_actual,
        sd.daily_sale_actual,
        dd.daily_delivery_actual
    from actual_by_store_base base
    left join sale_store_daily sd
      on sd.period = base.period and sd.system_book = base.system_book and sd.branch_num = base.branch_num
    left join delivery_store_daily dd
      on dd.period = base.period and dd.system_book = base.system_book and dd.branch_num = base.branch_num
),

-- 实际值归到目标行的战区；没有目标行的门店用期末 as-of 兜底（仍纳入总/区合计）。
actual_attributed as (
    select
        t.period, t.system_book, t.region_l1, t.region_name, t.branch_num,
        a.sale_actual, a.delivery_actual, a.outbound_amt_actual, a.outbound_profit_actual,
        a.daily_sale_actual, a.daily_delivery_actual
    from target_store t
    left join actual_by_store a
      on a.period = t.period and a.system_book = t.system_book and a.branch_num = t.branch_num
    union all
    select
        a.period, a.system_book,
        coalesce(r.region_l1, '__ALL__') as region_l1,
        coalesce(r.region_name, '__ALL__') as region_name,
        a.branch_num,
        a.sale_actual, a.delivery_actual, a.outbound_amt_actual, a.outbound_profit_actual,
        a.daily_sale_actual, a.daily_delivery_actual
    from actual_by_store a
    left join target_store t
      on t.period = a.period and t.system_book = a.system_book and t.branch_num = a.branch_num
    left join region_at_end r
      on r.period = a.period and r.system_book = a.system_book and r.branch_num = a.branch_num
    where t.branch_num is null
),

actual_levels as (
    select 'store' as level, period, system_book, region_l1, region_name, branch_num,
           sum(sale_actual) as sale_actual, sum(delivery_actual) as delivery_actual,
           sum(outbound_amt_actual) as outbound_amt_actual, sum(outbound_profit_actual) as outbound_profit_actual,
           sum(daily_sale_actual) as daily_sale_actual, sum(daily_delivery_actual) as daily_delivery_actual
    from actual_attributed
    where region_l1 in (select war_zone from assessed)
    group by 1, 2, 3, 4, 5, 6
    union all
    select 'region_l2', period, system_book, region_l1, region_name, '__ALL__',
           sum(sale_actual), sum(delivery_actual), sum(outbound_amt_actual), sum(outbound_profit_actual),
           sum(daily_sale_actual), sum(daily_delivery_actual)
    from actual_attributed
    where region_l1 in (select war_zone from assessed)
    group by 1, 2, 3, 4, 5
    union all
    select 'war_zone', period, system_book, region_l1, '__ALL__', '__ALL__',
           sum(sale_actual), sum(delivery_actual), sum(outbound_amt_actual), sum(outbound_profit_actual),
           sum(daily_sale_actual), sum(daily_delivery_actual)
    from actual_attributed
    where region_l1 in (select war_zone from assessed)
    group by 1, 2, 3, 4
    union all
    select 'total', period, '__ALL__', '__ALL__', '__ALL__', '__ALL__',
           sum(sale_actual), sum(delivery_actual), sum(outbound_amt_actual), sum(outbound_profit_actual),
           sum(daily_sale_actual), sum(daily_delivery_actual)
    from actual_attributed
    where region_l1 in (select war_zone from assessed)
    group by 1, 2
),

target_levels as (
    select period, level, system_book, region_l1, region_name, branch_num,
           target_sale, target_delivery, target_outbound_amt, target_outbound_profit
    from target_store
    union all
    select period, level, system_book, region_l1, region_name, branch_num,
           target_sale, target_delivery, target_outbound_amt, target_outbound_profit
    from other_rows
),

final as (
    select
        {{ subject_org() }} as org,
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
        -- 当日（P2）：期内最新完整日的销售额 / 配送额 + 该期各自的参考日（按期同值，供对账与排障）。
        a.daily_sale_actual,
        a.daily_delivery_actual,
        sday.day as sale_data_day,
        dday.day as delivery_data_day,
        c.elapsed_days as days_elapsed,
        c.last_day - c.first_day + 1 as total_days,
        c.remaining_days,
        -- 剩余日均目标 = (目标 − 实际) ÷ 剩余天数（下限 1 天，同 legacy）；没有目标行 ⇒ NULL（不把缺失当 0）。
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
      on t.period = a.period and t.level = a.level
     and t.system_book = a.system_book and t.region_l1 = a.region_l1
     and t.region_name = a.region_name and t.branch_num = a.branch_num
    left join calendar_elapsed c on c.period = coalesce(t.period, a.period)
    left join sale_day sday on sday.period = coalesce(t.period, a.period)
    left join delivery_day dday on dday.period = coalesce(t.period, a.period)
)

select * from final
