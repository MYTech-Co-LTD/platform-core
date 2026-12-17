# 平台自持身份与权限 · P3b（§5.2 脚本与作业改接 IdentityStore）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 ADR §5.2 里需要改接的脚本与作业（`notify-worker.mjs`、`notify-preflight.mjs`、`org-sync-all.mjs`、`notify-inbox-role-sync.mjs`、`backfill-identity-links.mjs`、`audit-permission-holders.mjs`）从直接拿 `CasdoorClient` 改为按身份源装配 `IdentityStore`；`platform` 模式不读 `CASDOOR_*`，`casdoor` 模式经适配器出站请求与改前一致。

**Architecture:** 新增共享脚本助手 `scripts/identity-store-from-env.mjs`（按 `PLATFORM_IDENTITY_SOURCE` 返回 `{ source, identityFor }`：platform → `PgIdentityStore(pool, org)`；casdoor → `CasdoorClient` 经 `CasdoorIdentityStore`）。各脚本只认 `IdentityStore` 方法（`listUsers`/`listRoles`/`getGrants`/`createUser`/`createRole`/`setRoleMembers`/`grantToRole`/`getUser`）。

**Tech Stack:** Node ESM `.mjs`（tsx/vitest 下动态 import TS 源）、vitest、真 PostgreSQL（`platform_identity_p3b`）。

**设计的事实源：** ADR `docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md` §5.2、§4.1.1（契约）、§8.1（platform 不读 `CASDOOR_*`）。umbrella #3240（保持 open）；本 PR issue #3287（PR body 写 `Closes #3287`）。分支 `feat/identity-p3b`（叠在 `feat/identity-p3` / PR #3286 之上；PR base 指向 `feat/identity-p3`，**不合并**）。

**不做（明确留下）：**
- `provision-tenant.mjs` 的「租户行 → 域名 → 启用模块行 → 平台超管」改接并进 PR4 的 `platform-admin.mjs provision-tenant` 命令（ADR §5.2 该行明示「并入 §9 的命令」）。
- `migrate-tenant-module-to-subs.mjs` / `migrate-data-scopes.mjs`：清理 PR 随 `CasdoorClient` 一并删除。
- `dev-stack.mjs` / `smoke-load.mjs` / `oa-p1-smoke.mjs`：P3c。

## Global Constraints

- **casdoor 模式不变**：`PLATFORM_IDENTITY_SOURCE` 未设/非法一律 casdoor；casdoor 下出站请求同改前；`notify-worker`/`notify-preflight` 缺 `CASDOOR_*` 时的降级 warn 保留；`backfill` 缺 `CASDOOR_URL` 时的演练模式保留。
- **platform 模式不读 `CASDOOR_*`**：只要求 `DATABASE_URL`。
- 测试库：`platform_identity_p3b`；不改 provenance trailer；不合并。

---

### Task 1: 共享助手 `scripts/identity-store-from-env.mjs`

**Files:**
- Create: `scripts/identity-store-from-env.mjs`
- Test: Create `scripts/identity-store-from-env.test.ts`

