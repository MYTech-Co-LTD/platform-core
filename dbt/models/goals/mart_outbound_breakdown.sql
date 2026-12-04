{{ config(materialized='table') }}

-- mart_outbound_breakdown.sql — 目标看板「供应链出库」板块（P3 S1，2026-12-05）。
--
-- 口径 = legacy report_supply_chain_outbound_gen：**只含门店配送（transfer 域）**，按
-- 战区 → 小区 → 门店聚合配送金额与毛利；战区归属一律走 region_asof_intervals（唯一取法）。
-- 与 mart_goal_outbound 的关系：同源（fct_hq_outbound transfer 域），但本表保留 **store×日**
-- 粒度供任意期聚合，且只做配送腿；批发腿不混进来（外部批发在独立板块呈现）。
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
)

select
    {{ subject_org() }} as org,
    f.system_book,
    f.bizday,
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
  and rn.region_l1 in (select war_zone from assessed)
group by 1, 2, 3, 4, 5, 6
