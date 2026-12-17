# 平台自持身份与权限 · P2c（管理路由与其余端口改接 IdentityStore）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 ADR §5.1 里还没改接的宿主调用点（管理路由、装载器的身份相关端口：绑定服务 / 渠道地址 / 用户活跃态 / 组织查询面）全部改走 `IdentityStore`，并落 ADR §4.4 的平台超管只读保护。合并后 casdoor 源下的对外行为不变（唯一可见差异：`GET /users` 多一个恒为 `false` 的 `isPlatformAdmin` 字段、不再带 Casdoor 专有的 `groups`）。

**Architecture:** 所有身份读写都经 `IdentityStoreFactory`（casdoor 源 = 适配器包住 `CasdoorClient`，platform 源 = `PgIdentityStore`），宿主调用点不再直接拿 `CasdoorClient`；仍在 Casdoor 专有的路径（带密码建号/改密、带 groups 的组织树、订阅读取、集成探针、装载期权限码供给）原样保留到 PR3/清理 PR。平台超管保护在管理路由层做：写操作前查目标账号的 `isPlatformAdmin`，命中回 400 `FORBIDDEN_TARGET`（与锚用户同款）；casdoor 源下标记恒 `false`，规则惰性。

**Tech Stack:** TypeScript、vitest、Hono `app.request()`、真 PostgreSQL（专属库 `platform_identity_p2c`）、React + antd（console 用户页标记）。

**设计的事实源：** `docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md`（下称 ADR，已定）§4.1.1（`IdentityStore` 契约）、§4.4（平台超管可见但只读）、§5.1（调用点清单）、§8.1（惰性）、§10（PR 序列）。umbrella issue：#3240（保持 open）；本 PR issue：#3283（PR body 写 `Closes #3283`）。分支：`feat/identity-ports-p2c`。

**这份计划先于代码提交。** 执行中若计划与现实不符，在对应任务下追加带日期的订正，不改写原文。

## 范围

### 本 PR 改（ADR §5.1 的「经 `IdentityStore`」列）

| 调用点 | 改前 | 改后 |
|---|---|---|
| `apps/server/src/scope-holders.ts` | `casdoorFor(org).getPermissions()/listRoles()` | `identityFor(org).getGrants()/listRoles()`（grants 按码拼回 `HolderPermission` 喂 `collectHolders`） |
| `apps/server/src/channel-address.ts` | `casdoorFor`（`listUsers/getPermissions/listRoles`） | `identityFor`（`listUsers/getGrants/listRoles`） |
| `apps/server/src/org-directory.ts` | `casdoorFor.listRoles()` | `identityFor.listRoles()` |
| `apps/server/src/identity-links.ts` | `casdoorFor.getUser()` | `identityFor.getUser()`（`ensureUser` 早已不用，类型里顺手删掉） |
| `apps/server/src/loader.ts` | 上述四个端口全拿 `deps.casdoorFor` | 全拿 `deps.identityFor`；`casdoorFor` 只留权限码供给与 casdoor 订阅源 |
| `apps/server/src/app.ts` | 装载器/管理路由不传 `identityFor` | 传 `identityStoreFor`（`loadModules` 的 `identityFor` + `adminRoutes` 的 `identity`） |
| `apps/server/src/routes/admin.ts` | 用户/角色/授权端点直接调 `CasdoorClient` | 经 `deps.identity(org)`；加超管写保护（§4.4）；org-sync 建号走 `store.createUser` |
| `apps/web/src/lib/api.ts` + `pages/admin/Users.tsx` | `AdminUser` 无超管标记 | `isPlatformAdmin?`；用户列表带「平台超管」标签、该行开关禁用、重置密码/删除菜单项禁用 |

### 本 PR 不改（明确留下一步，别顺手做）

- **`POST /users`、`PATCH /users/:name/password`**：Casdoor 独有（带密码建号/改密），「去掉建号与改密」是 ADR §6-2，按 §10 属于 PR3，且「只在 platform 模式生效」。本 PR 保持原样（仍走 `deps.casdoor`）。
- **`GET /org-tree`、`GET /org-tree/members`**：读 `CasdoorListedUser.groups`（`IdentityAccount` 没有 groups），属「回退路径在清理 PR 删除」。
- **`GET /subscriptions`**：订阅读取，「平台源订阅语义」在 PR3。
- **`POST /integrations/probe` 的 `casdoorGetUser`**：集成探针条目在清理 PR 删除。
- **装载期权限码供给（`provisionModulePermissionsResilient`）**：「平台源下不供给；整段在清理 PR 删除」，随 PR3 的平台源语义一起做。
- **casdoor 订阅源（`subscriptionSource === 'casdoor'`）**：PR3。

## 设计要点

1. **端口依赖只用窄 `Pick<IdentityStore, …>`**：每个端口只声明自己用到的方法（测试好造形状，且阻止端口悄悄长大）。生产 `app.ts` 传整只 `IdentityStoreFactory`，结构上满足。
2. **管理路由 `AdminRoutesDeps` 加 `identity: IdentityStoreFactory`，保留 `casdoor: CasdoorFactory`**：保留的那把只服务上面「本 PR 不改」的几处；用户/角色/授权端点一行都不再碰它。
3. **超管写保护（ADR §4.4）**：
   - `GET /users` 每行返回 `{ name, displayName, isForbidden, isPlatformAdmin }`（投影自 `IdentityAccount`；不再带 `groups`/`roles`/`wecomUserId`）。
   - 单目标写操作（`PATCH /users/:name`、`DELETE /users/:name`、`POST /permissions/:code/users`、`DELETE /permissions/:code/users/:user`）：写之前 `const target = await store.getUser(name)`，`target?.isPlatformAdmin === true` ⇒ 400 `{ error: 'FORBIDDEN_TARGET' }`，不落存储、不写 audit。
   - 批量目标（`PUT /roles/:name/members`）：一次 `store.listUsers()` 取平台超管名集合，提交的 `users` 与之有交集 ⇒ 400 `{ error: 'FORBIDDEN_TARGET' }`。
   - casdoor 源下适配器 `isPlatformAdmin` 恒 `false`（结构保证）⇒ 所有保护恒不命中，现网行为不变。
