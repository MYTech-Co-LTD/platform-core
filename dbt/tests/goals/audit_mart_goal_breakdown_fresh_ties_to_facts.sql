-- audit_mart_goal_breakdown_fresh_ties_to_facts — 现算视图与事实表**逐店对账**
-- （spec 2026-12-16-goal-live-compute-design.md §6）。证明「骨架 ⨝ 事实」的关联键没丢行、没重复、窗口没算错：
--   A 销售：Σ fct_retail_sale.net_amount（期初 ≤ bizday < 参考日） = 视图 sale_actual − 当日销售
--   B 配送：Σ fct_branch_indicator.transfer_money（同窗口）        = 视图 delivery_actual − 当日配送
--   C 参考日当天（只比**已结束**的期）：Σ 参考日 = 视图当日值
--   D 出库毛利：Σ mart_goal_outbound（配送毛利 + 批发毛利）        = 视图 outbound_profit_actual
--   E 参考日（只比已结束的期）：视图的 sale_data_day / delivery_data_day = 事实侧按视图同式推出的参考日
-- 容差 1 分。参考日与视图同式：该事实表在期内、不晚于 min(今天, 期末) 的**最新有数日**，按期唯一。
--
-- 为什么 A/B 不含参考日、C/E 只比已结束的期：视图与事实侧是**两次**扫描，各有各的快照；
-- 零售 tick 每 10 分钟重写当天行，两次扫描之间撞上一次提交就会差出一截。开着的期参考日就是今天 ⇒
-- 两侧都不含它 ⇒ 不跟 tick 赛跑（同 tests/lemeng 的 audit_until_date 惯例——那边的守卫只扫 tests/lemeng，
-- 本条按同一精神写）。开着的期的「今天至今」由守恒审计（Σ门店当日 = 合计当日）+ 真机验收覆盖。
--
-- 只比考核战区内的门店（视图的 store 行本来就只出这些门店）与**近期**的期（period ≥ 上月，与视图同一个
-- 下界：骨架里躺着全部目标期，最早到 2026-07，而现算视图不服务它们——不设下界会把旧期误判成丢行，
-- 2026-12-16 执行器首跑实测误红 1,789 行）。
-- 末尾两支是空转守卫：事实侧一行都没有 ⇒ 红，不许静默通过。
with assessed as (
    select war_zone from {{ ref('dim_goal_assessed_war_zone') }}
),

sk as (
    select s.period, s.system_book, s.branch_num
    from {{ ref('mart_goal_breakdown_skeleton') }} s
    where s.level = 'store'
      and s.period >= {{ recent_period_key() }}
      and s.region_l1 in (select war_zone from assessed)
),

cal as (
    select distinct s.period, k.first_day, k.last_day,
           least(k.last_day, {{ shanghai_today() }}) as ref_upper
    from {{ ref('mart_goal_breakdown_skeleton') }} k
    join sk s on s.period = k.period
),

v as (
    select period, system_book, branch_num,
           sale_actual, daily_sale_actual, delivery_actual, daily_delivery_actual,
           outbound_profit_actual
    from {{ ref('mart_goal_breakdown_fresh') }}
    where level = 'store'
),

days_v as (
    select period, sale_data_day, delivery_data_day
    from {{ ref('mart_goal_breakdown_fresh') }}
    where level = 'total'
),

sale_by_day as (
    select c.period, f.bizday, f.system_book, f.branch_num::varchar as branch_num,
           sum(f.net_amount) as amt
    from cal c
    join {{ ref('fct_retail_sale') }} f
      on f.bizday >= c.first_day
     and f.bizday <= c.ref_upper
    group by 1, 2, 3, 4
),

-- 参考日按期取**全表**的最新有数日（与视图同式：不按考核战区过滤）。
sale_ref as (
    select period, max(bizday) as day
    from sale_by_day
    group by 1
),

sale as (
    select d.period, d.system_book, d.branch_num,
           sum(d.amt) filter (where d.bizday < r.day) as before_ref,
           sum(d.amt) filter (where d.bizday = r.day) as on_ref
    from sale_by_day d
    join sale_ref r
      on r.period = d.period
    join sk s
      on s.period = d.period
     and s.system_book = d.system_book
     and s.branch_num = d.branch_num
    group by 1, 2, 3
),

