-- P3 S3 shape audit（wholesale_amount）。
select 1
where not exists (
    select 1 from {{ ref('mart_wholesale_external_daily') }}
    where wholesale_amount is not null
)
