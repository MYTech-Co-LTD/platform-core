# 平台自持身份与权限 · P2b（鉴权链路改接 IdentityStore、身份源开关进配置）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 六处鉴权调用点不再直接拿 `CasdoorClient`，一律经 `IdentityStoreFactory` + `resolveIdentity`；开关 `PLATFORM_IDENTITY_SOURCE` 进配置。开关缺省 casdoor，合并后现网行为逐字不变。

**Architecture:** 宿主 `app.ts` 用 2a 的 `createIdentityStoreFactory` 按身份源装配出一个工厂，喂给会话中间件、三路登录、个人 Key、渠道 C。casdoor 源下这个工厂包的就是现有 `CasdoorClient`（经适配器），所以未切换时每条路拿到的数据与改接前逐值一致；platform 源下换成平台库，调用点一行不用再改。

**Tech Stack:** TypeScript（ESM、strict）、Hono 中间件、vitest；测试仍用 `MockCasdoor`（真机形状替身）+ 真 `CasdoorClient`，只在装配处包一层适配器。

**设计的事实源：** `docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md`（下称 ADR，已定）：§4.1.2（权限计算唯一入口）、§5.1（调用点映射）、§8.1（开关）。umbrella issue：#3240。

**这份计划是怎么来的：** 先按 TDD 实现，再用脚本把每个提交的补丁原样抽进本文件（`git show`，不是手抄）；各步骤的 Expected 行是实际跑出来的输出。

## PR2 的三步走到哪了

| 步 | 内容 | 状态 |
|---|---|---|
| 2a | 适配器 + 开关解析 + 装配工厂（不接线） | 已合并（#3258） |
| **2b（本计划）** | 开关进配置；会话刷新、账密登录、企微回调、公众号正式态、个人 Key、渠道 C 改接 | 本 PR |
| 2b-守卫 | 端到端惰性守卫：同一份数据在两种身份源下，鉴权相关的 HTTP 响应逐字一致 | 紧随其后的纯测试 PR |
| 2c | 管理路由与其余端口（身份绑定、收件人解析、权限码持有者、组织目录、装载器的 userStatus） | 之后 |

## 「行为逐字不变」靠什么

| 调用点 | 改接前 | 改接后（casdoor 源） | 为什么一致 |
|---|---|---|---
| 会话刷新 | `getUser` + `getPermissions` + `effectiveScopes` | `resolveIdentity` | 适配器把权限记录按码展开，`scopesFor` 对普通账号原样委托 `effectiveScopes`；对拍测试在 2a 里钉过 |
| 账密登录 | `verifyPassword` → `getUser`/`getPermissions` 并行 | `verifyPassword` → `resolveIdentity` | 结果集相同，只是两次读由并行变串行 |
| 企微回调 | `getUser(name)`；自动建号 `ensureUser` | `resolveIdentityByWecom`；建号 `createUser({ via: 'wecom-jit' })` | 适配器里 `findAccountByWecom` 就是 `getUser(userid)`；不带企微 ID 的 `createUser` 就是 `ensureUser` |
| 公众号正式态 | `getUser(acct)`，成功才 `getPermissions` | `resolveIdentity` | 「不存在」与「故障」两分不变：返回 null 走悬空降级，抛错走不可达降级 |
| 个人 Key、渠道 C | 同会话刷新 | `resolveIdentity` / `resolveIdentityByWecom` | 同上 |

结构保证还有两条：适配器里 `isPlatformAdmin` 恒为 false（未切换时平台超管规则惰性）；工厂在 casdoor 源下不碰连接池。

## Global Constraints

- **开关缺省 casdoor，现网行为逐字不变。** `PLATFORM_IDENTITY_SOURCE` 未设置或非法一律 casdoor。合并 main 约 15 分钟后自动部署到山海客户生产。
- **测试只改装配，不改断言。** 既有用例的主体一行不动：把「给 `CasdoorFactory`」换成 `identityOf(那个工厂)`（`apps/server/src/identity/test-util.ts`）。用例照样用 `MockCasdoor` 或对象桩播种 Casdoor 形状的数据。
- **调用点只认 `IdentityStoreFactory`。** 改接后的六个文件里不许再出现 `CasdoorClient` / `effectiveScopes`；错误码（`CASDOOR_UNAVAILABLE` 等）对外不改名（ADR §4.7 的命名债）。
- **还没改的几处不要顺手改**：管理路由（`routes/admin.ts`）、装载器的权限码供给与订阅读取、身份绑定、收件人解析、权限码持有者、组织目录、集成探针——它们仍直接拿 `CasdoorClient`，归 PR2c 与清理 PR。
- **B2**：动 Casdoor 的代码只许在 `packages/auth-core`。本 PR 不新增这类代码。
- **测试文件也纳入 `tsc`**：`AppConfig` 新增的是必填字段，六个 e2e 夹具各补一行，漏了会 TS2741。
- **提交**：Conventional Commits `<type>(<scope>): <一句话>`（scope 只写一个）；不写 `--no-verify`；不删改钩子加的 trailer；正文写 `Part of #3240`。
- **issue 关联**：PR body 写 `Closes #<本 PR 自己的 issue>`（Task 0 Step 3 建）。umbrella #3240 保持 open。
- **分支名**：固定 `feat/identity-rewire-p2b`，不带 issue 编号。`git worktree add -b` 建出的分支会默认跟踪 `origin/main`——先 `git branch --unset-upstream`。
- **合并**：只等 CI 全绿，且合并前要用户点头。
- **工具纪律**：改含中文的文件用 Edit / Write / Node 脚本（UTF-8 读写）。别把中文经 shell 参数传给 perl（ARGV 被按 latin1 解码，写进文件的是乱码）；修乱码时也别按 latin1 读再按 UTF-8 写（整份文件的中文会被二次编码）。这一步是实操踩出来的：六个夹具第一次就这么写坏过，靠 `git checkout` 还原重做。
- **工作区**：路径只用 ASCII。

---

### Task 0: 工作区、专属测试库与本 PR 的 issue

**Files:** 无代码改动。

- [ ] **Step 1: 建隔离工作区**

按 `superpowers:using-git-worktrees` 的做法，从最新的 `origin/main` 建分支 `feat/identity-rewire-p2b` 的隔离工作区（路径只用 ASCII），然后：

```bash
git fetch origin main
git branch --unset-upstream
pnpm install --frozen-lockfile
```

Expected: 依赖安装成功（本机约 6 秒）。

- [ ] **Step 2: 建专属测试库**

本 PR 的六个调用点里五个的测试挂真 PG。建基库 `platform_identity_p2b`（写法同 P2a 计划 Task 0 Step 2，把 `p2a` 换成 `p2b`）。Expected: 末尾 `DROP DATABASE`、`CREATE DATABASE` 各一行。

- [ ] **Step 3: 建本 PR 的 issue**

Expected: 打印新 issue 的 URL（这次是 #3262）。编号记作 **ISSUE**，Task 9 要用。

---

### Task 1: 身份源开关进配置

**提交：** `20a76ad1`

**Files:**
- Modify: `apps/server/src/config.ts`
- Modify: `apps/server/src/config.test.ts`
- Modify: `.env.example`
- Modify: 六个 e2e 夹具（`app.test.ts`、`agent-mcp.e2e.test.ts`、`data-query.e2e.test.ts`、`demo-tenant-isolation.test.ts`、`jobs-module.e2e.test.ts`、`storage-injection.test.ts`）

`AppConfig` 加必填字段 `identitySource`，由 `resolveIdentitySource(env.PLATFORM_IDENTITY_SOURCE)` 解析；`.env.example` 声明这个键（B9：代码引用的 env 键必须在模板里声明）；六个 e2e 夹具各补一行。

- [ ] **Step 1: 先写失败的测试**

在 `config.test.ts` 的全字段断言里加 `identitySource: 'casdoor'`，并新增一条用例（见补丁）。

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter @platform/server exec vitest run src/config.test.ts`
Expected: `Tests  2 failed | 6 passed (8)`——全字段断言与新增用例都红。

- [ ] **Step 3: 改配置、补夹具、声明 env 键**

按补丁改。夹具那一行补在各自 `seedDemo: true,` 之后。改完先跑 `pnpm --filter @platform/server typecheck`：六个夹具都补上才会过。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter @platform/server exec vitest run src/config.test.ts && pnpm exec tsx scripts/check-env-example.mjs`
Expected: 8 个用例全过；`check-env-example: OK`。

- [ ] **补丁**

下面是这一步的完整补丁（`git show --format= 20a76ad1`，由脚本原样抽出）：

