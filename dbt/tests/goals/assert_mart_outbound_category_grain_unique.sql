-- 粒度唯一：同一 (period, category) 只能一行。
select period, category, count(*) as n
from {{ ref('mart_outbound_category') }}
group by 1, 2
having count(*) > 1
