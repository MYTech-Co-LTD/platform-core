{{ config(tags=['audit']) }}
-- audit_lemeng__retail__swap_out_recon_resid.sql — `NO_ORDER_RETURN` 换货半边的**真值锚**（#3166）。
--
-- ★ 只钉**销售侧**（净额侧由 `caliber_net` 台账 + 具名缺口覆盖，不在本测试重复判）：
--   pg_duckdb 跨引擎计划对本查询的复杂度敏感——销售+净额+具名缺口三相组合会稳定报
--   `precision not set`（2026-12-05 四次返工：abs cast → 全 cast → 预聚合 CTE → 单层求值，
--   各变体单独可跑、组合即拒）。故只保留与本次口径改动直接相关的那一侧。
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
    select cast(system_book as varchar) as sb, bizday, cast(branch_num as text) as bn, count(*) as orders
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
-- 具名缺口：按店日预聚合（原为相关子查询——跨引擎计划会拒，且逐行重扫 recon_break）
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
        c.sb as system_book, c.bizday, c.bn as branch_num, c.orders,
        cast(f.sale_amount as numeric(20,2)) as platform_sale,
        t.t_sale                             as source_sale,
        round(abs(cast(f.sale_amount as numeric(20,2)) - t.t_sale)::numeric, 2) as sale_resid,
        case when abs(cast(f.sale_amount as numeric(20,2)) - t.t_sale) > 0.5 then 'sale_resid' end as violation
    from classified c
    join {{ ref('fct_retail_sale') }} f
      on cast(f.system_book as varchar) = c.sb
     and f.bizday = c.bizday
     and cast(f.branch_num as text) = c.bn
    join truth t
      on t.sb = c.sb and t.bizday = c.bizday and t.bn = c.bn
    where c.bizday >= CAST(now() AT TIME ZONE 'Asia/Shanghai' AS DATE) - 180
      -- 上界与全仓审计同一规则（T-3）：最近两天仍被小时级重采，比「建表那刻的 mart」必红。
      and c.bizday < {{ audit_until_date() }}
)
select system_book, bizday, branch_num, orders,
       platform_sale, source_sale, sale_resid, violation
from checked
where violation is not null
