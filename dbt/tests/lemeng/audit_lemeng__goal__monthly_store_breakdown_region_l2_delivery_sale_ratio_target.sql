-- P2 shape audit（region_l2/target_delivery）：数值对账见 docs/superpowers/plans/2026-12-04-goal-dashboard-p2-acceptance.md。
select 1
where not exists (
    select 1 from {{ ref('mart_goal_breakdown_region_l2') }}
    where target_delivery is not null
)