```diff
diff --git a/.env.example b/.env.example
index ff96abdd..08815dc7 100644
--- a/.env.example
+++ b/.env.example
@@ -25,6 +25,10 @@ PUBLIC_ORIGIN=http://127.0.0.1:13000
 # 该脚本自持全部 env（不读 .env），此键只用于换端口；默认 13100（避开 13000 = pnpm dev / compose 默认）。
 # DEV_STACK_PORT=13100
 
+# 身份源（身份自持）：未设置或非法 = casdoor（走 Casdoor 适配器，现网口径）；platform = 账号/角色/授权读平台库。
+# 切换前不要设——切换步骤见 ADR docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md §8.3
+PLATFORM_IDENTITY_SOURCE=casdoor
+
 # 订阅源：未设置 = casdoor（fail-closed 默认）；platform 仅回滚旧表用
 PLATFORM_SUBSCRIPTION_SOURCE=casdoor
 # casdoor 源订阅缓存 TTL（ms，默认 60000）
diff --git a/apps/server/src/agent-mcp.e2e.test.ts b/apps/server/src/agent-mcp.e2e.test.ts
index 15d9d6ec..c748877d 100644
--- a/apps/server/src/agent-mcp.e2e.test.ts
+++ b/apps/server/src/agent-mcp.e2e.test.ts
@@ -89,6 +89,7 @@ function configWithCasdoor(casdoorUrl: string): AppConfig {
     },
     publicOrigin: 'http://127.0.0.1:13001',
     seedDemo: true, // platform.tenant 种 acme/beta + 域名 acme.test / beta.test（multi 靠域名分流）
+    identitySource: 'casdoor', // 身份源缺省（身份自持 P2b）：走适配器包住 MockCasdoor
     dataWecomChannelKey: 'test-channel-key', // 不给 ⇒ wecom 闸直接放行 ⇒ C 用例静默假绿
     dataQueryRatePerMin: 60,
   }
diff --git a/apps/server/src/app.test.ts b/apps/server/src/app.test.ts
index 0beb36ed..8c3b2c38 100644
--- a/apps/server/src/app.test.ts
+++ b/apps/server/src/app.test.ts
@@ -67,6 +67,7 @@ function configWith(casdoorUrl: string, adminPwd: string): AppConfig {
     // 必需：platform.tenant 为空时供给循环不执行、压根不取 client，这条契约就变成空转
     // ——那正是 issue #3 第二节"结构性失明"的形状
     seedDemo: true,
+    identitySource: 'casdoor', // 身份源缺省（身份自持 P2b）：走适配器包住 MockCasdoor
     // 数据问数 per-key 限速（T5 加的**必填**字段）：本文件不走 PAT 通道，取 loadConfig 的缺省值
     dataQueryRatePerMin: 60,
   }
diff --git a/apps/server/src/config.test.ts b/apps/server/src/config.test.ts
index 11e24750..131101f6 100644
--- a/apps/server/src/config.test.ts
+++ b/apps/server/src/config.test.ts
@@ -38,9 +38,19 @@ describe('loadConfig', () => {
       // 数据问数（T5）：渠道凭证未配 = 通道 C 关闭；限速走缺省 60
       dataWecomChannelKey: undefined,
       dataQueryRatePerMin: 60,
+      // 身份源（身份自持 P2b）：未设置 = casdoor
+      identitySource: 'casdoor',
     })
   })
 
+  it('PLATFORM_IDENTITY_SOURCE：未设置 / 空串 / 非法值一律 casdoor（fail-closed）；只有显式 platform 才是 platform', () => {
+    expect(loadConfig({ ...baseEnv }).identitySource).toBe('casdoor')
+    for (const raw of ['', 'casdoor', 'PLATFORM', ' platform ', 'pg']) {
+      expect(loadConfig({ ...baseEnv, PLATFORM_IDENTITY_SOURCE: raw }).identitySource).toBe('casdoor')
+    }
+    expect(loadConfig({ ...baseEnv, PLATFORM_IDENTITY_SOURCE: 'platform' }).identitySource).toBe('platform')
+  })
+
   // T5 新增的必填字段：合法缺省 / 显式合法值 / 非法值 fail-fast 三档。
   // 非法值直接 throw 是刻意的——限速配错（0 / 负数 / 非整数）静默放行等于没限速，
   // 而限速的目标是防 agent 循环问数打爆 pg_duckdb，静默失效比启动失败更贵。
diff --git a/apps/server/src/config.ts b/apps/server/src/config.ts
index c901ea3f..1d8cefe6 100644
--- a/apps/server/src/config.ts
+++ b/apps/server/src/config.ts
@@ -6,6 +6,8 @@
 //   - TENANT_MODE ∈ {multi, single}，否则抛错；
 //   - single 模式 PLATFORM_ORG 必填（multi 模式租户 org 由域名解析得出，可缺省）；
 //   - PLATFORM_SESSION_SECRET ≥ 32 字符（会话签名密钥强度下限；密钥专用不复用于其他 JWT）。
+import { resolveIdentitySource, type IdentitySource } from './identity/identity-source'
+
 export type TenantMode = 'multi' | 'single'
 
 export interface CasdoorConfig {
@@ -53,6 +55,11 @@ export interface AppConfig {
   dataWecomChannelKey?: string
   /** per-key 限速（次/分钟），缺省 60。 */
   dataQueryRatePerMin: number
+  /**
+   * 身份源（身份自持 ADR §8.1，开关 PLATFORM_IDENTITY_SOURCE）：casdoor = 经适配器包住现有 CasdoorClient
+   * （缺省）；platform = 平台库。未设置或非法值一律按 casdoor——漏配时走老路，不会悄悄切到新库。
+   */
+  identitySource: IdentitySource
 }
 
 /** 可注入的 env 源（键 → 值/未设置），默认进程环境 */
@@ -121,5 +128,6 @@ export function loadConfig(env: Env = process.env): AppConfig {
     seedDemo: env.SEED_DEMO === '1',
     dataWecomChannelKey: optional('DATA_WECOM_CHANNEL_KEY'),
     dataQueryRatePerMin,
+    identitySource: resolveIdentitySource(env.PLATFORM_IDENTITY_SOURCE),
   }
 }
diff --git a/apps/server/src/data-query.e2e.test.ts b/apps/server/src/data-query.e2e.test.ts
index 63efcce2..6cefe8f5 100644
--- a/apps/server/src/data-query.e2e.test.ts
+++ b/apps/server/src/data-query.e2e.test.ts
@@ -87,6 +87,7 @@ function configWithCasdoor(casdoorUrl: string): AppConfig {
     // **必需**：为 platform.tenant 种下 acme/beta 两租户 + 域名 acme.test / beta.test
     // （multi 模式靠域名分流）。acme 当"我自己"，beta 当"别人的主体"。
     seedDemo: true,
+    identitySource: 'casdoor', // 身份源缺省（身份自持 P2b）：走适配器包住 MockCasdoor
     // ★ 通道 C 的渠道凭证。**不给它 ⇒ wecomChannelAuth 会直接 next() 放行**（设计如此：
     //   没开通道 C 的部署不能被锁死）⇒ 企微用例会静默变成"没验到东西"却仍然绿。
     dataWecomChannelKey: 'test-channel-key',
diff --git a/apps/server/src/demo-tenant-isolation.test.ts b/apps/server/src/demo-tenant-isolation.test.ts
index 4e0b925f..c6380f8d 100644
--- a/apps/server/src/demo-tenant-isolation.test.ts
+++ b/apps/server/src/demo-tenant-isolation.test.ts
@@ -59,6 +59,7 @@ describePg('demo 模块租户隔离（spec-1 §2：org 不可互见）', () => {
       },
       publicOrigin: 'http://127.0.0.1:13000',
       seedDemo: true, // 种 acme/beta 两租户 + demo 启用（显式指定 tenant_module 旧表源）
+      identitySource: 'casdoor', // 身份源缺省（身份自持 P2b）：走适配器包住 MockCasdoor
       // 数据问数 per-key 限速（T5 加的**必填**字段）：本组用例不走 PAT 通道，取 loadConfig 的缺省值
       dataQueryRatePerMin: 60,
     }
diff --git a/apps/server/src/jobs-module.e2e.test.ts b/apps/server/src/jobs-module.e2e.test.ts
index 98a6b714..db826d4f 100644
--- a/apps/server/src/jobs-module.e2e.test.ts
+++ b/apps/server/src/jobs-module.e2e.test.ts
@@ -42,6 +42,7 @@ function configWith(casdoorUrl: string, adminPwd: string): AppConfig {
     publicOrigin: 'http://127.0.0.1:13004',
     // 必需：platform.tenant 种下 acme 租户（single 模式按 casdoor_org='acme' 解析，无行即抛）
     seedDemo: true,
+    identitySource: 'casdoor', // 身份源缺省（身份自持 P2b）：走适配器包住 MockCasdoor
     dataQueryRatePerMin: 60,
   }
 }
diff --git a/apps/server/src/storage-injection.test.ts b/apps/server/src/storage-injection.test.ts
index bcf9d486..94e14f34 100644
--- a/apps/server/src/storage-injection.test.ts
+++ b/apps/server/src/storage-injection.test.ts
@@ -122,6 +122,7 @@ describePg('存储注入的端到端面（M3c 步 4：注入真的驱动预签
       },
       publicOrigin: 'http://127.0.0.1:13000',
       seedDemo: true, // 种 acme/beta 两租户；aftersales 无 tenant_module 行 ⇒ 默认启用
+      identitySource: 'casdoor', // 身份源缺省（身份自持 P2b）：走适配器包住 MockCasdoor
       // 数据问数 per-key 限速（T5 加的**必填**字段）：本组用例不走 PAT 通道，取 loadConfig 的缺省值
       dataQueryRatePerMin: 60,
     }
```

- [ ] **提交**

```bash
git add .env.example apps/server/src/config.ts apps/server/src/config.test.ts \
  apps/server/src/agent-mcp.e2e.test.ts apps/server/src/app.test.ts apps/server/src/data-query.e2e.test.ts \
  apps/server/src/demo-tenant-isolation.test.ts apps/server/src/jobs-module.e2e.test.ts apps/server/src/storage-injection.test.ts
git commit -m "feat(auth): 身份源开关 PLATFORM_IDENTITY_SOURCE 进配置（未设或非法一律 casdoor）" -m "Part of #3240"
```

---

### Task 2: `resolveIdentityByWecom`——按企微身份找账号的入口

**提交：** `8f37d4c1`

**Files:**
- Modify: `apps/server/src/identity/resolve-identity.ts`
- Modify: `apps/server/src/identity/resolve-identity.test.ts`

两个入口共用「取授权、算 scopes」；企微这条始终按**账号名**算权限，不按传进来的企微 userid（平台库里两个串可以不一样）。

- [ ] **Step 1: 写失败的测试**

追加一组用例：`wecomStore` 只实现 `findAccountByWecom` 与 `getGrants`，`getUser` 被调到就红。

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter @platform/server exec vitest run src/identity/resolve-identity.test.ts`
Expected: `Tests  2 failed | 5 passed (7)`，报 `resolveIdentityByWecom is not a function`。

- [ ] **Step 3: 实现**

按补丁改。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter @platform/server exec vitest run src/identity/resolve-identity.test.ts && pnpm --filter @platform/server typecheck`
Expected: 7 个用例全过；tsc 无输出。

- [ ] **补丁**

下面是这一步的完整补丁（`git show --format= 8f37d4c1`，由脚本原样抽出）：

```diff
diff --git a/apps/server/src/identity/resolve-identity.test.ts b/apps/server/src/identity/resolve-identity.test.ts
index a9a8a066..6f4289ee 100644
--- a/apps/server/src/identity/resolve-identity.test.ts
+++ b/apps/server/src/identity/resolve-identity.test.ts
@@ -1,7 +1,7 @@
 // resolve-identity.test.ts — 「取账号、取授权、算 scopes」唯一入口的行为（ADR §4.1.2）。不需要数据库。
 import { describe, expect, it } from 'vitest'
 import type { IdentityAccount, IdentityGrant, IdentityStore } from '@platform/auth-core'
-import { resolveIdentity } from './resolve-identity'
+import { resolveIdentity, resolveIdentityByWecom } from './resolve-identity'
 
 const universe = ['tenant:admin', 'ticket:view', 'ticket:edit']
 
@@ -69,3 +69,35 @@ describe('resolveIdentity', () => {
     await expect(resolveIdentity(store, 'alice', universe)).rejects.toBe(boom)
   })
 })
+
+describe('resolveIdentityByWecom（企微回调与渠道 C 用：经 findAccountByWecom 找账号）', () => {
+  /** 只实现 findAccountByWecom 与 getGrants；getUser 被调到就红——这条入口不该按账号名查 */
+  function wecomStore(byWecom: Record<string, IdentityAccount>, grants: IdentityGrant[]): IdentityStore {
+    const store = fakeStore([], grants)
+    store.findAccountByWecom = async (userid) => byWecom[userid] ?? null
+    store.getUser = async () => {
+      throw new Error('resolveIdentityByWecom 不该走 getUser')
+    }
+    return store
+  }
+
+  it('按企微 ID 找到账号；权限按账号名算（平台库里企微 ID 与账号名可以不是同一个串）', async () => {
+    const alice = account('alice', false, ['ops'])
+    const got = await resolveIdentityByWecom(
+      wecomStore({ 'wx-alice': alice }, [{ code: 'ticket:edit', users: ['alice'], roles: [] }]),
+      'wx-alice',
+      universe,
+    )
+    expect(got).toEqual({ account: alice, roles: ['ops'], scopes: ['ticket:edit'] })
+  })
+
+  it('找不到 → null；存储故障原样抛', async () => {
+    expect(await resolveIdentityByWecom(wecomStore({}, []), 'nobody', universe)).toBeNull()
+    const boom = new Error('db down')
+    const store = wecomStore({}, [])
+    store.findAccountByWecom = async () => {
+      throw boom
+    }
+    await expect(resolveIdentityByWecom(store, 'wx-alice', universe)).rejects.toBe(boom)
+  })
+})
diff --git a/apps/server/src/identity/resolve-identity.ts b/apps/server/src/identity/resolve-identity.ts
index 0b41eb3e..9230c19a 100644
--- a/apps/server/src/identity/resolve-identity.ts
+++ b/apps/server/src/identity/resolve-identity.ts
@@ -1,7 +1,9 @@
 // resolve-identity.ts — 「取账号、取授权、算 scopes」的唯一入口（ADR 2026-12-16-platform-identity-self-hosted-design §4.1.2）。
 //
-// 今天这段逻辑在五个调用点各写了一遍（账密登录、企微登录、公众号正式态、会话刷新、个人 Key 与渠道 C）；
-// 调用点改接时全部换成这里。
+// 改接之前这段逻辑在六个调用点各写了一遍（账密登录、企微登录、公众号正式态、会话刷新、个人 Key 与渠道 C）；
+// 调用点全部换成这里的两个入口：
+//  · resolveIdentity        —— 按账号名找：账密登录、公众号正式态、会话刷新、个人 Key；
+//  · resolveIdentityByWecom —— 按企微身份找：企微回调、渠道 C。
 //
 // 返回 null = 账号真的不存在（调用方据此走「没有账户」分支）；存储故障原样抛错，调用方按既有口径降级或回 503。
 // **禁用态不在这里处理**：调用方对 isForbidden 各有各的呈现（密码路 401、企微路 NO_ACCOUNT、会话刷新清 cookie），
@@ -15,13 +17,34 @@ export interface ResolvedIdentity {
   scopes: string[]
 }
 
+/** 取授权、算 scopes。两个找账号的入口共用：调用方已经拿到非 null 的账号 */
+async function resolveScopes(
+  store: IdentityStore,
+  account: IdentityAccount,
+  universe: readonly string[],
+): Promise<ResolvedIdentity> {
+  const grants = await store.getGrants()
+  return { account, roles: account.roles, scopes: scopesFor(account, account.roles, grants, universe) }
+}
+
 export async function resolveIdentity(
   store: IdentityStore,
   name: string,
   universe: readonly string[],
 ): Promise<ResolvedIdentity | null> {
   const account = await store.getUser(name)
-  if (account === null) return null
-  const grants = await store.getGrants()
-  return { account, roles: account.roles, scopes: scopesFor(account, account.roles, grants, universe) }
+  return account === null ? null : resolveScopes(store, account, universe)
+}
+
+/**
+ * 怎么找由存储决定（ADR §4.5）：Casdoor 适配器 = 账号名就是企微 userid；平台库 = 先按企微 ID、找不到再按账号名。
+ * 权限始终按**账号名**算，不按传进来的企微 userid——平台库里这两个串可以不一样。
+ */
+export async function resolveIdentityByWecom(
+  store: IdentityStore,
+  userid: string,
+  universe: readonly string[],
+): Promise<ResolvedIdentity | null> {
+  const account = await store.findAccountByWecom(userid)
+  return account === null ? null : resolveScopes(store, account, universe)
 }
```

