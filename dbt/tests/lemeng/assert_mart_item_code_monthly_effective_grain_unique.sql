-- 生效视图的粒度：(period, item_code)。指标 `lemeng:item_code:*` 按它分组 ⇒ 同月同商品只能一行。
-- 两支各自身份键唯一还不够：分界写错（两支都含某个月）会在这里以重复键暴露。
select period, item_code, count(*) as n
from {{ ref('mart_item_code_monthly_effective') }}
group by 1, 2
having count(*) > 1
