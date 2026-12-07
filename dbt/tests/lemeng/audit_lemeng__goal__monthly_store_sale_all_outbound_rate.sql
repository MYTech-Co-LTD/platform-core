{{ config(tags=['audit'], store_failures=true) }}
-- audit_lemeng__goal__monthly_store_sale_all_outbound_rate.sql — 指标
-- `lemeng:goal:monthly_store_sale_all_outbound_rate` 的**独立复算**（对账，件② #2708）。
--
-- 口径与边界（封版月、T-3 窗口、空集合法）**逐字同** sale 侧那条：
--   dbt/tests/lemeng/audit_lemeng__goal__monthly_store_sale_all_sale_rate.sql 头注。
-- 差异只有两处：目标字段 = `target_outbound`；实际值 = `fct_branch_indicator.transfer_money`
-- （D10 门店配送金额 = 出库金额的门店级可加腿；`lemeng:outbound:amount` 无门店维，按店 join 不成立）。
with recheck_goal as (
    select
        json_extract_string(r['payload'], '$.period') as period,
        json_extract_string(r['payload'], '$.system_book') as system_book,
        json_extract_string(r['payload'], '$.branch_num') as branch_num,
        cast(json_extract_string(r['payload'], '$.target_outbound') as decimal(38,10)) as target_outbound,
        r['submitted_at']::timestamptz as submitted_at,
        r['submission_id']::bigint as submission_id
    from read_parquet(
        's3://{{ var("zos_bucket") }}/{{ var("forms_submission_prefix") }}/bizday=*/batch_id=*/all.parquet'
    ) r
    where r['form_def_id'] = 'goal-monthly-store'
      -- 取数面行域（与 staging 同源宏）：v4 起同一表单承载五个层级，非门店行 branch_num='__ALL__'。
      -- 不筛 ⇒ 57 行被 distinct on 压成 1 行、actual 恒 0（2026-12-05 起四条 goal 审计数额级不符）。
      -- 账套面：全账套目标只取 v2（system_book 非空）——同上
      and json_extract_string(r['payload'], '$.system_book') is not null
      and {{ goal_store_row_predicate("json_extract_string(r['payload'], '$.branch_num')", "json_extract_string(r['payload'], '$.level')") }}
      and r['bizday']::date < {{ audit_until_date() }}
      and json_extract_string(r['payload'], '$.period') < {{ sealed_period_cutoff() }}
),
goal_latest as (
    -- 取每 (period, 账套, 门店) 最新一次提交。**不能写 DISTINCT ON**：本文件整条路由进 DuckDB
    -- （含 read_parquet），DuckDB 没有 DISTINCT ON（#2750 真机）；row_number 两引擎都支持。
    -- 键必须带 system_book：_all 族两本账套的门店号有重叠，且下方 recheck 用
    -- using (period, system_book, branch_num) 关联（漏了它 = USING 列不存在，2026-12-05 真机）。
    select period, system_book, branch_num, target_outbound
    from (
        select
            period, system_book, branch_num, target_outbound,
            row_number() over (
                partition by period, system_book, branch_num
                order by submitted_at desc nulls last, submission_id desc
            ) as rn
        from recheck_goal
        where period ~ '^[0-9]{4}-[0-9]{2}$'
          and system_book is not null and system_book <> ''
          and branch_num is not null
          and branch_num <> ''
    ) t
    where rn = 1
),
recheck_actual as (
    select
        strftime(date_trunc('month', f.bizday), '%Y-%m') as period,
        f.system_book::text as system_book,
        f.branch_num::text as branch_num,
        sum(f.transfer_money)::numeric(20,4) as actual_outbound
    from {{ ref('fct_branch_indicator') }} f
    where 1 = 1
      and f.bizday >= (select min((period || '-01')::date) from goal_latest)
      and f.bizday <= (select max(((period || '-01')::date + interval '1 month' - interval '1 day')::date) from goal_latest)
      and f.bizday < {{ audit_until_date() }}
      and strftime(date_trunc('month', f.bizday), '%Y-%m') < {{ sealed_period_cutoff() }}
    group by 1, 2, 3
),
recheck as (
    select
        sum(coalesce(a.actual_outbound, 0))::numeric(20,4) as actual_v,
        sum(g.target_outbound)::numeric(20,4) as target_v
    from goal_latest g
    left join recheck_actual a using (period, system_book, branch_num)
),
materialized as (
    select
        sum(actual_outbound)::numeric(20,4) as actual_v,
        sum(target_outbound)::numeric(20,4) as target_v
    from {{ ref('mart_goal_achievement__monthly_store_sale_all') }}
    where collected_bizday < {{ audit_until_date() }}
      and period < {{ sealed_period_cutoff() }}
)
select
    a.actual_v as recheck_actual,
    b.actual_v as materialized_actual,
    a.target_v as recheck_target,
    b.target_v as materialized_target,
    '复算与物化不一致（lemeng:goal:monthly_store_sale_all_outbound_rate，#2708）' as note
from recheck a
cross join materialized b
where abs(coalesce(a.actual_v, 0) - coalesce(b.actual_v, 0)) > 0.01
   or abs(coalesce(a.target_v, 0) - coalesce(b.target_v, 0)) > 0.01
