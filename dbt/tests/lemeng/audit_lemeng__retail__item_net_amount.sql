-- P3 S2 shape audit（net_amount）。
select 1
where not exists (
    select 1 from {{ ref('fct_retail_item_sale') }}
    where net_amount is not null
)
