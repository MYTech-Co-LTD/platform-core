{{ config(materialized='table') }}

-- mart_outbound_category.sql — 目标看板「类别出库」的实际值（P3 S4，2026-12-05）。
--
-- 口径 = legacy report_category_summary_gen 的类别实际：**出库口径的品类分组**（水果/标品/耗材），
-- 与供应链板块同两条腿，只是把金额/毛利按商品类别拆开：
--   · delivery  = 总仓配送（fct_transfer_item = fct_hq_outbound transfer 域，3120）按商品；
--   · wholesale = 3120 发往体系内门店的批发（stg_lemeng_wholesale_out 行级），按商品。
--
-- 为什么能按商品拆（2026-12-05 真机逐分验证，2026-11）：
--   · 金额：行级 money 合计 = 单头总额（1,880,022.38，逐分相等）；
--   · 成本：行级**自身成本** = quantity × cost，合计与单头成本差 306.28（0.018%）——
--     来源是单位成本只留 8 位小数的舍入 + 1 张单的 306.00 单头调整。
--     这是行级真实成本，**不是**把单头成本分摊给商品（客户文档 01-01 明令禁止分摊）；
--     残差由 audit_mart_outbound_category_profit_residual 钉住（容差 0.1%）。
--   · 商品维按**流水账套**（3120）关联 dim_item_latest，匹配率 100%（金额口径）。
--
-- 不按考核战区过滤（legacy 类别板块用 scope_match，不是 is_assessed_war_zone）；
-- 品类目标是全公司口径（system_book=ALL），实际值同口径才可比。
-- 粒度：(period, category)。

with item_dim as (
    select system_book::varchar as system_book, item_num::varchar as item_num, category_group
    from {{ ref('dim_item_latest') }}
),

delivery as (
    select
        to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period,
        coalesce(di.category_group, '其他')            as category,
        sum(f.r_net)::numeric(20,4)                    as delivery_amount,
        sum(f.g_gross)::numeric(20,4)                  as delivery_profit
    from {{ ref('fct_transfer_item') }} f
    left join item_dim di
      on di.system_book = f.system_book::varchar
     and di.item_num = f.item_num::varchar
    where f.system_book::text = '3120'
    group by 1, 2
),

wholesale_returns as (
    select
        to_char(date_trunc('month', r.bizday), 'YYYY-MM') as period,
        coalesce(di.category_group, '其他')               as category,
        sum(r.return_detail_money)::numeric(20,4)        as amount,
        sum(r.return_detail_cost_money)::numeric(20,4)   as cost
    from {{ ref('stg_lemeng_wholesale_return') }} r
    join {{ ref('dim_lemeng_client') }} dc
      on dc.system_book = r.system_book
     and dc.client_fid = r.client_fid
    left join item_dim di
      on di.system_book = r.system_book::varchar
     and di.item_num = r.item_num::varchar
    where r.system_book::text = '3120'
      and dc.client_kind = '体系内门店'
    group by 1, 2
),

-- 行级自身成本：quantity(14,6) × cost(18,8) 在 DuckDB 里会按 DECIMAL(18) 中间态溢出
-- （2026-12-05 实测 Out of Range）⇒ 先把数量放大到 decimal(20,6)，乘积落 numeric(20,4)。
wholesale as (
    select
        to_char(date_trunc('month', w.bizday), 'YYYY-MM') as period,
        coalesce(di.category_group, '其他')              as category,
        sum(w.money)::numeric(20,4)                      as gross_amount,
        sum(cast(cast(w.quantity as decimal(20,6)) * cast(w.cost as decimal(18,8)) as numeric(20,4))) as gross_cost
    from {{ ref('stg_lemeng_wholesale_out') }} w
    join {{ ref('dim_lemeng_client') }} dc
      on dc.system_book = w.system_book
     and dc.client_fid = w.client_fid
    left join item_dim di
      on di.system_book = w.system_book::varchar
     and di.item_num = w.item_num::varchar
    where w.state_code = 3
      and w.system_book::text = '3120'
      and dc.client_kind = '体系内门店'
    group by 1, 2
)

select
    {{ subject_org() }} as org,
    coalesce(d.period, w.period)                                       as period,
    coalesce(d.category, w.category)                                   as category,
    coalesce(d.delivery_amount, 0)::numeric(20,4)                      as delivery_amount,
    coalesce(d.delivery_profit, 0)::numeric(20,4)                      as delivery_profit,
    (coalesce(w.gross_amount, 0) - coalesce(r.amount, 0))::numeric(20,4)     as wholesale_amount,
    (coalesce(w.gross_cost, 0) - coalesce(r.cost, 0))::numeric(20,4)         as wholesale_cost
from delivery d
full outer join wholesale w
  on d.period = w.period and d.category = w.category
left join wholesale_returns r
  on r.period = coalesce(d.period, w.period) and r.category = coalesce(d.category, w.category)