4. **org-sync 建号**：`store.createUser({ name: u.userName, displayName: u.displayName ?? undefined, wecomUserId: u.userName, isForbidden: u.status !== null && u.status !== 1, via: 'wecom-sync' })`。经 casdoor 适配器等价于旧的 `ensureWecomUser(u.userName, { wecom: u.userName, displayName: u.displayName, forbidden })`（`ensureWecomUser` 里 `displayName: opts.displayName || name`，`null` 与 `undefined` 同效）。`casdoorNames` 改取 `store.listUsers()`。`snapshotFromCasdoor`（source=casdoor 回退）仍读 `deps.casdoor`。
5. **`GET /permissions` / `GET /roles` 换数据源后的等价性**：
   - `getGrants()` 把「一条权限记录 × 多个 resources」展开成「一行一个码」；`GET /permissions` 仍取 `grants.find(g => g.code === u.code)?.users ?? []`（与旧 `raw.find(p => p.resources?.includes(u.code))?.users` 同序同值）。
   - `GET /roles` 的 `codes` 仍按 `universe` 过滤，匹配条件用 `grants.some(g => g.code === u.code && g.roles.some(x => x === short || x === r.name || x.endsWith('/' + short)))`（与旧 `raw.some(p => p.resources?.includes(code) && (p.roles ?? []).some(...))` 等价）。
6. **`GET /users` 响应形状的显式变化**：旧响应是 `CasdoorListedUser[]`（真机带 `groups`、`roles`）；新响应投影为四个字段，新增 `isPlatformAdmin`。控制台 `AdminUser` 只消费 `name/displayName/isForbidden`，多出来的标记用于 §4.4 的界面展示。

## Global Constraints

- **casdoor 源下行为不变**：所有新规则经适配器惰性（`isPlatformAdmin` 恒 false）；出站 Casdoor 调用的方法/参数与改前一致（`GET /users` 换了投影是本 PR 写明的唯一响应形状变化）。
- **不发新 `Closes`/`Fixes` 指向 #3240**（umbrella 保持 open）；PR body 只写 `Closes #3283`。
- 测试库：本地专属库 `platform_identity_p2c`；`DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2c'`。本机全量 `pnpm test` 有已知负载敏感偶发（`auth-wecom.test.ts` 限速、`loader.test.ts` 退避）——红了单跑该包复验并记录。
- 不改 provenance trailer；CHANGELOG 不手写。

---

### Task 1: scope-holders + channel-address 端口改接 IdentityStore

**Files:**
- Modify: `apps/server/src/scope-holders.ts`
- Modify: `apps/server/src/channel-address.ts`
- Test: `apps/server/src/channel-address.test.ts`

**Interfaces:**
- Produces: `createScopeHolderResolver(identityFor: (org: string) => Pick<IdentityStore, 'getGrants' | 'listRoles'>, cacheTtlMs?)`
- Produces: `createChannelAddressResolver({ pool, identityFor?: (org: string) => Pick<IdentityStore, 'listUsers' | 'getGrants' | 'listRoles'>, userCacheTtlMs? })`（`identityFor` 缺省语义同旧 `casdoorFor` 缺省）

- [ ] **Step 1: 改测试替身与参数名（先红）**

`apps/server/src/channel-address.test.ts`：
- `fakeCasdoor` 改名为 `fakeIdentity`，形状换成 `IdentityStore` 切片：
  ```ts
  /**
   * 身份存储假面：alice/bob/carol 存在，bob 被禁用；ghost 不存在。
   * 权限面（#1179）：`m:manage` 直挂 alice + 角色 `mgr` 的成员 carol。
   */
  const fakeIdentity = () => ({
    listUsers: async () => [
      { name: 'alice', displayName: 'alice', roles: [], isForbidden: false, isPlatformAdmin: false, wecomUserId: null },
      { name: 'bob', displayName: 'bob', roles: [], isForbidden: true, isPlatformAdmin: false, wecomUserId: null },
      { name: 'carol', displayName: 'carol', roles: [], isForbidden: false, isPlatformAdmin: false, wecomUserId: null },
    ],
    getGrants: async () => [{ code: 'm:manage', users: ['alice'], roles: ['mgr'] }],
    listRoles: async () => [{ name: 'mgr', displayName: 'mgr', users: ['carol'] }],
  })
  ```
- 所有 `createChannelAddressResolver({ pool, casdoorFor: () => fakeCasdoor() })` → `identityFor: () => fakeIdentity()`。
- 用例标题与措辞：`未注入 Casdoor` → `未注入身份存储`；`非 scope_holders 档 … 不调 Casdoor` → `不调身份存储`（`called` 桩改成 `identityFor: () => { called = true; return fakeIdentity() }`）；`缺 casdoorFor` → `缺 identityFor`。
- 断言值不变：`['alice']`、`['alice','carol']`、`excluded:1 / unresolved:1`。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd apps/server && DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2c' pnpm exec vitest run src/channel-address.test.ts`
Expected: FAIL（`identityFor` 不被旧类型接受 / `getGrants` 不存在）。

- [ ] **Step 3: 改 `scope-holders.ts`**

```ts
// scope-holders.ts — 把「权限码持有者」算成收件人（宿主侧，worker 用）。
// 为什么在 apps/server：它要身份存储（getGrants/listRoles）+ 展开角色，模块层（B1）两样都拿不到。
//
// 复用 @platform/auth-core 的 collectHolders（直挂 ∪ 角色展开）——与审计脚本**同一口径**，
// 别再写第二份（审计脚本曾因「只读 users[] 漏掉角色授予」踩过一次，见 #1121/#1122）。
import type { HolderPermission, IdentityStore } from '@platform/auth-core'
import { collectHolders } from '@platform/auth-core'

export type ScopeHolderResolver = (
  org: string,
  permissionCode: string,
) => Promise<string[]>

/**
 * 造一个「按 (org, 权限码) 列持有者」的解析器。
 *
 * - `identityFor(org)` 是宿主的身份存储工厂（身份自持 ADR §5.1：casdoor 源是适配器，platform 源是平台库）；
 * - 结果按 org 内短名归一（Casdoor 可能存 `org/alice`）；
 * - **失败抛错**：调用方（worker）必须把「解析不出来」与「没有人持有」区分开——
 *   前者不能让通知静默发成 0 收件人。
 */
export function createScopeHolderResolver(
  identityFor: (org: string) => Pick<IdentityStore, 'getGrants' | 'listRoles'>,
  cacheTtlMs = 60_000,
): ScopeHolderResolver {
  const cache = new Map<string, { at: number; names: string[] }>()

  return async (org, permissionCode) => {
    const key = `${org}\u0000${permissionCode}`
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < cacheTtlMs) return hit.names

    const store = identityFor(org)
    const [grants, roles] = await Promise.all([store.getGrants(), store.listRoles()])
    // collectHolders 吃「权限记录」形状（resources 数组）；IdentityGrant 一行一个码 ⇒ 逐行包成单码记录
    const perms: HolderPermission[] = grants.map((g) => ({
      users: g.users,
      roles: g.roles,
      resources: [g.code],
    }))
    const holders = collectHolders(perms, roles, permissionCode)
    const names = [...new Set([
      ...holders.direct,
      ...holders.viaRole.map((x: { user: string }) => x.user),
    ])].sort()

    cache.set(key, { at: Date.now(), names })
    return names
  }
}
```

