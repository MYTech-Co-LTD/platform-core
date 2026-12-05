-- P3 S2 shape audit（r_net）。
select 1
where not exists (
    select 1 from {{ ref('fct_transfer_item') }}
    where r_net is not null
)