- [ ] **提交**

```bash
git add apps/server/src/identity/resolve-identity.ts apps/server/src/identity/resolve-identity.test.ts
git commit -m "feat(auth): resolveIdentityByWecom——按企微身份找账号的入口" -m "Part of #3240"
```

---

### Task 3: 会话中间件的 scopes 刷新

**提交：** `cd43b5ce`

**Files:**
- Modify: `apps/server/src/session-middleware.ts`
- Modify: `apps/server/src/session-middleware-account.test.ts`
- Create: `apps/server/src/identity/test-util.ts`

依赖从 `casdoor: CasdoorFactory` 换成 `identity: IdentityStoreFactory`（加可选的 `permissionUniverse`）。新增测试装配用的 `apps/server/src/identity/test-util.ts`（`identityOf`）。`CasdoorFactory` 类型保留导出——管理路由等 Casdoor 独有的几处还在用。

- [ ] **Step 1: 先改中间件，看调用方变红**

按补丁的前半改 `session-middleware.ts`，然后跑 `pnpm --filter @platform/server typecheck`。
Expected: 凡是还给 `sessionMiddleware` 传 `casdoor` 的地方都报 TS2353——`'casdoor' does not exist in type 'SessionMiddlewareDeps'`。

- [ ] **Step 2: 测试只改装配**

按补丁改 `session-middleware-account.test.ts`：`makeApp` 里 `casdoor: opts.casdoor` 换成 `identity: identityOf(opts.casdoor)`，加一行 import。用例主体不动。

- [ ] **Step 3: 确认通过**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2b' pnpm --filter @platform/server exec vitest run src/session-middleware-account.test.ts`
Expected: 7 个用例全过。

- [ ] **补丁**

下面是这一步的完整补丁（`git show --format= cd43b5ce`，由脚本原样抽出）：

```diff
diff --git a/apps/server/src/identity/test-util.ts b/apps/server/src/identity/test-util.ts
new file mode 100644
index 00000000..6664e6c9
--- /dev/null
+++ b/apps/server/src/identity/test-util.ts
@@ -0,0 +1,13 @@
+// test-util.ts — 测试装配用：把「按 org 给 CasdoorClient」的工厂包成 IdentityStore 工厂。
+//
+// 只给 *.test.ts 用（与 auth-core 的 src/test-util/ 同一位置约定）。生产装配不走这里——
+// app.ts 用 createIdentityStoreFactory 按身份源装配。
+//
+// 测试仍用 MockCasdoor（或对象桩）播种 Casdoor 形状的数据，再经这里包一层适配器：
+// 于是「调用点只认 IdentityStore」之后，既有用例的主体一行不用改。
+import { CasdoorIdentityStore, type CasdoorClient } from '@platform/auth-core'
+import type { IdentityStoreFactory } from './identity-store-factory'
+
+export function identityOf(casdoorFor: (org: string) => CasdoorClient): IdentityStoreFactory {
+  return (org) => new CasdoorIdentityStore(casdoorFor(org))
+}
diff --git a/apps/server/src/session-middleware-account.test.ts b/apps/server/src/session-middleware-account.test.ts
index 8758d7f7..ad750ee2 100644
--- a/apps/server/src/session-middleware-account.test.ts
+++ b/apps/server/src/session-middleware-account.test.ts
@@ -26,6 +26,7 @@ import { runMigrations } from './migrate'
 import { seedDemo } from './seed'
 import { resolveTenantMiddleware, type TenantEnv } from './tenant'
 import { sessionMiddleware, type CasdoorFactory, type SessionEnv } from './session-middleware'
+import { identityOf } from './identity/test-util'
 
 const dbUrl = process.env.DATABASE_URL
 const SECRET = 'test-session-secret-0123456789abcdef' // ≥32 字符，测试专用
@@ -109,7 +110,7 @@ function makeApp(pool: Pool, opts: MakeAppOpts) {
   return new Hono<TenantEnv & SessionEnv>()
     .use('*', resolveTenantMiddleware({ pool, mode: 'multi', platformOrg: '' }))
     .use('*', sessionMiddleware({
-      casdoor: opts.casdoor,
+      identity: identityOf(opts.casdoor),
       sessionSecret: SECRET,
       guestScopes: opts.guestScopes,
       boundExternalIds: opts.boundExternalIds,
diff --git a/apps/server/src/session-middleware.ts b/apps/server/src/session-middleware.ts
index 538c5103..743a5578 100644
--- a/apps/server/src/session-middleware.ts
+++ b/apps/server/src/session-middleware.ts
@@ -8,16 +8,16 @@
 // 重签策略：needsScopeRefresh（now-sfa>=300）或 needsRenew（exp-now<6天）任一命中即重签一次
 // （signSession 以注入的同一 now 签发，iat/exp/sfa 三值与本地构造的载荷严格一致，csrf 可复算）；
 // scopes 值只在 scope 刷新命中时重算，按载荷形状三路（账户统一 Task 5）：
-//   · 正式态（authVia='wechat-oa' 且带 acct）→ 账户分支：向 Casdoor（getUser(acct)+
-//     getPermissions+effectiveScopes(acct)），ext 绑定集合独立重算（解析器抛错只降 ext，
-//     不牵连 scopes 刷新）；
-//   · 中间态（authVia='wechat-oa' 无 acct，审查 I1）→ 访客分支：不查 Casdoor（openid 在那
+//   · 正式态（authVia='wechat-oa' 且带 acct）→ 账户分支：经身份存储 resolveIdentity(acct)
+//     （取账号 + 取授权 + 算 scopes 的唯一入口；身份源 = casdoor 时背后就是 Casdoor），
+//     ext 绑定集合独立重算（解析器抛错只降 ext，不牵连 scopes 刷新）；
+//   · 中间态（authVia='wechat-oa' 无 acct，审查 I1）→ 访客分支：不查身份存储（openid 在那
 //     没有账户，查了必清会话），改用注入的 guestScopes 按当前租户已启用模块重算；
-//   · 其余 → 内部分支：向 Casdoor（getUser(name)+getPermissions+effectiveScopes(name)）。
+//   · 其余 → 内部分支：经身份存储 resolveIdentity(name)。
 //
-// 可用性优先：Casdoor 拉取失败（网络/5xx → CasdoorClient 抛错）→ 降级用旧 scopes 继续本次
-// 请求且【不重签】（重签会把 sfa 抹成 now，遮蔽故障 5 分钟）；仅 Casdoor 明确返回"用户不存在"
-// （getUser resolve 为 null，区别于抛错）时清会话 cookie。
+// 可用性优先：存储拉取失败（网络/5xx → IdentityStore 抛错）→ 降级用旧 scopes 继续本次
+// 请求且【不重签】（重签会把 sfa 抹成 now，遮蔽故障 5 分钟）；仅存储明确答「账号不存在」
+// （resolveIdentity 返回 null，区别于抛错）或账号已禁用时清会话 cookie。
 //
 // 验签失败/过期/租户 org 不符 → 不注 identity/session，照常放行（公开路由可达），
 // 鉴权交给 requireScope（@platform/sdk）。
@@ -26,7 +26,6 @@ import { createMiddleware } from 'hono/factory'
 import {
   SESSION_COOKIE,
   SESSION_TTL_SEC,
-  effectiveScopes,
   needsRenew,
   needsScopeRefresh,
   signSession,
@@ -35,6 +34,8 @@ import {
   type SessionPayload,
 } from '@platform/auth-core'
 import type { Identity } from '@platform/sdk'
+import type { IdentityStoreFactory } from './identity/identity-store-factory'
+import { resolveIdentity } from './identity/resolve-identity'
 import type { TenantEnv } from './tenant'
 
 /** 本中间件向 Hono context 注入的变量（与 TenantEnv 交并由宿主/路由组合） */
@@ -46,15 +47,26 @@ export interface SessionEnv {
 }
 
 /**
- * CasdoorClient 工厂：org 随租户变（multi 模式各租户各自 org），中间件与 auth 路由共用
- * 同一形状。构造函数轻量（仅存配置），按 org 换实例零成本；admin 会话缓存在实例内——
- * 需要跨请求复用 admin 会话的宿主应返回按 org 缓存的实例（Task 16 装配时定）。
+ * CasdoorClient 工厂：org 随租户变（multi 模式各租户各自 org）。
+ *
+ * 身份自持 P2b 起会话中间件与各登录路不再用它——它们只认 `IdentityStoreFactory`
+ * （apps/server/src/identity/identity-store-factory.ts，按身份源装配）。这个类型现在只剩
+ * Casdoor 独有的几处还在用（管理路由的建号/改密/用户列表、集成探针），随 PR2c 与清理 PR 退役。
  */
 export type CasdoorFactory = (org: string) => CasdoorClient
 
 export interface SessionMiddlewareDeps {
-  casdoor: CasdoorFactory
+  /**
+   * 身份存储工厂：org 随租户变（multi 模式各租户各自 org）。宿主 app.ts 按身份源装配——
+   * 身份源 = casdoor 时它包的是现有 CasdoorClient（经适配器），= platform 时是平台库。
+   */
+  identity: IdentityStoreFactory
   sessionSecret: string
+  /**
+   * 权限码全集（平台内置码 + 已装载模块码）。只有平台超管账号用得上（持全集，ADR §4.1.2）；
+   * 普通账号的权限来自授权行，不看它。未注入（部分测试）按空集处理。
+   */
+  permissionUniverse?: readonly string[]
   /**
    * 访客 session（authVia='wechat-oa'）的 guest 码解析器（loader runtime.enabledGuestScopes，
    * 由 app.ts 注入）。访客 session 的 scopes 刷新**不查 Casdoor**——openid 在 Casdoor 没有
@@ -188,14 +200,12 @@ export const sessionMiddleware = (
           // 会话分支）；抛错 ⇒ 降级不重签（可用性优先）。effectiveScopes 以 acct 为准，
           // 与 Task 4 签发同源同语义（内部路则以 name 为准——两键在各自形状下等价）。
           try {
-            const casdoor = deps.casdoor(p.org)
-            const user = await casdoor.getUser(p.acct)
-            if (user === null || user.isForbidden) {
+            const resolved = await resolveIdentity(deps.identity(p.org), p.acct, deps.permissionUniverse ?? [])
+            if (resolved === null || resolved.account.isForbidden) {
               userGone = true
             } else {
-              const perms = await casdoor.getPermissions()
-              scopes = effectiveScopes(p.acct, user.roles ?? [], perms)
-              roles = user.roles ?? []
+              scopes = resolved.scopes
+              roles = resolved.roles
               refreshOk = true
             }
           } catch (err) {
@@ -230,19 +240,17 @@ export const sessionMiddleware = (
           }
         } else {
           try {
-            const casdoor = deps.casdoor(p.org)
-            const user = await casdoor.getUser(p.name)
-            if (user === null || user.isForbidden) {
-              // Casdoor 明确说没这个人（2xx + body status:'ok' 且 data:null）→ 唯一清会话分支；
+            const resolved = await resolveIdentity(deps.identity(p.org), p.name, deps.permissionUniverse ?? [])
+            if (resolved === null || resolved.account.isForbidden) {
+              // 存储明确说没这个人（casdoor 源：2xx + body status:'ok' 且 data:null）→ 唯一清会话分支；
               // 或用户被禁用（isForbidden=true，2026-10-27）⇒ 同处置：清 cookie，最多等下一次
-              // scopes 刷新（≤5 分钟）。**不是** status:error —— error 覆盖的是与"不存在/禁用"
-              // 无关的一堆情形（admin 会话失效、id 非两段、DB 出错…），CasdoorClient.getUser
+              // scopes 刷新（≤5 分钟）。**不是** 上游报错 —— 那覆盖的是与"不存在/禁用"
+              // 无关的一堆情形（admin 会话失效、id 非两段、DB 出错…），IdentityStore
               // 对它们一律抛错（上方 catch 接住降级）
               userGone = true
             } else {
-              const perms = await casdoor.getPermissions()
-              scopes = effectiveScopes(p.name, user.roles ?? [], perms)
-              roles = user.roles ?? []
+              scopes = resolved.scopes
+              roles = resolved.roles
               refreshOk = true
             }
           } catch (err) {
```

