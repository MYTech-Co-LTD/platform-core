-- 类别实际值只能落在三类里。出现「其他」（= 商品不在 dim_item_latest：新商品缺品类映射，或已退役商品）
-- ⇒ 这部分金额**不进看板**（mart_goal_category_live 只出 水果/标品/耗材/合计），必须响亮失败：
-- 要么补 dim_category_group_map，要么显式决定归属。
--
-- 范围 = 看板能展示的期 = **有目标行的期**（stg_goal_breakdown_values 里出现过的 period）。
-- 为什么不判全史（2026-12-05 真机实测）：2024-11..2025-03 有 4 个 period 带「其他」
-- （配送 11,864.5 + 批发 5,014.3，合计 1.7 万）——那是**已从商品主数据退役**的商品，最新快照里
-- 查不到品类；它们早于目标件上线（首期 2026-07），没有任何看板期会展示。全史判 = 永久红且无从修。
-- 2025-04 起逐期都恰好是三类（同日实测）。
-- 有目标的期里，新商品缺映射会**当月**现形 ⇒ 判据不被「等窗口滑过」稀释。
with scoped as (
    select distinct period
    from {{ ref('stg_goal_breakdown_values') }}
    where period ~ '^[0-9]{4}-[0-9]{2}$'
)
select o.category,
       count(*)                               as periods,
       min(o.period)                          as first_period,
       max(o.period)                          as last_period,
       sum(o.delivery_amount)::numeric(20,2)  as delivery_amount,
       sum(o.wholesale_amount)::numeric(20,2) as wholesale_amount,
       '类别实际值落在三类之外：这部分金额不进看板' as note
from {{ ref('mart_outbound_category') }} o
join scoped s on s.period = o.period
where o.category not in ('水果', '标品', '耗材')
group by 1
union all
select null, 0, null, null, null, null, '范围内没有任何期（目标行为空）：三组判据在空集上通过是空转绿'
where not exists (select 1 from scoped)
