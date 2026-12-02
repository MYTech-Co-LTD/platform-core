{{ config(tags=['audit'], severity='warn', store_failures=true) }}
-- audit_lemeng__goal__sealed_deferral.sql — 「这一期被跳过了」必须**看得见**（#3024，2026-12-02）。
--
-- 背景：达成率的两条对账（`sale_rate` / `outbound_rate`）只比**已封版月份**——
--   达成模型按整月聚合，复算侧截至 `audit_until_date`（今天−2）；「刚结束、但最后两天仍在窗口外」
--   的月份两侧必然不等（实测：门店 153 的 11-30 销售额 5,960.00 正好是差额）。
--   ⇒ 那些月份由 `sealed_period_cutoff()` 排除，等窗口滑过月末后自动纳入。
--
-- 本测试（severity=**warn**，不阻断 job）把「被排除的月份」逐月列出来并存进 `dbt_test__audit`：
--   **跳过 ≠ 通过**。没有这一条，每月 1–3 号的「绿」就是空转绿——本仓对它的红线写得很清楚。
--
-- 判据只读 mart（不需要湖）：这些月份在 mart 里**有行**，说明它们已结束、只是还没封版。
-- 正常形态：每月 1–3 号出现 1 行（上个月）。持续超过 5 天仍出现 ⇒ 说明审计窗口没在前进，
-- 人或巡检应该过问（WARN 行会一直在表里，按 period 计数即可）。
with deferred as (
    select
        period,
        count(*) as rows_n,
        sum(actual_sale)::numeric(20,4) as actual_sale_v
    from {{ ref('mart_goal_achievement__monthly_store_sale') }}
    where period >= {{ sealed_period_cutoff() }}
      and period < {{ compile_time_month() }}
    group by 1
)
select
    period,
    rows_n,
    actual_sale_v,
    '该月已结束但最后几日仍在审计窗口外 ⇒ 本期跳过比对（等 audit_until_date 滑过月末；WARN 非失败）' as note
from deferred
