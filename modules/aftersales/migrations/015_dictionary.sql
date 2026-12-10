-- 015_dictionary.sql — 售后选项字典（2026-12-10）
--
-- 为什么要字典：报损原因的快捷标签、提报规范性、损耗类别都是「运营可维护的候选值」。
-- 之前分别硬编码在移动端、处理弹窗和 DB check 里，改一个词要发版。
--
-- 模型：code 稳定（工单/业务引用它），label 可改（展示），enabled 停用不删除
-- ——被工单引用过的项停用后老单仍能按 code 找到标签；label 改名不回填历史。
-- 按 org 隔离；同一 (org, dict_key, code) 唯一。
--
-- 幂等：全部 if not exists。
create table if not exists aftersales.dict_item (
  id         bigserial primary key,
  org        text not null,
  dict_key   text not null,
  code       text not null,
  label      text not null,
  sort       integer not null default 0,
  enabled    boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists aftersales_dict_item_org_key_code_idx
  on aftersales.dict_item(org, dict_key, code);
create index if not exists aftersales_dict_item_org_key_idx
  on aftersales.dict_item(org, dict_key, enabled, sort);

-- 提报规范性改为字典驱动：枚举 check 必须去掉，否则新增选项写不进工单。
-- 历史值仍是合法 code（默认字典保留原 5 个 code），不需要回填。
alter table aftersales.ticket
  drop constraint if exists ticket_submission_quality_check;
