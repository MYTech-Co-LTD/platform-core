-- 061_monitor_granular.sql — 业务监控细粒度（字段 / 范围 / 分组逐组判定，2026-12-06）。
--
-- 三个新维度都**只影响求值口径**，不改状态机与投递语义：
--   · measure_metric_id：报表面板的哪一列度量（多度量面板没有单一 metricId）；
--   · group_by：按某个粒度维度分组，**逐组**比较阈值（每个门店/战区/品类各自判）；
--   · monitor_run.groups：本轮越界的组（组名 + 值）——只进台账，**不进通知 payload**
--     （spec §9：通知不带数值）。
--
-- 幂等：部署每次全量重跑全部迁移（团队规则 db-migration §1）。

alter table data.monitor
  add column if not exists measure_metric_id text;
alter table data.monitor
  add column if not exists group_by text;

alter table data.monitor_run
  add column if not exists groups jsonb;
