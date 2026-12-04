{{ config(materialized='table') }}

-- mart_goal_outbound.sql — 目标看板的「自有配送 + 批发客户为战区门店」出库面（P1a，2026-12-04）。
--
-- 口径（2026-11 对账后定案，spec 2026-12-04-goal-dashboard-parity-phase1-design.md）：
--   · 配送腿 = 3120 transfer（自有门店配送）；
--   · 批发腿 = 64188 wholesale 且客户是「体系内门店」（dim_lemeng_client.client_kind）；
--     按客户归属门店/战区下钻，**不按 branch_num=99**；
--   · outbound_amt = delivery_amount + wholesale_amount；
--     outbound_profit = delivery_profit + wholesale_profit。
--
-- 战区归属：一律走 region_asof_intervals（as-of），禁止最新快照。
-- 粒度：(period, system_book, region_l1, region_name, branch_num)。
-- 本模型只做聚合，不新建原始事实。

with intervals as (
    {{ region_asof_intervals(ref('dim_lemeng_branch')) }}
),

region_names as (
    select system_book, region_id, region_l1, region_name
    from {{ ref('dim_region') }}
),

delivery as (
    select
        to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period,
        f.system_book,
        rn.region_l1,
        rn.region_name,
        f.branch_num::varchar as branch_num,
        sum(f.r_net)::numeric(20,4)   as delivery_amount,
        sum(f.g_gross)::numeric(20,4) as delivery_profit
    from {{ ref('fct_hq_outbound') }} f
    join intervals i
      on i.system_book = f.system_book
     and i.branch_num = f.branch_num
     and f.bizday >= i.valid_from
     and (i.valid_to is null or f.bizday < i.valid_to)
    left join region_names rn
      on rn.system_book = f.system_book
     and rn.region_id = i.region_id
    where f.domain = 'transfer'
      and f.system_book = '3120'
    group by 1, 2, 3, 4, 5
),

wholesale as (
    select
        to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period,
        dc.home_system_book as system_book,
        rn.region_l1,
        rn.region_name,
        dc.home_branch_num::varchar as branch_num,
        sum(f.r_net)::numeric(20,4)   as wholesale_amount,
        sum(f.g_gross)::numeric(20,4) as wholesale_profit
    from {{ ref('fct_hq_outbound') }} f
    join {{ ref('dim_lemeng_client') }} dc
      on dc.system_book = f.system_book
     and dc.client_fid = f.client_fid
    join intervals i
      on i.system_book = dc.home_system_book
     and i.branch_num = dc.home_branch_num
     and f.bizday >= i.valid_from
     and (i.valid_to is null or f.bizday < i.valid_to)
    left join region_names rn
      on rn.system_book = dc.home_system_book
     and rn.region_id = i.region_id
    where f.domain = 'wholesale'
      and dc.client_kind = '体系内门店'
    group by 1, 2, 3, 4, 5
)

select
    coalesce(d.period, w.period)                 as period,
    coalesce(d.system_book, w.system_book)       as system_book,
    coalesce(d.region_l1, w.region_l1)           as region_l1,
    coalesce(d.region_name, w.region_name)       as region_name,
    coalesce(d.branch_num, w.branch_num)         as branch_num,
    coalesce(d.delivery_amount, 0)               as delivery_amount,
    coalesce(d.delivery_profit, 0)               as delivery_profit,
    coalesce(w.wholesale_amount, 0)              as wholesale_amount,
    coalesce(w.wholesale_profit, 0)              as wholesale_profit
from delivery d
full outer join wholesale w
  on d.period = w.period
 and d.system_book = w.system_book
 and d.region_l1 is not distinct from w.region_l1
 and d.region_name is not distinct from w.region_name
 and d.branch_num = w.branch_num
