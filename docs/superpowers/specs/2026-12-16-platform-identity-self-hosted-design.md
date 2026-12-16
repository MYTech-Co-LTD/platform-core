# 平台自持身份与权限：账号、角色、授权、订阅迁出 Casdoor（ADR + 设计）

> 状态：✅ **已定（2026-12-16 人审通过）**。§0 的取舍已人裁，全文经人审；落地按 §10 分 PR（umbrella issue #3240）。
> 性质：ADR + 设计。**收窄** `2026-11-23-casdoor-boundary-and-subscription-ownership.md`（下称「边界 ADR」）§2 职责矩阵的三行：员工账号、权限码→角色→人、订阅。边界 ADR 的其余终裁原样保留。
> 范围：只约束 platform-core。共享 Casdoor 继续为山海 data-analysis、WeKnora、case-engine 服务到各自停运；**Casdoor 整体停机不在本文**。

## 0 一句话与已裁取舍

platform-core 的账号、角色、权限授予、模块订阅改由平台库（`platform.*`）承载；通过一个**默认仍走 Casdoor** 的开关分实例切换，观察后删除 Casdoor 代码。

| # | 取舍 | 结论（2026-12-16 人裁） |
|---|---|---|
| D1 | 密码登录 | **只属于平台超管**。其他账号没有密码，走密码登录按坏凭据拒绝 |
| D2 | 平台超管 | **带标记的账号，每租户至少一个**；持该租户全部权限码；对租户管理员**可见但只读**；标记与密码只由命令管理 |
| D3 | 其他人怎么进来 | 企微扫码 / 静默授权；**企微成员首次扫码自动建号，零权限** |
| D4 | 订阅 | **必须显式启用才生效**；迁移时把现有订阅写成行；不新建订阅域 |
| D5 | 标识符 | `casdoor_org` / `casdoor_name` / `casdoor_user` **不改名**，语义改为租户键 / 账号名 |
| D6 | 切换 | 开关默认 Casdoor；离线彩排 → mytech → 山海；观察后清理 |
| D7 | 选型 | 平台自持。否决：一步硬切（没有回滚面）、不迁（与目标相悖）、换轻量 IdP（仍是外部依赖，还得迁一遍） |

D2 的「可见但只读」是对评审时「不可见」的订正。超管往往同时是组织里的真人，会出现在角色页和组织树里；把它藏起来，就成了「角色里有这个人、用户列表里没有」的幽灵成员。所以改成**可见、带标记、所有写操作拒绝**。

## 1 为什么现在做

- **目标是彻底下线 Casdoor。** 2026-12-16 盘点：除山海 data-analysis 外，platform-core 的两个实例是仅有的活消费者；data-analysis 将随业务迁入 platform-core 后停运。让平台先脱钩，是整件事里现在就能做的部分。
- **Casdoor 今天实际只提供四样东西**（代码取证）：账号（含企微 userid、禁用态、少量密码）、角色及成员、权限码授予（码→人、码→角色）、模块订阅。会话、企微与公众号登录、身份绑定、组织架构、通知都已经是平台自己的。
- **依赖的代价已经付过多次**：共享实例静默升级让两个实例陷入启动崩溃循环（#911、#915）；第三方在共用登录页试错锁死 admin 账号，启动的致命路径全挂（#579）；admin 会话 cookie 形状变化导致全员 Unauthorized；共享实例的权限记录命名与更新端点形状带来一整组「Casdoor 三铁律」（AGENTS.md 硬约束 9）。

## 2 目标与非目标

**目标**

1. 切换后的实例在 Casdoor 不可达时照常启动、登录、鉴权。
2. 对使用者不可见：账号名、角色名、权限码、现有会话、个人 Key、身份绑定、数据范围分配全部沿用。
3. 私有化交付不再依赖共享的登录服务。

**非目标**

- data-analysis、WeKnora、case-engine 的登录；给其他系统做统一登录中心。
- 改名（D5）；订阅运营页、试用、到期、计费；多因素认证；自助改资料。
- 平台级的跨租户管理台。跨租户的操作走命令（§9）。

## 3 职责矩阵（订正边界 ADR §2）

| 维度 | 本 ADR 之前 | 本 ADR 之后 |
|---|---|---|
| 员工账号（存储、企微 ID、禁用态） | Casdoor 权威 | **平台库权威**（`platform.account`） |
| 权限码 → 角色 → 人 | Casdoor 权威 | **平台库权威**（`platform.role`、`platform.account_role`、`platform.account_grant`、`platform.role_grant`）。权限码的全集仍只来自 manifest |
| 密码 | Casdoor 存哈希，人人都可有 | 平台库存 scrypt 哈希，**只有平台超管有** |
| 订阅 | 真身归平台（待迁），Casdoor 存运营面记录 | **平台库**（`platform.tenant_module`，显式启用）。真身与记录合一 |
| 渠道 OAuth、身份绑定、访客、会话、组织架构 | 平台 | 平台（不变） |
| 计费、支付 | 不预建 | 不预建（不变） |
| 其他系统的登录 | Casdoor | Casdoor（不变，直到各自停运） |

