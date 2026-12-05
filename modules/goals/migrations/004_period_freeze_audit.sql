-- 004_period_freeze_audit.sql — 期封版（定格）台账（2026-12-05，D9）
--
-- 冻结动作由数据面收敛器 goal-period-freeze.mjs 执行（它同时写数仓的冻结表）；本表是
-- **平台库侧的台账**：每期每次冻结一行，detail 记各冻结表的行数。重开不删台账（解冻由收敛器
-- 按 state 执行，台账保留历史）。幂等：create table if not exists。
create table if not exists goals.period_freeze_audit (
  id          bigserial primary key,
  org         text not null,
  period      text not null,
  frozen_by   text not null,
  frozen_at   timestamptz not null default now(),
  detail      jsonb not null default '{}'::jsonb
);
create index if not exists period_freeze_audit_org_period_idx
  on goals.period_freeze_audit (org, period, frozen_at desc);
