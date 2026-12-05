-- 物化落点 gate 2（同 staging）：口径模型必须落在 PG 可见关系上，否则 Metabase 看不见（spec §9.4）。
-- ⚠️ 注释必须留在 Jinja config 块外：块内是 Jinja 表达式、不认 SQL 注释行（真 dbt 1.9.1
--   parse 实测报 expected token，2026-09-23 T6 收尾订正）。
{{
    config(
        materialized='incremental',
        unique_key=['system_book', 'bizday', 'branch_num'],
        incremental_strategy='delete+insert',
        on_schema_change='sync_all_columns'
    )
}}

-- fct_retail_sale.sql — 零售销售事实（口径模型；layered ④：join / 粒度 / **口径在这里定义一次**）。
--
-- ★ 分层纪律（最重要的一条）：**口径只能在 ④ 定义一次**。③ 只规范化不改义，⑤ 只声明不计算，
--   ⑦ 只组合不改义。本文件是「净销售额」「订单数」两个已声明指标的**唯一实现**——
--   `dbt/semantics/l1_metrics.yml` 里的 `expression` 指向本模型的列，别处不许再写一份等价的聚合
--   （同名唯一的静态门禁在 scripts/check-data-models.mjs 的规则 ⑥）。
--
-- 粒度（grain）：**(system_book, bizday, branch_num)** —— 账套 × 业务日 × 门店（2026-10-12 W0
--   由两键扩到三键：65 项指标体系的零售侧要下钻到店，见 spec
--   `2026-10-12-lemeng-metrics-sources-semantics-design.md`）。粒度是显式的、被断言钉住的
--   （`dbt/tests/assert_fct_retail_sale_grain_unique.sql`）：粒度漂移（多出来一行）会让所有
--   按它聚合的指标静默偏大，而**没有任何单列约束抓得住**（各单键都不唯一）。
--
-- ⚠️ `org` 是**主体列**（行级授权谓词 `WHERE org = …` 的着力点，见 dbt/macros/subject_org.sql）：
--   本模型用 `{{ subject_org() }}` **直接注入常量**（**不从 staging 透传**）—— 两个理由：
--   ① 规则 ⑩ 的判据是**单一形状** `as org`（scripts/check-data-models.mjs），注入形态才守得住；
--   ② 模型自足：新加 marts 模型时不必先确认上游 staging 有没有那一列。
--   同一轮运行里 macro 取的是同一个 env ⇒ 与 staging 的 org **恒等**，不存在两份值。
--   它是常量、**不参与口径**，故不进 GROUP BY；每个租户物化进自己的 schema
--   （macros/generate_schema_name.sql）⇒ **单个 relation 内 org 恒为单值**，粒度仍写作上三键。
--
-- ── 指标口径（逐字，与 l1_metrics.yml 的 `definition` 同源；2026-10-12 W0 落地）────────────
--   · 净销售额 = **销售侧 − 退货侧**（2026-10-17 起，issue #813；口径依据 = 客户裁1 的净额
--     L = Σsale − Σreturn 叠加「换货扣送出半边」）。销售侧 = state=FINISHED 且
--     order_transaction_type=SALE_ORDER 的订单（**退货单不进销售侧**），逐订单取
--     「(Σ非赠品行额 + order_total_money)/2」；退货侧 = **全额冲减**（不套折半）
--     Σ(sale_money + order_detail_share_discount)，条件 order_transaction_type like '%RETURN%'
--     AND state='FINISHED'（REPAID_RETURN 不计）。**退货侧行同样套赠品判别式**（2026-10-18 起，
--     issue #908：金额/数量取绝对值比较——「0 元实付单整单退货」的退货行带负号，不排会反向加回；
--     2026-10-18 实证 3120/10-17 差 130.79，修复后与乐檬客单分析逐分一致）。
--     按门店日合计 − Σ分摊折扣；赠品行按判别式排除（正典
--     docs/superpowers/specs/2026-09-30-recon-zeroing-self-attribution.md §0）。
--   · 口径 spec：docs/superpowers/specs/2026-10-17-retail-net-sales-return-offset-design.md
--   · 订单数   = 同基面的 count(distinct order_no)。
--   公式出处：issue #430 定案，2026-10-05 双账套真机 5 天 × 63 店与乐檬预聚合端点**逐分归零**
--   （对拍实现 = console 管线 `deploy/duckle/console/pipelines/lemeng.recon.preagg.item.json`）。
--   本文件的除法形态**逐字同构照抄它**：逐单层（每单一行）出 ng/tot/sd 三列，最终
--   `sum((ng + tot) / 2 - sd)`——除法在**逐单层**（sum 的参数表达式里），不是先和后除；
--   别引入第三种除法形态（逐分归零是按这个形状验证的）。
--
-- ════════════════════════════════════════════════════════════════════════════════════════
-- 🔒【口径变更记录·2026-12-05，issue #3166】`NO_ORDER_RETURN`（无原单退货）单里的**换货形态**
--    （|Σ(sale_money+分摊折扣) + order_total_money| > 5.00 元且无赠品行）按半边拆：换出计入
--    `sale_amount`、退回计入 `return_amount`，净贡献 = order_total_money（乐檬报表同口径，
--    5 个有对账真值的店日逐分验证）。纯退货（≤阈值）与含赠行的此类单行为不变。
--    销售组件基面域随之扩为 `sale_or_swapout_base`（+NO_ORDER_RETURN）⇒ `order_count` 的
--    手写 CTE 改为自带显式 SALE_ORDER 过滤（certified 订单数不随基面扩域变）。
--    声明侧变更记录见 l1_metrics.yml 两个指标的 definition；全史影响 209 单 / 销售少计 1.86 万元。
-- 🔒【口径变更记录】本文件曾按「全部明细行 sum(sale_money)」实现（暂定口径，FINISHED/CANCELED/
--    REPAID 一视同仁，2026-09-23 真机实测三态都有行）。2026-10-12 起按 #430 定案公式实现——
--    那是**口径定案的落地**（声明先行：l1_metrics.yml 的 definition 同 PR 先改），不是漏写 where；
--    旧头注「不许加 where state=…」随暂定口径一并退役。**再改口径仍必须先改 definition**。
--    ⚠️ 基面行的 `order_total_money` / `order_detail_share_discount` 若为 null，sum 会把该单
--    **静默丢掉**——输入形状守卫在 `audit_lemeng__retail__recon_exchange_shape.sql`
--    （非空/非负违规它会红），本模型不重复设闸（口径模型保持纯口径）。
-- ════════════════════════════════════════════════════════════════════════════════════════
--
-- ── 换源（2026-09-24 / issue #150 的 S1 Task 9）：旧湖 → 新湖 ─────────────────────────────
--   输入从 `ref('stg_lemeng_retail_detail')`（旧湖 staging，该文件已于 2026-10-06 仓内退役）换成 `ref('stg_lemeng_retail_order_line')`。
--
-- ════════════════════════════════════════════════════════════════════════════════════════
-- 【为什么聚合结果要显式定精度 `::numeric(20,2)`】—— 不是风格偏好，是 pg_duckdb 的硬约束
-- ════════════════════════════════════════════════════════════════════════════════════════
-- 湖里的 `sale_money` 是 `decimal(14,2)`，但 `sum()` 经 pg_duckdb 写回 PG 后落成**无精度**的
-- `numeric`（实测 `information_schema.columns` 的 `numeric_precision` 为空）。无精度 numeric 在
-- **跨引擎**查询里会让 DuckDB 直接拒绝整个计划 —— 2026-09-24 数据面真机实测原文：
--   `ERROR:  (PGDuckDB/CreatePlan) Prepared query returned an error: Not implemented Error:
--    Unsupported PostgreSQL type found in query: DuckDB requires the precision of a NUMERIC to be set.
--    You can choose to convert these NUMERICs to a DOUBLE by using
--    'SET duckdb.convert_unsupported_numeric_to_double = true'`
-- 而**两个 audit 恰恰是跨引擎查询**（复算侧 = DuckDB 直接打 parquet，物化侧 = PG 读本表）⇒
-- 不 cast 的后果不是「数不对」，是**对账根本执行不了**（实测：加 cast 前该查询报上面这条错）。
-- 精度取 20 位足够（真要溢出会**响亮报错**，不会静默截断）。
with
-- BEGIN GENERATED MEASURES
-- ⚠️ 本区由 scripts/gen-fct-measures.mjs 从 dbt/semantics/l1_metrics.yml 生成，**别手改**：
--    基面的 where 由组件 domain 派生、两阶段聚合由 measure 编译而来。改声明 → 重跑生成器 → 一并提交；
--    CI 的 `pnpm exec tsx scripts/gen-fct-measures.mjs --check` 逐字节比对本区，手改即红。
base_sale as (
    select * from {{ ref('stg_lemeng_retail_order_line') }}
    where state = 'FINISHED' and (order_transaction_type = 'SALE_ORDER' or order_transaction_type = 'NO_ORDER_RETURN')
    {% if is_incremental() %}
    and bizday >= {{ cutoff_or_backfill(10) }}
    {{ backfill_to() }}
    {% endif %}
),
sale_amount__gen as (
    select system_book, bizday, branch_num, order_no, (case when max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then 1 else 0 end) = 1
 and sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' and
  (order_detail_std_price > 0 and abs(sale_money) > 0 and abs(quantity) > 0 and
   abs(abs(discount_money) - order_detail_std_price * abs(quantity)) <= 0.02) then 1 else 0 end) = 0
 and (sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end)
   + max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then order_total_money else 0 end)) > 5.00
 -- 2026-12-05（#3166 阶段②）：|T| ≤ 0.1·S 的域约束（见 lemeng:retail:sales definition 的标定段）
 and sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end) > 0
 and abs(max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then order_total_money else 0 end))
     <= 0.1 * sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end)
