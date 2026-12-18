-- 063_aftersales_store_view.sql — 对照表加两列 + 售后提报主体视图（2026-12-18，#3313）
--
-- 背景：山海有两家客户是**独立账套**的使用者（不是 3120/64188 的分支机构，只是 3120 的批发客户）。
-- 售后的「门店」只认门店维 dim_branch ⇒ 它们搜不到门店、批发出库单也因「客户挂不到门店」不进
-- 取价面。数据都在湖里，缺的只是「这家客户算一个提报主体」的身份。
--
-- ① 对照表加两列。语义（订正 015 头注与 #500 spec §5）：
--    · store_code 是门店维里已有的编码 ⇒ 普通对照（原语义不变）；
--    · store_code 不在门店维里、且 store_name <> '' ⇒ **这一行定义一个外部客户门店**。
--    存量行两列取默认值 ⇒ 行为逐字不变。
-- ② 稳定视图 data.v_aftersales_store = 门店维 ∪ 启用的外部客户（售后经 manifest dataDependencies
--    只读消费；列形状与门店维一致，多一列 kind）。外部客户**不是门店**：不进 dim_branch、
--    不进门店画像、不计入门店数。
--
-- ⚠️ 本视图依赖 dim_branch 与 client_store_override，而 009 / 015 是「drop 后重建」——
--    全量重跑时那两个文件必须先摘掉本视图（否则 drop table 报依赖），它们各有一行
--    `drop view if exists data.v_aftersales_store`，别删。
-- 幂等：add column if not exists；视图 drop + create（不用 create or replace）。
alter table data.client_store_override
  add column if not exists store_name text not null default '',
  add column if not exists enable    boolean not null default true;

drop view if exists data.v_aftersales_store;
create view data.v_aftersales_store as
select b.org, b.code, b.name, b.enable, b.address, b.phone,
       'branch'::text as kind, b.source_book
  from data.dim_branch b
union all
select o.org, o.store_code, o.store_name, o.enable,
       null::text, null::text,
       'external'::text, null::text
  from data.client_store_override o
 where o.store_name <> ''
   and o.enable
   and not exists (
     select 1 from data.dim_branch b where b.org = o.org and b.code = o.store_code
   );
