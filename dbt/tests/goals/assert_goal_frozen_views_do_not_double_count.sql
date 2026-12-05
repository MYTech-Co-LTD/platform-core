-- 封版生效视图（D9）不得双计：任一冻结期内，视图行数必须**恰好等于**冻结表行数。
-- （视图 = 冻结 ∪ 未冻结期活行；若排除条件失效，冻结期会同时出现冻结行与活行。）
select 'mart_goal_breakdown' as relation, b.period, b.n as view_rows, f.n as frozen_rows
from (select period, count(*) as n from {{ ref('mart_goal_breakdown') }} group by 1) b
join (select period, count(*) as n from goal_frozen_breakdown group by 1) f on f.period = b.period
where b.n <> f.n
union all
select 'mart_outbound_breakdown', b.period, b.n, f.n
from (select to_char(bizday, 'YYYY-MM') as period, count(*) as n from {{ ref('mart_outbound_breakdown') }} group by 1) b
join (select to_char(bizday, 'YYYY-MM') as period, count(*) as n from goal_frozen_outbound_breakdown group by 1) f on f.period = b.period
where b.n <> f.n
union all
select 'mart_wholesale_external_daily', b.period, b.n, f.n
from (select to_char(bizday, 'YYYY-MM') as period, count(*) as n from {{ ref('mart_wholesale_external_daily') }} group by 1) b
join (select to_char(bizday, 'YYYY-MM') as period, count(*) as n from goal_frozen_wholesale_daily group by 1) f on f.period = b.period
where b.n <> f.n
union all
select 'mart_goal_category', b.period, b.n, f.n
from (select period, count(*) as n from {{ ref('mart_goal_category') }} group by 1) b
join (select period, count(*) as n from goal_frozen_goal_category group by 1) f on f.period = b.period
where b.n <> f.n
