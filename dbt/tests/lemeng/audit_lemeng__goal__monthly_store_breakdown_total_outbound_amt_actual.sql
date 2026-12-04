-- P1a shape audit（total/outbound_amt_actual）：数值对账见 scripts/recon-goal-metrics.mjs。
select 1
where not exists (
    select 1 from {{ ref('mart_goal_breakdown') }}
    where level = 'total' and outbound_amt_actual is not null
)
