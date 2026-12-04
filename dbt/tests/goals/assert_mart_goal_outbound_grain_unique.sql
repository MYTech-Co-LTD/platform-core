-- 粒度唯一：同一 (period, system_book, region_l1, region_name, branch_num) 只能一行。
select period, system_book, region_l1, region_name, branch_num, count(*) as n
from {{ ref('mart_goal_outbound') }}
group by 1, 2, 3, 4, 5
having count(*) > 1
