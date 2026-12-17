# 平台自持身份与权限 · P3c-1（本地开发栈改用平台身份库）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `scripts/dev-stack.mjs` 去掉 `MockCasdoor`，宿主以 `PLATFORM_IDENTITY_SOURCE=platform` 启动，直接用平台库种账号与显式启用模块（ADR §5.2：「本地开发栈与装载冒烟改用平台库」的第一段）。`dev-stack` 是人用长驻栈（无 CI 断言），验证靠真起一次栈走登录与模块 API。

**Architecture:** 宿主子进程仍自持 env（沿用脚本「不读 .env」的理由），只把身份源切到 `platform`；`config.ts` 现阶段仍要求 `CASDOOR_*` 键存在，故给一组明确标注「platform 模式不会被调用」的占位值（清掉 `CASDOOR_*` 依赖归清理 PR）。宿主就绪后脚本用 `pg` 连库：找 `acme` 租户 → upsert `platform.account`（`admin1` 平台超管 + 已知密码哈希；`viewer1` 普通账号无密码）→ upsert `platform.tenant_module`（`demo` / `aftersales` / `notify` 显式 `enabled=true`，对应 platform 源「无行=未启用」语义）。

**设计的事实源：** ADR `docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md` §4.6（显式启用）、§6-1/2（密码只属超管、控制台无建号/改密）、§5.2。umbrella #3240（保持 open）；本 PR issue #3289（body 写 `Closes #3289`）。分支 `feat/identity-p3c`（叠在 `feat/identity-p3b` / PR #3288 之上；**不合并**）。

**不做（留给 P3c-2 / P3c-3 / 清理 PR）：** `smoke-load.mjs`、`oa-p1-smoke.mjs`；`config.ts` 在 platform 源下放行缺 `CASDOOR_*`（清理 PR）。

## Global Constraints

- 不合并到 main；只本地/CI 验证。
- 只在 platform 模式种数据，不碰 Casdoor；`dev-stack` 不再 import `MockCasdoor`。
- 复用既有 `hashPassword`（`packages/auth-core/src/public.ts`）生成 `admin1` 的密码哈希，明文只用于本地 `pw`（与改前一致）。

---

### Task 1: `scripts/dev-stack.mjs` 切平台库

**Files:**
- Modify: `scripts/dev-stack.mjs`

改动要点：

1. 删 `import { MockCasdoor } from '../packages/auth-core/src/test-util/mock-casdoor.ts'`；头注释与常量注释改成「宿主 + 本机 PG（platform 身份源）」，删 MockCasdoor/`CASDOOR_ADMIN_USER`/`CASDOOR_APPLICATION` 的 mock 叙事；保留「为何不读 .env」段落。
2. env 常量：`CASDOOR_CLIENT_ID` 等可删；新增占位 `UNUSED_CASDOOR_ENV` 或在 `startServer` 处直接给：
   ```js
   CASDOOR_URL: 'http://127.0.0.1:9', // platform 模式不读 CASDOOR_*（config.ts 现阶段仍校验存在；占位不会被调用）
   CASDOOR_CLIENT_ID: 'unused',
   CASDOOR_CLIENT_SECRET: '',
   CASDOOR_ADMIN_USER: 'unused',
   CASDOOR_ADMIN_PWD: 'unused',
   CASDOOR_APPLICATION: 'app-built-in',
   PLATFORM_IDENTITY_SOURCE: 'platform',
   ```
