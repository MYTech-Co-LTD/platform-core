-- P2 shape audit（store/daily_delivery_actual）：数值对账见 docs/superpowers/plans/2026-12-04-goal-dashboard-p2-acceptance.md。
select 1
where not exists (
    select 1 from {{ ref('mart_goal_breakdown_store') }}
    where daily_delivery_actual is not null
)
