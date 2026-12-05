-- 粒度唯一：同一 (system_book, bizday) 只能一行。
select system_book, bizday, count(*) as n
from {{ ref('mart_wholesale_external_daily') }}
group by 1, 2
having count(*) > 1
