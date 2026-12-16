{{ config(materialized='table') }}

-- mart_goal_breakdown_skeleton.sql — 目标看板主树的**骨架**（目标 + 归属 + 日历，日档；2026-12-16）。
--
-- 为什么拆出来（spec 2026-12-16-goal-live-compute-design.md §4.1）：完成率 = 实际 ÷ 目标。实际值的事实表
-- 10 分钟 / 小时就新一次，目标值与门店归属基本不变 ⇒ 把「不变的」每天建一次，让
-- `mart_goal_breakdown_fresh`（视图）在查询时只算实际值那一段。本模型就是那段「不变的」。
--
-- 内容（粒度 = period × level × 账套 × 小区 × 门店，与 `mart_goal_breakdown_live` 同键）：
--   · 目标四层行（total / war_zone / region_l2 / store）——与 `_live` 的 target_levels 逐字同逻辑；
--   · **全部门店**的无目标行（has_target = false）：归属 = 期末 as-of（与 `_live` 的 region_at_end 同式）。
--     为什么是全部而不是「建表那一刻有数的门店」：现算视图不能漏掉某店当月第一笔销售出现在
--     09:40 之后的门店——否则它的实际值当天进不了战区/合计。空行（无目标且无实际）由视图剔除。
--   · 期 = 目标期 ∪ 上月 ∪ 当月 ∪ 次月（上月/次月是编译期字面量，保证现算视图覆盖的月份这里都有）。
--
-- 实际值、当天值、剩余日均等「会变」的列都不在本模型里。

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

calendar_days as (
    select
        period,
        (period || '-01')::date as first_day,
        ((period || '-01')::date + interval '1 month - 1 day')::date as last_day,
        -- 期末快照的 as-of 基准：开着的期取今天，已结束的期取期末日（与 `_live` 同式）。
        least(
            ((period || '-01')::date + interval '1 month - 1 day')::date,
            {{ shanghai_today() }}
        ) as period_end
    from (
        select period from target_rows
        union
        select {{ recent_period_key() }}
        union
        select {{ compile_time_month(0) }}
        union
        select {{ compile_time_month(28) }}
    ) c
),

-- 每个 (期, 门店) 在期末（或今天）的战区：无目标行门店的归属兜底。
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

target_levels as (
    select period, level, system_book, region_l1, region_name, branch_num,
           target_sale, target_delivery, target_outbound_amt, target_outbound_profit
    from target_store
    union all
    select period, level, system_book, region_l1, region_name, branch_num,
           target_sale, target_delivery, target_outbound_amt, target_outbound_profit
    from other_rows
),

-- 档案里出现过的每一个 (账套, 门店)。
stores as (
    select distinct system_book, branch_num::text as branch_num
    from {{ ref('dim_lemeng_branch') }}
    where branch_num is not null
),

untargeted as (
    select
        c.period,
        'store'::text as level,
        s.system_book,
        coalesce(r.region_l1, '__ALL__') as region_l1,
        coalesce(r.region_name, '__ALL__') as region_name,
        s.branch_num
    from calendar_days c
    cross join stores s
    left join region_at_end r
      on r.period = c.period
     and r.system_book = s.system_book
     and r.branch_num = s.branch_num
    where not exists (
        select 1
        from target_store t
        where t.period = c.period
          and t.system_book = s.system_book
          and t.branch_num = s.branch_num
    )
)

select
    {{ subject_org() }} as org,
    x.period,
    x.level,
    x.system_book,
    x.region_l1,
    x.region_name,
    x.branch_num,
    c.first_day,
    c.last_day,
    t.target_sale,
    t.target_delivery,
    t.target_outbound_amt,
    t.target_outbound_profit,
    (t.branch_num is not null) as has_target
from (
    select period, level, system_book, region_l1, region_name, branch_num from target_levels
    union all
    select period, level, system_book, region_l1, region_name, branch_num from untargeted
) x
join calendar_days c
  on c.period = x.period
left join target_levels t
  on t.period = x.period
 and t.level = x.level
 and t.system_book = x.system_book
 and t.region_l1 = x.region_l1
 and t.region_name = x.region_name
 and t.branch_num = x.branch_num