- [ ] **Step 4: 改 `channel-address.ts`**

顶部类型与依赖改造：

```ts
import type { IdentityStore } from '@platform/auth-core'
import type { ChannelAddressResolver, DeptExpansion, OrgNodeOption } from '@platform/sdk'
import type { Pool } from 'pg'
import { createScopeHolderResolver } from './scope-holders'

/** 宿主侧解析器需要的身份存储能力（只声明用到的，测试好造形状）。 */
type IdentityLike = Pick<IdentityStore, 'listUsers' | 'getGrants' | 'listRoles'>
```

工厂签名里 `casdoorFor?: (org: string) => CasdoorLike` 改为：

```ts
  /**
   * 按 org 取身份存储（宿主传 `identityStoreFor`，身份自持 ADR §5.1）。**缺省 ⇒ 禁用过滤与未解析
   * 计数不可用时只能按 org 表全量发**——那条路会在结果里把它标出来（`complete: false` 没有，见下），
   * 生产不存在这种形态（`config.ts` 已把 admin 凭据设为必填）。
   */
  identityFor?: (org: string) => IdentityLike
```

函数体内四处的 `deps.casdoorFor` → `deps.identityFor`：
- `scopeHolders = deps.identityFor === undefined ? undefined : createScopeHolderResolver((org) => deps.identityFor!(org))`（不再需要 `as never`）
- `usersOf`：`if (!deps.identityFor) return null` / `const listed = await deps.identityFor(org).listUsers()`
- 其余 `deps.casdoorFor` 三处同上机械替换；文件头注释「Casdoor 客户端」可顺手改成「身份存储（IdentityStore）」，语义注释（`Casdoor 可能存 org/alice`）保留。

- [ ] **Step 5: 跑测试确认全绿**

Run: `cd apps/server && DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2c' pnpm exec vitest run src/channel-address.test.ts`
Expected: PASS（全部用例）。

- [ ] **Step 6: 提交**

```bash
git add apps/server/src/scope-holders.ts apps/server/src/channel-address.ts apps/server/src/channel-address.test.ts
git commit -m "refactor(auth): scope-holders 与渠道地址端口改接 IdentityStore"
```

---

### Task 2: org-directory + identity-links 端口改接 IdentityStore

**Files:**
- Modify: `apps/server/src/org-directory.ts`
- Modify: `apps/server/src/identity-links.ts`
- Test: `apps/server/src/org-directory.test.ts`
- Test: `apps/server/src/identity-links.test.ts`

**Interfaces:**
- Produces: `createOrganizationPort({ pool, identityFor?: (org: string) => Pick<IdentityStore, 'listRoles'> })`
- Produces: `createIdentityLinks(pool, identityFor: (org: string) => Pick<IdentityStore, 'getUser'>)`

- [ ] **Step 1: 改测试替身（先红）**

`apps/server/src/org-directory.test.ts` 的 `listRoleMembers` 用例：
```ts
  it('listRoleMembers 剥 org 前缀；无身份存储 ⇒ 空数组（查不了 ≠ 没人）', async () => {
    const identityFor = () => ({
      listRoles: async () => [
        { name: 'mgr', displayName: 'mgr', users: [`${ORG}/u-lead`, 'u2'] },
        { name: 'other', displayName: 'other', users: ['x'] },
      ],
    })
    const port = createOrganizationPort({ pool, identityFor })
    expect(await port.listRoleMembers(ORG, 'mgr')).toEqual(['u-lead', 'u2'])
    expect(await port.listRoleMembers(ORG, 'missing')).toEqual([])

    const bare = createOrganizationPort({ pool })
    expect(await bare.listRoleMembers(ORG, 'mgr')).toEqual([])
  })
```

`apps/server/src/identity-links.test.ts`：`fakeCasdoorFor` 全部改名 `fakeIdentityFor`，替身改成 `IdentityAccount` 形状（保留 `ensured` 记录以防回归）：
```ts
// 身份存储替身：getUser 回 IdentityAccount、不存在返 null。`ensureUser` 保留只为钉住
// 「2026-11-25 人裁：未命中绝不建草稿户」——它一次都不该被调。
function fakeIdentityFor(ensured: string[], missingUsers: string[] = []) {
  return (org: string) => ({
    getUser: async (name: string) =>
      missingUsers.includes(name)
        ? null
        : {
            name,
            displayName: name,
            roles: [] as string[],
            isForbidden: false,
            isPlatformAdmin: false,
            wecomUserId: null,
          },
    ensureUser: async (name: string) => {
      ensured.push(`${org}/${name}`)
    },
  })
}
```
所有调用点 `fakeCasdoorFor(...)` → `fakeIdentityFor(...)`。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd apps/server && DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2c' pnpm exec vitest run src/org-directory.test.ts src/identity-links.test.ts`
Expected: FAIL（旧实现不认 `identityFor`）。

- [ ] **Step 3: 改 `org-directory.ts`**

- `import type { IdentityStore } from '@platform/auth-core'`
- 删 `type CasdoorLike = …`，`deps` 字段改为：
  ```ts
  export function createOrganizationPort(deps: {
    pool: Pool
    /**
     * 按 org 取身份存储（宿主传 `identityStoreFor`，身份自持 ADR §5.1）。
     * **缺省 ⇒ `listRoleMembers` 恒空**：生产不存在这种形态（`config.ts` 已把 admin 凭据设为必填），
     * 缺省只为 loader 测试与注入式用法留口子。
     */
    identityFor?: (org: string) => Pick<IdentityStore, 'listRoles'>
  }): OrganizationPort {
  ```