```js
// @ts-nocheck —— 与 scripts 其他薄壳同款（动态 import TS 源）
// identity-store-from-env.mjs — §5.2 脚本/作业按身份源装配 IdentityStore 的唯一入口。
//
// PLATFORM_IDENTITY_SOURCE 未设/非法 ⇒ casdoor（ADR §8.1）；platform ⇒ PgIdentityStore(pool, org)，
// 不读 CASDOOR_*；casdoor ⇒ CasdoorClient 经 CasdoorIdentityStore 适配器（出站请求与改前一致）。
export async function resolveScriptIdentitySource(env = process.env) {
  const { resolveIdentitySource } = await import('../apps/server/src/identity/identity-source.ts')
  return resolveIdentitySource(env.PLATFORM_IDENTITY_SOURCE)
}

/**
 * @param {{ pool: import('pg').Pool, application?: string,
 *           clientIdFallback?: string, clientSecretFallback?: string }} deps
 * @returns {Promise<{ source: 'casdoor' | 'platform',
 *   identityFor: (org: string) => import('../packages/auth-core/src/identity-store.ts').IdentityStore }>}
 */
export async function scriptIdentityStoreFromEnv({ pool, application, clientIdFallback, clientSecretFallback }) {
  const source = await resolveScriptIdentitySource()
  if (source === 'platform') {
    const { PgIdentityStore } = await import('../apps/server/src/identity/pg-identity-store.ts')
    /** @param {string} org */
    const identityFor = (org) => new PgIdentityStore(pool, org)
    return { source, identityFor }
  }
  const missing = ['CASDOOR_URL', 'CASDOOR_ADMIN_USER', 'CASDOOR_ADMIN_PWD'].filter((k) => !process.env[k])
  if (missing.length > 0) throw new Error(`casdoor 身份源缺 ${missing.join(' / ')}`)
  const { CasdoorClient, CasdoorIdentityStore } = await import('../packages/auth-core/src/public.ts')
  /** @param {string} org */
  const casdoorFor = (org) => new CasdoorClient({
    origin: String(process.env.CASDOOR_URL),
    clientId: process.env.CASDOOR_CLIENT_ID ?? clientIdFallback ?? '',
    clientSecret: process.env.CASDOOR_CLIENT_SECRET ?? clientSecretFallback ?? '',
    org,
    ...(application === undefined ? {} : { application }),
    adminUser: String(process.env.CASDOOR_ADMIN_USER),
    adminPwd: String(process.env.CASDOOR_ADMIN_PWD),
  })
  /** @param {string} org */
  const identityFor = (org) => new CasdoorIdentityStore(casdoorFor(org))
  return { source, identityFor }
}
```

测试 `scripts/identity-store-from-env.test.ts`（纯单测，不连库）：
1. `resolveScriptIdentitySource`：`{}` → `'casdoor'`；`{ PLATFORM_IDENTITY_SOURCE: 'platform' }` → `'platform'`；非法值 → `'casdoor'`。
2. platform 源：临时清掉 `CASDOOR_*`、设 `PLATFORM_IDENTITY_SOURCE=platform`，用 `{}` 当 pool，返回 `source==='platform'` 且 `identityFor('acme')` 有 `getUser` 等方法（ instanceof 不依赖构造时查询）。
3. casdoor 源缺 `CASDOOR_URL`：reject 且报错文案含 `CASDOOR_URL`。
4. casdoor 源 env 齐全：返回 `source==='casdoor'` 且 `identityFor('acme')` 有 `listUsers`（构造不发起网络）。

- 提交：`feat(auth): 脚本身份存储装配助手（按身份源）`

---

### Task 2: notify-worker / notify-preflight 改接

**Files:**
- Modify: `scripts/notify-worker.mjs`
- Modify: `scripts/notify-preflight.mjs`

要点（两处同款）：
- 先 `const { resolveScriptIdentitySource, scriptIdentityStoreFromEnv } = await import('./identity-store-from-env.mjs')`；`const identitySource = await resolveScriptIdentitySource()`。
- 判定「能不能构造解析器」：
  - `identitySource === 'platform'` → 可以（只需 `pool`）；
  - 否则要求 `CASDOOR_URL`/`CASDOOR_ADMIN_USER`/`CASDOOR_ADMIN_PWD` 齐全（保持原降级 warn 文案）。
- 构造：`const { identityFor } = await scriptIdentityStoreFromEnv({ pool, ... })`（worker 无额外参数；preflight 无）。worker 用 `createScopeHolderResolver(identityFor)` + `createChannelAddressResolver({ pool, identityFor }).resolveDeptMembers`；preflight 只建 `resolveScopeHolderNames = createScopeHolderResolver(identityFor)`。
- 删掉脚本内联 `CasdoorClient` / `CasdoorIdentityStore` 构造（P2c 的临时包层删掉）。
- 注释：「按身份源经 PgIdentityStore 或 Casdoor 适配器」（去掉「脚本整体改接在 P3」字样）。

测试：现有 `notify-worker.test.ts` / `notify-preflight.test.ts` 纯核保持通过；`pnpm typecheck:scripts` 通过。

