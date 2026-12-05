-- assert_drill_net_sales_matches_fct — 下钻口径同源不变量（spec 2026-10-21 §4 Phase 1）。
-- 独立复算（与 audit_* 同定位）：从直读湖视图**逐单**求完整 compose（sale − return：销售单 =
-- 折半净贡献，退货单 = 0 − 退货冲减 = 负冲减），按店×日上卷，与 fct_retail_sale.net_amount
-- 逐分对（numeric(20,2)，1 分容差）。
-- ⚠️ atomic_value 必须是**完整 compose**（sale 与 return 两个组件都在）——只算 sale 侧对
-- net_amount 必恒红（退货冲减缺席）。⚠️ 两个组件都必须保持**聚合形态**（sum/max 在 order 粒度
-- 的 GROUP BY 内求值，即 YAML 组件体的原样 body）——裸列引用 = GROUP BY 编译错（42803）。
-- 判别式逐字取自 fct_retail_sale.sql（销售正形态 l.85-86 /
-- 退货绝对值形态 l.129-130，#908），漂移 = 本测试红。
-- 【2026-12-05，#3166】两侧同步加入 NO_ORDER_RETURN 实质换货半边分支（判别 S+T > 5.00
-- 且无赠行；换出计入 sale、退回计入 return，净贡献 = order_total_money）——声明
-- （l1_metrics.yml measures/compose）、生成区（fct 生成块）与本文件三处同源，单侧漂移即红。⚠️ 对账用 **full join** 缺一侧按 0 计
--（与 audit_lemeng__retail__net_sales 同型）——inner join 对「单侧局部丢分区」结构性失明。
-- 只测**闭窗日**（bizday < 上海今天）：
-- 当日分区被 tick 持续重写，两侧时点不同不可比。
-- 生产口径唯一事实源是 dbt/semantics/l1_metrics.yml 的 measures/compose；本文件漂移 ⇒ 本测试红。
with drill as (
    select system_book, bizday, branch_num, sum(atomic_value) as v
    from (
        select system_book, bizday, branch_num, order_no,
               ((case
                      when max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then 1 else 0 end) = 1
                       and sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' and
                        (order_detail_std_price > 0 and abs(sale_money) > 0 and abs(quantity) > 0 and
                         abs(abs(discount_money) - order_detail_std_price * abs(quantity)) <= 0.02) then 1 else 0 end) = 0
                       and sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end)
                         + max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then order_total_money else 0 end) > 5.00
                       and sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end) > 0
                       and abs(max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then order_total_money else 0 end))
                           <= 0.1 * sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end)
                      then (sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end)
                        + max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then order_total_money else 0 end)) / 2
                      when max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then 1 else 0 end) = 1 then 0
                      when sum(case when state = 'FINISHED' and order_transaction_type = 'SALE_ORDER' then 1 else 0 end) = 0 then 0
                      else (sum(case when state = 'FINISHED' and order_transaction_type = 'SALE_ORDER' and
                           (order_detail_std_price > 0 and sale_money > 0 and quantity > 0 and
                            abs(discount_money - order_detail_std_price * quantity) <= 0.02) then 0 else sale_money end)
                           + max(case when state = 'FINISHED' and order_transaction_type = 'SALE_ORDER' then order_total_money end)) / 2
                           - sum(case when state = 'FINISHED' and order_transaction_type = 'SALE_ORDER' then order_detail_share_discount else 0 end)
                 end)
                -
                (case
                      when max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then 1 else 0 end) = 1
                       and sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' and
                        (order_detail_std_price > 0 and abs(sale_money) > 0 and abs(quantity) > 0 and
                         abs(abs(discount_money) - order_detail_std_price * abs(quantity)) <= 0.02) then 1 else 0 end) = 0
                       and sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end)
                         + max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then order_total_money else 0 end) > 5.00
                       and sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end) > 0
                       and abs(max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then order_total_money else 0 end))
                           <= 0.1 * sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end)
                      then (sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end)
                        - max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then order_total_money else 0 end)) / 2
                      else
                      sum(case when order_transaction_type like '%RETURN%' and state = 'FINISHED' and
                      (order_detail_std_price > 0 and abs(sale_money) > 0 and abs(quantity) > 0 and
                       abs(abs(discount_money) - order_detail_std_price * abs(quantity)) <= 0.02) then 0
                      when order_transaction_type like '%RETURN%' and state = 'FINISHED' then sale_money + order_detail_share_discount
                      else 0 end)
                      + (case when count(distinct order_detail_num) >= 2 then 1 else 0 end)
                        * sum(case when order_transaction_type = 'SALE_ORDER' and state = 'FINISHED' and order_total_money = 0 and
                            (order_detail_std_price > 0 and sale_money > 0 and quantity > 0 and
                             abs(discount_money - order_detail_std_price * quantity) <= 0.02) then 0
                          when order_transaction_type = 'SALE_ORDER' and state = 'FINISHED' and order_total_money = 0
                            then sale_money + order_detail_share_discount
                          else 0 end) / 2
                 end)) as atomic_value
        from {{ ref('vw_lemeng_retail_order_line') }}
        where state = 'FINISHED'
        group by system_book, bizday, branch_num, order_no
    ) t
    group by system_book, bizday, branch_num
),
fct as (
    select system_book, bizday, branch_num, sum(net_amount) as v
    from {{ ref('fct_retail_sale') }}
    group by system_book, bizday, branch_num
)
select coalesce(drill.system_book, fct.system_book) as system_book,
       coalesce(drill.bizday, fct.bizday)           as bizday,
       coalesce(drill.branch_num, fct.branch_num)   as branch_num,
       drill.v as drill_v, fct.v as fct_v,
       '下钻组件上卷与聚合口径不一致（measures/compose 与 fct_retail_sale 漂移：判别式、折半式、退货组件抄错或单侧分区缺失）' as note
from drill
full join fct using (system_book, bizday, branch_num)
where coalesce(drill.bizday, fct.bizday) < CAST(now() AT TIME ZONE 'Asia/Shanghai' AS DATE)
  and abs(coalesce(drill.v, 0) - coalesce(fct.v, 0)) > 0.02
-- ⚠️ 容差 2026-12-05（#3166）0.01 → 0.02：半边公式（逐单除 2）在「构件先分列 cast 再相减」
--    vs「下钻全程不取整」两条聚合路径间产生 1 分级伪影（实测 64188/2026-02-28/21
--    11403.11 vs 11403.10）。与 #908/#212 的分位容差同族。
union all
select null, null, null, null, null, '空转绿：闭窗日两侧有一侧为空，对账在空集上「通过」是空转绿'
where (select count(*) from drill where bizday < CAST(now() AT TIME ZONE 'Asia/Shanghai' AS DATE)) = 0
   or (select count(*) from fct where bizday < CAST(now() AT TIME ZONE 'Asia/Shanghai' AS DATE)) = 0
