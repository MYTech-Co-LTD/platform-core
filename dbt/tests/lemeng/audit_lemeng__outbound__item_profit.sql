-- P3 S2 shape audit（g_gross）。
select 1
where not exists (
    select 1 from {{ ref('fct_transfer_item') }}
    where g_gross is not null
)
