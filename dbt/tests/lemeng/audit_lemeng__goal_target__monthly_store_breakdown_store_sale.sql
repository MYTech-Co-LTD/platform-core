-- P1a shape audit（store/sale_target）：数值对账见 scripts/recon-goal-metrics.mjs。
select 1
where not exists (
    select 1 from {{ ref('mart_goal_breakdown') }}
    where level = 'store' and sale_target is not null
)