then (sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end)
  + max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then order_total_money else 0 end)) / 2
when max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then 1 else 0 end) = 1 then 0 when sum(case when state = 'FINISHED' and order_transaction_type = 'SALE_ORDER' then 1 else 0 end) = 0 then 0 else (sum(case when state = 'FINISHED' and order_transaction_type = 'SALE_ORDER' and
  (order_detail_std_price > 0 and sale_money > 0 and quantity > 0 and
   abs(discount_money - order_detail_std_price * quantity) <= 0.02) then 0 else sale_money end)
  + max(case when state = 'FINISHED' and order_transaction_type = 'SALE_ORDER' then order_total_money end)) / 2
  - sum(case when state = 'FINISHED' and order_transaction_type = 'SALE_ORDER' then order_detail_share_discount else 0 end)
end) as measure_value from base_sale group by system_book, bizday, branch_num, order_no
),
base_return as (
    select * from {{ ref('stg_lemeng_retail_order_line') }}
    where state = 'FINISHED' and (order_transaction_type like '%RETURN%' or (order_transaction_type = 'SALE_ORDER' and order_total_money = 0))
    {% if is_incremental() %}
    and bizday >= {{ cutoff_or_backfill(10) }}
    {{ backfill_to() }}
    {% endif %}
),
return_amount__gen as (
    select system_book, bizday, branch_num, order_no, (case when max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then 1 else 0 end) = 1
 and sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' and
  (order_detail_std_price > 0 and abs(sale_money) > 0 and abs(quantity) > 0 and
   abs(abs(discount_money) - order_detail_std_price * abs(quantity)) <= 0.02) then 1 else 0 end) = 0
 and (sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end)
   + max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then order_total_money else 0 end)) > 5.00
 -- 2026-12-05（#3166 阶段②）：|T| ≤ 0.1·S 的域约束（见 lemeng:retail:sales definition 的标定段）
 and sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end) > 0
 and abs(max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then order_total_money else 0 end))
     <= 0.1 * sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end)
