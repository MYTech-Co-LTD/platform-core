{{ config(
    materialized='view',
    pre_hook="create table if not exists goal_frozen_outbound_breakdown as select * from {{ ref('mart_outbound_breakdown_live') }} where false"
) }}

-- mart_outbound_breakdown.sql — 生效视图（D9）：已封版期的业务日读冻结表，其余读活表。
select * from goal_frozen_outbound_breakdown
union all
select * from {{ ref('mart_outbound_breakdown_live') }}
 where to_char(bizday, 'YYYY-MM') not in (select distinct to_char(bizday, 'YYYY-MM') from goal_frozen_outbound_breakdown)
