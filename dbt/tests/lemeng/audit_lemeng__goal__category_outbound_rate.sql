-- P3 S4 shape audit（actual_amount）。
select 1
where not exists (
    select 1 from {{ ref('mart_goal_category') }} where actual_amount is not null
)
