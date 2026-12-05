-- 类别实际值必须**恰好覆盖**两条腿（已结束月份，1 分容差）：
--   · 配送腿 Σ = fct_transfer_item（3120）；
--   · 批发腿 Σ + 退货 = stg_lemeng_wholesale_out 行级 money（3120、审核态、体系内门店）。
-- 按品类拆分不得丢行、不得重复计。
with cat as (
    select period,
           sum(delivery_amount)::numeric(20,2) d_cat,
           sum(wholesale_amount)::numeric(20,2)  w_cat
    from {{ ref('mart_outbound_category') }}
    where period < to_char({{ shanghai_today() }}, 'YYYY-MM')
    group by 1
),
dlv as (
    select to_char(date_trunc('month', bizday), 'YYYY-MM') as period, sum(r_net)::numeric(20,2) d_src
    from {{ ref('fct_transfer_item') }}
    where system_book::text = '3120'
      and to_char(date_trunc('month', bizday), 'YYYY-MM') < to_char({{ shanghai_today() }}, 'YYYY-MM')
    group by 1
),
ws as (
    select to_char(date_trunc('month', w.bizday), 'YYYY-MM') as period, sum(w.money)::numeric(20,2) w_src
    from {{ ref('stg_lemeng_wholesale_out') }} w
    join {{ ref('dim_lemeng_client') }} dc
      on dc.system_book = w.system_book and dc.client_fid = w.client_fid
    where w.state_code = 3 and w.system_book::text = '3120' and dc.client_kind = '体系内门店'
      and to_char(date_trunc('month', w.bizday), 'YYYY-MM') < to_char({{ shanghai_today() }}, 'YYYY-MM')
    group by 1
)
select c.period, c.d_cat, d.d_src, c.w_cat, s.w_src
from cat c
left join dlv d on d.period = c.period
left join ws s on s.period = c.period
where abs(c.d_cat - coalesce(d.d_src, 0)) > 0.01
   -- 批发腿是「行级金额 − 退货」；退货在 D03 A 阶段恒空集，若将来有退货，这里会红 ⇒ 届时把退货并进来再比
   or abs(c.w_cat - coalesce(s.w_src, 0)) > 0.01
