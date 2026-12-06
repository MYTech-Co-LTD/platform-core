{{ config(materialized='table') }}

-- mart_item_code_monthly.sql — **集团商品月榜**的商品粒度事实（2026-12-06，P3 S2 合并口径）。
--
-- 为什么需要：原商品 TOP 榜按 `(system_book, item_num)` 分组——`item_num` 是**账套内编号**，
-- 两账套重叠的 1,909 个编号里商品名 100% 不同（实测 2026-12-06），按号合并会全部串号。
-- 商品维里跨账套共享的是 `item_code`（重叠 15,877，99.98% 同名），所以集团榜以 item_code 为身份键。
--
-- 口径：
--   · sale_amount  = Σ fct_retail_item_sale.net_amount（行级净额，≠ fct_retail_sale 的订单级净销售额）
--   · sale_profit  = Σ fct_retail_item_profit.profit_money_no_coupon
--   · out_amount   = Σ fct_transfer_item.r_net（总仓配送出库）
--   · out_profit   = Σ fct_transfer_item.g_gross
--   · brand_names  = 该商品**当月有数据**的账套品牌（熊喵鲜生 / 品品甜），顿号分隔
--
-- 身份键：`item_code` 优先；主数据里没有的商品（已删除/未登记）用 `#num:<item_num>` 兜底，
-- 名称显示「未登记商品 <item_num>」——**绝不因为查不到档案就丢行**（丢行 = 金额静默少）。
-- 两账套同一 item_code 合并为一行；品牌列保留「这个商品在哪些品牌卖过」。
--
-- 粒度：(period, item_code)。bizday = 当月 1 号，供报表期间窗口过滤复用既有机制。

with item_dim as (
    select system_book, item_num::varchar as item_num, item_code, item_name
    from {{ ref('dim_item_latest') }}
),

brand as (
    select system_book, brand_name
    from {{ ref('dim_brand') }}
),

-- 四条腿先各自聚合到 (月, 账套, 商品号)，再统一 pivot：商品号在不同 mart 里类型不同
-- （text / bigint / integer，2026-12-06 实测），这里一律 cast 成 varchar 再 join。
legs as (
    select
        {{ month_key('bizday') }} as period,
        system_book::varchar as system_book,
        item_num::varchar as item_num,
        'sale_amount'::varchar as measure,
        sum(net_amount)::numeric(20,4) as value
    from {{ ref('fct_retail_item_sale') }}
    group by 1, 2, 3

    union all
    select
        {{ month_key('bizday') }}, system_book::varchar, item_num::varchar, 'sale_profit',
        sum(profit_money_no_coupon)::numeric(20,4)
    from {{ ref('fct_retail_item_profit') }}
    group by 1, 2, 3

    union all
    select
        {{ month_key('bizday') }}, system_book::varchar, item_num::varchar, 'out_amount',
        sum(r_net)::numeric(20,4)
    from {{ ref('fct_transfer_item') }}
    group by 1, 2, 3

    union all
    select
        {{ month_key('bizday') }}, system_book::varchar, item_num::varchar, 'out_profit',
        sum(g_gross)::numeric(20,4)
    from {{ ref('fct_transfer_item') }}
    group by 1, 2, 3
),

joined as (
    select
        l.period,
        coalesce(nullif(d.item_code, ''), '#num:' || l.item_num) as item_code,
        coalesce(d.item_name, '未登记商品 ' || l.item_num)       as item_name,
        b.brand_name,
        l.measure,
        l.value
    from legs l
    left join item_dim d
      on d.system_book = l.system_book
     and d.item_num = l.item_num
    left join brand b
      on b.system_book = l.system_book
),

names as (
    select period, item_code, max(item_name) as item_name
    from joined
    group by 1, 2
),

brands as (
    select period, item_code, string_agg(brand_name, '、' order by brand_name) as brand_names
    from (select distinct period, item_code, brand_name from joined where brand_name is not null) x
    group by 1, 2
),

pivot as (
    select
        period,
        item_code,
        sum(case when measure = 'sale_amount' then value else 0 end)::numeric(20,4) as sale_amount,
        sum(case when measure = 'sale_profit' then value else 0 end)::numeric(20,4) as sale_profit,
        sum(case when measure = 'out_amount'  then value else 0 end)::numeric(20,4) as out_amount,
        sum(case when measure = 'out_profit'  then value else 0 end)::numeric(20,4) as out_profit
    from joined
    group by 1, 2
)

select
    {{ subject_org() }} as org,
    p.period,
    (p.period || '-01')::date as bizday,
    p.item_code,
    n.item_name,
    coalesce(b.brand_names, '—') as brand_names,
    p.sale_amount,
    p.sale_profit,
    p.out_amount,
    p.out_profit
from pivot p
left join names n
  on n.period = p.period and n.item_code = p.item_code
left join brands b
  on b.period = p.period and b.item_code = p.item_code
