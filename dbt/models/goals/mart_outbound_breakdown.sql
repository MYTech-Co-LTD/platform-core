{{ config(materialized='table') }}

-- mart_outbound_breakdown.sql — 目标看板「供应链出库」板块（P3 S1，2026-12-05；口径订正 2026-12-05）。
--
-- 口径 = legacy report_supply_chain_outbound_gen：**两本账套的门店配送 + 3120 发往体系内门店的批发**，
-- 与主树的「配送金额/出库毛利」同源（mart_goal_outbound 的两条腿）。首版只取了 3120 的 transfer 腿，
-- 少算 64188 整本账（2026-11 实测：金额 −188 万 / 毛利 −20.3 万）——那条腿在乐檬指标口径里就是
-- 64188 门店的「配送金额」（wholesale 域、客户为体系内门店、按客户归属门店落到 store）。
--
-- 两条腿：
--   · delivery  = fct_hq_outbound transfer 域（3120 自有门店配送），金额/毛利；
--   · internal  = fct_hq_outbound wholesale 域且客户 client_kind='体系内门店'，
--                 归属到客户的主门店（home_system_book / home_branch_num）。
-- 战区归属：一律 region_asof_intervals（as-of，唯一取法），按事实日。只保留考核战区。
-- 外部批发（客户不是体系内门店）**不进本表**，由「外部批发」板块单独呈现，两边不重复计。
-- 粒度：(system_book, bizday, region_l1, region_name, branch_num)。

with intervals as (
    {{ region_asof_intervals(ref('dim_lemeng_branch')) }}
),

region_names as (
    select system_book, region_id, region_l1, region_name
    from {{ ref('dim_region') }}
),

assessed as (
    select war_zone from {{ ref('dim_goal_assessed_war_zone') }}
),

delivery as (
    select
        f.system_book::varchar                                 as system_book,
        f.bizday,
        f.branch_num::varchar                                  as branch_num,
        rn.region_l1,
        rn.region_name,
        sum(f.r_net)::numeric(20,4)                            as delivery_amount,
        sum(f.g_gross)::numeric(20,4)                          as delivery_profit
    from {{ ref('fct_hq_outbound') }} f
    join intervals i
      on i.system_book = f.system_book
     and i.branch_num = f.branch_num
     and f.bizday >= i.valid_from
     and (i.valid_to is null or f.bizday < i.valid_to)
    join region_names rn
      on rn.system_book = f.system_book
     and rn.region_id = i.region_id
    where f.domain = 'transfer'
      and f.system_book = '3120'
      and rn.region_l1 in (select war_zone from assessed)
    group by 1, 2, 3, 4, 5
),

internal_wholesale as (
    select
        dc.home_system_book::varchar                           as system_book,
        f.bizday,
        dc.home_branch_num::varchar                            as branch_num,
        rn.region_l1,
        rn.region_name,
        sum(f.r_net)::numeric(20,4)                            as internal_amount,
        sum(f.g_gross)::numeric(20,4)                          as internal_profit
    from {{ ref('fct_hq_outbound') }} f
    join {{ ref('dim_lemeng_client') }} dc
      on dc.system_book = f.system_book
     and dc.client_fid = f.client_fid
    join intervals i
      on i.system_book = dc.home_system_book
     and i.branch_num = dc.home_branch_num
     and f.bizday >= i.valid_from
     and (i.valid_to is null or f.bizday < i.valid_to)
    join region_names rn
      on rn.system_book = dc.home_system_book
     and rn.region_id = i.region_id
    where f.domain = 'wholesale'
      and dc.client_kind = '体系内门店'
      and rn.region_l1 in (select war_zone from assessed)
    group by 1, 2, 3, 4, 5
)

select
    {{ subject_org() }} as org,
    coalesce(d.system_book, w.system_book)       as system_book,
    coalesce(d.bizday, w.bizday)                 as bizday,
    coalesce(d.region_l1, w.region_l1)           as region_l1,
    coalesce(d.region_name, w.region_name)       as region_name,
    coalesce(d.branch_num, w.branch_num)         as branch_num,
    coalesce(d.delivery_amount, 0)               as delivery_amount,
    coalesce(d.delivery_profit, 0)               as delivery_profit,
    coalesce(w.internal_amount, 0)               as internal_amount,
    coalesce(w.internal_profit, 0)               as internal_profit
from delivery d
full outer join internal_wholesale w
  on d.bizday = w.bizday
 and d.system_book = w.system_book
 and d.region_l1 is not distinct from w.region_l1
 and d.region_name is not distinct from w.region_name
 and d.branch_num = w.branch_num
