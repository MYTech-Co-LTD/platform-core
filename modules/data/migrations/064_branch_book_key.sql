-- 064_branch_book_key.sql — 门店维跨账套唯一键（#3321，2026-12-22）
-- 正典：docs/superpowers/specs/2026-12-22-branch-book-key-design.md
--
-- 背景：3120（熊喵）/ 64188（品品甜）门店互不重合，但各自编码会撞名（如 永仁01 同时是两家店）。
-- 009 的 distinct on (org, code) 跨账套去重会把 64188 撞名门店折叠丢掉。终态：
--   · data.dim_branch.code = source_book || ':' || branch_code（租户内唯一门店键；消费方仍读 code/store_code）
--   · data.dim_branch.branch_code = 源侧门店编码（展示 / 搜索 / 回溯）
--   · source_book 记录账套；两账套门店全量发布（发布在 publish-dims.mjs，不在迁移）
--
-- 幂等：可裸跑多遍。add column if not exists；只改写尚未 canonical 的行；视图 drop + create。
-- 旧行映射：store_profile / store_profile_audit / 普通对照（store_name=''）的裸 store_code
-- 按当前 dim_branch 唯一旧发布行（撞名 code 旧口径 = 3120）映射到 canonical key；
-- 外部客户（store_name<>''，X… 编码）的 store_code 保持不动。
-- ⚠️ 旧映射必须在本迁移期间完成：下次 publish-dims 会用新键整批替换 dim_branch，旧裸行不再存在。

alter table data.dim_branch
  add column if not exists branch_code text not null default '';

-- 旧行：009 时代 code 是源编码、branch_code 为空 ⇒ 先回填源编码，再改写为 canonical key。
update data.dim_branch
   set branch_code = code
 where branch_code = ''
   and position(':' in code) = 0;

update data.dim_branch
   set code = source_book || ':' || branch_code
 where branch_code <> ''
   and code = branch_code;

-- 旧裸 store_code → canonical（撞名 code 取旧发布行所属账套，旧 dim 唯一行；distinct 兜底重放）。
with legacy as (
  select distinct on (org, branch_code)
         org, branch_code, code
    from data.dim_branch
   where branch_code <> ''
   order by org, branch_code, source_book asc
)
update data.store_profile sp
   set store_code = l.code
  from legacy l
 where sp.org = l.org
   and sp.store_code = l.branch_code
   and position(':' in sp.store_code) = 0
   and not exists (
     select 1 from data.store_profile x
      where x.org = sp.org and x.store_code = l.code
   );

with legacy as (
  select distinct on (org, branch_code)
         org, branch_code, code
    from data.dim_branch
   where branch_code <> ''
   order by org, branch_code, source_book asc
)
update data.store_profile_audit a
   set store_code = l.code
  from legacy l
 where a.org = l.org
   and a.store_code = l.branch_code
   and a.store_code <> ''
   and position(':' in a.store_code) = 0;

with legacy as (
  select distinct on (org, branch_code)
         org, branch_code, code
    from data.dim_branch
   where branch_code <> ''
   order by org, branch_code, source_book asc
)
update data.client_store_override o
   set store_code = l.code
  from legacy l
 where o.org = l.org
   and o.store_name = ''
   and o.store_code = l.branch_code
   and position(':' in o.store_code) = 0;

-- 取价面存量行：旧裸 store_code 映射到 canonical，避免部署后到首次重新发布前
-- 用 canonical 门店键查旧 raw 行失败（外部客户 X… 编码不在 dim_branch，自然跳过）。
with legacy as (
  select distinct on (org, branch_code)
         org, branch_code, code
    from data.dim_branch
   where branch_code <> ''
   order by org, branch_code, source_book asc
)
update data.dim_settlement_order_line l
   set store_code = l2.code
  from legacy l2
 where l.org = l2.org
   and l.store_code = l2.branch_code
   and position(':' in l.store_code) = 0;

-- 稳定视图随门店键重建（057/063 的旧定义仍 join b.code；此处覆盖为 canonical 形状）。
-- v_store_profile 列形状不变；v_aftersales_store 末尾追加 branch_code（外部客户为 null）。
drop view if exists data.v_aftersales_store;
drop view if exists data.v_store_profile;
create view data.v_store_profile as
select b.org,
       b.code  as store_code,
       b.name  as store_name,
       sp.brand_code,
       br.name as brand_name,
       coalesce(sp.brand_source, '') as brand_source,
       sp.level_code,
       lr.name as level_name,
       coalesce(sp.level_source, '') as level_source,
       sp.updated_at
  from data.dim_branch b
  left join data.store_profile sp
    on sp.org = b.org and sp.store_code = b.code
  left join data.brand_registry br
    on br.org = b.org and br.code = sp.brand_code
  left join data.store_level_registry lr
    on lr.org = b.org and lr.code = sp.level_code;

create view data.v_aftersales_store as
select b.org, b.code, b.name, b.enable, b.address, b.phone,
       'branch'::text as kind, b.source_book, b.branch_code
  from data.dim_branch b
union all
select o.org, o.store_code, o.store_name, o.enable,
       null::text, null::text,
       'external'::text, null::text, null::text
  from data.client_store_override o
 where o.store_name <> ''
   and o.enable
   and not exists (
     select 1 from data.dim_branch b where b.org = o.org and b.code = o.store_code
   );