- [ ] **提交**

```bash
git add apps/server/src/session-middleware.ts apps/server/src/session-middleware-account.test.ts apps/server/src/identity/test-util.ts
git commit -m "feat(auth): 会话中间件的 scopes 刷新改接 resolveIdentity（只认 IdentityStore 工厂）" -m "Part of #3240"
```

---

### Task 4: 账密登录

**提交：** `93f52bc7`

**Files:**
- Modify: `apps/server/src/routes/auth.ts`
- Modify: `apps/server/src/routes/auth.test.ts`

`verifyPassword` 之后用 `resolveIdentity` 取账号与权限。「密码验过了却查无此人」仍是 502 `CASDOOR_UNAVAILABLE`，「已禁用」仍是审计后 401 `BAD_CREDENTIALS`。

- [ ] **Step 1: 测试先换装配，确认失败**

按补丁改 `auth.test.ts` 的 `makeApp`（`const identity = identityOf(casdoor)`，两处都传 `identity`），先不动路由。

- [ ] **Step 2: 确认失败**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2b' pnpm --filter @platform/server exec vitest run src/routes/auth.test.ts`
Expected: `Tests  12 failed | 15 passed (27)`，红的都是 `TypeError: deps.casdoor is not a function`（登录路）；刷新那 15 条已经走新中间件，是绿的。

- [ ] **Step 3: 改路由**

按补丁改。

- [ ] **Step 4: 确认通过**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2b' pnpm --filter @platform/server exec vitest run src/routes/auth.test.ts`
Expected: 27 个用例全过。

- [ ] **补丁**

下面是这一步的完整补丁（`git show --format= 93f52bc7`，由脚本原样抽出）：

```diff
diff --git a/apps/server/src/routes/auth.test.ts b/apps/server/src/routes/auth.test.ts
index c5de516f..9c249083 100644
--- a/apps/server/src/routes/auth.test.ts
+++ b/apps/server/src/routes/auth.test.ts
@@ -21,6 +21,7 @@ import { runMigrations } from '../migrate'
 import { seedDemo } from '../seed'
 import { resolveTenantMiddleware, type TenantEnv } from '../tenant'
 import { sessionMiddleware, type CasdoorFactory, type SessionEnv } from '../session-middleware'
+import { identityOf } from '../identity/test-util'
 import { MAX_LOGIN_BODY_BYTES, authRoutes } from './auth'
 import { USER_FAIL_LIMIT, createLoginLimiter, type LoginLimiter } from '../rate-limit'
 
@@ -61,12 +62,14 @@ function makeApp(
   degradeWarnIntervalMs?: number,
   now?: () => number,
 ) {
+  // 身份自持 P2b：调用点只认 IdentityStore 工厂；测试仍按 Casdoor 形状播种，经适配器包一层
+  const identity = identityOf(casdoor)
   return new Hono<TenantEnv & SessionEnv>()
     .use('*', resolveTenantMiddleware({ pool, mode: 'multi', platformOrg: '' }))
-    .use('*', sessionMiddleware({ casdoor, sessionSecret: SECRET, degradeWarnIntervalMs, now }))
+    .use('*', sessionMiddleware({ identity, sessionSecret: SECRET, degradeWarnIntervalMs, now }))
     .route(
       '/api/platform/auth',
-      authRoutes({ casdoor, sessionSecret: SECRET, pool, limiter }),
+      authRoutes({ identity, sessionSecret: SECRET, pool, limiter }),
     )
 }
 
diff --git a/apps/server/src/routes/auth.ts b/apps/server/src/routes/auth.ts
index a11eb96d..0df329e0 100644
--- a/apps/server/src/routes/auth.ts
+++ b/apps/server/src/routes/auth.ts
@@ -10,19 +10,27 @@
 // relay JWT（sub=String(userId)，userId 即用户名）同语义，UUID 化待客户端扩展时统一切换。
 import { Hono } from 'hono'
 import type { Pool } from 'pg'
-import { csrfToken, effectiveScopes, signSession } from '@platform/auth-core'
+import { csrfToken, signSession } from '@platform/auth-core'
 import type { TenantEnv } from '../tenant'
+import type { IdentityStoreFactory } from '../identity/identity-store-factory'
+import { resolveIdentity } from '../identity/resolve-identity'
 import {
   clearSessionCookie,
   serializeSessionCookie,
-  type CasdoorFactory,
   type SessionEnv,
 } from '../session-middleware'
 import { tooManyRequests, type LoginLimiter } from '../rate-limit'
 
 export interface AuthRoutesDeps {
-  /** org 随租户变：multi 模式下各租户各自的 Casdoor org（c.get('tenant').casdoor_org） */
-  casdoor: CasdoorFactory
+  /**
+   * 身份存储工厂：org 随租户变（multi 模式下各租户各自的 org，c.get('tenant').casdoor_org）。
+   * 宿主按身份源装配（ADR §4.1、§8.1）——casdoor 源下包的就是现有 CasdoorClient。
+   */
+  identity: IdentityStoreFactory
+  /**
+   * 权限码全集。只有平台超管账号用得上（持全集）；普通账号的权限来自授权行。未注入按空集处理。
+   */
+  permissionUniverse?: readonly string[]
   sessionSecret: string
   pool: Pool
   /**
@@ -166,10 +174,10 @@ export function authRoutes(deps: AuthRoutesDeps) {
         return c.json({ error: 'BAD_CREDENTIALS' }, 401)
       }
 
-      const casdoor = deps.casdoor(t.casdoor_org)
+      const store = deps.identity(t.casdoor_org)
       let name: string | null
       try {
-        name = (await casdoor.verifyPassword(username, password))?.name ?? null
+        name = (await store.verifyPassword(username, password))?.name ?? null
       } catch {
         // 传输层故障（网络/5xx）≠ 坏凭据：502 如实暴露，不记 login.fail（非用户过错）
         return c.json({ error: 'CASDOOR_UNAVAILABLE' }, 502)
@@ -185,7 +193,7 @@ export function authRoutes(deps: AuthRoutesDeps) {
       let scopes: string[]
       let roles: string[] = []
       try {
-        const [user, perms] = await Promise.all([casdoor.getUser(name), casdoor.getPermissions()])
+        const resolved = await resolveIdentity(store, name, deps.permissionUniverse ?? [])
         // 密码已验证通过却查无此人 = 上游不一致（M1 闭债 R3）：绝不发一个"没有角色派生
         // scopes"的会话——那表现为"登录成功但每个模块 API 都 403"，且无人知道为什么。
         // 与企微路同属"查无此人就不发会话"这一族，但**呈现不同**：那里 `null` 是真的无账户
@@ -195,13 +203,13 @@ export function authRoutes(deps: AuthRoutesDeps) {
         // `callback：NO_ACCOUNT → 302 /login?error=NO_ACCOUNT` 用例）。
         // 这里是密码已验过却查无此人 ⇒ 上游不一致 ⇒ 502 `CASDOOR_UNAVAILABLE`
         // （502 是对的呈现，别改成 401——那会把上游故障误报成"你没有账户"）。
-        if (user === null) return c.json({ error: 'CASDOOR_UNAVAILABLE' }, 502)
-        if (user.isForbidden) {
+        if (resolved === null) return c.json({ error: 'CASDOOR_UNAVAILABLE' }, 502)
+        if (resolved.account.isForbidden) {
           await writeAudit(deps.pool, t.id, name, 'login.fail', { via: 'password', reason: 'forbidden' })
           return c.json({ error: 'BAD_CREDENTIALS' }, 401)
         }
-        roles = user.roles ?? []
-        scopes = effectiveScopes(name, roles, perms)
+        roles = resolved.roles
+        scopes = resolved.scopes
       } catch {
         return c.json({ error: 'CASDOOR_UNAVAILABLE' }, 502)
       }
```

- [ ] **提交**

```bash
git add apps/server/src/routes/auth.ts apps/server/src/routes/auth.test.ts
git commit -m "feat(auth): 账密登录改接 IdentityStore（verifyPassword + resolveIdentity）" -m "Part of #3240"
```

---

### Task 5: 企微回调

**提交：** `a497afe9`

**Files:**
- Modify: `apps/server/src/routes/auth-wecom.ts`
- Modify: `apps/server/src/routes/auth-wecom.test.ts`

`resolveIdentityByWecom` 找账号；自动建号走 `createUser({ name, via: 'wecom-jit' })`，建完重取一次。失败出口（`CASDOOR_UNAVAILABLE`、`NO_ACCOUNT`）、计数与审计的次序都不变。

- [ ] **Step 1: 测试先换装配，确认失败**

按补丁改 `auth-wecom.test.ts` 的 `makeApp` 与 `makeAppBothDoors`。两处「弄坏的客户端」用例不用动：它们改的是客户端实例上的方法，适配器照样调得到。

- [ ] **Step 2: 确认失败**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2b' pnpm --filter @platform/server exec vitest run src/routes/auth-wecom.test.ts`
Expected: `Tests  15 failed | 15 passed (30)`，`TypeError: deps.casdoor is not a function`。

- [ ] **Step 3: 改路由**

按补丁改。

- [ ] **Step 4: 确认通过**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2b' pnpm --filter @platform/server exec vitest run src/routes/auth-wecom.test.ts`
Expected: 30 个用例全过。

- [ ] **补丁**

下面是这一步的完整补丁（`git show --format= a497afe9`，由脚本原样抽出）：

