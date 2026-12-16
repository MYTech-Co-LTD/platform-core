{{ config(tags=['audit']) }}
-- 指标读的是生效视图 mart_item_code_monthly_effective（2026-12-16 起）；本条只在 data.dbt_audit_goal 执行。
-- P3 S2 集团商品月榜 shape audit（sale_amount）。
select 1
where not exists (
    select 1 from {{ ref('mart_item_code_monthly_effective') }} where sale_amount is not null
)
