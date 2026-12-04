-- P1a shape audit（store/delivery_sale_ratio）：数值对账见 scripts/recon-goal-metrics.mjs。
select 1
where not exists (
    select 1 from {{ ref('mart_goal_breakdown') }}
    where level = 'store' and 1 = 1
)