```diff
diff --git a/apps/server/src/routes/auth-wecom.test.ts b/apps/server/src/routes/auth-wecom.test.ts
index 5f49b2b8..199d915e 100644
--- a/apps/server/src/routes/auth-wecom.test.ts
+++ b/apps/server/src/routes/auth-wecom.test.ts
@@ -20,6 +20,7 @@ import { runMigrations } from '../migrate'
 import { seedDemo } from '../seed'
 import { resolveTenantMiddleware, type TenantEnv } from '../tenant'
 import { sessionMiddleware, type CasdoorFactory, type SessionEnv } from '../session-middleware'
+import { identityOf } from '../identity/test-util'
 import { wecomRoutes } from './auth-wecom'
 import { authRoutes } from './auth'
 import { TENANT_FAIL_LIMIT, createLoginLimiter, type LoginLimiter } from '../rate-limit'
@@ -97,13 +98,15 @@ function makeApp(
   limiter: LoginLimiter = createLoginLimiter(),
   wecomFetch: typeof globalThis.fetch = fakeWecomFetch,
 ) {
+  // 身份自持 P2b：调用点只认 IdentityStore 工厂；测试仍按 Casdoor 形状播种，经适配器包一层
+  const identity = identityOf(casdoor)
   return new Hono<TenantEnv & SessionEnv>()
     .use('*', resolveTenantMiddleware({ pool, mode: 'multi', platformOrg: '' }))
-    .use('*', sessionMiddleware({ casdoor, sessionSecret: SECRET }))
+    .use('*', sessionMiddleware({ identity, sessionSecret: SECRET }))
     .route(
       '/api/platform/auth/wecom',
       wecomRoutes({
-        casdoor,
+        identity,
         sessionSecret: SECRET,
         pool,
         limiter, // ← 新增
@@ -121,13 +124,14 @@ function makeApp(
  * 上看——分成两个实例时那两条断言天然绿，测不到"桶的键是否隔开"。
  */
 function makeAppBothDoors(pool: Pool, limiter: LoginLimiter) {
+  const identity = identityOf(casdoorFor)
   return new Hono<TenantEnv & SessionEnv>()
     .use('*', resolveTenantMiddleware({ pool, mode: 'multi', platformOrg: '' }))
-    .use('*', sessionMiddleware({ casdoor: casdoorFor, sessionSecret: SECRET }))
+    .use('*', sessionMiddleware({ identity, sessionSecret: SECRET }))
     .route(
       '/api/platform/auth/wecom',
       wecomRoutes({
-        casdoor: casdoorFor,
+        identity,
         sessionSecret: SECRET,
         pool,
         limiter,
@@ -140,7 +144,7 @@ function makeAppBothDoors(pool: Pool, limiter: LoginLimiter) {
     )
     .route(
       '/api/platform/auth',
-      authRoutes({ casdoor: casdoorFor, sessionSecret: SECRET, pool, limiter }),
+      authRoutes({ identity, sessionSecret: SECRET, pool, limiter }),
     )
 }
 
diff --git a/apps/server/src/routes/auth-wecom.ts b/apps/server/src/routes/auth-wecom.ts
index 974313cd..faa778cd 100644
--- a/apps/server/src/routes/auth-wecom.ts
+++ b/apps/server/src/routes/auth-wecom.ts
@@ -24,14 +24,13 @@ import type { Pool } from 'pg'
 import {
   buildWecomQrUrl,
   buildWecomSilentUrl,
-  effectiveScopes,
   signSession,
   wecomUserIdForCode,
-  type CasdoorPermission,
-  type CasdoorUser,
 } from '@platform/auth-core'
 import type { TenantEnv } from '../tenant'
-import { serializeSessionCookie, type CasdoorFactory, type SessionEnv } from '../session-middleware'
+import type { IdentityStoreFactory } from '../identity/identity-store-factory'
+import { resolveIdentityByWecom, type ResolvedIdentity } from '../identity/resolve-identity'
+import { serializeSessionCookie, type SessionEnv } from '../session-middleware'
 import { warnRateLimitDeny, type LoginLimiter } from '../rate-limit'
 
 const CALLBACK_PATH = '/api/platform/auth/wecom/callback'
@@ -47,7 +46,13 @@ function iframeFailHtml(err: string): string {
 }
 
 export interface WecomRoutesDeps {
-  casdoor: CasdoorFactory
+  /**
+   * 身份存储工厂：按租户 org 取（宿主按身份源装配，ADR §4.1、§8.1）。本路由经 resolveIdentityByWecom 找账号——
+   * casdoor 源下就是「账号名 = 企微 userid」的既有行为。
+   */
+  identity: IdentityStoreFactory
+  /** 权限码全集。只有平台超管账号用得上（持全集）；未注入按空集处理 */
+  permissionUniverse?: readonly string[]
   sessionSecret: string
   pool: Pool
   /**
@@ -352,12 +357,11 @@ export function wecomRoutes(deps: WecomRoutesDeps) {
       }
 
       // 同 Task 13 登录路径：有效会话必须带可信 scopes（fail loudly）；
-      // getUser=null = 该 org 无此用户（企微 userid 未建 Casdoor 账号）→ fail-closed
-      let user: CasdoorUser | null
-      let perms: CasdoorPermission[]
-      const casdoor = deps.casdoor(t.casdoor_org)
+      // 存储答「无此账号」= 该 org 没有这个企微身份对应的账号 → fail-closed
+      let resolved: ResolvedIdentity | null
+      const store = deps.identity(t.casdoor_org)
       try {
-        ;[user, perms] = await Promise.all([casdoor.getUser(name), casdoor.getPermissions()])
+        resolved = await resolveIdentityByWecom(store, name, deps.permissionUniverse ?? [])
       } catch {
         // 计数（PR#5 终轮评审 M1）：路由上最后一处漏记的出口，与上面那条 catch 理由逐字相同
         // （"上游一出问题刹车就失效"），且每次做 **2 次**对共享 SSO 的出站调用（getUser +
@@ -366,7 +370,7 @@ export function wecomRoutes(deps: WecomRoutesDeps) {
         return fail('CASDOOR_UNAVAILABLE')
       }
       let jitCreated = false
-      if (user === null && wecomCode && t.wecom_auto_signup) {
+      if (resolved === null && wecomCode && t.wecom_auto_signup) {
         // JIT 自动建号（issue #32）：企微**直连**两路（qr-corp/silent）+ 租户显式开旗标才走。
         // 直连路拿到的 userid 已过企微身份认证（真实企业成员）⇒「企微成员即平台账号」是
         // 租户级决定；Casdoor OIDC code 路（代开发）的账号来源是 Casdoor 自己的注册/管理面，
@@ -375,9 +379,9 @@ export function wecomRoutes(deps: WecomRoutesDeps) {
         // **零授权**（2026-10-27）：建号 ≠ 授权。新号不挂任何权限码；模块可见性由管理员
         // 按角色 / 部门显式授予（否则打开自动建号 = 每个企微成员顺带拿到 tenant:admin）。
         try {
-          await casdoor.ensureUser(name)
-          // ensureUser 内部已处理 add 竞态（重读验证），这里 getUser 只可能拿到刚建的号
-          ;[user, perms] = await Promise.all([casdoor.getUser(name), casdoor.getPermissions()])
+          await store.createUser({ name, via: 'wecom-jit' })
+          // createUser 内部已处理 add 竞态（重读验证），这里重取只可能拿到刚建的号
+          resolved = await resolveIdentityByWecom(store, name, deps.permissionUniverse ?? [])
           jitCreated = true
         } catch {
           // 建号失败 = 上游故障，fail loudly：绝不静默放行一个半建成的号。
@@ -386,18 +390,18 @@ export function wecomRoutes(deps: WecomRoutesDeps) {
           return fail('CASDOOR_UNAVAILABLE')
         }
       }
-      if (user === null) {
+      if (resolved === null) {
         await writeAudit(deps.pool, t.id, name, 'login.fail', { via: auditVia, reason: 'no-account' })
         deps.limiter.record(t.id, 'wecom', null, false) // 企微路不建 user 桶（check 也不看它）
         return fail('NO_ACCOUNT')
       }
-      if (user.isForbidden) {
+      if (resolved.account.isForbidden) {
         await writeAudit(deps.pool, t.id, name, 'login.fail', { via: auditVia, reason: 'forbidden' })
         deps.limiter.record(t.id, 'wecom', null, false)
         return fail('NO_ACCOUNT')
       }
-      const roles = user.roles ?? []
-      const scopes = effectiveScopes(name, roles, perms)
+      const roles = resolved.roles
+      const scopes = resolved.scopes
 
       const now = Math.floor(Date.now() / 1000)
       const token = await signSession(
```

- [ ] **提交**

```bash
git add apps/server/src/routes/auth-wecom.ts apps/server/src/routes/auth-wecom.test.ts
git commit -m "feat(auth): 企微回调改接 IdentityStore（resolveIdentityByWecom + createUser）" -m "Part of #3240"
```

---

### Task 6: 公众号正式态

**提交：** `7d690332`

**Files:**
- Modify: `apps/server/src/routes/auth-wechat-oa.ts`
- Modify: `apps/server/src/routes/auth-wechat-oa.test.ts`

`resolveIdentity` 返回 null 走悬空降级（审计标 `dangling`），抛错走不可达降级（标 `casdoor-down`），成功才发正式态会话。中间态（无绑定）不取存储——绊线工厂照旧是绊线。

- [ ] **Step 1: 测试先换装配，确认失败**

按补丁改 `auth-wechat-oa.test.ts` 的 `makeApp`（两行）。

- [ ] **Step 2: 确认失败**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2b' pnpm --filter @platform/server exec vitest run src/routes/auth-wechat-oa.test.ts`
Expected: `Tests  5 failed | 24 passed (29)`，`TypeError: deps.casdoor is not a function`。

- [ ] **Step 3: 改路由**

按补丁改。

- [ ] **Step 4: 确认通过**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2b' pnpm --filter @platform/server exec vitest run src/routes/auth-wechat-oa.test.ts`
Expected: 29 个用例全过。

- [ ] **补丁**

下面是这一步的完整补丁（`git show --format= 7d690332`，由脚本原样抽出）：

```diff
diff --git a/apps/server/src/routes/auth-wechat-oa.test.ts b/apps/server/src/routes/auth-wechat-oa.test.ts
index 34298b8a..e56b8283 100644
--- a/apps/server/src/routes/auth-wechat-oa.test.ts
+++ b/apps/server/src/routes/auth-wechat-oa.test.ts
@@ -41,6 +41,7 @@ import { runMigrations } from '../migrate'
 import { seedDemo } from '../seed'
 import { resolveTenantMiddleware, type TenantEnv } from '../tenant'
 import { sessionMiddleware, type CasdoorFactory, type SessionEnv } from '../session-middleware'
+import { identityOf } from '../identity/test-util'
 import { wechatOaRoutes, OA_ANON_ACTOR, safeNextPath } from './auth-wechat-oa'
 import {
   findActiveLink as findActiveLinkStore,
@@ -102,7 +103,8 @@ function makeApp(pool: Pool, opts: MakeAppOpts = {}) {
   return new Hono<TenantEnv & SessionEnv>()
     .use('*', resolveTenantMiddleware({ pool, mode: 'multi', platformOrg: '' }))
     .use('*', sessionMiddleware({
-      casdoor: opts.sessionCasdoor ?? neverCasdoor,
+      // 身份自持 P2b：调用点只认 IdentityStore 工厂；测试仍给 Casdoor 形状的桩，经适配器包一层（绊线照旧是绊线）
+      identity: identityOf(opts.sessionCasdoor ?? neverCasdoor),
       sessionSecret: SECRET,
       guestScopes: opts.guestScopes,
     }))
@@ -115,7 +117,7 @@ function makeApp(pool: Pool, opts: MakeAppOpts = {}) {
         publicOrigin: PUBLIC_ORIGIN,
         enabledGuestScopes: opts.enabledGuestScopes ?? (async () => GUEST_SCOPES),
         wechatFetch: opts.wechatFetch,
-        casdoor: opts.routeCasdoor ?? neverCasdoor,
+        identity: identityOf(opts.routeCasdoor ?? neverCasdoor),
         findActiveLink:
           opts.findActiveLink ?? ((org, externalId) => findActiveLinkStore(pool, org, externalId)),
         listActiveExternalIds:
diff --git a/apps/server/src/routes/auth-wechat-oa.ts b/apps/server/src/routes/auth-wechat-oa.ts
index 6c53287f..4c378977 100644
--- a/apps/server/src/routes/auth-wechat-oa.ts
+++ b/apps/server/src/routes/auth-wechat-oa.ts
@@ -49,14 +49,13 @@ import { Hono } from 'hono'
 import type { Pool } from 'pg'
 import {
   buildWechatOaSilentUrl,
-  effectiveScopes,
   signSession,
   wechatOaOpenidForCode,
-  type CasdoorPermission,
-  type CasdoorUser,
 } from '@platform/auth-core'
 import type { TenantEnv } from '../tenant'
-import { serializeSessionCookie, type CasdoorFactory, type SessionEnv } from '../session-middleware'
+import type { IdentityStoreFactory } from '../identity/identity-store-factory'
+import { resolveIdentity, type ResolvedIdentity } from '../identity/resolve-identity'
+import { serializeSessionCookie, type SessionEnv } from '../session-middleware'
 import { warnRateLimitDeny, type LoginLimiter } from '../rate-limit'
 
 const CALLBACK_PATH = '/api/platform/auth/wechat-oa/callback'
@@ -100,10 +99,12 @@ export interface WechatOaRoutesDeps {
   /** 微信 snsapi_base 端点 fetch 注入口（默认 globalThis.fetch；测试注入假微信 API） */
   wechatFetch?: typeof globalThis.fetch
   /**
-   * Casdoor 工厂（与 session-middleware 同形状，app.ts 传同一实例）：两态分流按租户 org 取
-   * client 查正式态账户/权限。中间态（无 link）不构造实例——构造即意味着要发 getUser。
+   * 身份存储工厂（与 session-middleware 同一个，app.ts 传同一实例）：两态分流按租户 org 取存储、
+   * 经 resolveIdentity 查正式态账户与权限（ADR §4.1.2）。中间态（无 link）不取存储——取了就意味着要查账号。
    */
-  casdoor: CasdoorFactory
+  identity: IdentityStoreFactory
+  /** 权限码全集。只有平台超管账号用得上（持全集）；未注入按空集处理 */
+  permissionUniverse?: readonly string[]
   /**
    * active 绑定查询（identity-links 读写层，app.ts 绑 pool 注入）：openid → 该外部身份在
    * 本 org 的 active 绑定（任一渠道）。抛错 = DB 故障，与 scopes 取数同姿态 fail-loudly。
@@ -313,22 +314,21 @@ export function wechatOaRoutes(deps: WechatOaRoutesDeps) {
       //（M-4）都会被静默破坏。
       const active = await deps.findActiveLink(t.casdoor_org, openid)
       if (active !== null) {
-        const casdoor = deps.casdoor(t.casdoor_org)
-        // getUser=null 是「明确说没这个人」（真机 200+ok+data:null）→ 悬空；抛错 → 不可达。
-        // 两分判据与 casdoor-client 的 ok/error 契约同源；perms 只在正式态取（降级路不发
-        // 无谓出站调用）
+        const store = deps.identity(t.casdoor_org)
+        // resolveIdentity 返回 null 是「明确说没这个人」（casdoor 源：200+ok+data:null）→ 悬空；
+        // 抛错 → 不可达。两分判据与存储的「不存在 / 故障」契约同源；授权只在账号存在时才取
+        // （降级路不发无谓出站调用）
         let degraded: 'dangling' | 'casdoor-down' | null = null
-        let user: CasdoorUser | null = null
-        let perms: CasdoorPermission[] = []
+        // undefined = 没解析出来（抛错那条路）；null = 账号不存在
+        let resolved: ResolvedIdentity | null | undefined
         try {
-          user = await casdoor.getUser(active.casdoorName)
-          if (user !== null) perms = await casdoor.getPermissions()
+          resolved = await resolveIdentity(store, active.casdoorName, deps.permissionUniverse ?? [])
         } catch {
           degraded = 'casdoor-down'
         }
-        if (user !== null && degraded === null) {
+        if (resolved !== undefined && resolved !== null) {
           // 禁用是账户停用，不是绑定悬空：不给正式 scopes，也不降级成访客（2026-10-27）
-          if (user.isForbidden) {
+          if (resolved.account.isForbidden) {
             log(`callback branch=forbidden tenant=${t.id} openid=${maskOpenid(openid)} acct=${active.casdoorName}`)
             await writeAudit(deps.pool, t.id, openid, 'login.fail', {
               via: 'wechat-oa', reason: 'forbidden', acct: active.casdoorName,
@@ -341,7 +341,7 @@ export function wechatOaRoutes(deps: WechatOaRoutesDeps) {
           const acct = active.casdoorName
           const others = await deps.listActiveExternalIds(t.casdoor_org, acct)
           const ext = [openid, ...others.filter((id) => id !== openid)]
-          const scopes = effectiveScopes(acct, user.roles ?? [], perms)
+          const scopes = resolved.scopes
           log(`callback branch=formal tenant=${t.id} openid=${maskOpenid(openid)} acct=${acct} scopes=${scopes.length}`)
           const now = Math.floor(Date.now() / 1000)
           const token = await signSession(
@@ -353,7 +353,7 @@ export function wechatOaRoutes(deps: WechatOaRoutesDeps) {
               authVia: 'wechat-oa',
               acct,
               ext,
-              roles: user.roles ?? [],
+              roles: resolved.roles,
             },
             deps.sessionSecret,
             now,
```