delivery_by_day as (
    select c.period, f.bizday, f.system_book, f.branch_num::varchar as branch_num,
           sum(f.transfer_money) as amt
    from cal c
    join {{ ref('fct_branch_indicator') }} f
      on f.bizday >= c.first_day
     and f.bizday <= c.ref_upper
    group by 1, 2, 3, 4
),

delivery_ref as (
    select period, max(bizday) as day
    from delivery_by_day
    group by 1
),

delivery as (
    select d.period, d.system_book, d.branch_num,
           sum(d.amt) filter (where d.bizday < r.day) as before_ref,
           sum(d.amt) filter (where d.bizday = r.day) as on_ref
    from delivery_by_day d
    join delivery_ref r
      on r.period = d.period
    join sk s
      on s.period = d.period
     and s.system_book = d.system_book
     and s.branch_num = d.branch_num
    group by 1, 2, 3
),

-- 出库毛利的事实侧同样只取考核战区内的门店（mart_goal_outbound 不过滤考核战区）。
outbound as (
    select o.period, o.system_book, o.branch_num,
           sum(o.delivery_profit + o.wholesale_profit) as profit
    from {{ ref('mart_goal_outbound') }} o
    join sk s
      on s.period = o.period
     and s.system_book = o.system_book
     and s.branch_num = o.branch_num
    where o.period >= {{ recent_period_key() }}
    group by 1, 2, 3
),

a as (
    select v.period, v.system_book, v.branch_num,
           (v.sale_actual - coalesce(v.daily_sale_actual, 0))::text as view_value, s.before_ref::text as fact_value
    from v
    full outer join sale s
      on s.period = v.period and s.system_book = v.system_book and s.branch_num = v.branch_num
    where abs(coalesce(v.sale_actual, 0) - coalesce(v.daily_sale_actual, 0) - coalesce(s.before_ref, 0)) > 0.01
),

b as (
    select v.period, v.system_book, v.branch_num,
           (v.delivery_actual - coalesce(v.daily_delivery_actual, 0))::text as view_value, d.before_ref::text as fact_value
    from v
    full outer join delivery d
      on d.period = v.period and d.system_book = v.system_book and d.branch_num = v.branch_num
    where abs(coalesce(v.delivery_actual, 0) - coalesce(v.daily_delivery_actual, 0) - coalesce(d.before_ref, 0)) > 0.01
),

c as (
    select v.period, v.system_book, v.branch_num,
           v.daily_sale_actual::text as view_value, s.on_ref::text as fact_value
    from v
    join sale s
      on s.period = v.period and s.system_book = v.system_book and s.branch_num = v.branch_num
    join cal k
      on k.period = v.period
    where k.last_day < {{ shanghai_today() }}
      and abs(coalesce(v.daily_sale_actual, 0) - coalesce(s.on_ref, 0)) > 0.01
),

d as (
    select v.period, v.system_book, v.branch_num,
           v.outbound_profit_actual::text as view_value, o.profit::text as fact_value
    from v
    full outer join outbound o
      on o.period = v.period and o.system_book = v.system_book and o.branch_num = v.branch_num
    where abs(coalesce(v.outbound_profit_actual, 0) - coalesce(o.profit, 0)) > 0.01
),

e_sale as (
    select dv.period, null::text as system_book, null::text as branch_num,
           dv.sale_data_day::text as view_value, r.day::text as fact_value
    from days_v dv
    join cal k
      on k.period = dv.period
    left join sale_ref r
      on r.period = dv.period
    where k.last_day < {{ shanghai_today() }}
      and dv.sale_data_day is distinct from r.day
),

e_delivery as (
    select dv.period, null::text as system_book, null::text as branch_num,
           dv.delivery_data_day::text as view_value, r.day::text as fact_value
    from days_v dv
    join cal k
      on k.period = dv.period
    left join delivery_ref r
      on r.period = dv.period
    where k.last_day < {{ shanghai_today() }}
      and dv.delivery_data_day is distinct from r.day
)

select 'sale_before_ref' as check_name, * from a
union all
select 'delivery_before_ref', * from b
union all
select 'sale_on_ref_closed_period', * from c
union all
select 'outbound_profit', * from d
union all
select 'sale_ref_day_closed_period', * from e_sale
union all
select 'delivery_ref_day_closed_period', * from e_delivery
union all
select 'EMPTY_FACT_SALE', null, null, null, '0', '0'
where not exists (select 1 from sale)
union all
select 'EMPTY_FACT_DELIVERY', null, null, null, '0', '0'
where not exists (select 1 from delivery)