- `listRoleMembers`：
  ```ts
    async listRoleMembers(org, role) {
      if (!deps.identityFor) return []
      const roles = await deps.identityFor(org).listRoles()
      const hit = roles.find((r) => r.name === role)
      // 成员名可能存全形 `org/name`；短名归一与 channel-address / scope-holders 同口径
      return (hit?.users ?? []).map((u) => (u.startsWith(`${org}/`) ? u.slice(org.length + 1) : u))
    },
  ```
- 顶部注释第 ④ 条「没有 Casdoor 客户端时」→「没有身份存储时」。

- [ ] **Step 4: 改 `identity-links.ts`**

- `import type { IdentityStore } from '@platform/auth-core'`（替换 `CasdoorClient` 的导入；若该文件别处还用到 `CasdoorClient` 则保留，实测没有）。
- 服务段落：
  ```ts
  /** 服务需要的身份存储最小面（getUser 验户门；2026-11-25 人裁后 ensureUser 不再使用）。 */
  type IdentityLinkAdmin = Pick<IdentityStore, 'getUser'>

  async function assertUserExists(
    identityFor: (org: string) => IdentityLinkAdmin,
    org: string,
    name: string,
  ): Promise<void> {
    const user = await identityFor(org).getUser(name)
    if (user === null) throw new LinkError('LINK_TARGET_MISSING')
  }

  export function createIdentityLinks(
    pool: Pool,
    identityFor: (org: string) => IdentityLinkAdmin,
  ): IdentityLinks {
  ```
  `confirm` / `rebind` 里的 `assertUserExists(casdoorFor, …)` → `assertUserExists(identityFor, …)`；上方段注释「注入面：casdoorFor 只取 …」改为「注入面：identityFor 只取 getUser」。

- [ ] **Step 5: 跑测试确认全绿**

Run: `cd apps/server && DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2c' pnpm exec vitest run src/org-directory.test.ts src/identity-links.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add apps/server/src/org-directory.ts apps/server/src/org-directory.test.ts apps/server/src/identity-links.ts apps/server/src/identity-links.test.ts
git commit -m "refactor(auth): 组织查询与身份绑定端口改接 IdentityStore"
```

---

### Task 3: loader + app 装配接线

**Files:**
- Modify: `apps/server/src/loader.ts`
- Modify: `apps/server/src/app.ts`

**Interfaces:**
- Produces: `LoadModulesDeps.identityFor?: (org: string) => IdentityStore`
- Consumes (Task 1/2): 新签名的 `createIdentityLinks` / `createChannelAddressResolver` / `createOrganizationPort`
- Consumes: `IdentityStoreFactory`（`apps/server/src/identity/identity-store-factory.ts`）

- [ ] **Step 1: 改 `loader.ts`**

- 第 21 行 import 加 `IdentityStore` 类型：`import { csrfToken, type CasdoorClient, type IdentityStore, type SessionPayload } from '@platform/auth-core'`
- `LoadModulesDeps` 在 `casdoorFor` 下方加：
  ```ts
  /**
   * 按 org 取身份存储的工厂（身份自持 ADR §5.1）：绑定服务 / 渠道地址 / 用户活跃态 / 组织查询面
   * 的唯一身份来源（casdoor 源是适配器，platform 源是平台库）。`casdoorFor` 只剩权限码供给与
   * casdoor 订阅源两处（PR3 改掉）。
   *
   * 可选只服务 loader 测试与注入式用法：宿主 `app.ts` 无条件传工厂，生产不存在缺省路径。
   */
  identityFor?: (org: string) => IdentityStore
  ```
- 四处消费点替换：
  ```ts
  const identityLinks = deps.identityFor ? createIdentityLinks(deps.pool, deps.identityFor) : undefined
  ```
  ```ts
  const addresses = deps.channelAddressResolver
    ?? createChannelAddressResolver({ pool: deps.pool, identityFor: deps.identityFor })
  ```
  ```ts
  const userStatus: ModuleContext['userStatus'] = deps.identityFor === undefined
    ? undefined
    : async (org, name) => {
      try {
        const u = await deps.identityFor!(org).getUser(name)
        if (u === null) return 'inactive'
        return u.isForbidden ? 'inactive' : 'active'
      } catch {
        return 'unknown'
      }
    }
  ```
  ```ts
  const org = createOrganizationPort({ pool: deps.pool, identityFor: deps.identityFor })
  ```
  对应注释里的「casdoor 工厂」「Casdoor 客户端」改为身份存储工厂（`identityLinks` 段：删「casdoor 工厂同源复用权限码供给的那把」换成「由宿主按身份源装配，装载器不认 Casdoor」；`addresses` 段：`identityFor` 必须传）；权限码供给（`if (deps.casdoorFor)`）与订阅源（`subscriptionSource === 'casdoor'`）两块**保持 `deps.casdoorFor` 不动**。

- [ ] **Step 2: 改 `app.ts`**

`loadModules(...)` 调用里：
```ts
    runtime = await loadModules(overrides.modulesDir ?? modulesDir, {
      pool,
      casdoorFor: casdoorFactory,
      identityFor: identityStoreFor,
      subscriptionSource,
      ...
```
`adminRoutes(...)` 调用里加：
```ts
  app.route('/api/platform/admin', adminRoutes({
    casdoor: casdoorFactory,
    identity: identityStoreFor,
    sessionSecret: config.sessionSecret,
    pool,
    permissions: () => tenantGrantable(adminPermissionUniverse),
    platformOnlyPermissions: () => platformOnlyCodes(adminPermissionUniverse),
    modules: () => runtime.modules.map((m) => ({ id: m.manifest.id, name: m.manifest.name })),
  }))
```
（`admin.ts` 的 `AdminRoutesDeps.identity` 在 Task 4 加；本步与 Task 4 同一提交前编译会红，属预期——按顺序先完成 Task 4 再跑类型检查，或把 Task 3 Step 2 与 Task 4 合并提交。执行上按 Task 3 → Task 4 连续做，一次提交。）

- [ ] **Step 3: 跑 loader 测试确认不回归**

Run: `cd apps/server && DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2c' pnpm exec vitest run src/loader.test.ts`
Expected: PASS（`loader.test.ts` 不注入 `identityFor`，四处端口走缺省分支；`casdoorFor` 仍供给权限码）。

- [ ] **Step 4: 暂不单独提交**（与 Task 4 一起提交，避免中间态类型不过）。

---

### Task 4: 管理路由用户/角色/授权端点改接 IdentityStore + 超管写保护

