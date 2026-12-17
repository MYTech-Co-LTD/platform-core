# 平台自持身份与权限 · P4b（platform-admin 命令面）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox.

**Goal:** 落 ADR §9 命令面 `scripts/platform-admin.mjs`（`pnpm exec tsx scripts/platform-admin.mjs …`）：容器内运行、写操作落 `platform.audit`（actor `cli:platform-admin`，密码不出现在审计/日志以外的二次输出里——密码只在 stdout 打印一次）。umbrella #3240；issue #3303（`Closes #3303`）；分支 `feat/identity-p4b`（叠在 `feat/identity-p4a` / PR #3302 上；**不合并**）。

**事实源：** ADR §9、§4.2、§4.4、§4.6、§4.1.1；import：`apps/server/src/identity/pg-identity-store.ts`（`createPlatformAdmin`/`promotePlatformAdmin`/`setPlatformAdminPassword`/`demotePlatformAdmin`/`createUser`/`grantToUser`/`grantToRole`/`getGrants`/`listRoles`/`getUser`）；provision 复用 `scripts/provision-tenant.mjs` 的 `parseLoginMethods/parseWechatOaArgs/parseWecomArgs/parseSources/tenantRowUpsert/tenantSourceUpsert`。

## 改动

### `scripts/platform-admin.mjs`

导出：
- `parseCommand(argv)` 纯函数：把 argv 解析成 `{ cmd, ... }`；未知命令/缺参/非法值抛错（含用法提示）。
  - `provision-tenant <slug> [--org <org>] [--module <id>]… [--product-name <n>] [--login-methods <csv>] [--domain <h>] [--source <s>]… [--admin <name>] [--wechat-oa-app-id/secret] [--wecom-corp-id/agent-id/secret]`（admin 缺省 `admin`；`--module`/`--source` 可重复；未知 flag 抛错）。
  - `admin create|promote|set-password|demote <org> <name>`。
  - `grant-code|revoke-code <org> <code> <user | role:<name>>`（`role:` 前缀 → 角色，否则账号）。
  - `enable-module|disable-module <org> <moduleId>`；`set-jit <org> on|off`。
  - `service-account create <org> <name>`。
  - `who-has <org> <code>`；`what-can <org> <user>`。
- `runPlatformAdmin({ argv, pool, out })`（异步；测试可注入 out 收集输出；抛错由 CLI 顶层映射 exit 1）：
  - 通用 `tenantOf(org)`（查不到抛 `未知租户 org`）、`audit(tenantId, action, detail)`（insert `platform.audit`，actor `cli:platform-admin`）。
  - `provision-tenant`：`tenantRowUpsert` upsert 租户行 → 域名插入+占用校验（同旧 CLI）→ `tenantSourceUpsert`（有 source 时）→ `--module` 逐项 `tenant_module enabled=true` → `PgIdentityStore(org).createPlatformAdmin({name: admin})`；stdout 打印 `password: <pw>` 一次；audit `identity.provision-tenant`（不含密码）。
  - `admin create/promote/set-password`：调对应 store 方法，stdout 打印 `password: <pw>` 一次；`demote` 无密码；audit `identity.admin.<sub>` detail `{org,name}`。
  - `grant-code/revoke-code`：`role:` → `grantToRole/revokeFromRole`，否则 `grantToUser/revokeFromUser`；audit `identity.grant-code|revoke-code` `{org,code,target}`。
  - `enable-module/disable-module`：upsert `platform.tenant_module(tenant_id, module_id, enabled)`；audit `identity.module.enable|disable`。
  - `set-jit`：`update platform.tenant set wecom_auto_signup=$2 where casdoor_org=$1 returning id`（无行抛错）；audit `identity.set-jit`。
  - `service-account create`：`store.createUser({ name, via: 'cli' })`（无企微 ID/无密码）；audit `identity.service-account.create`。
  - 只读（不写 audit）：`who-has` → `getGrants` 包成 `HolderPermission` + `listRoles` → `collectHolders`，stdout 输出 JSON `{org, code, direct, viaRole}`；`what-can` → `store.getUser`（无则抛错），普通账号 `effectiveScopes(name, account.roles, grants 包成 records)`；平台超管 scopes = 内置码（`PLATFORM_BUILTIN_PERMISSIONS`）+ `modules/*/manifest.yaml` 声明的权限码；stdout JSON `{org,name,roles,isPlatformAdmin,scopes}`。
- CLI `main`：解析 `DATABASE_URL`（缺则报错 exit 2），pg 经 `createRequire` 锚到 apps/server，调 `runPlatformAdmin`；失败打印错误到 stderr exit 1。

### 测试 `scripts/platform-admin.test.ts`

- 纯 parser：13 类命令解析结果、`role:` 前缀、`--all`/未知 flag/缺参/非法 jit 值抛错。
- 真库（`describe.skipIf(!dbUrl)`）：runMigrations 后建隔离 tenant（或 `provision-tenant` 自建）；逐命令调 `runPlatformAdmin` 验 DB 与输出：
  - provision-tenant 建房/域名/module 行/admin（从 stdout 取 password 用 `PgIdentityStore.verifyPassword` 验通过；audit 不含密码）。
  - admin create/promote/set-password/demote：密码可用/轮换/降级后 null；audit 行数。
  - grant-code/revoke-code（user 与 role:<name>）、enable/disable-module、set-jit、service-account create。
  - who-has 输出包含直挂/角色持有者；what-can 普通账号 scopes 与 `effectiveScopes` 一致、平台超管含 `tenant:admin`+manifest 码。
  - 清理 test tenant 全部行。

## 验证

- `scripts/platform-admin.test.ts` 全过 + `pnpm typecheck`（含 `typecheck:scripts`）+ `lint-architecture` + `check-dev-discipline`。
- 推 `feat/identity-p4b` → `gh pr create --base feat/identity-p4a`（`Closes #3303`，不合并），等 CI 绿。

## 之后

切换（§8.3 离线彩排 → mytech → 山海）；清理 PR（删 CasdoorClient/适配器/MockCasdoor/开关/供给/回退路径、config.ts 放行缺 CASDOOR_*、文档改写）。
