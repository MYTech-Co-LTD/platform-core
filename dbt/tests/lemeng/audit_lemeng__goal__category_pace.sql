-- P3 S4 shape audit（days_elapsed）。
select 1
where not exists (
    select 1 from {{ ref('mart_goal_category') }} where days_elapsed is not null
)
