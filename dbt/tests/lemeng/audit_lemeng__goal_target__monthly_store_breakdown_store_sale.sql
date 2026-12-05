-- P1a shape audit（store/target_sale）：数值对账见
-- docs/superpowers/plans/2026-12-04-goal-dashboard-p1a-acceptance.md。
select 1
where not exists (
    select 1 from {{ ref('mart_goal_breakdown') }}
    where level = 'store' and target_sale is not null
)
