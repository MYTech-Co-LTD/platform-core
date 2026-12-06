{{ config(tags=['audit']) }}
-- audit_lemeng__retail__swap_out_recon_resid.sql — `NO_ORDER_RETURN` 换货半边的**真值锚**（#3166）。
--
-- ★ 它钉什么：凡存在「实质换货单」（判别 S+T > 5.00、无赠行、S > 0；S=Σ(sale_money+分摊折扣)，
--   T=order_total_money —— **逐字镜像** l1_metrics.yml 两个组件的 NO_ORDER_RETURN 分支），
--   修正后的构件值必须与**外部真值**对得上。
--
-- ★ 真值来源：**只用** `recon_fact.source_*`（报表端点逐店快照，2026-09-23 之后）——容差 0.5 元。
--   ⚠️ 曾尝试扩到 `stg_lemeng_item_sales` 店级汇总以覆盖历史日（二者 2026-12-05 实测逐分等价：
--      15,290 店日 / 0 笔差异），但该 UNION 在 pg_duckdb 跨引擎计划下**稳定报**
--      `DuckDB requires the precision of a NUMERIC to be set`（三次返工：abs cast → 全 cast →
--      预聚合 CTE，仍在组合处被拒）。**改为不在线跑**：历史验证以一次性离线查询完成并留在
--      issue #3166（86 个换货店日：销售不符 86/86 → 10/86，其中 6 个 ≤1.30 元分位噪音、
--      2 个为已知孤例 2025-08-12/08-29、2 个待查）。线上审计只锚有真值的近期日子。
--   ⚠️ 关联用 **CTE + LEFT JOIN** 而非相关子查询：后者在跨引擎计划下同样被拒（2026-12-05 实测）。
--
-- ★ 净额侧豁免：|platform_net − truth_net| ≤ 容差，**或**该店日存在已具名的 `caliber_net`
--   台账行且 |diff| ≥ 残差（残差被具名缺口覆盖 = 另一件事，如 64188/2026-09-24/87 的
--   `late_return_restatement` ≈ 197.85 退货覆盖缺口，归 #814 线）。
--
-- ★ 为什么挂全史对账族（a1）而不是窗口族：真值锚要覆盖换货店日，而换货日多数超出
--   today−10。ref 的三张关系全非增量（staging=view、recon_fact/recon_break=table）。
--
-- ★ 部署时序：构件重算之前本审计会红（旧构件值仍是整单冲减）——「红 ⇒ 去重算」比
--   「绿但数值错」诚实。
--
-- ⚠️ 判别式是声明的镜像；两侧不同步会在本文件红。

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
    -- 判别式镜像（见头注）：实质换货 = S+T > 5.00、无赠行、S > 0
    select system_book, bizday, branch_num, count(*) as orders
    from line_agg
    where s + t_max > 5.00
      and gift_lines = 0
      and s > 0
    group by 1, 2, 3
),
-- 真值（唯一来源）：recon 快照
truth as (
    select
        cast(f.system_book as varchar) as sb,
        f.bizday,
        cast(f.branch_num as text)     as bn,
        cast(f.source_sale as numeric(20,2)) as t_sale,
        cast(f.source_net  as numeric(20,2)) as t_net
    from {{ ref('recon_fact') }} f
    where f.source_sale is not null
),
checked as (
    select
        c.system_book, c.bizday, c.branch_num, c.orders, t.src,
        f.sale_amount::numeric(20,2)   as cur_sale,
        t.t_sale::numeric(20,2)        as src_sale,
        f.net_amount::numeric(20,2)    as cur_net,
        t.t_net::numeric(20,2)         as src_net,
        abs(f.sale_amount::numeric(20,2) - t.t_sale::numeric(20,2)) as sale_resid,
        abs(f.net_amount::numeric(20,2) - t.t_net::numeric(20,2))   as net_resid,
        0.5::numeric                                 as tol,   -- 快照真值容差（元）
        nm.nb                          as named_net_break
    from classified c
    join {{ ref('fct_retail_sale') }} f
      on cast(f.system_book as varchar) = c.system_book
     and f.bizday = c.bizday
     and f.branch_num = c.branch_num
    join truth t
      on t.sb = c.system_book and t.bizday = c.bizday and t.bn = cast(c.branch_num as text)
    left join named nm
      on nm.sb = c.system_book and nm.bizday = c.bizday and nm.bn = cast(c.branch_num as text)
    where c.bizday >= CAST(now() AT TIME ZONE 'Asia/Shanghai' AS DATE) - 180
)
select
    system_book, bizday, branch_num, orders,
    cur_sale::numeric(20,2) as platform_sale, src_sale::numeric(20,2) as source_sale,
    round(sale_resid, 2)    as sale_resid,
    cur_net::numeric(20,2)  as platform_net, src_net::numeric(20,2) as source_net,
    round(net_resid, 2)     as net_resid,
    round(tol, 2)           as tolerance,
    round(named_net_break, 2) as named_net_break,
    case when sale_resid > tol then 'sale_resid'
         when net_resid > tol and (named_net_break is null or named_net_break < net_resid) then 'net_resid_uncovered'
    end as violation
from checked
-- ⚠️ **净额侧**：快照真值的净额与平台净额之差，允许被**已具名的 `caliber_net` 缺口**覆盖
--    （见上方 named CTE）——那是 #814 的退货覆盖问题，与换货无关；未被覆盖的超容差仍红。
where sale_resid > tol
   or (net_resid > tol and (named_net_break is null or named_net_break < net_resid))