- [ ] **提交**

```bash
git add apps/server/src/routes/auth-wechat-oa.ts apps/server/src/routes/auth-wechat-oa.test.ts
git commit -m "feat(auth): 公众号正式态改接 IdentityStore（resolveIdentity）" -m "Part of #3240"
```

---

### Task 7: 个人 Key 与渠道 C

**提交：** `c03d82b5`

**Files:**
- Modify: `apps/server/src/pat-auth.ts`
- Modify: `apps/server/src/wecom-channel-auth.ts`
- Modify: `apps/server/src/pat-auth.test.ts`
- Modify: `apps/server/src/wecom-channel-auth.test.ts`

两条中间件的失败语义不变：没有缓存的旧权限可降级，所以存储故障一律 503 `CASDOOR_UNAVAILABLE`；账号不存在 / 已禁用是 401。

- [ ] **Step 1: 测试先换装配，确认失败**

两个测试文件里 `casdoor: casdoorFor(mock)` 全部换成 `identity: identityOf(casdoorFor(mock))`（9 处），各加一行 import。

- [ ] **Step 2: 确认失败**

Run: `pnpm --filter @platform/server exec vitest run src/pat-auth.test.ts src/wecom-channel-auth.test.ts`
Expected: `Tests  10 failed | 14 passed (24)`。

- [ ] **Step 3: 改两条中间件**

按补丁改。`wecom-channel-auth.ts` 里不再用到的 `SessionEnv` 类型导入一并去掉。

- [ ] **Step 4: 确认通过**

Run: `pnpm --filter @platform/server exec vitest run src/pat-auth.test.ts src/wecom-channel-auth.test.ts`
Expected: 24 个用例全过（11 + 13）。

- [ ] **补丁**

下面是这一步的完整补丁（`git show --format= c03d82b5`，由脚本原样抽出）：

```diff
diff --git a/apps/server/src/pat-auth.test.ts b/apps/server/src/pat-auth.test.ts
index 1b256458..cf97bca1 100644
--- a/apps/server/src/pat-auth.test.ts
+++ b/apps/server/src/pat-auth.test.ts
@@ -9,6 +9,7 @@ import { describe, expect, it } from 'vitest'
 import { Hono } from 'hono'
 import { CasdoorClient } from '@platform/auth-core'
 import { MockCasdoor } from '@platform/auth-core/src/test-util/mock-casdoor'
+import { identityOf } from './identity/test-util'
 import { REQUESTER_CHANNEL, REQUESTER_KEY_ID } from '@platform/sdk'
 import type { ResolvedPatKey } from '@platform/sdk'
 import { patIdentityMiddleware, type PatAuthDeps, type RequesterEnv } from './pat-auth'
@@ -75,7 +76,7 @@ function app(mock: MockCasdoor, over: Partial<PatAuthDeps> = {}) {
     await next()
   })
   a.use('/api/modules/*', patIdentityMiddleware({
-    casdoor: casdoorFor(mock),
+    identity: identityOf(casdoorFor(mock)),
     resolveKey: async (token: string) => (token === TOKEN ? ALICE_KEY : null),
     ...over,
   }))
@@ -189,7 +190,7 @@ describe('patIdentityMiddleware', () => {
       await next()
     })
     a.use('/api/modules/*', patIdentityMiddleware({
-      casdoor: casdoorFor(mock),
+      identity: identityOf(casdoorFor(mock)),
       resolveKey: async () => ALICE_KEY,
     }))
     a.post('/api/modules/data/query', (c) => c.json({ userId: c.get('identity').userId }))
diff --git a/apps/server/src/pat-auth.ts b/apps/server/src/pat-auth.ts
index 810ac77e..8439c66b 100644
--- a/apps/server/src/pat-auth.ts
+++ b/apps/server/src/pat-auth.ts
@@ -13,10 +13,11 @@
 // （会话降级的是"本次请求的授权新鲜度"，PAT 降级就等于**没有授权**）。
 import { createMiddleware } from 'hono/factory'
 import type { MiddlewareHandler } from 'hono'
-import { effectiveScopes } from '@platform/auth-core'
+import type { IdentityStoreFactory } from './identity/identity-store-factory'
+import { resolveIdentity } from './identity/resolve-identity'
 import { REQUESTER_CHANNEL, REQUESTER_KEY_ID } from '@platform/sdk'
 import type { Identity, RequesterVars, ResolvedPatKey } from '@platform/sdk'
-import type { CasdoorFactory, SessionEnv } from './session-middleware'
+import type { SessionEnv } from './session-middleware'
 import type { TenantEnv } from './tenant'
 
 /**
@@ -35,7 +36,10 @@ const WINDOW_MS = 60_000
 export type RequesterEnv = TenantEnv & SessionEnv & { Variables: RequesterVars }
 
 export interface PatAuthDeps {
-  casdoor: CasdoorFactory
+  /** 身份存储工厂：按租户 org 取（宿主按身份源装配，ADR §4.1、§8.1）；本中间件每请求实时取账号与权限 */
+  identity: IdentityStoreFactory
+  /** 权限码全集。只有平台超管账号用得上（持全集）；未注入按空集处理 */
+  permissionUniverse?: readonly string[]
   /** 密钥解析源。上移后由宿主的 `api-key-store.ts` 供给（`resolveKeyWithTouch(pool)`）；
    *  **缺失 ⇒ 通道 B fail-closed（503）**——这条兜底保留给「宿主 store 未装配」的异常装配。 */
   resolveKey?: (token: string) => Promise<ResolvedPatKey | null>
@@ -98,13 +102,11 @@ export function patIdentityMiddleware(deps: PatAuthDeps): MiddlewareHandler<Requ
     let scopes: string[]
     let roles: string[] = []
     try {
-      const casdoor = deps.casdoor(tenant.casdoor_org)
-      const user = await casdoor.getUser(key.casdoorUser)
-      if (user === null) return c.json({ error: 'USER_GONE' }, 401)
-      if (user.isForbidden) return c.json({ error: 'USER_DISABLED' }, 401)
-      const perms = await casdoor.getPermissions()
-      roles = user.roles ?? []
-      scopes = effectiveScopes(key.casdoorUser, roles, perms)
+      const resolved = await resolveIdentity(deps.identity(tenant.casdoor_org), key.casdoorUser, deps.permissionUniverse ?? [])
+      if (resolved === null) return c.json({ error: 'USER_GONE' }, 401)
+      if (resolved.account.isForbidden) return c.json({ error: 'USER_DISABLED' }, 401)
+      roles = resolved.roles
+      scopes = resolved.scopes
     } catch {
       // 无缓存可降级 ⇒ fail-closed（没有任何第二套权限状态可以拿来用）
       return c.json({ error: 'CASDOOR_UNAVAILABLE' }, 503)
diff --git a/apps/server/src/wecom-channel-auth.test.ts b/apps/server/src/wecom-channel-auth.test.ts
index a5d0b6b4..71b8c2bd 100644
--- a/apps/server/src/wecom-channel-auth.test.ts
+++ b/apps/server/src/wecom-channel-auth.test.ts
@@ -6,6 +6,7 @@ import { describe, expect, it } from 'vitest'
 import { Hono } from 'hono'
 import { CasdoorClient } from '@platform/auth-core'
 import { MockCasdoor } from '@platform/auth-core/src/test-util/mock-casdoor'
+import { identityOf } from './identity/test-util'
 import { REQUESTER_CHANNEL } from '@platform/sdk'
 import { patIdentityMiddleware } from './pat-auth'
 import { WECOM_USERID_HEADER, wecomChannelIdentityMiddleware } from './wecom-channel-auth'
@@ -57,7 +58,7 @@ describe('wecomChannelIdentityMiddleware', () => {
       await next()
     })
     a.use('/api/modules/*', wecomChannelIdentityMiddleware({
-      casdoor: casdoorFor(mock), channelKey,
+      identity: identityOf(casdoorFor(mock)), channelKey,
     }))
     a.post('/api/modules/data/query', (c) => c.json({
       userId: c.get('identity')?.userId ?? null,
@@ -104,7 +105,7 @@ describe('wecomChannelIdentityMiddleware', () => {
       await next()
     })
     a.use('/api/modules/*', wecomChannelIdentityMiddleware({
-      casdoor: casdoorFor(mock),   // channelKey 缺席 = 通道 C 关闭
+      identity: identityOf(casdoorFor(mock)),   // channelKey 缺席 = 通道 C 关闭
     }))
     a.post('/api/modules/data/query', (c) => c.json({
       userId: c.get('identity')?.userId ?? null,
@@ -189,7 +190,7 @@ describe('wecomChannelIdentityMiddleware', () => {
       await next()
     })
     a.use('/api/modules/*', wecomChannelIdentityMiddleware({
-      casdoor: casdoorFor(mock), channelKey: CHANNEL_KEY,
+      identity: identityOf(casdoorFor(mock)), channelKey: CHANNEL_KEY,
     }))
     a.post('/api/modules/data/query', (c) => c.json({
       userId: c.get('identity').userId,
@@ -211,12 +212,12 @@ describe('wecomChannelIdentityMiddleware', () => {
       await next()
     })
     a.use('/api/modules/*', patIdentityMiddleware({
-      casdoor: casdoorFor(mock),
+      identity: identityOf(casdoorFor(mock)),
       resolveKey: async (token) =>
         token === 'dkq_valid-pat-token' ? { keyId: 1, org: ORG, casdoorUser: 'alice' } : null,
     }))
     a.use('/api/modules/*', wecomChannelIdentityMiddleware({
-      casdoor: casdoorFor(mock), channelKey: CHANNEL_KEY,
+      identity: identityOf(casdoorFor(mock)), channelKey: CHANNEL_KEY,
     }))
     a.post('/api/modules/data/query', (c) => c.json({
       userId: c.get('identity')?.userId ?? null,
@@ -238,12 +239,12 @@ describe('wecomChannelIdentityMiddleware', () => {
       await next()
     })
     a.use('/api/modules/*', patIdentityMiddleware({
-      casdoor: casdoorFor(mock),
+      identity: identityOf(casdoorFor(mock)),
       resolveKey: async (token) =>
         token === 'dkq_valid-pat-token' ? { keyId: 1, org: ORG, casdoorUser: 'alice' } : null,
     }))
     a.use('/api/modules/*', wecomChannelIdentityMiddleware({
-      casdoor: casdoorFor(mock), channelKey: CHANNEL_KEY,
+      identity: identityOf(casdoorFor(mock)), channelKey: CHANNEL_KEY,
     }))
     a.post('/api/modules/data/toolbox', (c) => c.json({
       userId: c.get('identity')?.userId ?? null,
diff --git a/apps/server/src/wecom-channel-auth.ts b/apps/server/src/wecom-channel-auth.ts
index 29ba9a97..4d0db685 100644
--- a/apps/server/src/wecom-channel-auth.ts
+++ b/apps/server/src/wecom-channel-auth.ts
@@ -4,23 +4,26 @@
 //   （内部人员身份的真相源就是企微；绑定码是多余且会漂移的第二份身份状态）。
 // 「绑定」= 一次企微扫码登录：登录那一刻 Casdoor 落企微↔账号关联
 //   （userid 即 Casdoor name，见 apps/server/src/routes/auth-wecom.ts 的注释）。
-// 因此这里**只需** getUser(userid) 一步，无需任何绑定表。
+// 因此这里**只需**按企微 userid 找账号一步（resolveIdentityByWecom），无需任何绑定表。
 //
 // 未配 DATA_WECOM_CHANNEL_KEY 的部署 = 没开通道 C ⇒ 直接放行，不锁死 /api/modules/*。
 import { createHash, timingSafeEqual } from 'node:crypto'
 import { createMiddleware } from 'hono/factory'
 import type { MiddlewareHandler } from 'hono'
-import { effectiveScopes } from '@platform/auth-core'
+import type { IdentityStoreFactory } from './identity/identity-store-factory'
+import { resolveIdentityByWecom } from './identity/resolve-identity'
 import { REQUESTER_CHANNEL } from '@platform/sdk'
 import type { Identity } from '@platform/sdk'
 // Env 求交只写一处：从 pat-auth 引（它是类型，不会把两个中间件绑成运行时依赖）。
 import type { RequesterEnv } from './pat-auth'
-import type { CasdoorFactory } from './session-middleware'
 
 export const WECOM_USERID_HEADER = 'x-wecom-userid'
 
 export interface WecomChannelAuthDeps {
-  casdoor: CasdoorFactory
+  /** 身份存储工厂：按租户 org 取（宿主按身份源装配，ADR §4.1、§8.1）；本中间件每请求实时取账号与权限 */
+  identity: IdentityStoreFactory
+  /** 权限码全集。只有平台超管账号用得上（持全集）；未注入按空集处理 */
+  permissionUniverse?: readonly string[]
   /** 渠道服务凭证（openship env isSecret）。未配 ⇒ 通道 C 关闭。 */
   channelKey?: string
 }
@@ -57,15 +60,14 @@ export function wecomChannelIdentityMiddleware(deps: WecomChannelAuthDeps): Midd
     let scopes: string[]
     let roles: string[] = []
     try {
-      const casdoor = deps.casdoor(tenant.casdoor_org)
-      const user = await casdoor.getUser(userid)
-      // 未关联 = Casdoor 里没有这个企微账号 ⇒ fail-closed + 客户端回一句扫码登录指引
-      if (user === null) return c.json({ error: 'WECOM_USER_NOT_LINKED' }, 401)
+      // 企微身份找账号：casdoor 源 = 账号名即 userid（既有语义）；平台源 = 先按企微 ID、再按账号名（ADR §4.5）
+      const resolved = await resolveIdentityByWecom(deps.identity(tenant.casdoor_org), userid, deps.permissionUniverse ?? [])
+      // 未关联 = 身份存储里没有这个企微账号 ⇒ fail-closed + 客户端回一句扫码登录指引
+      if (resolved === null) return c.json({ error: 'WECOM_USER_NOT_LINKED' }, 401)
       // 停用账户：PAT / 会话同一口径，即时 401
-      if (user.isForbidden) return c.json({ error: 'USER_DISABLED' }, 401)
-      const perms = await casdoor.getPermissions()
-      roles = user.roles ?? []
-      scopes = effectiveScopes(userid, roles, perms)
+      if (resolved.account.isForbidden) return c.json({ error: 'USER_DISABLED' }, 401)
+      roles = resolved.roles
+      scopes = resolved.scopes
     } catch {
       return c.json({ error: 'CASDOOR_UNAVAILABLE' }, 503)
     }
```