**Files:**
- Modify: `apps/server/src/routes/admin.ts`
- Test: `apps/server/src/routes/admin.test.ts`
- (with Task 3) Modify: `apps/server/src/loader.ts`, `apps/server/src/app.ts`

**Interfaces:**
- Consumes: `IdentityStore` / `IdentityStoreFactory`（`IdentityAccount`、`IdentityGrant`、`IdentityRole`）
- Produces: `AdminRoutesDeps.identity: IdentityStoreFactory`（必填）

- [ ] **Step 1: 改 `admin.test.ts` 既有替身（红）**

1. `deps()` 助手：
   ```ts
   function deps(overrides: Partial<AdminRoutesDeps> = {}): AdminRoutesDeps & { audits: unknown[] } {
     const { pool, audits } = fakePool()
     const casdoor = overrides.casdoor ?? fakeCasdoor()
     return {
       casdoor,
       // 身份读/写走 IdentityStore（身份自持 P2c）：casdoor 源下由适配器包住同一只 fake，与生产装配同构
       identity: identityOf(casdoor),
       sessionSecret: SESSION_SECRET,
       pool,
       permissions: () => [
         { code: 'tenant:admin', name: '租户管理员' },
         { code: 'demo:view', name: '演示查看' },
       ],
       modules: () => [{ id: 'demo', name: '演示模块' }],
       ...overrides,
       audits,
     } as AdminRoutesDeps & { audits: unknown[] }
   }
   ```
2. `fakeCasdoor` 加 `getUser`（超管检查经适配器调它；测试里的用户表即数据源）：
   ```ts
       async getUser(name: string) {
         const u = users.find((x) => x.name === name)
         return u ? { name: u.name, displayName: u.displayName, roles: [], isAdmin: false, isForbidden: u.isForbidden } : null
       },
   ```
3. `GET /users` 断言改投影形状：
   ```ts
   expect(await res.json()).toEqual({
     users: [{ name: 'alice', displayName: 'Alice', isForbidden: false, isPlatformAdmin: false }],
   })
   ```
4. `POST /permissions/:code/users` 与 `DELETE /permissions/:code/users/:user` 的定制 fake 各加 `async getUser() { return null }`。
5. `roleFake` 加 `async listUsers() { return [] }`（`PUT /roles/:name/members` 的超管检查走它）。
6. 真 PG 段 `makeAdminApp`：`adminRoutes({...})` 加 `identity: identityOf(neverCasdoor)`；上方注释「管理路由的改接在 P2c，仍传 Casdoor 工厂」改成「管理路由身份面已改接（P2c），Casdoor 只留给建号/改密/组织树/探针/订阅」。

- [ ] **Step 2: 新增超管保护与平台形状用例**

在 `admin.test.ts` 末尾（`makeAdminApp` 之后，可访问 `IdentityStore` 类型——顶部 import 加 `type IdentityGrant, type IdentityRole, type IdentityStore`）新增：