## 4 架构

### 4.1 分层与边界

遵守两条既有不变量：B1（平台代码只碰 `platform.*`）与 B2（认证代码只在 `packages/auth-core`，只许 `apps/server` 引）。

- **契约与纯函数在 auth-core**（不引数据库依赖，保持「无仓内依赖」）：
  - `IdentityStore` 接口（§4.1.1）。
  - `effectiveScopes`、`collectHolders`（现有，输入形状不变）。
  - `scopesFor`（新）：在 `effectiveScopes` 之上加平台超管规则。
  - `hashPassword` / `verifyPassword`（新）：scrypt。
- **实现在宿主** `apps/server/src/identity/`（新目录）：
  - `pg-identity-store.ts`：SQL 实现，只碰 `platform.*`。
  - `casdoor-identity-store.ts`：适配器，包住现有 `CasdoorClient`。**只在切换期存在**，清理 PR 删除。
  - `identity-source.ts`：读开关 `PLATFORM_IDENTITY_SOURCE`。
- **调用点只认 `IdentityStore`**，不认具体后端。`CasdoorClient` 从此只被适配器和迁移工具引用。

> **2026-12-16 订正（PR2a，落地时实测）**：上面把 `casdoor-identity-store.ts` 列在宿主目录，落不了地——B2 的机械判据是「import 说明符含 `casdoor` 的只许出现在 `packages/auth-core/**`」（`scripts/lint-architecture.mjs`），宿主一 import 它就红。适配器动的是 Casdoor 的账号与授权，正是 B2 要圈住的代码，所以**适配器改落 `packages/auth-core/src/casdoor-identity-store.ts`**（它只依赖 `CasdoorClient` 的类型，不引数据库，经桶文件导出）。宿主目录里另有装配工厂 `identity-store-factory.ts`：按身份源造适配器或 `PgIdentityStore`，调用点只认它。
>
> 末句「`CasdoorClient` 从此只被适配器和迁移工具引用」要到 PR3 与清理 PR 之后才完全成立。PR2 阶段以下几处仍直接持有 `CasdoorClient`：管理路由里 Casdoor 独有的几个端点（带密码建号、改密、带 groups 的用户列表）、装载器的权限码供给与订阅读取、组织树为空时回退读 Casdoor 组的路径、集成探针的 `casdoor-admin-session`。它们随 PR3（管理面变化只在 platform 模式生效）与清理 PR 逐一改掉或删除。

#### 4.1.1 接口形状

接口的方法名与参数**刻意和 `CasdoorClient` 现有的公开方法同形**，调用点的改接是机械替换，不改语义：

```ts
export interface IdentityAccount {
  name: string
  displayName: string
  roles: string[]            // 角色短名
  isForbidden: boolean
  isPlatformAdmin: boolean
  wecomUserId: string | null
}
export interface IdentityRole { name: string; displayName: string; users: string[] }   // users 为短名
export interface IdentityGrant { code: string; users: string[]; roles: string[] }       // 短名

export interface IdentityStore {
  // 读。只有「真的不存在」返回 null；任何故障抛错（与 CasdoorClient.getUser 同契约）
  getUser(name: string): Promise<IdentityAccount | null>
  findAccountByWecom(userid: string): Promise<IdentityAccount | null>
  listUsers(): Promise<IdentityAccount[]>
  listRoles(): Promise<IdentityRole[]>
  getGrants(): Promise<IdentityGrant[]>
  // 密码。非平台超管、被禁用、没有密码的账号一律返回 null（与「密码不对」不可区分）
  verifyPassword(username: string, password: string): Promise<{ name: string } | null>
  // 写
  createUser(input: { name: string; displayName?: string; wecomUserId?: string; isForbidden?: boolean; via: string }): Promise<void>
  setUserForbidden(name: string, forbidden: boolean): Promise<void>
  deleteUser(name: string): Promise<void>
  createRole(input: { name: string; displayName?: string }): Promise<void>
  deleteRole(name: string): Promise<void>
  setRoleMembers(name: string, users: readonly string[]): Promise<void>
  grantToUser(code: string, user: string): Promise<void>
  revokeFromUser(code: string, user: string): Promise<void>
  grantToRole(code: string, role: string): Promise<void>
  revokeFromRole(code: string, role: string): Promise<void>
}
```

