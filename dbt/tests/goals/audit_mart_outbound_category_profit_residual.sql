-- 批发腿品类成本的残差（已结束月份）：行级自身成本（quantity × cost）合计 与 单头成本合计
-- 之差，必须 ≤ 单头成本的 0.1%。2026-11 实测 306.28 / 1,676,810 = 0.018%
-- （单位成本 8 位小数的舍入 + 1 张单的 306.00 单头调整）。残差变大 = 行级成本口径漂移。
--
-- ⚠️ 上界过滤必须落在**内层**（2026-12-05 真机）：外层 select 列表里的别名 `period` 在同一条
-- 语句的 where 里不可见（PG：column "period" does not exist）。
with cat as (
    select period, sum(wholesale_amount)::numeric(20,2) w_amt, sum(wholesale_cost)::numeric(20,2) w_cost
    from {{ ref('mart_outbound_category') }}
    where period < {{ month_key(shanghai_today()) }}
    group by 1
),
hdr as (
    select period, sum(cm)::numeric(20,2) as header_cost
    from (
        select {{ month_key('w.bizday') }} as period,
               w.order_no,
               max(w.cost_money)           as cm
        from {{ ref('stg_lemeng_wholesale_out') }} w
        join {{ ref('dim_lemeng_client') }} dc
          on dc.system_book = w.system_book and dc.client_fid = w.client_fid
        where w.state_code = 3 and w.system_book::text = '3120' and dc.client_kind = '体系内门店'
          and {{ month_key('w.bizday') }} < {{ month_key(shanghai_today()) }}
        group by 1, 2
    ) w
    group by 1
)
select c.period, c.w_cost, h.header_cost, c.w_cost - h.header_cost as residual
from cat c
join hdr h on h.period = c.period
where abs(c.w_cost - h.header_cost) > h.header_cost * 0.001
