-- 003_goal_period_report.sql — 期 ↔ 报表实例绑定（2026-12-04）
--
-- 目标报表由 goal-period-report.mjs 生成；把实例 id 存在期上，控制台直接深链，
-- 不再按标题解析（标题可被改，且 /reports 会返回全量 spec）。
-- 幂等：add column if not exists（迁移会被重复执行）。
alter table goals.goal_period
  add column if not exists report_id text;