两点约定：

- **Casdoor 适配器里 `isPlatformAdmin` 恒为 false**。这个概念在 Casdoor 那边不存在，所以超管规则在未切换时是惰性的——这是「未切换行为不变」的结构保证，而不是靠测试去兜。
- Casdoor 适配器的 `findAccountByWecom` 就是 `getUser(userid)`，即今天「账号名等于企微 userid」的行为。
- **平台超管的创建、提升与改密不在通用接口里**，只在 `PgIdentityStore` 上，且只有命令调用（§9）。

#### 4.1.2 权限计算的唯一入口

现在「取用户、取权限、算 scopes」这段逻辑在五个地方各写了一遍（账密登录、企微登录、公众号正式态、会话刷新、个人 Key 与渠道 C）。收成一个宿主函数：

```ts
resolveIdentity(store, name, universe): Promise<{ account, roles, scopes } | null>
// scopes = scopesFor(account, account.roles, await store.getGrants(), universe)
```

- 普通账号：`effectiveScopes`，直挂 ∪ 角色关联，语义逐字不变。
- 平台超管：全集（`PLATFORM_BUILTIN_PERMISSIONS` 加已装载模块 manifest 的权限码，含平台专属码）。规则只在这一处生效，不落授权行，所以授权页和审计脚本里不会把它当成「直挂用户」。
- **权限码全持有不等于绕过数据门**：部门门、报表资产授权、创建者闸照常约束超管。它的 `roles` 就是它实际的角色成员关系。

### 4.2 数据模型（迁移 `026_identity.sql`，幂等）

```sql
create table if not exists platform.account (
  tenant_id         int  not null references platform.tenant(id) on delete cascade,
  name              text not null,
  display_name      text not null,
  wecom_userid      text,
  is_forbidden      boolean not null default false,
  is_platform_admin boolean not null default false,
  password_hash     text,
  created_via       text not null,          -- migration | wecom-sync | wecom-jit | cli
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  primary key (tenant_id, name),
  constraint account_password_needs_admin
    check (password_hash is null or is_platform_admin)
);
create unique index if not exists account_wecom_uq
  on platform.account (tenant_id, wecom_userid) where wecom_userid is not null;

create table if not exists platform.role (
  tenant_id    int  not null references platform.tenant(id) on delete cascade,
  name         text not null,
  display_name text not null,
  created_at   timestamptz not null default now(),
  primary key (tenant_id, name)
);

create table if not exists platform.account_role (
  tenant_id    int  not null,
  role_name    text not null,
  account_name text not null,
  primary key (tenant_id, role_name, account_name),
  foreign key (tenant_id, role_name)    references platform.role(tenant_id, name)    on delete restrict,
  foreign key (tenant_id, account_name) references platform.account(tenant_id, name) on delete cascade
);

-- 授权拆两张表、都带真外键，不共用一张「主体多态」表：
-- 删账号时它的成员关系与授权随外键级联消失；角色还有成员或授权时删不掉（restrict），不靠代码里「先查后删」（§6 第 5 条）。
create table if not exists platform.account_grant (
  tenant_id    int  not null references platform.tenant(id) on delete cascade,
  code         text not null,
  account_name text not null,
  granted_by   text,
  granted_at   timestamptz not null default now(),
  primary key (tenant_id, code, account_name),
  foreign key (tenant_id, account_name) references platform.account(tenant_id, name) on delete cascade
);

create table if not exists platform.role_grant (
  tenant_id int  not null references platform.tenant(id) on delete cascade,
  code      text not null,
  role_name text not null,
  granted_by text,
  granted_at timestamptz not null default now(),
  primary key (tenant_id, code, role_name),
  foreign key (tenant_id, role_name) references platform.role(tenant_id, name) on delete restrict
);
```

约定：

- **账号名是不透明字符串**，租户内唯一。命令建号与控制台相关校验沿用现有字符集（字母数字）；企微同步与自动建号的账号名就是企微 userid。`tenantsub` 保留为禁用名（旧的订阅锚用户，审计与旧会话里还会出现这个名字）。
- **`wecom_userid` 租户内唯一**：一个企微身份只对应一个账号。
- **不建权限码目录表**：全集来自 manifest，库里只有授予关系。授权行引用了已经下线的模块的码时，计算 scopes 时自然无效（门卫只认 manifest 声明的码），只读命令会把这类孤儿行列出来。
- **订阅沿用 `platform.tenant_module`**，语义见 §4.6。
- **服务账号不是新类型**：它是一行「没有企微 ID、没有密码、只靠个人 Key」的普通账号，由命令创建。迁移报告把这类账号单列（§7.3）。