- [ ] **提交**

```bash
git add apps/server/src/pat-auth.ts apps/server/src/pat-auth.test.ts \
  apps/server/src/wecom-channel-auth.ts apps/server/src/wecom-channel-auth.test.ts
git commit -m "feat(auth): 个人 Key 与渠道 C 两条中间件改接 IdentityStore" -m "Part of #3240"
```

---

### Task 8: `app.ts` 装配——鉴权链路整体切到身份存储工厂

**提交：** `211ae134`、`56203d89`

**Files:**
- Modify: `apps/server/src/app.ts`
- Modify: `apps/server/src/routes/admin.test.ts`（只有 `makeAdminApp` 里给会话中间件的那一行换装配；管理路由本身不动）

`app.ts` 做四件事：用 `createIdentityStoreFactory` 装配出 `identityStoreFor`；启动日志打印身份源（切到 platform 用 warn）；把 `adminPermissionUniverse` 的定义上移到装载之后，并派生出 `permissionUniverse`（码的字符串数组）；六个装配点从 `casdoor: casdoorFactory` 换成 `identity: identityStoreFor` + `permissionUniverse`。管理路由、装载器、集成探针三处继续拿 `casdoorFactory`。

- [ ] **Step 1: 先确认红**

Task 3–7 做完、`app.ts` 还没改时跑 `pnpm --filter @platform/server typecheck`。

Expected: `app.ts` 的六个装配点各报一条 TS2353（`'casdoor' does not exist in type …Deps`），外加 `routes/admin.test.ts` 一条。

- [ ] **Step 2: 改 `app.ts` 与 admin 测试的那一行**

- [ ] **Step 3: 类型检查、整包测试、架构门禁**

```bash
pnpm --filter @platform/server typecheck
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2b' pnpm --filter @platform/server test
pnpm exec tsx scripts/lint-architecture.mjs
```

Expected: tsc 无输出；`@platform/server` 整包 `Test Files  56 passed (56)`、`Tests  763 passed | 1 skipped (764)`（含 `app.test.ts` 等 app 级 e2e：它们经 `buildApp` 走真实装配）；`lint-architecture: OK`。

- [ ] **补丁（装配）**

```diff
diff --git a/apps/server/src/app.ts b/apps/server/src/app.ts
index 0223ee3f..c18b0bed 100644
--- a/apps/server/src/app.ts
+++ b/apps/server/src/app.ts
@@ -29,6 +29,7 @@ import { resolveKeyWithTouch } from './api-key-store'
 import { seedDemo } from './seed'
 import { getTenantByHost, resolveTenantMiddleware, type TenantEnv } from './tenant'
 import { sessionMiddleware, type CasdoorFactory, type SessionEnv } from './session-middleware'
+import { createIdentityStoreFactory } from './identity/identity-store-factory'
 import { patIdentityMiddleware } from './pat-auth'
 import { internalIdentityMiddleware } from './internal-identity'
 import { wecomChannelIdentityMiddleware } from './wecom-channel-auth'
@@ -146,6 +147,16 @@ export async function buildApp(overrides: BuildAppOverrides = {}): Promise<{
     return client
   }
 
+  // 身份存储工厂（身份自持 ADR §4.1、§8.1）：按身份源装配——casdoor 源包住上面的 casdoorFactory，
+  // platform 源造 PgIdentityStore。鉴权链路（会话刷新、三路登录、个人 Key、渠道 C）只认它。
+  // 开关未设或非法一律 casdoor（config.ts），所以漏配时走的就是今天这条路。
+  const identityStoreFor = createIdentityStoreFactory({
+    source: config.identitySource,
+    casdoorFor: casdoorFactory,
+    pool,
+  })
+  console.info(`[boot] 身份源=${config.identitySource}（PLATFORM_IDENTITY_SOURCE；casdoor = 经适配器走现有 Casdoor，platform = 平台库）`)
+
   // ② demo 种子（SEED_DEMO=1；幂等收敛，重跑安全）。**必须先于装载**：装载器的权限码
   //    供给按 platform.tenant 取租户 org，全新库上租户还不存在时会一个码都建不出来
   //    （本设计引入的次序约束，见 docs/superpowers/specs/2026-09-11-*）
@@ -191,6 +202,15 @@ export async function buildApp(overrides: BuildAppOverrides = {}): Promise<{
     })
   }
 
+  // 权限码全集（身份自持 ADR §4.1.2）：平台内置码 + 已装载模块码（含平台专属码）。
+  // 鉴权链路把它交给 resolveIdentity——只有平台超管账号按它持全集，普通账号的权限来自授权行。
+  // 管理路由（⑧b）拿同一份对象做「可授权的码」宇宙。
+  const adminPermissionUniverse = [
+    ...PLATFORM_BUILTIN_PERMISSIONS,
+    ...runtime.modules.flatMap((m) => m.manifest.permissions),
+  ]
+  const permissionUniverse: readonly string[] = adminPermissionUniverse.map((p) => p.code)
+
   const app = new Hono<TenantEnv & SessionEnv>()
 
   // ④ 安全头基线（全局，含 /healthz 与静态）。next 前后各设一次：前=覆盖经 Context
@@ -259,7 +279,8 @@ export async function buildApp(overrides: BuildAppOverrides = {}): Promise<{
   // Casdoor 无账户——查了必 userGone 清会话，7 天 TTL 实际活不过 5 分钟），改由 loader 的
   // enabledGuestScopes 按当前租户已启用模块重算（停用模块即掉码）；runtime 已在 ③ 产出
   app.use('*', sessionMiddleware({
-    casdoor: casdoorFactory,
+    identity: identityStoreFor,
+    permissionUniverse,
     sessionSecret: config.sessionSecret,
     guestScopes: runtime.enabledGuestScopes,
     // 正式态（wechat-oa 带 acct）的 ext 绑定集合重算（账户统一 Task 5）：与 wechat-oa 路由
@@ -270,7 +291,7 @@ export async function buildApp(overrides: BuildAppOverrides = {}): Promise<{
   // ⑥.5 PAT / 企微 / 内部身份三通道的鉴权（**必须在 sessionMiddleware 之后、runtime.mount 之前**）：
   //   · 内部身份：/api/agent/mcp 网关解析一次后签发的 x-internal-identity（HMAC）
   //   · PAT（通道 B）：Bearer dkq_… → 用户 → 实时 scopes
-  //   · 企微（通道 C）：渠道凭证 + X-Wecom-Userid → Casdoor 反查
+  //   · 企微（通道 C）：渠道凭证 + X-Wecom-Userid → 按企微 userid 反查账号（经身份存储）
   // 三条通道里：内部身份只作用于 /api/modules/*（模块路由）；PAT / 企微两条同时服务
   // /api/modules/* 与 /api/agent/*（网关）。三条都遵守 first-setter-wins：
   // session 已注入 identity 时它们直接放行——**系统内通道不经这里**。
@@ -285,11 +306,13 @@ export async function buildApp(overrides: BuildAppOverrides = {}): Promise<{
   // 实例只建一份：/api/modules/* 与 /api/agent/* 共用同一份配置与同一份 PAT 限速窗口。
   const patAuth = patIdentityMiddleware({
     resolveKey: resolveKeyWithTouch(pool),
-    casdoor: casdoorFactory,
+    identity: identityStoreFor,
+    permissionUniverse,
     ratePerMin: config.dataQueryRatePerMin,
   })
   const wecomChannelAuth = wecomChannelIdentityMiddleware({
-    casdoor: casdoorFactory,
+    identity: identityStoreFor,
+    permissionUniverse,
     channelKey: config.dataWecomChannelKey,
   })
   app.use('/api/modules/*', patAuth)
@@ -341,13 +364,15 @@ export async function buildApp(overrides: BuildAppOverrides = {}): Promise<{
   // 按份数放大，却额外放大第 1 层（user 桶），无任何收益（预算口径见 rate-limit.ts 的 Door）
   const limiter = createLoginLimiter()
   app.route('/api/platform/auth', authRoutes({
-    casdoor: casdoorFactory,
+    identity: identityStoreFor,
+    permissionUniverse,
     sessionSecret: config.sessionSecret,
     pool,
     limiter,
   }))
   app.route('/api/platform/auth/wecom', wecomRoutes({
-    casdoor: casdoorFactory,
+    identity: identityStoreFor,
+    permissionUniverse,
     sessionSecret: config.sessionSecret,
     pool,
     limiter,
@@ -368,7 +393,8 @@ export async function buildApp(overrides: BuildAppOverrides = {}): Promise<{
     limiter,
     publicOrigin: config.publicOrigin,
     enabledGuestScopes: runtime.enabledGuestScopes,
-    casdoor: casdoorFactory,
+    identity: identityStoreFor,
+    permissionUniverse,
     findActiveLink: (org, externalId) => findActiveLink(pool, org, externalId),
     listActiveExternalIds: (org, casdoorName) => listActiveExternalIds(pool, org, casdoorName),
   }))
@@ -378,10 +404,6 @@ export async function buildApp(overrides: BuildAppOverrides = {}): Promise<{
   // 权限码宇宙 = 平台内置码（tenant:admin）+ 已装载模块码——**但 platformOnly 码要过滤掉**：
   // 那是平台专属码（如 forms:global-manage），装载器仍供给到各 org 让平台运营在 Casdoor 授予，
   // 租户管理员看不到、授不了。过滤与显式拒绝的单一实现在 admin-permissions.ts。
-  const adminPermissionUniverse = [
-    ...PLATFORM_BUILTIN_PERMISSIONS,
-    ...runtime.modules.flatMap((m) => m.manifest.permissions),
-  ]
   app.route('/api/platform/admin', adminRoutes({
     casdoor: casdoorFactory,
     sessionSecret: config.sessionSecret,
diff --git a/apps/server/src/routes/admin.test.ts b/apps/server/src/routes/admin.test.ts
index a60f5805..dad2f0fa 100644
--- a/apps/server/src/routes/admin.test.ts
+++ b/apps/server/src/routes/admin.test.ts
@@ -16,6 +16,7 @@ import { runMigrations } from '../migrate'
 import { seedDemo } from '../seed'
 import { resolveTenantMiddleware, type TenantEnv } from '../tenant'
 import { sessionMiddleware, type CasdoorFactory, type SessionEnv } from '../session-middleware'
+import { identityOf } from '../identity/test-util'
 import { adminRoutes, ANCHOR_USER, type AdminRoutesDeps } from './admin'
 
 const dbUrl = process.env.DATABASE_URL
@@ -787,7 +788,8 @@ const ADMIN_SECRET = 'test-admin-secret-0123456789abcdef' // ≥32 字符，测
 function makeAdminApp(pool: Pool) {
   return new Hono<TenantEnv & SessionEnv>()
     .use('*', resolveTenantMiddleware({ pool, mode: 'multi', platformOrg: '' }))
-    .use('*', sessionMiddleware({ casdoor: neverCasdoor, sessionSecret: ADMIN_SECRET }))
+    // 身份自持 P2b：会话中间件只认 IdentityStore 工厂（测试经适配器包一层）；管理路由的改接在 P2c，仍传 Casdoor 工厂
+    .use('*', sessionMiddleware({ identity: identityOf(neverCasdoor), sessionSecret: ADMIN_SECRET }))
     .route('/api/platform/admin', adminRoutes({
       casdoor: neverCasdoor, sessionSecret: ADMIN_SECRET, pool,
       permissions: () => [], modules: () => [],
```

