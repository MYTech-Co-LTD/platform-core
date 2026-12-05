{{ config(materialized='table') }}

-- stg_goal_values__monthly_store_breakdown.sql — 目标 breakdown 段①（P1a，2026-12-04）。
-- 只碰 forms 提交湖 parquet（无 join，B1）；payload 逐字段 schema-on-read 提取。
-- 兼容：v1/v2 提交缺 level ⇒ 按 store；缺 target_delivery ⇒ 回落 target_outbound；
-- 空维度键统一落 __ALL__（total/区域行的哨兵）。

select distinct on (r['submission_id']::bigint)
    r['batch_id']::varchar as batch_id,
    {{ subject_org() }} as org,
    r['bizday']::date as bizday,
    r['submission_id']::bigint as submission_id,
    r['submitted_at']::timestamptz as submitted_at,
    coalesce(nullif(json_extract_string(r['payload'], '$.level'), ''), 'store') as level,
    coalesce(nullif(json_extract_string(r['payload'], '$.category'), ''), '__ALL__') as category,
    json_extract_string(r['payload'], '$.period') as period,
    case
        -- v1 目标表单没有 system_book 字段，历史提交都属于 3120（单账套期）；
        -- 映射到 3120 才能与 v3 的同店目标按 (period, 账套, 门店) 去重，否则每店两份。
        when coalesce(nullif(json_extract_string(r['payload'], '$.level'), ''), 'store') = 'store'
             and nullif(json_extract_string(r['payload'], '$.system_book'), '') is null then '3120'
        else coalesce(nullif(json_extract_string(r['payload'], '$.system_book'), ''), '__ALL__')
    end as system_book,
    coalesce(nullif(json_extract_string(r['payload'], '$.region_l1'), ''), '__ALL__') as region_l1,
    coalesce(nullif(json_extract_string(r['payload'], '$.region_name'), ''), '__ALL__') as region_name,
    coalesce(nullif(json_extract_string(r['payload'], '$.branch_num'), ''), '__ALL__') as branch_num,
    cast(json_extract_string(r['payload'], '$.target_sale') as decimal(18,4)) as target_sale,
    coalesce(
        cast(json_extract_string(r['payload'], '$.target_delivery') as decimal(18,4)),
        cast(json_extract_string(r['payload'], '$.target_outbound') as decimal(18,4))
    ) as target_delivery,
    cast(json_extract_string(r['payload'], '$.target_outbound_amt') as decimal(18,4)) as target_outbound_amt,
    cast(json_extract_string(r['payload'], '$.target_outbound_profit') as decimal(18,4)) as target_outbound_profit
from read_parquet(
    's3://{{ var("zos_bucket") }}/{{ var("forms_submission_prefix") }}/bizday=*/batch_id=*/all.parquet'
) r
where r['form_def_id'] = 'goal-monthly-store'
-- 同一 submission 可能因回填修正被重新导出（新 batch_id）⇒ 取最新批次，避免旧 payload 参与
order by r['submission_id']::bigint, r['batch_id']::varchar desc