### 4.3 密码

- 哈希用 node 内置的 scrypt，格式 `scrypt$N$r$p$salt$hash`，参数写进串里以便以后加固：`N=2^15`、`r=8`、`p=1`，盐 32 字节，输出 64 字节。校验用恒定时间比较。
- **只有平台超管能有密码**，由数据库检查约束保证（`account_password_needs_admin`），不靠调用方自觉。
- **密码由命令生成**：不少于 24 位的随机串，只在命令的终端输出里出现一次；不进日志、不进命令行参数、不进审计明细。
- 账密登录路由的形状不变：限速、审计、失败文案全部沿用。非超管账号、被禁用账号、没有密码的账号，`verifyPassword` 一律返回 null，对外都是「凭据错误」，不暴露账号是否存在。

### 4.4 平台超管

| 规则 | 内容 |
|---|---|
| 范围 | 每个租户一个或多个，由命令创建或提升。现在的两个生产实例都是单租户部署，实际就是「每个部署一个」 |
| 登录 | 可以用密码，也可以照常用企微扫码（如果它有企微 ID） |
| 权限 | 持该租户全部权限码（§4.1.2）；数据门照常约束 |
| 保护 | 带标记的账号在租户管理员的接口里**可见但只读**：用户列表里带「平台超管」标记；凡是按账号名写它的操作（禁用、删除、授权、收回、改角色成员）一律返回 `FORBIDDEN_TARGET`，与现有的订阅锚用户保护同款 |
| 生命周期 | 创建、提升、改密、撤销标记都只走命令；库里不强制「至少保留一个」，那样会把运维锁死在门外 |

### 4.5 账号从哪来

存量账号来自迁移（§7）。切换后新增账号只有三种来源，**控制台不再提供「新建用户」**：

| 来源 | 何时 | 建出来的账号 |
|---|---|---|
| 通讯录同步 | 定时跑（现有 `org-sync-all` 作业） | 组织树里的全部企微成员；企微状态非激活的建出来就是禁用态（现有语义，issue #1847） |
| 首次扫码自动建号 | 企微直连登录（扫码、静默）时找不到账号，且租户旗标 `wecom_auto_signup` 打开 | 账号名、显示名与企微 ID 都是 userid，**零授权**；审计记 `login.ok { jit: true }` |
| 命令 | 平台超管、服务账号 | 见 §9 |

- **切换时对现有两个租户把 `wecom_auto_signup` 打开**（D3）。这个旗标默认关，是因为历史上自动建的号会连带拿到 `tenant:admin`；那个坑 2026-10-27 已修成零授权。
- **企微登录找账号的顺序**：先按 `wecom_userid` 找，找不到再按「账号名等于 userid」找。第二条是给存量账号留的：有账号没有企微 ID 字段，一直靠账号名登录。迁移报告会把这类账号单列（§7.3）。
- 公众号正式态（访客绑定后升级）不变：仍然要求 `identity_link` 有 active 绑定且账号存在。

### 4.6 订阅

- **一个开关管两件事。** `PLATFORM_IDENTITY_SOURCE=platform` 时，模块是否对该租户启用 = `platform.tenant_module` 里有没有 `enabled = true` 的行，再与已装载模块取交集。**没有行就是未启用。**
- 现有的 `PLATFORM_SUBSCRIPTION_SOURCE=platform` 分支是「没有行 = 启用」，加固 spec（2026-10-27 D4）已判定它是 fail-open，只作回滚档，从未在生产启用。本 ADR 把平台源统一成「没有行 = 未启用」。切换期内，`casdoor` 模式下这个旧变量和它的旧语义原样保留（惰性），清理 PR 一并删除。
- 迁移时把 Casdoor 上 `mod-*`、状态 Active、未过期的订阅写成 `enabled = true` 的行，其余模块不写行。行为与今天一致。
- **以后上线新模块，要对每个租户显式启用一次**（一条命令），否则默认关。自动部署到山海的新模块同样默认关。

### 4.7 不变项

- 会话 JWT 的形状不变（`sub`、`name`、`org`、`scopes`、`roles`、`authVia`、`acct`、`ext`）。切换前签发的 cookie 切换后继续有效，从下一次 5 分钟刷新起，权限来自平台库。
- 个人 Key（`platform.api_key.casdoor_user`）、渠道 C（企微 userid 反查账号）、内部回环签名身份：行为不变，只换数据来源。
- 身份绑定表 `platform.identity_link.casdoor_name`、数据范围分配 `data.scope_assignment` 的主体名、审计的 actor、组织表的成员名：都还是账号名与角色名，逐字沿用。
- 禁用语义不变：密码登录与企微登录被拒；个人 Key 与渠道 C 即时 401；已签发的会话最迟 5 分钟内清掉。
- 对外错误码 `CASDOOR_UNAVAILABLE` 这次不改名（前端与问数插件都认它），记为命名债。