- 提交：`feat(auth): notify worker/preflight 按身份源装配身份存储`

---

### Task 3: org-sync-all 改接（建号走 `store.createUser`）

**Files:**
- Modify: `apps/server/src/org-sync.ts`（抽出映射函数，路由与脚本共用）
- Modify: `apps/server/src/routes/admin.ts`（改用它）
- Modify: `scripts/org-sync-all.mjs`
- Test: `apps/server/src/org-sync.test.ts`（或现有所在测试文件）

`org-sync.ts` 新增：
```ts
/** runOrgSync 的「自动建号」入参（wecom 源）：admin 路由与 org-sync-all 共用同一份映射。 */
export function orgSyncCreateUserInput(u: { userName: string; displayName: string | null; status: number | null }) {
  return {
    name: u.userName,
    displayName: u.displayName ?? undefined,
    wecomUserId: u.userName,
    isForbidden: u.status !== null && u.status !== 1,
    via: 'wecom-sync' as const,
  }
}
```
`admin.ts` 的 `createUser: async (u) => store.createUser(orgSyncCreateUserInput(u))`；`org-sync-all.mjs` 的 `createUser: async (u) => store.createUser(orgSyncCreateUserInput(u))`（从 `../apps/server/src/org-sync.ts` 导入）。
`org-sync-all.mjs`：
- 身份源判定：先 `resolveScriptIdentitySource()`；casdoor 才检查 `CASDOOR_URL/ADMIN_USER/PWD`（缺则原错误 exit 2）；platform 只要求 `DATABASE_URL`。
- `const { identityFor } = await scriptIdentityStoreFromEnv({ pool, application: process.env.CASDOOR_APPLICATION })`。
- 循环内 `const store = identityFor(org)`；`casdoorNames = new Set((await store.listUsers()).map((u) => u.name))`；删掉 `CasdoorClient` 构造。
- 注释里 `casdoorNames` 语义保持（变量名不改，审计/格式输出口径不变）。

测试：在 `org-sync.test.ts` 加一条映射断言（`displayName` null → undefined、`status !== 1` → `isForbidden`、`wecomUserId` 与 `via` 固定）；`org-sync-all.test.ts` 既有纯核保持通过。

- 提交：`feat(auth): org-sync-all 建号经 IdentityStore.createUser`

---

### Task 4: notify-inbox-role-sync 改接

**Files:**
- Modify: `scripts/notify-inbox-role-sync.mjs`
- Test: `scripts/notify-inbox-role-sync.test.ts`

抽出导出核心（供单测，主流程调用它）：
```js
/**
 * 把一个 org 的收件箱读者角色对齐到「全部 active 账号」并挂上 notify:inbox。
 * @param {import('../packages/auth-core/src/identity-store.ts').IdentityStore} store
 * @param {string} org
 * @param {'casdoor' | 'platform'} identitySource
 */
export async function syncInboxRole(store, org, identitySource) {
  const grants = await store.getGrants()
  // platform 源没有权限码目录表（ADR §4.2：全集来自 manifest）；casdoor 源保持「码不存在就报错」
  if (identitySource === 'casdoor' && !grants.some((g) => g.code === PERMISSION_CODE)) {
    throw new Error(`权限码 ${PERMISSION_CODE} 不存在（模块未装载？）`)
  }
  await store.createRole({ name: ROLE_NAME, displayName: '收件箱读者（全员）' })
  const desired = desiredRoleMembers(await store.listUsers(), org)
  const current = (await store.listRoles()).find((r) => r.name === ROLE_NAME)?.users ?? []
  const changed = !sameMembers(current, desired)
  if (changed) await store.setRoleMembers(ROLE_NAME, desired)
  await store.grantToRole(PERMISSION_CODE, ROLE_NAME)
  return { org, members: desired.length, changed }
}
```
主流程：
- env 检查：`DATABASE_URL` 必填；casdoor 源才要求 `CASDOOR_URL/ADMIN_USER/PWD`（platform 不读）。
- `const { identityFor } = await scriptIdentityStoreFromEnv({ pool })`
- 循环内 `out.push(await syncInboxRole(identityFor(org), org, source))`，错误收集不变。