```ts
// ---- 平台超管只读保护（ADR §4.4；身份自持 P2c）----
// 直连 IdentityStore 替身（不经 Casdoor 适配器）：适配器的 isPlatformAdmin 恒 false，
// 只有平台源形状才有标记，所以要直接喂 store。
describe('admin 路由：平台超管只读保护（ADR §4.4）', () => {
  const noCasdoor: CasdoorFactory = () => {
    throw new Error('超管用例不应触达 Casdoor')
  }

  function storeWith(opts: {
    users?: Array<{ name: string; isPlatformAdmin?: boolean }>
    grants?: IdentityGrant[]
    roles?: IdentityRole[]
  } = {}) {
    const accounts = (opts.users ?? []).map((u) => ({
      name: u.name,
      displayName: u.name,
      roles: [] as string[],
      isForbidden: false,
      isPlatformAdmin: u.isPlatformAdmin === true,
      wecomUserId: null,
    }))
    const calls = {
      forbidden: [] as Array<{ name: string; forbidden: boolean }>,
      deleted: [] as string[],
      granted: [] as Array<{ code: string; user: string }>,
      revoked: [] as Array<{ code: string; user: string }>,
      members: [] as Array<{ name: string; users: string[] }>,
    }
    const store: IdentityStore = {
      getUser: async (name) => accounts.find((a) => a.name === name) ?? null,
      findAccountByWecom: async () => null,
      listUsers: async () => accounts,
      listRoles: async () => opts.roles ?? [],
      getGrants: async () => opts.grants ?? [],
      verifyPassword: async () => null,
      createUser: async () => {},
      setUserForbidden: async (name, forbidden) => { calls.forbidden.push({ name, forbidden }) },
      deleteUser: async (name) => { calls.deleted.push(name) },
      createRole: async () => {},
      deleteRole: async () => {},
      setRoleMembers: async (name, users) => { calls.members.push({ name, users: [...users] }) },
      grantToUser: async (code, user) => { calls.granted.push({ code, user }) },
      revokeFromUser: async (code, user) => { calls.revoked.push({ code, user }) },
      grantToRole: async () => {},
      revokeFromRole: async () => {},
    }
    return { store, calls }
  }

  it('GET /users 带平台超管标记（isPlatformAdmin 原样透出）', async () => {
    const { store } = storeWith({ users: [{ name: 'alice' }, { name: 'root', isPlatformAdmin: true }] })
    const app = mount(deps({ casdoor: noCasdoor, identity: () => store }), { scopes: ['tenant:admin'] })
    const res = await app.request('/api/platform/admin/users')
    expect(await res.json()).toEqual({
      users: [
        { name: 'alice', displayName: 'alice', isForbidden: false, isPlatformAdmin: false },
        { name: 'root', displayName: 'root', isForbidden: false, isPlatformAdmin: true },
      ],
    })
  })

  it('★ 对平台超管的五种按账号名写操作一律 400 FORBIDDEN_TARGET，且不落到存储', async () => {
    const { store, calls } = storeWith({ users: [{ name: 'root', isPlatformAdmin: true }] })
    const app = mount(deps({ casdoor: noCasdoor, identity: () => store }), { scopes: ['tenant:admin'] })

    const patch = await app.request('/api/platform/admin/users/root', {
      method: 'PATCH', headers: withCsrf, body: JSON.stringify({ isForbidden: true }),
    })
    expect(patch.status).toBe(400)
    expect(await patch.json()).toEqual({ error: 'FORBIDDEN_TARGET' })

    const del = await app.request('/api/platform/admin/users/root', { method: 'DELETE', headers: withCsrf })
    expect(del.status).toBe(400)
    expect(await del.json()).toEqual({ error: 'FORBIDDEN_TARGET' })

    const grant = await app.request('/api/platform/admin/permissions/demo:view/users', {
      method: 'POST', headers: withCsrf, body: JSON.stringify({ user: 'root' }),
    })
    expect(grant.status).toBe(400)
    expect(await grant.json()).toEqual({ error: 'FORBIDDEN_TARGET' })

    const revoke = await app.request('/api/platform/admin/permissions/demo:view/users/root', {
      method: 'DELETE', headers: withCsrf,
    })
    expect(revoke.status).toBe(400)
    expect(await revoke.json()).toEqual({ error: 'FORBIDDEN_TARGET' })

    const members = await app.request('/api/platform/admin/roles/%E5%BA%97%E9%95%BF/members', {
      method: 'PUT', headers: withCsrf, body: JSON.stringify({ users: ['u1', 'root'] }),
    })
    expect(members.status).toBe(400)
    expect(await members.json()).toEqual({ error: 'FORBIDDEN_TARGET' })

    expect(calls).toEqual({ forbidden: [], deleted: [], granted: [], revoked: [], members: [] })
  })

  it('普通账号的写操作照常落到存储（保护只拦带标记的）', async () => {
    const { store, calls } = storeWith({
      users: [{ name: 'alice' }, { name: 'root', isPlatformAdmin: true }],
    })
    const app = mount(deps({ casdoor: noCasdoor, identity: () => store }), { scopes: ['tenant:admin'] })

    expect((await app.request('/api/platform/admin/users/alice', {
      method: 'PATCH', headers: withCsrf, body: JSON.stringify({ isForbidden: true }),
    })).status).toBe(200)
    expect((await app.request('/api/platform/admin/users/alice', { method: 'DELETE', headers: withCsrf })).status).toBe(200)
    expect((await app.request('/api/platform/admin/permissions/demo:view/users', {
      method: 'POST', headers: withCsrf, body: JSON.stringify({ user: 'alice' }),
    })).status).toBe(200)
    expect((await app.request('/api/platform/admin/permissions/demo:view/users/alice', {
      method: 'DELETE', headers: withCsrf,
    })).status).toBe(200)
    expect((await app.request('/api/platform/admin/roles/%E5%BA%97%E9%95%BF/members', {
      method: 'PUT', headers: withCsrf, body: JSON.stringify({ users: ['u1'] }),
    })).status).toBe(200)

    expect(calls.forbidden).toEqual([{ name: 'alice', forbidden: true }])
    expect(calls.deleted).toEqual(['alice'])
    expect(calls.granted).toEqual([{ code: 'demo:view', user: 'alice' }])
    expect(calls.revoked).toEqual([{ code: 'demo:view', user: 'alice' }])
    expect(calls.members).toEqual([{ name: '店长', users: ['u1'] }])
  })

  it('平台源形状的 grants/roles：GET /permissions 只列直挂用户、GET /roles 按 grants.roles 反查 codes', async () => {
    const { store } = storeWith({
      users: [{ name: 'alice' }],
      grants: [{ code: 'demo:view', users: ['alice'], roles: ['店长'] }],
      roles: [{ name: '店长', displayName: '店长', users: ['u1'] }],
    })
    const app = mount(deps({ casdoor: noCasdoor, identity: () => store }), { scopes: ['tenant:admin'] })
    const perms = await (await app.request('/api/platform/admin/permissions')).json()
    expect(perms).toEqual({
      permissions: [
        { code: 'tenant:admin', name: '租户管理员', users: [] },
        { code: 'demo:view', name: '演示查看', users: ['alice'] },
      ],
    })
    const roles = await (await app.request('/api/platform/admin/roles')).json()
    expect(roles).toEqual({
      roles: [{ name: '店长', displayName: '店长', members: 1, users: ['u1'], codes: ['demo:view'] }],
    })
  })
})
```

- [ ] **Step 3: 跑测试确认失败**

Run: `cd apps/server && DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2c' pnpm exec vitest run src/routes/admin.test.ts`
Expected: FAIL（`identity` 不在 `AdminRoutesDeps`；protection 用例 200 或 TypeError）。

- [ ] **Step 4: 改 `admin.ts`**

导入：
```ts
import type { IdentityStore } from '@platform/auth-core'
import type { IdentityStoreFactory } from '../identity/identity-store-factory'
```
`AdminRoutesDeps` 加（放在 `casdoor` 下方）：
```ts
export interface AdminRoutesDeps {
  casdoor: CasdoorFactory
  /**
   * 身份存储工厂（身份自持 ADR §5.1）：用户/角色/授权端点只认它（casdoor 源是适配器，
   * platform 源是平台库）。`casdoor` 只留给建号/改密/组织树/探针/订阅/回退快照。
   */
  identity: IdentityStoreFactory
  ...
```

`adminRoutes` 内、`isPlatformOnly` 之后加两个保护助手：
```ts
  /**
   * 平台超管对租户管理员只读（ADR §4.4）：带标记的账号在列表里可见，按账号名写它一律
   * 400 FORBIDDEN_TARGET（与锚用户同款）。casdoor 源下适配器的 isPlatformAdmin 恒 false
   * ⇒ 未切换时这条检查恒不命中，行为不变。
   */
  const targetIsPlatformAdmin = async (store: IdentityStore, name: string): Promise<boolean> =>
    (await store.getUser(name))?.isPlatformAdmin === true

  /** 批量目标里含平台超管？（改角色成员用：一次 listUsers，不按人 N 次调用） */
  const includesPlatformAdmin = async (store: IdentityStore, names: readonly string[]): Promise<boolean> => {
    if (names.length === 0) return false
    const admins = new Set((await store.listUsers()).filter((u) => u.isPlatformAdmin).map((u) => u.name))
    return names.some((n) => admins.has(n))
  }
```

端点逐个改写（与 Step 2 用例对应）：

