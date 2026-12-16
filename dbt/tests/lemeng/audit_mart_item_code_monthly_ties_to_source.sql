{{ config(tags=['audit']) }}
-- 只在 data.dbt_audit_goal 执行（2026-12-16 起打 audit 标签）：小时车道 item_sale 块建
-- `mart_item_code_month_open` 时会按 eager 间选把本条带进来（它的父节点含 fct_retail_item_sale），
-- 车道排除 tag:audit。全史对账不该每小时跑，也不该让车道的 dbt build 因它变红。
-- 集团商品月榜与四条源事实**逐月相等**（已封版月份，1 分容差）：
--   sale_amount  = Σ fct_retail_item_sale.net_amount
--   sale_profit  = Σ fct_retail_item_profit.profit_money_no_coupon
--   out_amount / out_profit = Σ fct_transfer_item.r_net / g_gross
-- 身份键兜底（#num:）不丢行 ⇒ 金额必须守恒；不等 = 聚合/join 掉行或重复。
with m as (
    select period,
           sum(sale_amount)::numeric(20,2) as sale_amount,
           sum(sale_profit)::numeric(20,2) as sale_profit,
           sum(out_amount)::numeric(20,2)  as out_amount,
           sum(out_profit)::numeric(20,2)  as out_profit
    from {{ ref('mart_item_code_monthly') }}
    where period < {{ sealed_period_cutoff() }}
    group by 1
),
sale as (
    select {{ month_key('bizday') }} as period, sum(net_amount)::numeric(20,2) as v
    from {{ ref('fct_retail_item_sale') }}
    where {{ month_key('bizday') }} < {{ sealed_period_cutoff() }}
      and bizday < {{ audit_until_date() }}
    group by 1
),
profit as (
    select {{ month_key('bizday') }} as period, sum(profit_money_no_coupon)::numeric(20,2) as v
    from {{ ref('fct_retail_item_profit') }}
    where {{ month_key('bizday') }} < {{ sealed_period_cutoff() }}
      and bizday < {{ audit_until_date() }}
    group by 1
),
outb as (
    select {{ month_key('bizday') }} as period,
           sum(r_net)::numeric(20,2)   as amt,
           sum(g_gross)::numeric(20,2) as prof
    from {{ ref('fct_transfer_item') }}
    where {{ month_key('bizday') }} < {{ sealed_period_cutoff() }}
      and bizday < {{ audit_until_date() }}
    group by 1
)
select m.period,
       m.sale_amount, s.v as src_sale_amount,
       m.sale_profit, p.v as src_sale_profit,
       m.out_amount, o.amt as src_out_amount,
       m.out_profit, o.prof as src_out_profit
from m
left join sale s on s.period = m.period
left join profit p on p.period = m.period
left join outb o on o.period = m.period
where abs(m.sale_amount - coalesce(s.v, 0)) > 0.01
   or abs(m.sale_profit - coalesce(p.v, 0)) > 0.01
   or abs(m.out_amount - coalesce(o.amt, 0)) > 0.01
   or abs(m.out_profit - coalesce(o.prof, 0)) > 0.01
union all
select null, null, null, null, null, null, null, null, null
where not exists (select 1 from m)