测试（`notify-inbox-role-sync.test.ts` 追加）：fake store 形状（`getGrants`/`createRole`/`listUsers`/`listRoles`/`setRoleMembers`/`grantToRole` 记录调用）：
1. platform 源：`getGrants` 为空也照样建角色/设成员/授权，返回 `{members, changed:true}`；第二次 members 相同 ⇒ `changed:false` 且不再 setRoleMembers。
2. casdoor 源：`getGrants` 无 `notify:inbox` ⇒ reject 文案含「权限码」；有不报错。

- 提交：`feat(auth): 收件箱角色收敛作业改接 IdentityStore`

---

### Task 5: backfill-identity-links + audit-permission-holders 改接

**Files:**
- Modify: `scripts/backfill-identity-links.mjs`
- Modify: `scripts/audit-permission-holders.mjs`

`backfill-identity-links.mjs`：
- 删除 `makeCasdoorFor`，改为：
  ```js
  async function makeIdentityFor(pool) {
    const { resolveScriptIdentitySource, scriptIdentityStoreFromEnv } = await import('./identity-store-from-env.mjs')
    const source = await resolveScriptIdentitySource()
    if (source === 'casdoor' && !process.env.CASDOOR_URL) {
      console.log('[backfill] ⚠️ 未配 CASDOOR_URL：--apply 用【假身份存储】演练——createUser 空操作，'
        + 'identity_link 将指向不存在的 Casdoor 账号（生产真跑必须配 CASDOOR_* env）')
      return () => ({ getUser: async () => null, createUser: async () => {} })
    }
    const { identityFor } = await scriptIdentityStoreFromEnv({
      pool, clientIdFallback: 'x', clientSecretFallback: 'x',
    })
    return identityFor
  }
  ```
- apply 循环：`const store = identityFor(b.org); if ((await store.getUser(b.openId)) === null) await store.createUser({ name: b.openId, via: 'cli' })`。
- 头注释里 `ensureUser` 改成 `createUser`（dry-run 仍零身份调用）；现有 `backfill-identity-links.test.ts` 纯核不动。

`audit-permission-holders.mjs`：
- env 检查：`DATABASE_URL` 必填；casdoor 源才要求 `CASDOOR_URL/ADMIN_USER/PWD`（platform 只要求 DATABASE_URL）。
- `const { identityFor } = await scriptIdentityStoreFromEnv({ pool, clientIdFallback: 'x', clientSecretFallback: 'x' })`
- 循环：
  ```js
  const store = identityFor(org)
  const grants = await store.getGrants()
  const roles = await store.listRoles()
  const perms = grants.map((g) => ({ users: g.users, roles: g.roles, resources: [g.code] }))
  ...
  const { direct, viaRole } = collectHolders(perms, roles, code)
  ```
- 现有 `audit-permission-holders-lib.test.ts` 纯核不动。

- 提交：`feat(auth): 身份绑定回填与权限持有者审计改用 IdentityStore`

---

### Task 6: 全量验证 + PR（stacked）

- 专属库 `platform_identity_p3b`：`bash /tmp/plan-p1/recreate-db-prefix.sh platform_identity_p3b` 后 `DATABASE_URL=… pnpm test` exit 0（已知负载敏感偶发单包复验并记录）。
- `pnpm typecheck`（含 `typecheck:scripts`）、门禁（lint-architecture / check-env-example / check-manifests / check-compose / check-integrations / check-org-scope / check-tenant-isolation / check-data-dependencies / check-doc-citations / check-dev-discipline）、`pnpm --filter @platform/web test`（若未改 web 可略，但 CI 会跑）。
- 变异：至少 3 处（助手 platform 分支改回 casdoor、syncInboxRole 的 platform 免检去掉、orgSyncCreateUserInput 的 `via`/`isForbidden` 改错）验证新测试红后还原。
- 推分支 `feat/identity-p3b`，`gh pr create --base feat/identity-p3`，body `Closes #3287`，**不合并**；等 CI 绿汇报。
