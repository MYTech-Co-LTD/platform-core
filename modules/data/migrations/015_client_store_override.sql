-- 015_client_store_override.sql — 批发客户→门店的**人工对照表**（#517 段②；spec §5）。
--
-- 原始用途：WO 行的 client_fid→store_code 解析兜底——发布侧（publish-dims）**先查本表，
-- 未命中再走「客户档案名 ↔ dim_branch 名精确同名」**。它兜的是「改名漂移」（一端改名导致
-- 同名断链）：断链行不进取价面 + 大声红 → 人工在这里补一行，发布即恢复。
--
-- **语义订正（2026-12-18，#3313，063 迁移加列后的终态）**：一行有两种形态——
--   · store_code 是 dim_branch.code 的既有值 ⇒ 普通对照（上面的原始用途）；
--   · store_code 不在门店维里、且 store_name <> '' ⇒ **这一行定义一个外部客户门店**
--     （独立账套的客户，不是分支机构；由 data.v_aftersales_store 发布给售后）。
-- 分工铁律不变：dim_branch 是门店唯一事实源；本表只存「键→码」对照，行不进 dim_branch、
-- 不进任何门店列表（外部客户只进售后的提报主体视图）。发布侧不校验外键仍是有意的。
--
-- 维护方式：普通对照 = SQL 手工维护；外部客户 = `scripts/aftersales-external-store.mjs upsert`（写审计）。无管理 UI（YAGNI）。
-- 幂等：drop 重建（063 在同一轮稍后补 store_name / enable 两列）。
-- ⚠️ 063 的稳定视图 data.v_aftersales_store 依赖本表 ⇒ drop 表前必须先摘掉它，别删这一行。
drop view if exists data.v_aftersales_store;
drop table if exists data.client_store_override;

create table data.client_store_override (
  org        text not null,
  client_fid text not null,
  store_code text not null,
  primary key (org, client_fid)
);
