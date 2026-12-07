-- assert_goal_store_mart_grain_unique — 目标达成 mart 的**粒度与键守卫**（D，#3166 后续）。
--
-- 契约：返回任何行即失败。
--
-- 为什么需要它：达成 mart 由「段① staging ⨝ actuals ⨝ spine」两段式生成，`distinct on
-- (period, branch_num)` 假定 branch_num 是门店键。一旦上游混入非门店行（`__ALL__` 哨兵），
-- 它们会被**静默压成一行**、actual 与门店 join 恒不命中 ⇒ 表面上「有行、跑得通」，
-- 实际门店目标整体缺失（2026-12-05 起连续 3 天，四条 goal 审计才抓到）。
--
-- 判据两条（任一命中即红）：
--   ① 键不唯一：同一 (period, branch_num) 出现多行 ⇒ 粒度被破坏；
--   ② 键非法：branch_num 为空或哨兵 `__ALL__` ⇒ 非门店行进了 mart。
with dup as (
    select period, branch_num, count(*) as n
    from {{ ref('mart_goal_achievement__monthly_store_sale') }}
    group by 1, 2
    having count(*) > 1
),
bad_key as (
    select period, branch_num, 'bad_key' as reason
    from {{ ref('mart_goal_achievement__monthly_store_sale') }}
    where branch_num is null or branch_num = '' or branch_num = '__ALL__'
)
select 'dup_grain' as violation, period, branch_num, n as detail
from dup
union all
select 'bad_key' as violation, period, branch_num, 0 as detail
from bad_key
