-- P3 S2 集团商品月榜 shape audit（out_amount）。
select 1
where not exists (
    select 1 from {{ ref('mart_item_code_monthly') }} where out_amount is not null
)
