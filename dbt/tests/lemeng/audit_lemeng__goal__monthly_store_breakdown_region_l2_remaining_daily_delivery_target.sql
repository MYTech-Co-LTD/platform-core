-- P2 shape audit（region_l2/remaining_daily_delivery_target）：数值对账见 docs/superpowers/plans/2026-12-04-goal-dashboard-p2-acceptance.md。
select 1
where not exists (
    select 1 from {{ ref('mart_goal_breakdown_region_l2') }}
    where remaining_daily_delivery_target is not null
)