## 5 调用点映射

### 5.1 宿主（15 个文件）

| 位置 | 现在 | 之后 |
|---|---|---|
| `routes/auth.ts`（账密登录） | `verifyPassword` + `getUser` + `getPermissions` | `store.verifyPassword` + `resolveIdentity` |
| `routes/auth-wecom.ts` | 按账号名等于 userid 取账号；自动建号调 `ensureUser` | `findAccountByWecom`；建号调 `createUser` |
| `routes/auth-wechat-oa.ts`（正式态） | `getUser` + `getPermissions` | `resolveIdentity` |
| `session-middleware.ts`（5 分钟刷新） | 同上 | `resolveIdentity` |
| `pat-auth.ts`、`wecom-channel-auth.ts`（每请求实时） | 同上 | `resolveIdentity` |
| `routes/admin.ts`（用户、角色、授权端点） | 直接调 `CasdoorClient` | 经 `IdentityStore`；加超管写保护；去掉建号与改密 |
| `loader.ts` | 启动期向每个租户的组织供给权限码，失败后后台退避重试（#579） | 平台源下不供给；整段在清理 PR 删除 |
| `identity-links.ts` | `getUser` 验证目标账号存在 | 同名方法 |
| `channel-address.ts`、`scope-holders.ts`、`org-directory.ts` | 收件人解析：`listUsers`、`getPermissions`、`listRoles` | 同名方法 |
| `org-sync.ts` 与 `POST /org-sync` | 企微有而平台无时调 `ensureWecomUser` 建号；组织表为空时回退读 Casdoor 的组 | 建号调 `createUser`；回退路径在清理 PR 删除 |
| `integration-probe.ts` 与 `deploy/integration-registry.json` | 探 Casdoor admin 会话（`casdoor-admin-session`） | 条目在清理 PR 删除 |
| `app.ts`、`config.ts` | 构造 `CasdoorClient` 工厂；`CASDOOR_*` 必填 | 按身份源装配存储；平台源下不读 `CASDOOR_*` |

### 5.2 脚本与作业

| 脚本 | 现在 | 之后 |
|---|---|---|
| `scripts/notify-worker.mjs`、`notify-preflight.mjs` | 自建 `CasdoorClient` 解析收件人 | 按身份源装配存储 |
| `scripts/org-sync-all.mjs`（定时） | `listUsers` + `ensureWecomUser` | `listUsers` + `createUser` |
| `scripts/notify-inbox-role-sync.mjs`（定时，两个实例都在跑） | 列用户、列角色、设角色成员、建角色、给角色挂码 | 同名方法 |
| `scripts/backfill-identity-links.mjs`（售后接入 runbook） | `getUser` + `ensureUser` | `getUser` + `createUser` |
| `scripts/audit-permission-holders.mjs` | 只读审计 | 改读存储 |
| `scripts/provision-tenant.mjs` | 建组织 → 租户行 → 锚用户 → 套餐与订阅 → 权限扇出 | 租户行 → 域名 → 启用的模块行 → 平台超管（并入 §9 的命令） |
| `scripts/migrate-tenant-module-to-subs.mjs`、`migrate-data-scopes.mjs` | 一次性迁移脚本 | 随清理 PR 删除：它们依赖 `CasdoorClient`，清理后无从运行 |
| `scripts/dev-stack.mjs`、`smoke-load.mjs`、`oa-p1-smoke.mjs` | 起一个假的 Casdoor（`MockCasdoor`） | 直接用平台库，测试与冒烟不再需要假服务 |

## 6 切换后能感知到的行为变化

1. **密码登录只对平台超管有效。** 登录页的密码入口保留，文案改成「仅平台超管使用账号密码，其他成员请用企业微信扫码」。
2. **控制台没有「新建用户」和「重置密码」了。** 账号来自通讯录同步和首次扫码。
3. **企微成员首次扫码就能登进来**，但什么都不能做，直到被授权。
4. **新模块对租户默认未启用**，要用命令显式启用。
5. **删角色更严格**：角色还有成员或授权时删不掉，先摘干净再删。今天在 Casdoor 里删角色不清授权里的引用，重建同名角色会继承旧授权。
6. **平台专属码的授予**从「在 Casdoor 后台挂」变成一条命令。
7. **订阅的发放**从「在 Casdoor 后台发」变成一条命令；控制台的订阅页只读展示平台库里启用的模块。
8. **新租户的开通步骤变短**：不再建组织、锚用户、套餐和订阅，也不再有 Casdoor 三铁律那些坑。

