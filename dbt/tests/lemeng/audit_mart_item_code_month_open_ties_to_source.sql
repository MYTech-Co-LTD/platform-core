{{ config(tags=['audit']) }}
-- 近两个月增量与四条源事实**逐月相等**（1 分容差；身份键兜底不丢行 ⇒ 金额必须守恒）。
-- 与 `audit_mart_item_code_monthly_ties_to_source`（日档全史表）同一组判据，对象换成
-- `mart_item_code_month_open`，窗口换成它的近两个月。
--
-- 只比**已封版的月**（`period < sealed_period_cutoff()`）：增量模型每小时重建，读的是此刻的事实；
-- 上个月的最后几天在每月 1–2 号仍在小时级重采窗口里 ⇒ 那两天比上月必红。每月 3 号起上月自动纳入。
-- 1–2 号「跳过」由 `audit_mart_item_code_month_open_unsealed_deferral`（WARN）列出来——跳过 ≠ 通过。
with m as (
    select period,
           sum(sale_amount)::numeric(20,2) as sale_amount,
           sum(sale_profit)::numeric(20,2) as sale_profit,
           sum(out_amount)::numeric(20,2)  as out_amount,
           sum(out_profit)::numeric(20,2)  as out_profit
    from {{ ref('mart_item_code_month_open') }}
    where period >= {{ recent_period_key() }}
      and period < {{ sealed_period_cutoff() }}
    group by 1
),
sale as (
    select {{ month_key('bizday') }} as period, sum(net_amount)::numeric(20,2) as v
    from {{ ref('fct_retail_item_sale') }}
    where {{ month_key('bizday') }} >= {{ recent_period_key() }}
      and {{ month_key('bizday') }} < {{ sealed_period_cutoff() }}
      and bizday < {{ audit_until_date() }}
    group by 1
),
profit as (
    select {{ month_key('bizday') }} as period, sum(profit_money_no_coupon)::numeric(20,2) as v
    from {{ ref('fct_retail_item_profit') }}
    where {{ month_key('bizday') }} >= {{ recent_period_key() }}
      and {{ month_key('bizday') }} < {{ sealed_period_cutoff() }}
      and bizday < {{ audit_until_date() }}
    group by 1
),
outb as (
    select {{ month_key('bizday') }} as period,
           sum(r_net)::numeric(20,2)   as amt,
           sum(g_gross)::numeric(20,2) as prof
    from {{ ref('fct_transfer_item') }}
    where {{ month_key('bizday') }} >= {{ recent_period_key() }}
      and {{ month_key('bizday') }} < {{ sealed_period_cutoff() }}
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
