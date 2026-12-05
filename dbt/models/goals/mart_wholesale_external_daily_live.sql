{{ config(materialized='table') }}

-- mart_wholesale_external_daily.sql — 目标看板「外部批发」板块（P3 S3，2026-12-05）。
--
-- 口径 = legacy report_wholesale_daily_gen 的 wholesale_ext：**3120 账套的批发域里、客户不是
-- 体系内门店**（品品甜/64188 与体系内门店批发都不算「外部」）。按业务日聚合出库金额与毛利。
-- 粒度：(system_book, bizday)。战区/门店归属对本板块无意义（客户是外部主体），不做 as-of。

select
    {{ subject_org() }} as org,
    f.system_book,
    f.bizday,
    sum(f.r_net)::numeric(20,4)   as wholesale_amount,
    sum(f.g_gross)::numeric(20,4) as wholesale_profit
from {{ ref('fct_hq_outbound') }} f
join {{ ref('dim_lemeng_client') }} dc
  on dc.system_book = f.system_book
 and dc.client_fid = f.client_fid
where f.domain = 'wholesale'
  and f.system_book = '3120'
  and dc.client_kind = '外部客户'
group by 1, 2, 3
