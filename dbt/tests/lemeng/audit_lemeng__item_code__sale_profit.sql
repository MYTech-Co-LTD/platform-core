-- P3 S2 集团商品月榜 shape audit（sale_profit）。
select 1
where not exists (
    select 1 from {{ ref('mart_item_code_monthly') }} where sale_profit is not null
)