`GET /users`：
```ts
  app.get('/users', async (c) => {
    const org = c.get('tenant').casdoor_org
    // 投影给控制台的字段（ADR §4.4：带平台超管标记；不再带 Casdoor 专有的 groups/roles）
    const users = (await deps.identity(org).listUsers())
      .filter((u) => u.name !== ANCHOR_USER)
      .map((u) => ({
        name: u.name,
        displayName: u.displayName,
        isForbidden: u.isForbidden,
        isPlatformAdmin: u.isPlatformAdmin,
      }))
    return c.json({ users })
  })
```
`POST /users`、`PATCH /users/:name/password` **不动**（仍 `deps.casdoor`）。
`PATCH /users/:name`：
```ts
    const t = c.get('tenant')
    const store = deps.identity(t.casdoor_org)
    if (await targetIsPlatformAdmin(store, name)) return c.json({ error: 'FORBIDDEN_TARGET' }, 400)
    await store.setUserForbidden(name, body.isForbidden)
    await writeAudit(...)
```
`DELETE /users/:name`：
```ts
    const t = c.get('tenant')
    const store = deps.identity(t.casdoor_org)
    if (await targetIsPlatformAdmin(store, name)) return c.json({ error: 'FORBIDDEN_TARGET' }, 400)
    await store.deleteUser(name)
    await writeAudit(...)
```
`shortNames` 注释：`Casdoor 权限 users 全形（org/name）→ 短名；锚用户剔除` → `权限 users 可能全形（Casdoor 存 org/name）→ 短名；锚用户剔除`（函数体不变）。
`GET /permissions`：
```ts
  app.get('/permissions', async (c) => {
    const org = c.get('tenant').casdoor_org
    const universe = deps.permissions()
    const grants = await deps.identity(org).getGrants()
    // grants 只带 code→users/roles——code→name 用宇宙表，grants 按 code 反查
    const permissions = universe.map((u) => ({
      code: u.code,
      name: u.name,
      users: shortNames(grants.find((g) => g.code === u.code)?.users ?? []),
    }))
    return c.json({ permissions })
  })
```
`POST /permissions/:code/users`：`const store = deps.identity(t.casdoor_org)` → `if (await targetIsPlatformAdmin(store, user)) return c.json({ error: 'FORBIDDEN_TARGET' }, 400)` → `await store.grantToUser(code, user)`。
`DELETE /permissions/:code/users/:user`：同款检查 `user` → `await store.revokeFromUser(code, user)`。
`GET /roles`：
```ts
  app.get('/roles', async (c) => {
    const org = c.get('tenant').casdoor_org
    const store = deps.identity(org)
    const roles = await store.listRoles()
    const grants = await store.getGrants()
    const universe = deps.permissions()
    return c.json({
      roles: roles.map((r) => {
        const short = r.name.startsWith(`${org}/`) ? r.name.slice(org.length + 1) : r.name
        const codes = universe
          .filter((u) =>
            grants.some(
              (g) =>
                g.code === u.code &&
                g.roles.some((x) => x === short || x === r.name || x.endsWith(`/${short}`)),
            ),
          )
          .map((u) => u.code)
        return { name: short, displayName: r.displayName, members: r.users.length, users: shortNames(r.users), codes }
      }),
    })
  })
```
`POST /roles` → `await deps.identity(t.casdoor_org).createRole({ name, displayName })`。
`DELETE /roles/:name` → `await deps.identity(t.casdoor_org).deleteRole(name)`。
`PUT /roles/:name/members`：锚检查之后：
```ts
    const t = c.get('tenant')
    const store = deps.identity(t.casdoor_org)
    if (await includesPlatformAdmin(store, users as string[])) return c.json({ error: 'FORBIDDEN_TARGET' }, 400)
    await store.setRoleMembers(name, users as string[])
```
`POST /permissions/:code/roles` → `await deps.identity(t.casdoor_org).grantToRole(code, role)`。
`DELETE /permissions/:code/roles` → `await deps.identity(t.casdoor_org).revokeFromRole(code, role)`。
`GET /org-tree`、`GET /org-tree/members`、`GET /subscriptions`、`POST /integrations/probe` **不动**。

`POST /org-sync`：
```ts
      const cas = deps.casdoor(t.casdoor_org)
      const store = deps.identity(t.casdoor_org)
      const casdoorNames = (await store.listUsers()).map((u) => u.name)
      const snapshot = source === 'casdoor'
        ? await snapshotFromCasdoor(t.casdoor_org, cas)
        : await fetchWecomSnapshot(syncCredential(t, process.env), deps.wecomFetch)
      const result = await runOrgSync(deps.pool, t.id, snapshot, {
        dryRun, casdoorNames, source,
        // 企微有 / 身份库无 ⇒ 自动建号（issue #1847）；未激活/禁用/退出 ⇒ 建号即 isForbidden。
        // via='wecom-sync'：casdoor 源下适配器走 ensureWecomUser，与改前载荷一致。
        createUser: async (u) => store.createUser({
          name: u.userName,
          displayName: u.displayName ?? undefined,
          wecomUserId: u.userName,
          isForbidden: u.status !== null && u.status !== 1,
          via: 'wecom-sync',
        }),
      })
```
（`snapshotFromCasdoor` 行保持 `cas`——回退路径清理 PR 删。）

- [ ] **Step 5: 完成 Task 3 + Task 4 的类型检查与测试**

Run: `cd /Users/duo/mytechcode/platform-core/.claude/worktrees/identity-ports-p2c && pnpm -r typecheck`（或 `pnpm typecheck`，按根 `package.json` 实际脚本）
Expected: 0 errors。
Run: `cd apps/server && DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2c' pnpm exec vitest run src/routes/admin.test.ts src/loader.test.ts src/channel-address.test.ts src/org-directory.test.ts src/identity-links.test.ts`
Expected: 全 PASS。

- [ ] **Step 6: 提交**

```bash
git add apps/server/src/routes/admin.ts apps/server/src/routes/admin.test.ts apps/server/src/loader.ts apps/server/src/app.ts
git commit -m "feat(auth): 管理路由与装载端口改接 IdentityStore；平台超管只读保护"
```

---

### Task 5: 控制台用户页的平台超管标记（只读）

**Files:**
- Modify: `apps/web/src/lib/api.ts`
- Modify: `apps/web/src/pages/admin/Users.tsx`
- Test: `apps/web/src/pages/admin/Users.test.tsx`

- [ ] **Step 1: 加失败测试（红）**

