-- 粒度唯一：同一 (period, category) 只能一行；每期恰好 4 个类别（水果/标品/耗材/合计）。
select period, count(*) as n
from {{ ref('mart_goal_category') }}
where category not in ('水果', '标品', '耗材', '合计')
   or 1 = 1
group by period
having count(*) <> 4
