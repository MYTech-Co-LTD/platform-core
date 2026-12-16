-- 增量模型的键不能为空：delete+insert 按 (period, item_code) 匹配，键为 NULL 的行永远匹配不上
-- ⇒ 每次运行都会再插一份、金额越叠越大（日档全史表每次重建，没这个问题）。
select period, item_code
from {{ ref('mart_item_code_month_open') }}
where period is null or item_code is null