then (sum(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then sale_money + order_detail_share_discount else 0 end)
  - max(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then order_total_money else 0 end)) / 2
else sum(case when order_transaction_type like '%RETURN%' and state = 'FINISHED' and
  (order_detail_std_price > 0 and abs(sale_money) > 0 and abs(quantity) > 0 and
   abs(abs(discount_money) - order_detail_std_price * abs(quantity)) <= 0.02) then 0
when order_transaction_type like '%RETURN%' and state = 'FINISHED' then sale_money + order_detail_share_discount else 0 end) + (case when count(distinct order_detail_num) >= 2 then 1 else 0 end)
  * sum(case when order_transaction_type = 'SALE_ORDER' and state = 'FINISHED' and order_total_money = 0 and
      (order_detail_std_price > 0 and sale_money > 0 and quantity > 0 and
       abs(discount_money - order_detail_std_price * quantity) <= 0.02) then 0
    when order_transaction_type = 'SALE_ORDER' and state = 'FINISHED' and order_total_money = 0
      then sale_money + order_detail_share_discount
    else 0 end) / 2
end) as measure_value from base_return group by system_book, bizday, branch_num, order_no
),
sale_amount__rollup as (
    select system_book, bizday, branch_num, sum(sale_amount__gen.measure_value)::numeric(20,2) as sale_amount__gen
    from sale_amount__gen
    group by 1, 2, 3
),
return_amount__rollup as (
    select system_book, bizday, branch_num, sum(return_amount__gen.measure_value)::numeric(20,2) as return_amount__gen
    from return_amount__gen
    group by 1, 2, 3
),
gen_agg as (
    select
        coalesce(sale_amount__rollup.system_book, return_amount__rollup.system_book) as system_book,
        coalesce(sale_amount__rollup.bizday, return_amount__rollup.bizday) as bizday,
        coalesce(sale_amount__rollup.branch_num, return_amount__rollup.branch_num) as branch_num,
        sale_amount__rollup.sale_amount__gen,
        return_amount__rollup.return_amount__gen
    from sale_amount__rollup
    full join return_amount__rollup
        on  sale_amount__rollup.system_book = return_amount__rollup.system_book
        and sale_amount__rollup.bizday = return_amount__rollup.bizday
        and sale_amount__rollup.branch_num = return_amount__rollup.branch_num
)
-- END GENERATED MEASURES
-- ⚠️ 逗号只能落在标记区**外**（区内逐字节受 `--check` 管），故单独起一行。
,
-- 订单数保持**手写**（不属任何 measure）：销售基面（SALE_ORDER）上的去重订单笔数。
-- ⚠️ 2026-12-05（#3166）起 `base_sale` 的 domain 扩成 `sale_or_swapout_base`
--    （加了 NO_ORDER_RETURN，供换出半边用）⇒ 订单数**不能再直读 base_sale**，
--    必须带自己的显式过滤——声明（l1_metrics.yml `lemeng:retail:order_count`）钉的是
--    「state=FINISHED ∧ SALE_ORDER 的去重订单笔数」，certified，不随基面扩域变。
order_count_cte as (
    select system_book, bizday, branch_num,
           count(distinct order_no) as order_count
    from {{ ref('stg_lemeng_retail_order_line') }}
    where state = 'FINISHED' and order_transaction_type = 'SALE_ORDER'
    {% if is_incremental() %}
    and bizday >= {{ cutoff_or_backfill(10) }}
    {{ backfill_to() }}
    {% endif %}
    group by 1, 2, 3
)
select
    gen_agg.system_book,
    {{ subject_org() }}                                as org,
    gen_agg.bizday,
    gen_agg.branch_num,
    coalesce(gen_agg.sale_amount__gen, 0)::numeric(20,2)   as sale_amount,
    coalesce(gen_agg.return_amount__gen, 0)::numeric(20,2) as return_amount,
    (coalesce(gen_agg.sale_amount__gen, 0)
     - coalesce(gen_agg.return_amount__gen, 0))::numeric(20,2) as net_amount,
    coalesce(order_count_cte.order_count, 0)               as order_count
from gen_agg
left join order_count_cte
    on  gen_agg.system_book = order_count_cte.system_book
    and gen_agg.bizday      = order_count_cte.bizday
    and gen_agg.branch_num  = order_count_cte.branch_num
{% if is_incremental() %}
-- 增量窗口（#1520）：只重算最近 10 天；首次 / --full-refresh 时 is_incremental() 为假，走全量。
-- 为什么用 lookback 而不是「> max(bizday)」：历史回填 / 源端晚到 / 同日重写都要被覆盖，
-- 详见 docs/superpowers/specs/2026-11-04-incremental-marts-design.md §2.3。
where gen_agg.bizday >= (
    select coalesce(max(bizday), date '1900-01-01') - interval '7 days'
    from {{ this }}
)
{% endif %}