3. 新增 `seedPlatform(pool, databaseUrl)`：用 `createRequire(new URL('../apps/server/package.json', import.meta.url))('pg')` 造 `Pool`；动态 import `hashPassword` from `../packages/auth-core/src/public.ts`；执行：
   ```sql
   -- 租户由宿主 SEED_DEMO=1 的 seedDemo 建好
   select id from platform.tenant where casdoor_org = 'acme'
   insert into platform.account(tenant_id, name, display_name, is_platform_admin, password_hash, created_via)
     values ($1,'admin1','Admin One',true,$2,'cli')
     on conflict (tenant_id, name) do update set
       display_name = excluded.display_name, is_platform_admin = true,
       password_hash = excluded.password_hash, is_forbidden = false, updated_at = now()
   insert into platform.account(tenant_id, name, display_name, is_platform_admin, password_hash, created_via)
     values ($1,'viewer1','Viewer One',false,null,'cli')
     on conflict (tenant_id, name) do update set
       display_name = excluded.display_name, is_platform_admin = false,
       password_hash = null, is_forbidden = false, updated_at = now()
   insert into platform.tenant_module(tenant_id, module_id, enabled)
     select $1, m, true from unnest(array['demo','aftersales','notify']) as m
     on conflict (tenant_id, module_id) do update set enabled = true
   ```
   （`password_hash` 参数为 `await hashPassword(USER_PASSWORD)`。）最后 `await pool.end()`。
4. `main()`：
   - 删 `new MockCasdoor(...)` / `await mock.start()` / `mock.stop()` / `mock` 传参；
   - 端口撞车检查不再含 `mock.port`；
   - `child = startServer({...})` 里按第 2 点给 env；
   - `await waitReady(child, port)` 后 `await seedPlatform(...)`，再打印 `dev-stack: 宿主就绪（platform 身份源） / PG ${databaseUrl}` 与 banner；
   - `finally` 只 `stopServer(child)`，日志「宿主已停」；删 mock.stop。
5. banner 更新：
   - 标题 `dev-stack: 栈已就绪（platform 身份源 + 宿主；Ctrl-C 收）`
   - `登录页 ... 账号 ${ADMIN1} / ${USER_PASSWORD}（平台超管，密码登录）`
   - 对照组说明改为：`普通账号（如 ${VIEWER1}）在 platform 模式下不能密码登录（仅平台超管可密码登录）`；
   - 说明段改为：`身份源：platform（账号/角色/授权在 platform 库；不再起 MockCasdoor）。`

**验证（真起一次栈）：**
- 用 `DATABASE_URL=postgres://platform:platform@127.0.0.1:5432/platform_identity_p3c`（先重建库）起 `pnpm --filter @platform/web build`（若缺 dist）→ 运行 `tsx scripts/dev-stack.mjs` 后台 → 轮询 `/healthz` → 用 node/http 或 curl：
  1. `POST /api/platform/auth/login {admin1,pw}` → 200 且带回 `platform_session`；
  2. `GET /api/platform/auth/session`（带 cookie）→ scopes 含 `demo:view`、`demo:note`、`tenant:admin`；
  3. `GET /api/modules/demo/ping`（带 cookie）→ 200 `{pong:true}`；
  4. `POST /api/platform/auth/login {viewer1,pw}` → 401/400 BAD_CREDENTIALS（platform 模式普通账号无密码）；
  5. `GET /api/platform/config` → modules 含 `demo`（显式启用行生效）；
  6. `POST /api/platform/admin/users`（带会话+csrf）→ 404 `NOT_AVAILABLE`（platform 管理面）。
  然后 SIGTERM dev-stack 收尸，确认端口释放。
- `pnpm typecheck:scripts` 通过（`dev-stack.mjs` 在 checkJs 范围）。

**提交 / PR：** `feat(auth): dev-stack 改用平台身份库（去掉 MockCasdoor）`；推 `feat/identity-p3c`，`gh pr create --base feat/identity-p3b`，body `Closes #3289`，**不合并**。

## 做完之后

- P3c-2：`smoke-load.mjs` 切平台库（CI smoke 门禁，需重写夹具/断言）。
- P3c-3：`oa-p1-smoke.mjs` 切平台库。
- PR4：`identity-import.mjs` + `platform-admin.mjs` 命令面；之后 `config.ts` 在 platform 源下放行缺 `CASDOOR_*`（清理 PR）。
