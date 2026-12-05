{{ config(
    materialized='view',
    pre_hook="create table if not exists goal_frozen_wholesale_daily as select * from {{ ref('mart_wholesale_external_daily_live') }} where false"
) }}

-- mart_wholesale_external_daily.sql — 生效视图（D9）：已封版期的业务日读冻结表，其余读活表。
select * from goal_frozen_wholesale_daily
union all
select * from {{ ref('mart_wholesale_external_daily_live') }}
 where to_char(bizday, 'YYYY-MM') not in (select distinct to_char(bizday, 'YYYY-MM') from goal_frozen_wholesale_daily)
