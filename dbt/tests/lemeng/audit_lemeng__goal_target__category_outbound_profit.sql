-- P3 S4 shape audit（target_outbound_profit）。
select 1
where not exists (
    select 1 from {{ ref('mart_goal_category') }} where target_outbound_profit is not null
)