## 7 迁移

### 7.1 工具

`scripts/identity-import.mjs`，在实例的容器里跑：

```sh
pnpm exec tsx scripts/identity-import.mjs --org <租户 org>                    # 只出报告
pnpm exec tsx scripts/identity-import.mjs --org <租户 org> --apply           # 落库
pnpm exec tsx scripts/identity-import.mjs --org <租户 org> --verify           # 两侧比对
```

- 读：经 `CasdoorClient` 取该组织的用户、角色、权限记录、订阅。
- 写：§4.2 的五张表加 `platform.tenant_module`。
- **幂等**：按（租户，名称） upsert，不删平台库里多出来的行。切换前再跑一次，把期间的变更追平。

### 7.2 归一规则

| 对象 | 规则 |
|---|---|
| 账号 | 跳过订阅锚用户 `tenantsub`。企微字段进 `wecom_userid`；禁用态原样；显示名为空用账号名。**密码不迁移** |
| 角色 | 名称去组织前缀取短名；成员取短名。引用了不存在账号的成员丢弃并计数 |
| 权限记录 | 一条记录里有多个码就按码展开；用户与角色引用都取短名；同一个码有多条记录取并集。码本身不筛，孤儿码照迁 |
| 订阅 | `mod-*`、Active、未过期 → `enabled = true` 的行 |

### 7.3 报告（必须有人过）

- 计数对账：账号、禁用账号、角色、角色成员、授权、订阅。
- **切完后没有任何登录方式的账号**：没有企微 ID、也不是超管的，逐个处置（补企微 ID、确认为服务账号、或禁用）。盘点时已知至少有一个服务账号属于这一类。
- **靠「账号名回退」登录的账号**：没有企微 ID 字段、账号名就是企微 userid 的。
- **只靠个人 Key 的服务账号**：切换后必须还能调通。
- 异常：同一个企微 ID 对应多个账号；引用了不存在的账号或角色；孤儿码。

### 7.4 比对（切换的闸门）

`--verify` 对每个账号分别用 Casdoor 侧（现有算法）和平台侧（新算法）算一遍权限码与角色，输出差异。**角色成员集合、订阅启用集合也逐项比对。出现任何非预期差异都不得切换。** 唯一允许的差异是平台超管（它比原来多出全部码）。

## 8 切换

### 8.1 开关

- `PLATFORM_IDENTITY_SOURCE`，取值 `casdoor` 或 `platform`。**未设或非法一律按 `casdoor`**：漏配时走老路，不会悄悄切到新库。
- 启动日志打印当前身份源。
- `casdoor` 模式下一切都和今天一样，`CASDOOR_*` 仍然必填。`platform` 模式下不读 `CASDOOR_*`。
- **惰性是结构保证加测试钉死**：适配器里超管标记恒 false；平台源订阅语义只在 `platform` 模式生效；另有一条端到端守卫测试，要求同一份数据在切换前后每个鉴权相关的 HTTP 响应逐字一致。

### 8.2 自动部署的事实

仓库变量自 2026-11-19 起指向山海的两个项目，**每次合并 main 都会在约 15 分钟内部署到山海的客户生产**；mytech 实例不在自动部署里。所以这个项目的每一个 PR 在 `casdoor` 模式下都必须行为不变，这也正是开关存在的理由：把「代码部署」和「数据切换」拆开。

### 8.3 顺序

1. **离线彩排**：取山海平台库的副本和 Casdoor 的导出，在本地起一份新版，跑导入、比对、冒烟（超管密码登录、个人 Key、权限计算）。不碰生产。
2. **mytech 实例**：先手动更到新版（它不在自动部署里，版本是旧的），然后导入 → 比对 → 置开关 → 重新部署 → 真机冒烟。这个实例没有真人使用。
3. **山海**：选业务低峰，避开 21:30 的日报时段和夜间数据档。确认已在含本设计的版本上 → 重跑导入追平 → 比对 → 打开自动建号旗标 → 置开关 → 重新部署 → 真机冒烟。导入到切换之间不留空隙，因为切换前控制台的管理操作仍然写到 Casdoor。
4. **观察 7 天**：集成页、登录审计、通知可送达性。
5. 清理 PR（§10）。

### 8.4 回滚

