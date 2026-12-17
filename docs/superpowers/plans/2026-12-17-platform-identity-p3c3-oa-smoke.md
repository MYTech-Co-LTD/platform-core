# 平台自持身份与权限 · P3c-3（oa-p1-smoke 改用平台身份库）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`).

**Goal:** `scripts/oa-p1-smoke.mjs` 去掉 `MockCasdoor`：宿主与 `notify-worker.mjs --once` 走 `PLATFORM_IDENTITY_SOURCE=platform`；夹具直接写平台库（`tenant_module` 显式启用 `forms`/`notify`、`platform.account` 全部 OA 用户、`platform.account_grant` 授权行）；用户会话由脚本用 `signSession` + `scopesFor` 签出。OA 业务断言不变。

**事实源：** ADR §5.2、§4.6、§6-1、§4.1.1。umbrella #3240；issue #3297（`Closes #3297`）；分支 `feat/identity-p3c3`（叠在 `feat/identity-p3c2` / PR #3294 上；**不合并**）。

**不做：** `config.ts` 放行缺 `CASDOOR_*`（清理 PR）；`--mint-service-pat` 行为不变（不启动宿主/不登录）。

## 改动（`scripts/oa-p1-smoke.mjs`）

1. 删 `MockCasdoor` / `safePermissionName` import 与 `CASDOOR_CLIENT_ID/ADMIN_USER/ADMIN_PWD` 常量；删 `mockAdminCookie` / `grantPermission`；加 `CookieJar.set(name, value)`。
2. `login(port, jar, username)` 改为 `login(pool, org, jar, username)`：`PgIdentityStore(pool, org).getUser(username)` + `getGrants()` + `scopesFor(account, account.roles, grants, [])` → `signSession({sub,org,name,scopes,authVia:'wecom-qr',roles}, SESSION_SECRET, now)` → `jar.set('platform_session', token)`（不调 HTTP 登录；OA 用户都是普通账号）。
3. `main()`：
   - 清场后 / step 2 前种夹具：对 `Object.values(U)` upsert `platform.account`（`is_platform_admin=false, password_hash=null, created_via='cli'`）；upsert `platform.tenant_module(tenantId, 'forms'|'notify', true)`（platform 源显式启用）。
   - step 2 标题改「起假引擎 / 宿主（platform 身份源）」；删 MockCasdoor 构造/start 与端口撞车里的 `mock.port`；宿主 env：`PLATFORM_IDENTITY_SOURCE:'platform'` + 占位 `CASDOOR_*`（config 现阶段仍校验）。
   - step 3：`grants` 数组不变，逐 `(code, user)` `insert into platform.account_grant(tenant_id, code, account_name, granted_by) values ($1,$2,$3,'oa-p1-smoke') on conflict do nothing`（替代 Casdoor `/api/update-permission`）。
   - step 4 登录循环：`const jar = new CookieJar(); await login(pool, ORG, jar, name); jars[key]=jar`。
   - `notify-worker` 的 `runOnceCli` env：删 `CASDOOR_*`，改 `PLATFORM_IDENTITY_SOURCE:'platform'`（P3b worker 按身份源装配；platform 只读平台库并解析 `account_grant` 持有者）。
   - 收尾/声明：删 `let mock` 与 `mock?.stop()`；`OA smoke` 跑完还跑 `notify-seed-builtin.mjs` 不需改。
   - 注释/头注里 MockCasdoor / owner 归属的说明同步改写。

## 验证

- 本地 `DATABASE_URL=…/platform_identity_p3c3 pnpm exec tsx scripts/oa-p1-smoke.mjs` → 末行 `oa-p1-smoke: OK（N 条断言全过…）`，exit 0（若需 web dist 则先 build；build 后还原 `console-registry.gen.ts`）。
- `pnpm typecheck`（含 `typecheck:scripts`）、`lint-architecture`、`check-dev-discipline`。
- 失败如与 `window/antd` 无关则就地修；推 `feat/identity-p3c3` → `gh pr create --base feat/identity-p3c2`（`Closes #3297`，不合并），等 CI 绿。

## 之后

PR4（`identity-import.mjs` 导入比对工具 + `platform-admin.mjs` 命令面 §9）；`config.ts` 平台源放行缺 `CASDOOR_*`（清理 PR）；等用户切换窗口后按序合并全部 stacked PR。
