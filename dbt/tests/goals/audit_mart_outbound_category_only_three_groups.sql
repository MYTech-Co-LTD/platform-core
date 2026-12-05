-- 类别实际值只能落在三类里。出现「其他」（= 品类映射缺位的新商品）⇒ 这部分金额不进看板，
-- 必须响亮失败：要么补 dim_category_group_map，要么显式决定归属。
select category, count(*) as n
from {{ ref('mart_outbound_category') }}
where category not in ('水果', '标品', '耗材')
group by 1
