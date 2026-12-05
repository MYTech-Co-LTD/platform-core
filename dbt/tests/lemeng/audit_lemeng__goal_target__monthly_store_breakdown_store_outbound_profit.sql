{{ config(severity='warn') }}
-- P1a shape audit（store/target_outbound_profit）——**只 WARN、不判红**（2026-12-05 真机订正）。
-- legacy 只在 total 级与 category 级录了出库金额 / 毛利目标；store / war_zone / region_l2 三级只有
-- 销售与配送目标 ⇒ 门店级出库目标「全空」是没录，不是坏了。表单允许管理员补录门店级出库目标，
-- 录了这条自然转绿 ⇒ 保持可见、不阻断 data.dbt_audit_goal。
-- 数值对账见 docs/superpowers/plans/2026-12-04-goal-dashboard-p1a-acceptance.md。
select 1
where not exists (
    select 1 from {{ ref('mart_goal_breakdown') }}
    where level = 'store' and target_outbound_profit is not null
)