`apps/web/src/pages/admin/Users.test.tsx` 末尾加：
```ts
describe('平台超管只读标记（ADR §4.4）', () => {
  it('isPlatformAdmin=true 的行带「平台超管」标记，启用开关禁用', async () => {
    const { listAdminUsers } = await import('../../lib/api')
    vi.mocked(listAdminUsers).mockResolvedValueOnce({
      users: [
        { name: 'root', displayName: 'Root', isForbidden: false, isPlatformAdmin: true },
        { name: 'alice', displayName: 'Alice', isForbidden: false, isPlatformAdmin: false },
      ],
    })
    render(
      <AntdApp>
        <MemoryRouter>
          <Routes>
            <Route path="/" element={<Outlet context={ctx} />}>
              <Route index element={<UsersPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </AntdApp>,
    )
    expect(await screen.findByText('平台超管')).toBeInTheDocument()
    const switches = screen.getAllByRole('switch')
    expect(switches[0]).toBeDisabled()
    expect(switches[1]).not.toBeDisabled()
  })
})
```
Run: `pnpm --filter @platform/web exec vitest run src/pages/admin/Users.test.tsx`
Expected: FAIL（无「平台超管」文案）。

- [ ] **Step 2: 改 `api.ts`**

```ts
export interface AdminUser {
  name: string
  displayName: string
  isForbidden: boolean
  /** 平台超管标记（ADR §4.4）：可见但只读；casdoor 源下后端恒回 false */
  isPlatformAdmin?: boolean
}
```

- [ ] **Step 3: 改 `Users.tsx`**

- antd import 加 `Tag`。
- 用户名列：
  ```ts
      {
        title: '用户名',
        dataIndex: 'name',
        key: 'name',
        render: (v: string, u: AdminUser) => (
          <Space size={6}>
            {v}
            {/* 平台超管（ADR §4.4）：可见但只读；casdoor 源下后端恒回 false，界面不变 */}
            {u.isPlatformAdmin && <Tag color="gold" style={{ marginInlineEnd: 0 }}>平台超管</Tag>}
          </Space>
        ),
      },
  ```
- `Switch` 加 `disabled={u.isPlatformAdmin}`。
- Dropdown 菜单项：
  ```ts
                  { key: 'reset', label: '重置密码', disabled: u.isPlatformAdmin },
                  { key: 'delete', label: '删除成员', danger: true, disabled: self || u.isPlatformAdmin },
  ```

- [ ] **Step 4: 跑测试确认全绿**

Run: `pnpm --filter @platform/web exec vitest run src/pages/admin/Users.test.tsx`
Expected: PASS（若 antd Switch 的禁用态不是 `disabled` 属性而是 class，改用 `expect(switches[0]).toHaveClass('ant-switch-disabled')` 并重跑）。

- [ ] **Step 5: 提交**

```bash
git add apps/web/src/lib/api.ts apps/web/src/pages/admin/Users.tsx apps/web/src/pages/admin/Users.test.tsx
git commit -m "feat(auth): 控制台成员页展示平台超管标记并设该行只读"
```

---

### Task 6: 全量验证（含守卫与变异）

- [ ] **Step 1: 全量测试（专属库）**

Run:
```bash
cd /Users/duo/mytechcode/platform-core/.claude/worktrees/identity-ports-p2c
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2c' pnpm test
```
Expected: 全绿。若遇已知负载敏感偶发（`auth-wecom.test.ts` 限速 / `loader.test.ts` 退避），单跑该包复验并在 PR 描述里记录。

- [ ] **Step 2: 类型 / 门禁 / 构建**

Run（按根 `package.json` 与 CI 的实际命令）：
- `pnpm typecheck`
- `node scripts/lint-architecture.mjs`（B1/B2/B8）
- `node scripts/check-env-example.mjs`（B9，本 PR 未加 env，应绿）
- `bash scripts/check-dev-discipline.sh origin/main HEAD`
- `pnpm --filter @platform/web build`（或根 build）
- 其它守卫按 `.github/workflows/ci.yml` 的 unit/gates/web/smoke 阶段逐条对齐跑。

- [ ] **Step 3: 变异验证（保护与端口有牙）**

逐一临时改坏 → 跑对应测试确认红 → `git checkout` 还原：
1. 删 `PATCH /users/:name` 的 `targetIsPlatformAdmin` 检查 → 超管用例红（PATCH 那一步返回 200）。
2. 把 `includesPlatformAdmin` 改成 `return false` → 超管用例红（改角色成员返回 200）。
3. `GET /users` 投影去掉 `isPlatformAdmin` → 「GET /users 带平台超管标记」红。
4. `scope-holders.ts` 里把 `grants.map(...)` 改成 `grants` 直接传给 `collectHolders`（形状不对）→ `channel-address.test.ts` 的 `resolveScopeHolders` 用例红（`resources` 缺失 ⇒ 持有者为空）。
5. `channel-address.ts` 里把 `listUsers` 的 `isForbidden` 读成恒 false → 部门展开 `excluded` 断言红。

记录每条的红输出摘要。

- [ ] **Step 4: 自审 + PR**

按仓库约定推分支、开 PR：
- 标题：`feat(auth): 管理路由与其余端口改接 IdentityStore（身份自持 P2c）`
- Body 写 `Closes #3283`；说明范围、明确留下的 PR3/清理项、`GET /users` 形状变化、验证结果（含变异与全量测试）；**不得出现指向 #3240 的 Closes/Fixes/Resolves**。
- 等 CI 全绿后**停下请示用户合并**（合并 main 会触发山海客户生产自动部署）。

## 执行订正（2026-12-17）

- **Task 1/2 改端口参数后，§5.2 的两个脚本一起编译不过**：`scripts/notify-preflight.mjs` 与 `scripts/notify-worker.mjs`（PR3 范围）直接调 `createScopeHolderResolver` / `createChannelAddressResolver`，`pnpm run typecheck:scripts` 报 TS2345/TS2741/TS2353。为不让中间态类型不过，两处各包一层 `CasdoorIdentityStore` 适配器（`(org) => new CasdoorIdentityStore(new CasdoorClient(...))`），行为与改前逐字一致；脚本整体改接仍归 PR3。随 Task 3+4 一起提交。

## 做完之后（不在本 PR）

- PR3：平台源订阅语义（loader 订阅源 + 平台源下不供给权限码）、管理面变化只在 platform 模式生效（§6-1/2/5/6/7：去掉建号与改密、删角色更严格、平台专属码授予改命令、订阅发放改命令）。
- PR4：导入比对工具 + `platform-admin.mjs` 命令；切换；清理 PR（删适配器、`casdoor` 依赖、回退路径、集成探针条目、loader 供给整段、管理路由的 Casdoor 工厂）。
