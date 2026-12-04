-- 粒度唯一：同一 (system_book, bizday, region_l1, region_name, branch_num) 只能一行。
select system_book, bizday, region_l1, region_name, branch_num, count(*) as n
from {{ ref('mart_outbound_breakdown') }}
group by 1, 2, 3, 4, 5
having count(*) > 1