| 阶段 | 能不能回滚 | 怎么回滚 |
|---|---|---|
| 切换前 | 随时 | 导入只写新表，对现网没有影响 |
| 切换后、第一次管理操作之前 | 干净 | 去掉开关，重新部署。Casdoor 还是同一份数据 |
| 之后 | 不干净 | 回到旧镜像，再按 `platform.audit` 里切换之后的管理操作记录，逐条在 Casdoor 重放 |

所以切换选在低峰；**超过 24 小时或已经有管理操作，就按不可回滚对待，向前修**。

### 8.5 真机冒烟清单（两个实例各一遍）

- 平台超管密码登录；普通账号用密码登录被拒。
- 企微扫码登录、企微内静默登录；一个从未登录过的企微成员扫码后能进来且看不到任何管理入口。
- 山海另验：公众号访客登录、绑定后升级为正式态。
- 个人 Key 调通一个模块接口；被禁用账号的 Key 返回 401。
- 控制台：用户、角色、授权三个页面读写各走一遍；对超管账号的写操作被拒。
- 通知：按权限码持有者解析收件人的结果与切换前一致；收件箱角色收敛作业跑一轮成功。
- 集成页：除了 `casdoor-admin-session`（清理前仍在，切换后它探的已不是平台的依赖），其余判据不变红。
- 通讯录同步 dry-run 一轮无报错。

## 9 命令面（平台超管的操作）

都跑在实例容器里（`pnpm exec tsx scripts/platform-admin.mjs …`）。写操作落 `platform.audit`，actor 记为命令调用。

| 命令 | 做什么 |
|---|---|
| `provision-tenant <slug> …` | 建租户行、域名、登录方式、启用的模块行、第一个平台超管。取代现有开通 CLI 里 Casdoor 的那几步 |
| `admin create <org> <name>` | 新建一个平台超管账号，密码只输出一次 |
| `admin promote <org> <name>` | 把一个**现有账号**标为平台超管（比如你自己那个走企微登录的账号），并生成密码，只输出一次 |
| `admin set-password <org> <name>` | 重新生成密码，只输出一次 |
| `admin demote <org> <name>` | 撤销标记（同时清掉密码） |
| `grant-code <org> <code> <user \| role:<name>>`、`revoke-code …` | 授予与收回权限码，平台专属码也走这里 |
| `enable-module <org> <id>`、`disable-module <org> <id>` | 订阅 |
| `set-jit <org> on \| off` | 自动建号旗标 |
| `service-account create <org> <name>` | 建服务账号（没有企微 ID、没有密码） |
| `who-has <org> <code>`、`what-can <org> <user>` | 只读。取代排障时「去 Casdoor 后台看一眼」 |

## 10 分 PR 落地

| PR | 内容 | 合并后的行为 |
|---|---|---|
| 0 | 本文；`architecture.md` §4.2 加一行指针；`AGENTS.md` 文档地图加入口；边界 ADR 加订正说明 | 文档 |
| 1 | 迁移 026；`PgIdentityStore`；密码哈希；`scopesFor`；各自的单测 | 无（没有接线） |
| 2 | `IdentityStore` 契约；Casdoor 适配器；§5.1 的 15 个调用点改接；开关解析；惰性守卫测试；关键行为测试改成两种后端各跑一遍 | 逐字不变 |
| 3 | §5.2 的脚本与作业改接；平台源订阅语义；管理面变化（§6 的 1、2、5、6、7）只在 `platform` 模式生效；本地开发栈与装载冒烟改用平台库 | `casdoor` 模式不变 |
| 4 | 导入与比对工具；§9 的命令 | 无（工具） |
| — | 切换：离线彩排 → mytech → 山海（§8.3） | 运维动作 |
| 5 | 清理（§10.1） | — |

### 10.1 清理 PR 的清单

- 删 `CasdoorClient`、Casdoor 适配器、`MockCasdoor` 及其测试；剩余测试改用平台库夹具。
- 删开关 `PLATFORM_IDENTITY_SOURCE` 与 `PLATFORM_SUBSCRIPTION_SOURCE`，删 `subscription-source.ts` 的 Casdoor 分支。
- 删装载器的权限码供给与 #579 退避重试、`integration-registry.json` 的 `casdoor-admin-session`、组织树回退读 Casdoor 组的路径、企微登录里经 Casdoor 换票的那一支。
- `.env.example`、`README.md` 的环境变量表：去掉 `CASDOOR_*`。
- 订正文档（§14）。

## 11 验证

