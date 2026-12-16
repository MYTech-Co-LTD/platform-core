-- 026_identity.sql — 平台自持身份与权限：账号、角色、成员、授权五张表
--（ADR docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md §4.2，umbrella #3240）。
--
-- 为什么要有这五张表：账号、角色、权限授予的权威从共享 Casdoor 迁到平台库。
-- 切换开关 PLATFORM_IDENTITY_SOURCE 默认仍走 Casdoor——本迁移只建表、不写任何行；
-- 存量数据由导入工具在切换前灌入（后续 PR）。
--
-- 结构上的三个硬约束（不靠调用方自觉）：
--   ① account_password_needs_admin：有密码的必须是平台超管（ADR D1、§4.3）；
--   ② account_wecom_uq：同一租户内一个企微 ID 只对应一个账号。是**部分**唯一索引——没有企微 ID 的账号
--      可以有任意多个（服务账号、命令建的账号都属这一类）；
--   ③ 删账号时它的成员关系与账号授权随外键级联消失；角色还有成员或授权时删不掉（restrict，ADR §6 第 5 条）
--      ——不靠代码里「先查后删」。
--
-- 不建权限码目录表：码的全集来自 manifest，库里只有授予关系（ADR §4.2）。
-- 订阅沿用既有的 platform.tenant_module，本迁移不动它。
--
-- 编号 026：取 main 上的下一个空号（025 是 identity_link 的订正）。
-- 幂等：create table / index if not exists；不含 DML，可随每次部署重跑。
create table if not exists platform.account (
  tenant_id         integer not null references platform.tenant(id) on delete cascade,
  name              text    not null,            -- 账号名 = 各处既有的 Casdoor 用户名（不改名，ADR D5）
  display_name      text    not null,
  wecom_userid      text,                        -- 企微 userid；NULL = 没有绑定企微身份
  is_forbidden      boolean not null default false,
  is_platform_admin boolean not null default false,
  password_hash     text,                        -- scrypt 哈希串；NULL = 不能密码登录
  created_via       text    not null,            -- migration | wecom-sync | wecom-jit | cli
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  primary key (tenant_id, name),
  constraint account_password_needs_admin
    check (password_hash is null or is_platform_admin)
);
-- 同租户内企微 ID 唯一；只对「有企微 ID」的行生效
create unique index if not exists account_wecom_uq
  on platform.account (tenant_id, wecom_userid) where wecom_userid is not null;

create table if not exists platform.role (
  tenant_id    integer not null references platform.tenant(id) on delete cascade,
  name         text    not null,                 -- 角色短名 = 数据范围分配里的主体名（不改名）
  display_name text    not null,
  created_at   timestamptz not null default now(),
  primary key (tenant_id, name)
);

create table if not exists platform.account_role (
  tenant_id    integer not null,
  role_name    text    not null,
  account_name text    not null,
  primary key (tenant_id, role_name, account_name),
  -- restrict：角色还有成员时删不掉（先摘干净再删，ADR §6 第 5 条）
  constraint account_role_role_fk
    foreign key (tenant_id, role_name) references platform.role(tenant_id, name) on delete restrict,
  -- cascade：删账号时它的成员关系一并消失
  constraint account_role_account_fk
    foreign key (tenant_id, account_name) references platform.account(tenant_id, name) on delete cascade
);
create index if not exists account_role_account_idx
  on platform.account_role (tenant_id, account_name);

-- 账号直接持有的权限码
create table if not exists platform.account_grant (
  tenant_id    integer not null references platform.tenant(id) on delete cascade,
  code         text    not null,                 -- manifest 里声明的权限码；已下线模块遗留的孤儿码允许存在（ADR §4.2）
  account_name text    not null,
  granted_by   text,                             -- 操作者账号；导入工具写 migration
  granted_at   timestamptz not null default now(),
  primary key (tenant_id, code, account_name),
  constraint account_grant_account_fk
    foreign key (tenant_id, account_name) references platform.account(tenant_id, name) on delete cascade
);
create index if not exists account_grant_account_idx
  on platform.account_grant (tenant_id, account_name);

-- 角色持有的权限码
create table if not exists platform.role_grant (
  tenant_id integer not null references platform.tenant(id) on delete cascade,
  code      text    not null,
  role_name text    not null,
  granted_by text,
  granted_at timestamptz not null default now(),
  primary key (tenant_id, code, role_name),
  -- restrict：角色还有授权时删不掉（今天在 Casdoor 里删角色不清引用，重建同名角色会继承旧授权）
  constraint role_grant_role_fk
    foreign key (tenant_id, role_name) references platform.role(tenant_id, name) on delete restrict
);
create index if not exists role_grant_role_idx
  on platform.role_grant (tenant_id, role_name);
