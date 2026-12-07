-- assert_goal_store_values_branch_is_real — 目标取数面的**键空间守卫**（D，#3166 后续）。
--
-- 契约：返回任何行即失败。
--
-- 为什么需要它（2026-12-06 实测）：目标表单 v4 起一次提交在 payload 里写多层级行
-- （store / region_l2 / war_zone / total / category），非门店行的 branch_num 是哨兵
-- `__ALL__`。门店级目标的 staging 若漏筛，这些行会以「合法键」形态进入下游：
-- mart 的 `distinct on (period, branch_num)` 把 57 行压成 1 行、actual 恒 0
-- ⇒ 四条 goal 审计数额级失败，而**没有任何单点测试响过**（红了 3 天才被对账反推出来）。
--
-- 判据：staging 输出里出现空 branch、或哨兵 `__ALL__`，即红。
--   （只判 branch 不判 level：staging 不输出 level 列；而今天的漏法——区域/合计行——
--     必然带 `__ALL__`，这条判据足以覆盖。谓词本体与 dbt/macros/goal_row_filters.sql 同源。）
select
    count(*)                                                          as bad_rows,
    count(*) filter (where branch_num is null or branch_num = '')       as empty_branch,
    count(*) filter (where branch_num = '__ALL__')                     as sentinel_branch,
    count(*)                                                          as total_rows
from {{ ref('stg_goal_values__monthly_store_sale') }}
having count(*) filter (where branch_num is null or branch_num = '' or branch_num = '__ALL__') > 0