- **存储单测**：五张表的增删改、外键行为（删账号级联、角色有授权时删不掉）、唯一约束（企微 ID）、密码检查约束。
- **权限计算**：普通账号与现有 `effectiveScopes` 逐值一致；超管规则；孤儿码无效。
- **密码**：哈希往返；非超管、被禁用、无密码三种都返回 null。
- **保护**：对超管账号的每种写操作都返回 `FORBIDDEN_TARGET`。
- **自动建号**：旗标关时拒绝；开时建出零授权账号；按企微 ID 找不到时按账号名回退。
- **惰性守卫**：同一份数据，`casdoor` 与 `platform` 两种模式下鉴权相关的 HTTP 响应逐字一致。
- **导入**：幂等（跑两遍结果相同）；归一规则的每一条有用例；比对工具在人为制造差异时必须报出来。
- **真机**：§8.5。
- 门禁照旧：B1、B2、B9、类型检查、全量测试与冒烟。

## 12 风险与代价

| 项 | 内容 | 对策 |
|---|---|---|
| 责任转移 | 密码哈希、账号生命周期、权限存储的正确性由自己承担；排障时少了 Casdoor 后台这个界面 | §9 的只读命令；§11 的测试面 |
| 测试替身的更换 | 约 30 个测试文件和 3 个冒烟脚本要从假 Casdoor 换成真库，是工时里最不确定的一块；换完 CI 可能变慢 | PR2 起关键行为测试按两种后端各跑一遍，剩下的测试在清理 PR 集中换；盯 CI 时长 |
| 密码登录面 | 超管账号是一个高价值目标，没有二次验证 | 命令生成的长随机密码；现有登录限速与审计；入口只对超管有效 |
| 自动建号 | 任何企微成员都能登进来 | 零授权；控制台的授权面不变 |
| 命名债 | `casdoor_*` 的名字留在代码、表、数据面里 | 注释与本文说明它们现在指租户键与账号名；改名另立 |
| 回滚窗口短 | 切换后第一次管理操作就让 Casdoor 数据过期 | §8.4；低峰切换；照审计重放 |

**收益**：平台启动不再依赖外部服务；私有化交付不再依赖共享登录服务；权限读取从两次跨机请求变成一条 SQL；测试替身与真机形状不一致这一类事故（#50、#51）结构性消失。

工时估计约 12 个工作日，不含切换后的观察期。

## 13 不做（防预建）

- 不改名，不改对外错误码。
- 不建权限码目录表、订阅域、平台级跨租户管理台。
- 不做运行态的「影子比对」。离线全量比对加冒烟已经够。
- 不迁移旧密码。切换时由命令给平台超管生成新密码。
- 不动其他系统在 Casdoor 上的组织与应用。

## 14 文档同步

| 文档 | 何时改 | 改什么 |
|---|---|---|
| `docs/architecture.md` | PR0 加指针；清理 PR 改写 | §1.5 三通道表里「实时向 Casdoor 取 scopes」；§4.2「Casdoor 边界」一行换成正式不变量：身份源唯一、密码只属于超管、超管写保护、订阅显式启用 |
| `docs/module-protocol.md` | 清理 PR | 权限码的来源与授予方式；不再「按租户 org 供给」；`casdoor:` 集成判据 |
| `docs/module-onboarding.md` | 清理 PR | 新模块要对每个租户显式启用 |
| `AGENTS.md` | PR0 加入口；清理 PR 改写 | 硬约束 5、6、9 按新实现改写（文档地图的入口行已在 PR0 加好） |
| `.claude/skills/platform-permission/SKILL.md` | 清理 PR | 路线 ① 的 C 段：码不再供给，授予走控制台或命令 |
| `deploy/delivery-private.md`、`deploy/openship-adopt.md`、`deploy/customer-onboarding.md`、`deploy/notify-jobs.md`、`docs/m0-smoke-checklist.md` | 清理 PR | 去掉 Casdoor 的开通步骤与环境变量 |
| 边界 ADR `2026-11-23-…` | PR0 | 状态行注明 §2 的三行被本文订正 |

## 15 与既有正典的关系

| 正典 | 关系 |
|---|---|
| 边界 ADR（2026-11-23） | **收窄** §2 的三行；其余终裁（不做渠道 provider、不做 openid 同步、访客不进 Casdoor、计费不预建）原样保留 |
| 权限加固 spec（2026-10-27）D4「订阅源默认 casdoor」 | 迁移完成后不再适用；「没有行 = 启用」的平台源分支随本文废除 |
| 账户与权限体系 spec（2026-10-24） | 角色与成员的语义不变，存储位置变了 |
| 架构文档 §1.5「三通道」 | 通道 B、C 的「实时向 Casdoor 取 scopes」改为「实时取自平台身份库」，清理 PR 落地 |
| authz-hardening spec D5「存量只审计、不自动回收」 | 不变；审计脚本改读平台库 |
