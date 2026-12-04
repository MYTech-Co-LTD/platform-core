{{ config(materialized='table') }}

-- dim_goal_assessed_war_zone.sql — 目标看板的考核战区清单（P1a，2026-12-04）。
--
-- 来源 = legacy `dim_war_zone.is_assessed = true` 的四个一级战区。目标达成、品牌/战区看板的
-- 实际值只统计这些战区内的门店；未列入的一级名（其他门店/大区等）按 legacy 口径不计入。
-- 用模型而不是 seed：`data.dbt_goals` 的选择器是 `path:models/goals`（不选 seeds），
-- seed 会缺席导致 ref 悬空（2026-12-04 真机首跑实测）。

select war_zone
from (values
    ('东部战区'),
    ('中部战区'),
    ('南部战区'),
    ('西部战区')
) as t(war_zone)
