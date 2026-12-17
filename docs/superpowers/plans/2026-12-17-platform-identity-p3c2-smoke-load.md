# 平台自持身份与权限 · P3c-2（smoke-load 改用平台身份库）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** CI smoke 门禁 `scripts/smoke-load.mjs` 去掉 `MockCasdoor`：宿主两个形态（multi / single）走 `PLATFORM_IDENTITY_SOURCE=platform`，夹具直接写平台库；现有断言意图（静态托管、租户解析、登录/会话/登出、模块门禁 403、HEAD 归一、限速、双形态）保留，Casdoor 专属断言（供给码到 org、Casdoor admin 授权、跨 org 502）换成平台源等价断言。

**Architecture:** 脚本启动前连 PG 跑 `runMigrations` + `seedDemo`，再种 `platform.account`（`acme/admin1` 平台超管带密码 `pw`、`acme/viewer1` 与 `beta/beta-admin1` 普通账号无密码）；`seedDemo` 已写 `tenant_module(demo, enabled=true)`（platform 源显式启用语义）。密码登录只用于平台超管 `admin1`（acme）与 single/跨租户负例；普通账号（viewer1、beta-admin1）的会话由脚本用 `signSession` + `scopesFor` 直接从平台库算出并签 cookie（脚本自持 `SESSION_SECRET`，与登录签发同形）。宿主 env 里 `CASDOOR_*` 给占位（`config.ts` 现阶段仍校验，platform 路径不调用）。

**事实源：** ADR §4.6（订阅显式启用）、§6-1/2、§5.2。umbrella #3240；issue #3292（`Closes #3292`）；分支 `feat/identity-p3c2`（叠在 `feat/identity-p3c` / PR #3290 上；**不合并**）。

**不做：** `oa-p1-smoke.mjs`（P3c-3）；`config.ts` 放行缺 `CASDOOR_*`（清理 PR）。

## 改动清单（`scripts/smoke-load.mjs`）

1. **imports/常量/头注**：删 `MockCasdoor`、`safePermissionName` import；加 `createRequire`、`signSession`/`scopesFor` 动态 import；删 `CASDOOR_CLIENT_ID/ADMIN_USER/ADMIN_PWD`，注释改为 platform 身份源。保留 `USER_PASSWORD`/`ADMIN1`/`VIEWER1`/`BETA_ADMIN1`（后两者普通账号）。
2. **CookieJar** 加 `set(name, value)` 方法（供 `#cookies.set`）。
3. **夹具/签会话助手**（替换 `mockAdminCookie` / `grantPermission`）：
   - `seedPlatform(databaseUrl)`：`pg` Pool → `runMigrations(pool,'platform', apps/server/src/migrations)` → `seedDemo(pool)` → 找 acme/beta tenant id → upsert `admin1`（`hashPassword(USER_PASSWORD)`、`is_platform_admin=true`）、`viewer1`（acme 普通无密码）、`beta-admin1`（beta 普通无密码）→ upsert `tenant_module(demo,true)` 两租户。
   - `mintSessionCookie(databaseUrl, org, username)`：`PgIdentityStore(pool, org)` → `getUser` + `getGrants` → `scopesFor(account, account.roles, grants, [])` → `signSession({ sub: username, org, name: username, scopes, authVia: 'wecom-qr', roles: account.roles }, SESSION_SECRET)` → 返回 `platform_session=<token>`。
4. **runMulti(child, port, databaseUrl)**：
   - 顶部 `config` 断言加：`identitySource === 'platform'`、`modules` 的 id 恰为 `['demo']`（只有显式启用行生效；其他模块无行 ⇒ 未启用）。
   - 删「权限码供给落到每个 org」整段（MockCasdoor 相关）；
   - `admin1` 密码登录、scopes 含 `demo:view`+`demo:note`（平台超管全集）、ping 200、HEAD 200 不变；
   - viewer 会话：`viewerJar.set('platform_session', (await mintSessionCookie(...)).slice(...))`，其余 403 / scopes 不含 / HEAD 403 / 登出后 viewer 仍 200 / 未声明 method 403 断言不变；
   - beta 会话：`betaJar.set('platform_session', ...mintSessionCookie(databaseUrl,'beta',BETA_ADMIN1))` → scopes 不含 demo:view、beta ping 403（demo 在 beta 显式启用、用户无授权）；
   - 跨 org 密码登录负例：`acme/admin1` 在 beta 登录 → 期望 `401 BAD_CREDENTIALS`（平台库无该账号；替掉旧 502 断言与长注释）。
5. **runSingle(child, port)**：去 mock 参数与 grantPermission；`admin1` 密码登录 → ping 200 不变。
6. **main**：删 MockCasdoor 构造/start/stop、mock 端口撞车检查；启动子进程前 `await seedPlatform(databaseUrl)`；`commonEnv` 换 `PLATFORM_IDENTITY_SOURCE: 'platform'` + 占位 `CASDOOR_*`；`runMulti(..., databaseUrl)` / `runSingle(...)`；日志改「platform 身份源 + 平台库夹具就绪」。端口仍用 `freePorts(2)` 分配。

## 验证

- 本地真库（`platform_identity_p3c2`）：`pnpm --filter @platform/web build`（缺 dist；build 后还原 `console-registry.gen.ts`）→
  `DATABASE_URL=postgres://platform:platform@127.0.0.1:5432/platform_identity_p3c2 pnpm exec tsx scripts/smoke-load.mjs` → 输出 `smoke-load: OK`（exit 0）。
- `pnpm typecheck`（含 `typecheck:scripts`）、`lint-architecture`、`check-dev-discipline`。
- 变异 2 处（观察 smoke 红）：`seedPlatform` 不写 `admin1` 密码哈希 ⇒ 登录断言红；`mintSessionCookie` 给 viewer scopes 塞 `demo:view` ⇒ 403 断言红；还原。
- 推分支 → `gh pr create --base feat/identity-p3c`（`Closes #3292`，不合并），等 CI 绿汇报。

## 之后

P3c-3 `oa-p1-smoke.mjs`；PR4（`identity-import.mjs` + `platform-admin.mjs` 命令面）；切换；清理 PR。
