-- 002_goal_scheme_period.sql — 目标方案 / 目标期（F0.1，计划 2026-12-03-goal-zero-code-scheme-period）
--
-- 只存配置与期状态：目标值在 forms、指标/报表在 data、通知在 notify（D13）。
-- 幂等：部署脚本每次全量重跑全部迁移（团队规则 db-migration §1）。
create table if not exists goals.goal_scheme (
  org            text not null,
  key            text not null,              -- 如 monthly_store_sale
  version        integer not null default 1,
  label          text not null,
  period_kind    text not null check (period_kind in ('month')),
  dimensions     text[] not null,
  target_source  jsonb not null,             -- { formDef, valueFields: { metricKey: field } }
  actuals        jsonb not null,             -- { metricKey: metricId }
  status         text not null default 'draft' check (status in ('draft', 'published', 'retired')),
  owner_dept     text,
  created_by     text not null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  primary key (org, key, version)
);
create index if not exists goal_scheme_latest_idx
  on goals.goal_scheme (org, key, version desc);

create table if not exists goals.goal_period (
  org         text not null,
  scheme_key  text not null,
  period      text not null,                 -- YYYY-MM
  round_id    text,                          -- forms.collection_round（跨模块引用，不建外键）
  state       text not null default 'open' check (state in ('open', 'closed')),
  closed_at   timestamptz,
  created_at  timestamptz not null default now(),
  primary key (org, scheme_key, period),
  check (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);

-- 数据面 job 的唯一读面：只暴露已发布方案；视图必须 DROP + CREATE（db-migration §1）。
drop view if exists goals.v_goal_scheme;
create view goals.v_goal_scheme as
select org, key, version, label, period_kind, dimensions, target_source, actuals,
       owner_dept, updated_at
  from goals.goal_scheme
 where status = 'published';