- [ ] **补丁（启动日志）**

```diff
diff --git a/apps/server/src/app.ts b/apps/server/src/app.ts
index c18b0bed..795aff84 100644
--- a/apps/server/src/app.ts
+++ b/apps/server/src/app.ts
@@ -155,7 +155,13 @@ export async function buildApp(overrides: BuildAppOverrides = {}): Promise<{
     casdoorFor: casdoorFactory,
     pool,
   })
-  console.info(`[boot] 身份源=${config.identitySource}（PLATFORM_IDENTITY_SOURCE；casdoor = 经适配器走现有 Casdoor，platform = 平台库）`)
+  // 启动日志打印当前身份源（ADR §8.1）——部署后在容器日志里看这一行，就知道这个实例走的是哪条路。
+  // 切到 platform 是需要人确认的大事（导入与比对要先做完），所以用 warn。
+  if (config.identitySource === 'platform') {
+    console.warn('[boot] 身份源=platform（PLATFORM_IDENTITY_SOURCE）：鉴权链路改读平台库——确认已按 ADR §8.3 完成导入与比对')
+  } else {
+    console.info('[boot] 身份源=casdoor（PLATFORM_IDENTITY_SOURCE 未设置或取 casdoor）：鉴权链路经适配器走现有 Casdoor')
+  }
 
   // ② demo 种子（SEED_DEMO=1；幂等收敛，重跑安全）。**必须先于装载**：装载器的权限码
   //    供给按 platform.tenant 取租户 org，全新库上租户还不存在时会一个码都建不出来
```

- [ ] **提交**

```bash
git add apps/server/src/app.ts apps/server/src/routes/admin.test.ts
git commit -m "feat(auth): app.ts 按身份源装配身份存储，鉴权链路整体切到 IdentityStore 工厂" -m "Part of #3240"
# 启动日志那一步单独一个提交
git commit -m "feat(auth): 启动日志打印身份源（切到 platform 用 warn）" -m "Part of #3240"
```

---

### Task 9: 全量验证、开 PR、停下等合并授权

**Files:** 无新代码；产出是一个 CI 全绿的 PR。

- [ ] **Step 1: 全量测试（与 CI 的 unit job 同一条命令）**

```bash
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2b' pnpm test
```

Expected: 逐包一行、共 14 行全以 `✓` 开头，`test-all: 14 个包全绿`；随后守卫单测末尾 `Test Files  97 passed`、`Tests  1424 passed`（这两个数随 main 漂移，判据是没有 failed、退出码 0）。本机约 3 分钟。

本机并发跑全量时有两族既有的负载敏感用例会偶发红（都与本 PR 无关，未含本 PR 的 main 上同样复现过）：`apps/server/src/routes/auth-wecom.test.ts` 那一族「连打 300 次上游」的限速用例（撞 5 秒超时），和 `apps/server/src/loader.test.ts` 的「★ #579：供给失败 ⇒ … 后台重试收敛」（退避序列只等到第一档，`expected [ 60000 ] to deeply equal [ 60000, 120000 ]`）。只有这两族红时，单独重跑 server 包确认：

```bash
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2b' pnpm --filter @platform/server test
```

Expected: `Test Files  56 passed (56)`、`Tests  763 passed | 1 skipped (764)`。红的是这两族之外的用例，就停下查原因。

- [ ] **Step 2: 类型检查与守卫（与 CI 的 gates job 同款命令）**

```bash
pnpm typecheck
pnpm exec tsx scripts/check-manifests.mjs
pnpm exec tsx scripts/lint-architecture.mjs
pnpm exec tsx scripts/check-env-example.mjs
pnpm exec tsx scripts/check-org-scope.mjs
bash scripts/check-dev-discipline.sh origin/main HEAD
pnpm exec tsx scripts/check-doc-citations.mjs origin/main
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2b' pnpm exec tsx scripts/check-tenant-isolation.mjs
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2b' pnpm exec tsx scripts/check-data-dependencies.mjs
```

Expected（看每条命令的最后一行）：各包 `typecheck: Done` 且没有 `error TS`；`check-manifests: OK`；`lint-architecture: OK`；`check-env-example: OK`；`check-org-scope: OK（…）`；`✅ 开发纪律检查通过`；`check-doc-citations: OK（变更中的文档 1 份…）`（本计划）；`check-tenant-isolation: OK（…）`、`check-data-dependencies: OK（…）`。

- [ ] **Step 3: 反证「鉴权链路不再直接碰 Casdoor」**

```bash
grep -nE 'CasdoorClient|effectiveScopes|casdoorFor' \
  apps/server/src/session-middleware.ts apps/server/src/pat-auth.ts apps/server/src/wecom-channel-auth.ts \
  apps/server/src/routes/auth.ts apps/server/src/routes/auth-wecom.ts apps/server/src/routes/auth-wechat-oa.ts \
  | grep -vE '^[^:]+:[0-9]+:\s*(//|\*)'
```

Expected: 只剩 `session-middleware.ts` 的两行——类型导入与 `CasdoorFactory` 的定义（这个类型留给管理路由用，PR2c 与清理 PR 退役）。其余五个文件一行都没有。

- [ ] **Step 4: 确认「只动了预期的文件」**

```bash
git diff --name-only origin/main...HEAD | wc -l
```

Expected: `27`（26 个代码与测试文件，加本计划）。用 `git diff --name-only origin/main...HEAD` 逐个对一遍 Task 1–8 的 Files 清单，多出任何别的文件就是有不该改的东西被改了。

- [ ] **Step 5: 推分支、开 PR**

先用写文件的工具（不要用 shell heredoc——正文里有反引号）把下面的正文存到**仓外**的 `/tmp/pr2b-body.md`，把 `<ISSUE>` 换成 Task 0 Step 3 的编号：

````markdown
Closes #<ISSUE>

## 做了什么

ADR `docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md` 的 PR2 第二步（2b），实施计划 `docs/superpowers/plans/2026-12-16-platform-identity-p2b-rewire.md`：

- 六处鉴权调用点不再直接拿 `CasdoorClient`，一律经 `IdentityStoreFactory` + `resolveIdentity`：会话刷新、账密登录、企微回调、公众号正式态、个人 Key、渠道 C。
- 开关 `PLATFORM_IDENTITY_SOURCE` 进 `loadConfig` 与 `.env.example`；未设置或非法一律 casdoor。
- `app.ts` 按身份源装配身份存储，启动日志打印当前身份源。

## 现网行为逐字不变

开关缺省 casdoor，这个源下工厂包的就是现有 `CasdoorClient`（经 2a 的适配器）。对外的错误码（`CASDOOR_UNAVAILABLE` 等）没有改名。既有测试只改了装配（`identityOf(…)`），断言一行没动。

## 还没改的几处（PR2c 与清理 PR）

管理路由、装载器的权限码供给与订阅读取、身份绑定、收件人解析、权限码持有者、组织目录、集成探针仍直接拿 `CasdoorClient`。端到端的跨模式惰性守卫在紧随其后的纯测试 PR 里补。

## 怎么验的

- 每个调用点都先红后绿：测试先换装配，红在 `deps.casdoor is not a function`；改接后该文件全绿。`@platform/server` 整包 763 条全过（含 app 级 e2e）。
- `pnpm typecheck`、`lint-architecture`、`check-env-example`、`check-org-scope`、`check-integrations`、`check-tenant-isolation`、`check-data-dependencies`、`check-doc-citations`、提交纪律均通过；带 `DATABASE_URL` 的全量 `pnpm test` 14 个包全绿。
````

```bash
git push -u origin feat/identity-rewire-p2b
gh pr create --base main --head feat/identity-rewire-p2b \
  --title "feat(auth): 鉴权链路改接 IdentityStore、身份源开关进配置（身份自持 P2b）" \
  --body-file /tmp/pr2b-body.md
gh pr view feat/identity-rewire-p2b --json closingIssuesReferences --jq '.closingIssuesReferences[].number'
```

Expected: PR 创建成功；最后一条只打印一个编号，就是 Task 0 Step 3 的那个。

- [ ] **Step 6: 等 CI，停下**

Run: `gh pr checks --watch`
Expected: `unit`、`gates`、`web`、`smoke`、`discipline` 全部 pass；`deploy`、`deploy-data`、`main-guard` 在 PR 上是 skipping。

**到此停下，把 PR 链接交给用户。合并 main 约 15 分钟后会自动部署到山海客户生产——这一步碰的是登录链路，CI 全绿也要由用户点头才合并。** 合并之后回查 umbrella issue #3240 仍是 open，并进容器看启动日志里有没有 `[boot] 身份源=casdoor`。
