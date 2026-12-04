-- P3 shape audit（delivery_amount）：数值对账见 docs/superpowers/specs/2026-12-05-goal-dashboard-p3-boards-design.md。
select 1
where not exists (
    select 1 from {{ ref('mart_outbound_breakdown') }}
    where delivery_amount is not null
)
