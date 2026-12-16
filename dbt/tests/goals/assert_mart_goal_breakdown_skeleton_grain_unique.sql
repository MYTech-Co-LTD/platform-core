-- 骨架粒度唯一（spec 2026-12-16-goal-live-compute-design.md §6）：同一
-- (period, level, system_book, region_l1, region_name, branch_num) 只能一行。
-- 为什么必须守：现算视图按这组键把实际值归到骨架行上——骨架一旦有重复键，实际值会被**双计**
-- （战区/合计虚高），而单看视图列不出任何异常。
select period, level, system_book, region_l1, region_name, branch_num, count(*) as n
from {{ ref('mart_goal_breakdown_skeleton') }}
group by 1, 2, 3, 4, 5, 6
having count(*) > 1
