{{ config(tags=['audit']) }}
-- audit_lemeng__retail__swap_out_shape.sql — `NO_ORDER_RETURN` 换货分类的**形状守卫**（#3166，2026-12-05）。
--
-- ★ 背景见 `audit_lemeng__retail__swap_out_recon_resid.sql` 头注（同一缺陷的两道护栏：
--   本文件守「**被分类的单必须形状干净**」，那边守「**分类后的数值必须对得上报表**」）。
--
-- 判别式（**逐字镜像** `l1_metrics.yml` `sale_amount@order` / `return_amount@order` 的
-- NO_ORDER_RETURN 分支——镜像即测试：两处不同步会在这里红，这正是目的。唯一事实源是声明）：
--   一张 FINISHED 的 NO_ORDER_RETURN 单，S = Σ(sale_money + order_detail_share_discount)，
--   T = order_total_money；**实质换货** ⇔ S + T > 5.00 且 **无赠品行**（S+T 为负 = 退款主导，维持全额冲减）
--   （赠品判别式同 #908 的绝对值形态）。
--
-- 本文件钉三条（2026-12-05 全史实测：209 张实质换货单全满足）：
--   ① 无负行额行（`sale_money < 0`）——半边拆分假定行额同向；出现负行 ⇒ 形状超出已验证域。
--   ② `order_total_money` 单内单值（min = max）——它是**订单级**字段的逐行冗余，不一致 = 上游异常。
--   ③ S > 0——全负行额的单不是「退货+换出」，是别的形态（人工判）。
--   ④ **域外计数**（阶段②，#3166）：实质单但 |T| > 0.1·S（大折扣换货）⇒ 不分类、且**近期 90 天**
--      内出现即红——这类形状未经真值验证（报表按「实付−净额」计销售，半边式高估）。
-- 命中任一条 ⇒ 判红交人（①②③ 全史；④ 只看近 90 天，历史已知的 4 天在窗口外）。
--
-- ⚠️ 含赠行的实质单（2026-12-05 实测 3 张，全在 2026-09 前）**不分类**（维持旧全额冲减行为），
--    本文件不数它们——真值锚那边也覆盖不到（无对账源）。新出现的含赠行实质单要不要入口径，
--    是口径问题，走 issue，不走静默。

with line_agg as (
    select
        system_book,
        bizday,
        branch_num,
        order_no,
        sum(sale_money + order_detail_share_discount) as s,
        max(order_total_money)                        as t_max,
        min(order_total_money)                        as t_min,
        sum(sale_money)                               as s_raw,
        count(*)                                      as n_lines,
        count(*) filter (where sale_money < 0)        as neg_lines,
        count(*) filter (where order_detail_std_price > 0 and abs(sale_money) > 0 and abs(quantity) > 0
            and abs(abs(discount_money) - order_detail_std_price * abs(quantity)) <= 0.02) as gift_lines
    from {{ ref('stg_lemeng_retail_order_line') }}
    where state = 'FINISHED'
      and order_transaction_type = 'NO_ORDER_RETURN'
    group by 1, 2, 3, 4
),
classified as (
    -- 判别式镜像（见头注）：实质换货 = S+T > 5.00 且无赠品行
    select *
    from line_agg
    where s + t_max > 5.00
      and gift_lines = 0
      -- 域约束（阶段②，#3166）：S>0 且 |T| ≤ 0.1·S——大折扣换货（|T|/S≈0.21）不在已验证域，
      -- 报表按「实付−净额」计销售、半边式高估 ⇒ 不分类（维持全额冲减）。
      and s > 0
      and abs(t_max) <= 0.1 * s
)
select
    system_book, bizday, branch_num, order_no,
    s::numeric(20,2)      as s,
    t_max::numeric(20,2)  as t_max,
    t_min::numeric(20,2)  as t_min,
    neg_lines,
    n_lines,
    case when neg_lines > 0 then 'neg_lines'
         when t_min <> t_max then 'total_inconsistent'
         when s <= 0 then 's_nonpositive'
    end as violation
from classified
where neg_lines > 0 or t_min <> t_max or s <= 0

union all
-- ④ 域外计数（#3166 阶段②）：近期 90 天内出现「大折扣换货」（实质单但 |T| > 0.1·S）
--    ⇒ 红。这类形状未经真值验证（报表按「实付−净额」计销售，半边式高估，实测
--    3120/2025-08-12/173 差 +169.28），已**不分类**（维持全额冲减）；本分支只负责让
--    **新出现**的同类显形——历史已知的（2025-03/06/08 共 4 天）在窗口外，不追。
select
    system_book, bizday, branch_num, order_no,
    s::numeric(20,2)      as s,
    t_max::numeric(20,2)  as t_max,
    t_min::numeric(20,2)  as t_min,
    neg_lines,
    n_lines,
    'out_of_domain_recent' as violation
from line_agg
where s + t_max > 5.00
  and gift_lines = 0
  and abs(t_max) > 0.1 * s
  and bizday >= CAST(now() AT TIME ZONE 'Asia/Shanghai' AS DATE) - 90
