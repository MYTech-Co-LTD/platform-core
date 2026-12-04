-- P1a shape audit（store/delivery_actual）：数值对账见 scripts/recon-goal-metrics.mjs。
select 1
where not exists (
    select 1 from {{ ref('mart_goal_breakdown') }}
    where level = 'store' and delivery_actual is not null
)
