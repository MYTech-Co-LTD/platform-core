{{ config(tags=['audit']) }}
-- audit_lemeng__retail__swap_out_recon_resid.sql — `NO_ORDER_RETURN` 换货半边修正的**真值锚**（#3166，2026-12-05）。
--
-- ★ 它钉什么：凡存在「实质换货单」（判别式 S+T > 5.00 且无赠行，S=Σ(sale_money+分摊折扣)，
--   T=order_total_money；**逐字镜像** l1_metrics.yml 两个组件的 NO_ORDER_RETURN 分支——镜像即
--   测试）**且有对账源**（`recon_fact.source_sale` 非空）的 (账套, 日, 店)，修正后的构件值必须
--   与乐檬报表对得上：
--   ① **销售侧无条件**：|platform_sale − source_sale| ≤ 0.5 元（2026-12-05 真值：5 店日残差
--      0.13 / 0.09 / 0.04 / 0 / 0）。
--   ② **净额侧有豁免**：|platform_net − source_net| ≤ 0.5，**或**该店日存在已具名的
--      `caliber_net` 台账行且 |diff| ≥ 净额残差（残差被具名缺口覆盖 = 另一件事，如
--      64188/2026-09-24/87 的 `late_return_restatement` ≈ 197.85 退货覆盖缺口——那不是本
--      规则的问题，归 #814 线）。
--
-- ★ 为什么是「全史对账」（a1 族）而不是窗口族：对账源只覆盖 2026-09-23 之后，实质换货店日
--   （09-24 / 11-11 / 11-19 / 11-27 / 12-02）多数**超出窗口族 today−10** ⇒ 挂窗口族等于空转。
--   ref 的三张关系全是非增量（staging=view、recon_fact/recon_break=table），分族门禁允许。
--
-- ★ 部署时序（重要）：本审计在**构件重算之后**才有意义——合并后先跑 `fct_retail_sale`
--   重算（阶段①），本测试随即转绿；重算前它会红（旧构件值仍是整单冲减），那是**故意的**：
--   「审计红 ⇒ 必须去重算」比「审计绿但数值是错的」诚实。
--
-- ⚠️ 判别式是声明的镜像（同 swap_out_shape 头注）；两侧不同步会在本文件红。

with line_agg as (
    select
        system_book,
        bizday,
        branch_num,
        order_no,
        sum(sale_money + order_detail_share_discount) as s,
        max(order_total_money)                        as t_max,
        count(*) filter (where order_detail_std_price > 0 and abs(sale_money) > 0 and abs(quantity) > 0
            and abs(abs(discount_money) - order_detail_std_price * abs(quantity)) <= 0.02) as gift_lines
    from {{ ref('stg_lemeng_retail_order_line') }}
    where state = 'FINISHED'
      and order_transaction_type = 'NO_ORDER_RETURN'
    group by 1, 2, 3, 4
),
classified as (
    select system_book, bizday, branch_num,
           sum((s + t_max) / 2)  as d_sale,
           sum(s + t_max)        as d_net,
           count(*)              as orders
    from line_agg
    where s + t_max > 5.00
      and gift_lines = 0
      -- 域约束（阶段②，#3166）：S>0 且 |T| ≤ 0.1·S——大折扣换货（|T|/S≈0.21）不在已验证域，
      -- 报表按「实付−净额」计销售、半边式高估 ⇒ 不分类（维持全额冲减）。
      and s > 0
      and abs(t_max) <= 0.1 * s
    group by 1, 2, 3
),
checked as (
    select
        f.system_book, f.bizday, f.branch_num, c.orders,
        f.platform_sale::numeric(20,2) as cur_sale,
        f.source_sale::numeric(20,2)   as src_sale,
        f.platform_net::numeric(20,2)  as cur_net,
        f.source_net::numeric(20,2)    as src_net,
        abs(f.platform_sale - f.source_sale)                                        as sale_resid,
        abs(f.platform_net - f.source_net)                                          as net_resid,
        (select max(abs(b.diff)) from {{ ref('recon_break') }} b
          where cast(b.system_book as varchar) = cast(f.system_book as varchar)
            and b.bizday = f.bizday and b.branch_num = f.branch_num
            and b.control = 'caliber_net' and coalesce(b.reason_code, '') <> '')    as named_net_break
    from classified c
    join {{ ref('recon_fact') }} f
      on cast(f.system_book as varchar) = c.system_book
     and f.bizday = c.bizday
     and f.branch_num = c.branch_num
    where f.source_sale is not null
)
select
    system_book, bizday, branch_num, orders,
    cur_sale::numeric(20,2) as platform_sale, src_sale::numeric(20,2) as source_sale,
    round(sale_resid, 2)    as sale_resid,
    cur_net::numeric(20,2)  as platform_net, src_net::numeric(20,2) as source_net,
    round(net_resid, 2)     as net_resid,
    round(named_net_break, 2) as named_net_break,
    case when sale_resid > 0.5 then 'sale_resid'
         when net_resid > 0.5 and (named_net_break is null or named_net_break < net_resid) then 'net_resid_uncovered'
    end as violation
from checked
where sale_resid > 0.5
   or (net_resid > 0.5 and (named_net_break is null or named_net_break < net_resid))
