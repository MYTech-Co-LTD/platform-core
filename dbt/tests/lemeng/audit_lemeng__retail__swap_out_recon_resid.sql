{{ config(tags=['audit']) }}
-- audit_lemeng__retail__swap_out_recon_resid.sql — `NO_ORDER_RETURN` 换货半边的**真值锚**（#3166）。
--
-- ★ 它钉什么：凡存在「实质换货单」（判别 S+T > 5.00、无赠行、S > 0；S=Σ(sale_money+分摊折扣)，
--   T=order_total_money —— **逐字镜像** l1_metrics.yml 两个组件的 NO_ORDER_RETURN 分支），
--   修正后的构件值必须与**外部真值**对得上。
--
-- ★ 真值来源两级（2026-12-05 阶段②，#3166）：
--   ① `recon_fact.source_*`（报表端点逐店快照，覆盖 2026-09-23 之后）——容差 **0.5 元**；
--   ② 快照缺席的历史日 ⇒ `stg_lemeng_item_sales` 店级汇总（**同一个报表端点** itemsales.find，
--      2024-11 起 763 天）。2026-12-05 实测二者**逐分等价**（15,290 店日、0 笔差异、最大 0.00）
--      ⇒ 可作历史真值。容差 **2.0 元**（一次多单时逐单折半的累积舍入；实测正常日 ≤0.30）。
--   ② 只覆盖**近 180 天**：更早的历史不设门槛（已知 2 个异常日 2025-08-12/08-29 见 issue
--      #3166 —— 均为 3120/173 同店的「大折扣换货」，报表按「实付−净额」计、半边式不吻合，
--      未经业务口径裁决前不扩规则；近 180 天内再出现同类即会被本审计抓到）。
--   ⚠️ ② 的 item_sales 真值**只判销售侧**：其净额侧被已知的退货覆盖缺口（#814）污染
--      （预演 14/26 天不符、最大 1747），与换货无关。净额侧仍只用 ① 的 recon 快照判。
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
-- 真值 ②：item_sales 店级汇总（仅补快照缺席的日子）
item_truth as (
    select
        cast(system_book as varchar) as sb,
        bizday,
        cast(branch_num as text)     as bn,
        cast(sum(sale_money) as numeric(20,2))                     as t_sale,
        cast(sum(sale_money) - sum(return_money) as numeric(20,2)) as t_net
    from {{ ref('stg_lemeng_item_sales') }}
    group by 1, 2, 3
),
truth as (
    select
        cast(f.system_book as varchar) as sb, f.bizday, cast(f.branch_num as text) as bn,
        cast(f.source_sale as numeric(20,2)) as t_sale,
        cast(f.source_net  as numeric(20,2)) as t_net,
        'recon' as src
    from {{ ref('recon_fact') }} f
    where f.source_sale is not null
    union all
    select it.sb, it.bizday, it.bn, it.t_sale, it.t_net, 'item_sales'
    from item_truth it
    where not exists (
        select 1 from {{ ref('recon_fact') }} f
         where cast(f.system_book as varchar) = it.sb and f.bizday = it.bizday
           and cast(f.branch_num as text) = it.bn and f.source_sale is not null
    )
),
-- 具名缺口：预聚合成 CTE 再 LEFT JOIN（原来是相关子查询——跨引擎计划会拒，
-- 且逐行重扫 recon_break；聚合后每店日一行）。cast 到 numeric(20,2) 同前。
named as (
    select
        cast(system_book as varchar) as sb,
        bizday,
        cast(branch_num as text)     as bn,
        cast(max(abs(diff::numeric(20,2))) as numeric(20,2)) as nb
    from {{ ref('recon_break') }}
    where control = 'caliber_net' and coalesce(reason_code, '') <> ''
    group by 1, 2, 3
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
        case when t.src = 'recon' then 0.5 else 2.0 end as tol,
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
    system_book, bizday, branch_num, orders, src,
    cur_sale::numeric(20,2) as platform_sale, src_sale::numeric(20,2) as source_sale,
    round(sale_resid, 2)    as sale_resid,
    cur_net::numeric(20,2)  as platform_net, src_net::numeric(20,2) as source_net,
    round(net_resid, 2)     as net_resid,
    round(tol, 2)           as tolerance,
    round(named_net_break, 2) as named_net_break,
    case when sale_resid > tol then 'sale_resid'
         when src = 'recon' and net_resid > tol
              and (named_net_break is null or named_net_break < net_resid) then 'net_resid_uncovered'
    end as violation
from checked
-- ⚠️ **净额侧只用 recon 快照判**（2026-12-05 预演实测）：item_sales 真值的净额会被**已知的
--    退货覆盖缺口**（#814，报表有退货、湖里没有）污染——近 180 天预演 14 天净额不符、最大
--    1747.44，与换货无关。销售侧不受影响（预演 0 失败、最大 1.10）。故历史日的真值锚
--    只钉**销售侧**；净额侧仍由 recon 快照 + 具名缺口豁免判。
where sale_resid > tol
   or (src = 'recon' and net_resid > tol and (named_net_break is null or named_net_break < net_resid))
