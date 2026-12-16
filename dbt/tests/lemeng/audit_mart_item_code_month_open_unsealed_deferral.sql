{{ config(tags=['audit'], severity='warn', store_failures=true) }}
-- 「上个月这一期被跳过了」必须看得见（同 audit_lemeng__goal__sealed_deferral 的纪律）。
--
-- `audit_mart_item_code_month_open_ties_to_source` 只比已封版的月。每月 1–2 号，增量模型里的上个月
-- 还没封版（最后几天仍在小时级重采窗口里）⇒ 那条对账这一期是空转的。本条（severity=**warn**，不阻断 job）
-- 把被跳过的月份列出来存进 `dbt_test__audit`：**跳过 ≠ 通过**。
--
-- 正常形态：每月 1–2 号出现 1 行（上个月）；其余日子 0 行。持续超过 3 天仍出现 ⇒ 审计窗口没在前进，该过问。
select period,
       count(*) as rows_n,
       sum(sale_amount)::numeric(20,4) as sale_amount_v,
       '该月在近两个月增量里，但还没封版 ⇒ 本期跳过比对（等 sealed_period_cutoff 滑过月末；WARN 非失败）' as note
from {{ ref('mart_item_code_month_open') }}
where period >= {{ sealed_period_cutoff() }}
  and period < {{ compile_time_month() }}
group by 1
