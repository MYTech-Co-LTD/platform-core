-- 集团商品月榜粒度：(period, item_code)。同一月同一商品编码只能一行（两账套已合并）。
select period, item_code, count(*) as n
from {{ ref('mart_item_code_monthly') }}
group by 1, 2
having count(*) > 1
