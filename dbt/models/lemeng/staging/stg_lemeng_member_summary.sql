{{
config(materialized='view')
}}
-- stg_lemeng_member_summary.sql — 乐檬**会员销售汇总** staging（#1047 P5 2026-10-25 接源；一对一、只规范化不改义）
-- 【行】= 门店×营业日×订单类型的汇总行（report 端点，无明细）。【会员口径】customer_vip_* 字段；
--   全部 order_sale_type 的 vip 合计才是报表口径（漏「拼团」型差 82.19——2026-10-25 网关锚）。
-- 【店维】三批静态全店（branch_nums 各≤100，API 上限 100 家/次——2026-10-26 实测）。
--
-- ⚠️ 两腿读（湖封版分区压缩，spec 2026-11-26 §16 推广 #1；2026-12-02 边界修复 #3012）：
--   冷腿 `_MONTH/v=<契约sha>/**` 且 `bizday <= boundary_end`（编译期字面量）；
--   活跃腿原始 glob `bizday=<hot_months>-*` 且 `bizday >= hot_start`（= boundary_end + 1 天）。
--   `hot_months` 是**月份区间**而非单月（至少覆盖一个已压月）⇒ 月初该月还没文件时也不会成为空 glob
--   （空 glob 是 pg_duckdb 规划期 `No files found`，SQL 层 catch 不到）。两腿行级严格互补：
--   冷腿到 boundary_end 为止，热腿从次月 1 日起，同一逻辑日只由一条腿提供（修重建滞后双计）。
--   索引不可用 ⇒ 冷腿整段不渲染，退化为单腿读原始（慢但正确）。parity 已逐月核平（2024-11..2026-10）。
--   规则与单测：`dbt/macros/compact_state.sql` / `scripts/lib/compact-boundary.test.ts`。
{% set cs = compact_state('member_summary') %}
{% if cs.enabled %}
select
  r['batch_id']::varchar as batch_id,
  r['system_book']::varchar as system_book,
  {{ subject_org() }}       as org,
  r['bizday']::date as bizday,
  r['order_sale_type']::int as order_sale_type,
  r['order_sale_type_name']::varchar as order_sale_type_name,
  r['receive_money']::numeric(14,2) as receive_money,
  r['receipt_coupon_share_money']::numeric(14,2) as receipt_coupon_share_money,
  r['customer_nums']::bigint as customer_nums,
  r['customer_ave_price_no_coupon']::numeric(14,2) as customer_ave_price_no_coupon,
  r['customer_ave_price']::numeric(14,2) as customer_ave_price,
  r['customer_vip_money']::numeric(14,2) as customer_vip_money,
  r['customer_vip_nums']::bigint as customer_vip_nums,
  r['customer_vip_ave_price']::numeric(14,2) as customer_vip_ave_price,
  r['member_customer_price']::numeric(14,2) as member_customer_price,
  r['relat_rate']::numeric(18,8) as relat_rate,
  r['relat_rate_vip']::numeric(18,8) as relat_rate_vip,
  r['buy_rate']::numeric(18,8) as buy_rate,
  r['item_sale_cost']::numeric(14,2) as item_sale_cost,
  r['item_sale_profit']::numeric(14,2) as item_sale_profit,
  r['item_sale_profit_rate']::numeric(18,8) as item_sale_profit_rate,
  r['branch_num']::int as branch_num,
  r['branch_code']::varchar as branch_code,
  r['branch_name']::varchar as branch_name
from read_parquet(
  's3://{{ var("zos_bucket") }}/{{ var("lemeng_member_summary_prefix") }}_month/_MONTH/v={{ cs.sha }}/**/*.parquet'
) r
-- 冷腿上界：编译期边界。没有它，索引前进后旧编译视图会把新压进来的月份也读进冷腿，
-- 与热腿的日文件重叠 ⇒ 双计（2026-12-01 实测；#3012）。
where r['bizday']::date <= date '{{ cs.boundary_end }}'
union all
{% endif %}
select
  r['batch_id']::varchar as batch_id,
  r['system_book']::varchar as system_book,
  {{ subject_org() }}       as org,
  r['bizday']::date as bizday,
  r['order_sale_type']::int as order_sale_type,
  r['order_sale_type_name']::varchar as order_sale_type_name,
  r['receive_money']::numeric(14,2) as receive_money,
  r['receipt_coupon_share_money']::numeric(14,2) as receipt_coupon_share_money,
  r['customer_nums']::bigint as customer_nums,
  r['customer_ave_price_no_coupon']::numeric(14,2) as customer_ave_price_no_coupon,
  r['customer_ave_price']::numeric(14,2) as customer_ave_price,
  r['customer_vip_money']::numeric(14,2) as customer_vip_money,
  r['customer_vip_nums']::bigint as customer_vip_nums,
  r['customer_vip_ave_price']::numeric(14,2) as customer_vip_ave_price,
  r['member_customer_price']::numeric(14,2) as member_customer_price,
  r['relat_rate']::numeric(18,8) as relat_rate,
  r['relat_rate_vip']::numeric(18,8) as relat_rate_vip,
  r['buy_rate']::numeric(18,8) as buy_rate,
  r['item_sale_cost']::numeric(14,2) as item_sale_cost,
  r['item_sale_profit']::numeric(14,2) as item_sale_profit,
  r['item_sale_profit_rate']::numeric(18,8) as item_sale_profit_rate,
  r['branch_num']::int as branch_num,
  r['branch_code']::varchar as branch_code,
  r['branch_name']::varchar as branch_name
from read_parquet(
's3://{{ var("zos_bucket") }}/{{ var("lemeng_member_summary_prefix") }}/*/bizday={{ cs.hot_months }}-*/all.parquet'
) r
-- 热腿下界：boundary_end + 1 天（与冷腿上界严格互补）。glob 用 `hot_months` 而不是单个
-- `tail_prefix`：月初 tail 月还没有日文件（采集的是 yesterday），单月 glob 会变成空 glob。
where r['bizday']::date >= date '{{ cs.hot_start }}'
