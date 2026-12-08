-- 守恒：mart 的 3120 配送金额 = fct_hq_outbound transfer 3120 **同窗口**金额（1 分容差）。
--
-- ⚠️ **刻意不用 strftime / date_trunc**（2026-12-08 实测）：只要出现 DuckDB 方言，整条就被
--   pg_duckdb 路由进 DuckDB，而这两列是无精度 numeric ⇒ 裸 sum() Binder Error、cast 也救不回
--   （`Unsupported PostgreSQL type`）。改用纯 PG 的日期字面量比较
--   `bizday < (period_cutoff || '-01')::date` ⇒ 查询留在 PG，无跨引擎问题。
--
-- ⚠️ 窗口必须两侧同源、且只比**已封版月份**（2026-12-08，#3200 后续）：
--   本测试原先两侧都不设窗口 —— mart 是每天 09:40 重建的**日快照**，而 fct 整天在被
--   增量写入 ⇒ 当月（未封版）必然出现「fact > mart」的日差。实测 2026-12-08：
--   已闭合月份两侧逐分相等，当月差 211,264.66，**恰等于 12-07 一天的金额**
--   （mart 覆盖到 12-06，fact 含 12-07）⇒ 不是数据问题，是拿快照比活数据。
--   同族惯例（audit_lemeng__goal__*）：period < sealed_period_cutoff() / bizday < audit_until_date()。
with mart as (
    select sum(delivery_amount::numeric(20,2)) as v
    from {{ ref('mart_goal_outbound') }}
    where period < {{ sealed_period_cutoff() }}
),
fact as (
    select sum(r_net::numeric(20,2)) as v
    from {{ ref('fct_hq_outbound') }}
    where domain = 'transfer' and system_book = '3120'
      and bizday < {{ audit_until_date() }}
      and bizday < ({{ sealed_period_cutoff() }} || '-01')::date
)
select mart.v as mart_delivery, fact.v as fact_delivery
from mart, fact
where abs(mart.v - fact.v) > 1
