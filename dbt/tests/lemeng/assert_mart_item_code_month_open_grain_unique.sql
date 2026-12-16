-- 近两个月增量的粒度：(period, item_code)。同一月同一商品编码只能一行（与日档全史表同键）。
-- 增量按这组键删了重插 ⇒ 键一旦重复，每次运行都会把金额叠上去。
select period, item_code, count(*) as n
from {{ ref('mart_item_code_month_open') }}
group by 1, 2
having count(*) > 1
