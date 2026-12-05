{{ config(
    materialized='view',
    pre_hook="create table if not exists goal_frozen_breakdown as select * from {{ ref('mart_goal_breakdown_live') }} where false"
) }}

-- mart_goal_breakdown.sql — **生效视图**（D9 封版不可变，spec 2026-12-05-goal-period-freeze-design.md）：
-- 已封版的期读冻结表 `goal_frozen_breakdown`，其余期读活表 `mart_goal_breakdown_live`。
-- 冻结表由数据面收敛器 `scripts/lemeng/goal-period-freeze.mjs` 在期关闭后写入，**写定不再更新**；
-- 原活模型逻辑一字未动（文件改名 `_live`）。指标/报表/授权链读的还是这个名字 ⇒ 零改动。
-- 列集必须与活表一致（收敛器在冻结前校验，不一致响亮失败）。
select * from goal_frozen_breakdown
union all
select * from {{ ref('mart_goal_breakdown_live') }}
 where period not in (select distinct period from goal_frozen_breakdown)
