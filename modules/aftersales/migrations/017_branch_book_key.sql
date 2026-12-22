-- 017_branch_book_key.sql — 售后门店引用切 canonical key（#3321，2026-12-22）
-- 正典：docs/superpowers/specs/2026-12-22-branch-book-key-design.md
--
-- 背景：data.dim_branch.code 改为 `账套:源编码`（旧裸编码会跨账套撞名）。存量
-- employee / employee_store / ticket 的 store_code 是旧裸编码，必须按 data.dim_branch
-- 的旧发布行映射到 canonical key（撞名 code 旧口径 = 3120 那行）。
--
-- 兼容两种执行顺序（loader 按目录名加载模块迁移，不保证 data 在 aftersales 之前）：
--   · data 064 已跑：dim_branch 有 branch_code 列、旧行已 canonical ⇒ 用 branch_code 匹配；
--   · data 064 未跑：dim_branch 是旧形状（code 裸编码）⇒ 用 code 匹配并拼出 source_book:code。
-- 幂等：已含 `:` 的 store_code 不再改写；空值不动；重复执行无副作用。
do $$
declare
  has_branch_code boolean := false;
begin
  if to_regclass('data.dim_branch') is null then
    return;
  end if;

  select exists (
    select 1 from information_schema.columns
     where table_schema = 'data' and table_name = 'dim_branch' and column_name = 'branch_code'
  ) into has_branch_code;

  if has_branch_code then
    with legacy as (
      select distinct on (org, branch_code)
             org, branch_code, code
        from data.dim_branch
       where branch_code <> ''
       order by org, branch_code, source_book asc
    )
    update aftersales.employee e
       set store_code = l.code
      from legacy l
     where e.org = l.org
       and e.store_code = l.branch_code
       and e.store_code <> ''
       and position(':' in e.store_code) = 0;

    with legacy as (
      select distinct on (org, branch_code)
             org, branch_code, code
        from data.dim_branch
       where branch_code <> ''
       order by org, branch_code, source_book asc
    )
    update aftersales.employee_store es
       set store_code = l.code
      from legacy l
     where es.org = l.org
       and es.store_code = l.branch_code
       and es.store_code <> ''
       and position(':' in es.store_code) = 0
       and not exists (
         select 1 from aftersales.employee_store x
          where x.org = es.org and x.employee_id = es.employee_id and x.store_code = l.code
       );

    with legacy as (
      select distinct on (org, branch_code)
             org, branch_code, code
        from data.dim_branch
       where branch_code <> ''
       order by org, branch_code, source_book asc
    )
    update aftersales.ticket t
       set store_code = l.code
      from legacy l
     where t.org = l.org
       and t.store_code = l.branch_code
       and t.store_code <> ''
       and position(':' in t.store_code) = 0;
  else
    with legacy as (
      select distinct on (org, code)
             org, code, source_book || ':' || code as canonical
        from data.dim_branch
       order by org, code, source_book asc
    )
    update aftersales.employee e
       set store_code = l.canonical
      from legacy l
     where e.org = l.org
       and e.store_code = l.code
       and e.store_code <> ''
       and position(':' in e.store_code) = 0;

    with legacy as (
      select distinct on (org, code)
             org, code, source_book || ':' || code as canonical
        from data.dim_branch
       order by org, code, source_book asc
    )
    update aftersales.employee_store es
       set store_code = l.canonical
      from legacy l
     where es.org = l.org
       and es.store_code = l.code
       and es.store_code <> ''
       and position(':' in es.store_code) = 0
       and not exists (
         select 1 from aftersales.employee_store x
          where x.org = es.org and x.employee_id = es.employee_id and x.store_code = l.canonical
       );

    with legacy as (
      select distinct on (org, code)
             org, code, source_book || ':' || code as canonical
        from data.dim_branch
       order by org, code, source_book asc
    )
    update aftersales.ticket t
       set store_code = l.canonical
      from legacy l
     where t.org = l.org
       and t.store_code = l.code
       and t.store_code <> ''
       and position(':' in t.store_code) = 0;
  end if;
end $$;
