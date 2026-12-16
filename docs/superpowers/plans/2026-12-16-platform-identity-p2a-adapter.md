# 平台自持身份与权限 · P2a（Casdoor 适配器、身份源开关、存储工厂——不接线）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交出 `IdentityStore` 的 Casdoor 适配器、身份源开关的解析、按身份源装配存储的工厂——三者都不接线，合并后现网行为逐字不变。

**Architecture:** 适配器住 `packages/auth-core`（B2：动 Casdoor 账号与授权的代码只许出现在这个包），只做形状翻译，经桶文件导出；开关解析与装配工厂住宿主 `apps/server/src/identity/`。这是 ADR §10 里 PR2 的第一步。

**Tech Stack:** TypeScript（ESM、strict）、vitest；适配器的测试用仓里现成的 `MockCasdoor`（真机形状替身）配真 `CasdoorClient`。全程不需要数据库。

**设计的事实源：** `docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md`（下称 ADR，已定；§4.1 有一条 2026-12-16 的订正注记）。umbrella issue：#3240。

**这份计划是怎么来的：** 先按 TDD 实现，再把最终文件用脚本原样抽进本文件——代码块不是手抄的，各步骤的 Expected 行也是实际跑出来的输出。

## PR2 为什么拆成三步

ADR 把 PR2 写成一个：适配器、开关、15 个调用点改接、惰性守卫。真读了一遍调用点之后拆成三步，每一步合并后行为逐字不变：

| 步 | 内容 | 风险 |
|---|---|---|
| **2a（本计划）** | 适配器 + 开关解析 + 装配工厂，全部不接线 | 零：没有调用方 |
| 2b | 开关进配置；登录 / 会话刷新 / 个人 Key / 渠道 C / 公众号正式态改接 `resolveIdentity`；端到端惰性守卫 | 高：直接碰鉴权链路，单独落地才好归因 |
| 2c | 管理路由与其余端口（身份绑定、收件人解析、权限码持有者、组织目录、装载器的 userStatus）改接 | 中 |

**与 ADR 文字的一处出入（已写进 ADR §4.1 的订正注记）：** ADR 原先写适配器放宿主目录，但 B2 的机械判据是「import 说明符含 `casdoor` 的只许出现在 `packages/auth-core/**`」（`scripts/lint-architecture.mjs`）——宿主一 import 它就红。适配器动的正是 Casdoor 的账号与授权，归 auth-core 才是 B2 的本意，所以改落 `packages/auth-core/src/casdoor-identity-store.ts`。

## Global Constraints

- **本 PR 不接线。** 新代码没有任何生产调用方；开关还没进配置（`loadConfig` 不读它），也没有人调工厂。合并 main 约 15 分钟后自动部署到山海客户生产，行为逐字不变。
- **B2**：动 Casdoor 的代码只许在 `packages/auth-core`；`@platform/auth-core` 只许 `apps/server` 引。判据是 import 说明符的字面量——把适配器放宿主、哪怕只是 import 路径里带 `casdoor` 四个字，`lint-architecture` 都会红。
- **桶文件** `packages/auth-core/src/public.ts`：值导出清单里绝不混入 interface / type；类型只能走 `export type { … }`。改完桶文件要真加载一次（护栏测试 + 从宿主 `import` 一次）。
- **适配器只做形状翻译。** users / roles 数组原样带走（全形 `org/name` 与短名并存是历史数据的现状），不过滤、不排序、不去重；`isPlatformAdmin` 恒为 false。这两条是「未切换行为不变」的结构保证。
- **测试文件也纳入 `tsc`**（两个包的 tsconfig 都是 `include: ["src"]`）——测试里的类型错会让 CI 的 `pnpm typecheck` 红。
- **提交**：Conventional Commits `<type>(<scope>): <一句话>`（scope 只写一个）；不写 `--no-verify`；不删改钩子自动加的 `X-Orca-*` / `X-Agent-Session` / `X-Issue` trailer。提交信息的正文写 `Part of #3240`。
- **issue 关联**：PR body 写 `Closes #<本 PR 自己的 issue>`（Task 0 Step 4 建）。umbrella #3240 要保持 open——PR body 与提交信息里都不要出现 `Closes` / `Fixes` / `Resolves` 紧跟 `#3240`。
- **分支名**：固定 `feat/identity-adapter-p2a`，不带 issue 编号。在 Orca 工作树里做时 linkedIssue 要么不设、要么设成本 PR 的 issue（提交钩子盖的 `X-Issue` 必须与 body 的 `Closes #N` 一致）。
- **合并**：只等 CI 全绿，且合并前要用户点头。
- **工作区**：路径只用 ASCII（中文路径会让 vitest 出问题）。用 `git worktree add -b <分支> <路径> origin/main` 建出来的分支会默认跟踪 `origin/main`——先 `git branch --unset-upstream`，推送时显式写 `git push -u origin <分支>`。

---

### Task 0: 工作区、依赖、专属测试库与本 PR 的 issue

**Files:** 无代码改动。

- [ ] **Step 1: 建隔离工作区**

按 `superpowers:using-git-worktrees` 的做法，从最新的 `origin/main` 建分支 `feat/identity-adapter-p2a` 的隔离工作区（路径只用 ASCII），然后：

```bash
git fetch origin main
git branch --unset-upstream   # 上一步若让分支跟踪了 origin/main，先解掉，免得误推 main
pnpm install --frozen-lockfile
```

Expected: 依赖安装成功（本机约 6 秒）；`git rev-parse --abbrev-ref @{u}` 报「no upstream」。

- [ ] **Step 2: 建专属测试库**

本 PR 新增的用例都不需要数据库；专属库只给最后的全量测试用（别的包有挂真 PG 的用例）。

```bash
PGPASSWORD=platform psql -h 127.0.0.1 -U platform -d postgres -At \
  -c "select 'drop database if exists ' || quote_ident(datname) || ';' from pg_database where datname like 'platform\\_identity\\_p2a\\_%'" \
  | PGPASSWORD=platform psql -h 127.0.0.1 -U platform -d postgres -f -
PGPASSWORD=platform psql -h 127.0.0.1 -U platform -d postgres \
  -c "drop database if exists platform_identity_p2a" \
  -c "create database platform_identity_p2a"
```

Expected: 第一段无输出（第一次没有派生库）；第二段末尾 `DROP DATABASE`、`CREATE DATABASE` 各一行。

> 说明：本机 `127.0.0.1:5432` 上是 Homebrew 原生 PostgreSQL，账号与口令都是 `platform`（与 CI 的 service 同款缺省）。

- [ ] **Step 3: 建本 PR 的 issue（feat 类 PR 必须有）**

```bash
gh issue create \
  --title "feat(identity): Casdoor 身份存储适配器、身份源开关解析与存储工厂（身份自持 P2a，不接线）" \
  --body "umbrella #3240 的 PR2 第一步（2a）。按 ADR §4.1 落三样：IdentityStore 的 Casdoor 适配器、PLATFORM_IDENTITY_SOURCE 的解析、按身份源装配存储的工厂；各自带单测，另有一条「同一份 Casdoor 数据上新旧算法逐值一致」的对拍测试。不接线：没有任何调用方，合并后现网行为不变。PR2 的后两步（2b 鉴权链路改接、2c 管理路由与其余端口改接）另开 issue。"
```

Expected: 打印新 issue 的 URL（这次是 #3257）。编号记作 **ISSUE**，Task 5 要用——每条命令是独立的 shell，变量不跨步骤保留，到时直接写数字。

---

### Task 1: 身份源开关的解析（宿主，纯函数）

**Files:**
- Create: `apps/server/src/identity/identity-source.ts`
- Create: `apps/server/src/identity/identity-source.test.ts`

**Interfaces:**
- Produces: `type IdentitySource = 'casdoor' | 'platform'`；`resolveIdentitySource(raw: string | undefined): IdentitySource`。Task 3 的工厂吃它。

- [ ] **Step 1: 写失败的测试**

Create `apps/server/src/identity/identity-source.test.ts`:

```ts
// identity-source.test.ts — 身份源开关的解析（ADR 2026-12-16-platform-identity-self-hosted-design §8.1）。不需要数据库。
import { describe, expect, it } from 'vitest'
import { resolveIdentitySource } from './identity-source'

describe('resolveIdentitySource', () => {
  it('只有显式写 platform 才是 platform', () => {
    expect(resolveIdentitySource('platform')).toBe('platform')
  })

  it('未设置 → casdoor（漏配走老路，不会悄悄切到新库）', () => {
    expect(resolveIdentitySource(undefined)).toBe('casdoor')
  })

  it('非法值一律按 casdoor：空串、大小写或空白变体、相近的词都不认', () => {
    for (const raw of ['', 'casdoor', 'PLATFORM', 'Platform', ' platform ', 'platform ', 'pg', 'plat form', '数据库']) {
      expect(resolveIdentitySource(raw)).toBe('casdoor')
    }
  })
})
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `pnpm --filter @platform/server exec vitest run src/identity/identity-source.test.ts`
Expected: FAIL，`Test Files  1 failed (1)`、`Tests  no tests`，报错形如 `Error: Failed to load url ./identity-source (resolved id: ./identity-source) in …/identity-source.test.ts. Does the file exist?`。

- [ ] **Step 3: 实现**

Create `apps/server/src/identity/identity-source.ts`:

```ts
// identity-source.ts — 身份源开关 PLATFORM_IDENTITY_SOURCE 的解析（ADR 2026-12-16-platform-identity-self-hosted-design §8.1）。
//
// 取值 casdoor | platform。**未设或非法一律按 casdoor**：漏配时走老路，不会悄悄切到新库。
// 与 subscription-source.ts 的 resolveSubscriptionSource 同一句口径（fail-closed）——
// 那边的理由在这里同样成立：默认值必须站在「今天还在跑」的那一侧。
//
// 开关怎么读、怎么打印、怎么交给工厂，是宿主装配（app.ts）的事；本文件只回答「这个原始值算哪个源」。
export type IdentitySource = 'casdoor' | 'platform'

export function resolveIdentitySource(raw: string | undefined): IdentitySource {
  return raw === 'platform' ? 'platform' : 'casdoor'
}
```

- [ ] **Step 4: 跑测试，确认通过**

Run（同 Step 2 的命令）
Expected: PASS，3 个用例全过。

- [ ] **Step 5: 类型检查并提交**

```bash
pnpm --filter @platform/server typecheck
git add apps/server/src/identity/identity-source.ts apps/server/src/identity/identity-source.test.ts
git commit -m "feat(auth): 身份源开关 PLATFORM_IDENTITY_SOURCE 的解析（未设或非法一律 casdoor）" -m "Part of #3240"
```

Expected: tsc 无输出；提交成功。

---

### Task 2: `CasdoorIdentityStore`（auth-core）——适配器、桶文件导出、对拍

**Files:**
- Create: `packages/auth-core/src/casdoor-identity-store.ts`
- Create: `packages/auth-core/src/casdoor-identity-store.test.ts`
- Modify: `packages/auth-core/src/public.ts`（文件末尾追加导出）
- Modify: `packages/auth-core/src/public.test.ts`（桶文件护栏补一条断言）
- Modify: `packages/auth-core/src/identity-store.test.ts`（「类型不在桶里」的清单补一个名字）

**Interfaces:**
- Consumes: PR1 的 `IdentityStore` / `IdentityAccount` / `IdentityRole` / `IdentityGrant` / `CreateAccountInput`；既有的 `CasdoorClient`、`effectiveScopes`、`MockCasdoor`。
- Produces: `type CasdoorIdentityClient = Pick<CasdoorClient, 16 个方法>`（适配器需要的 Casdoor 能力；真 `CasdoorClient` 结构上满足，测试好造形状）；`class CasdoorIdentityStore implements IdentityStore`，构造 `new CasdoorIdentityStore(client: CasdoorIdentityClient)`。两者都经桶文件导出，Task 3 的工厂从 `@platform/auth-core` 引。
- 适配器方法 → 客户端方法的对应：`getUser` / `verifyPassword` / `listUsers` / `listRoles` 同名；`findAccountByWecom` = `getUser(userid)`；`getGrants` = `getPermissions()` 按码展开；`createUser` 按带不带企微 ID 分流到 `ensureWecomUser` / `ensureUser`；`setUserForbidden` / `deleteUser` / `createRole` / `deleteRole` / `setRoleMembers` 同名；`grantToUser` / `revokeFromUser` / `grantToRole` / `revokeFromRole` → `grantPermissionToUser` / `revokePermissionFromUser` / `grantPermissionToRole` / `revokePermissionFromRole`。

- [ ] **Step 1: 写测试（整份）**

Create `packages/auth-core/src/casdoor-identity-store.test.ts`。五组：读的委托关系（桩）、读的映射与语义（真机形状替身）、写的委托关系、写的效果、对拍。

```ts
// casdoor-identity-store.test.ts — CasdoorIdentityStore 的行为（ADR 2026-12-16-platform-identity-self-hosted-design §4.1.1、§8.1）。
//
// 两层证据，缺一不可：
//  · 委托关系（桩客户端）：适配器的每个方法落到 CasdoorClient 的哪个方法、参数是否原样透传；
//  · 映射与语义（MockCasdoor 真机形状替身 + 真 CasdoorClient）：账号 / 角色 / 授权怎么从 Casdoor 的形状
//    投影成 IdentityStore 的形状，以及「只有真不存在才返回 null、故障抛错」的契约。
// 不需要数据库。
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { CasdoorClient, effectiveScopes, scopesFor } from './public'
import { MockCasdoor } from './test-util/mock-casdoor'
import { CasdoorIdentityStore } from './casdoor-identity-store'

const ORG = 'acme'

/**
 * 桩客户端：只记录调用、返回预设值——测「委托给谁、参数是否原样」。
 * 字段名用 CasdoorClient 的方法名，这样「适配器方法 → 客户端方法」的对应关系在断言里一目了然。
 */
function stubClient() {
  return {
    verifyPassword: vi.fn(async (_username: string, _password: string) => ({ name: 'alice' })),
    getUser: vi.fn(async (_name: string) => ({
      name: 'alice', roles: ['ops'], displayName: '爱丽丝', isAdmin: false, isForbidden: false,
    })),
    getPermissions: vi.fn(async () => [
      { users: ['alice'], roles: ['ops'], resources: ['ticket:view', 'ticket:edit'] },
      { users: ['carol'], roles: [], resources: [] },
    ]),
    listUsers: vi.fn(async () => [
      { name: 'alice', displayName: '爱丽丝', isForbidden: false, groups: ['acme/dev'], roles: [] },
      { name: 'bob', displayName: 'bob', isForbidden: true, groups: [], roles: [] },
    ]),
    listRoles: vi.fn(async () => [{ name: 'ops', displayName: '运营', users: ['acme/alice', 'bob'] }]),
    ensureUser: vi.fn(async (_name: string) => {}),
    ensureWecomUser: vi.fn(async (_name: string, _opts: { wecom: string; displayName?: string | null; forbidden?: boolean }) => {}),
    setRoleMembers: vi.fn(async (_name: string, _users: ReadonlyArray<string>) => {}),
    grantPermissionToRole: vi.fn(async (_code: string, _role: string) => {}),
    revokePermissionFromRole: vi.fn(async (_code: string, _role: string) => {}),
    createRole: vi.fn(async (_input: { name: string; displayName?: string }) => {}),
    deleteRole: vi.fn(async (_name: string) => {}),
    setUserForbidden: vi.fn(async (_name: string, _forbidden: boolean) => {}),
    deleteUser: vi.fn(async (_name: string) => {}),
    grantPermissionToUser: vi.fn(async (_code: string, _user: string) => {}),
    revokePermissionFromUser: vi.fn(async (_code: string, _user: string) => {}),
  }
}

function clientFor(mock: MockCasdoor, org: string = ORG): CasdoorClient {
  return new CasdoorClient({
    origin: mock.origin, clientId: 'test-client', clientSecret: '', org,
    adminUser: 'admin', adminPwd: 'pw',
  })
}

/**
 * 真机形状的种子（与 pat-auth.test.ts 同款约定）。三个账号各代表一种形态：
 * alice 有角色与显示名；bob 被禁用；carol 的角色是 `org/角色` 全形（历史数据两种形态并存）。
 * 权限三条：一条记录带两个码、一条只挂角色、一条没有码（不该产出任何授权行）。
 */
function seed(): MockCasdoor {
  return new MockCasdoor({
    users: [
      { name: 'alice', password: 'pw', owner: ORG, roles: ['ops'], displayName: '爱丽丝' },
      { name: 'bob', password: 'pw', owner: ORG, isForbidden: true },
      { name: 'carol', password: 'pw', owner: ORG, roles: [`${ORG}/finance`] },
    ],
    perms: [
      { owner: ORG, name: 'p-view', users: ['alice'], roles: ['ops'], resources: ['ticket:view', 'ticket:edit'] },
      { owner: ORG, name: 'p-admin', users: [], roles: [`${ORG}/finance`], resources: ['ticket:admin'] },
      { owner: ORG, name: 'p-empty', users: ['carol'], resources: [] },
    ],
    roles: [
      { owner: ORG, name: 'ops', displayName: '运营', users: [`${ORG}/alice`, 'bob'] },
      { owner: ORG, name: 'finance', displayName: '财务', users: [] },
    ],
  })
}

describe('CasdoorIdentityStore：读（委托关系）', () => {
  it('getUser 落到客户端 getUser；名字原样透传', async () => {
    const client = stubClient()
    const store = new CasdoorIdentityStore(client)
    expect(await store.getUser('alice')).toEqual({
      name: 'alice', displayName: '爱丽丝', roles: ['ops'], isForbidden: false, isPlatformAdmin: false, wecomUserId: null,
    })
    expect(client.getUser).toHaveBeenCalledTimes(1)
    expect(client.getUser).toHaveBeenCalledWith('alice')
  })

  it('isAdmin 不是平台超管：Casdoor 那边没有这个概念，适配器里恒为 false（未切换时惰性的结构保证）', async () => {
    const client = stubClient()
    client.getUser.mockResolvedValue({ name: 'root', roles: [], displayName: 'root', isAdmin: true, isForbidden: false })
    expect((await new CasdoorIdentityStore(client).getUser('root'))?.isPlatformAdmin).toBe(false)
  })

  it('findAccountByWecom 就是按账号名查：Casdoor 适配器里没有企微 ID 这一维', async () => {
    const client = stubClient()
    const store = new CasdoorIdentityStore(client)
    expect(await store.findAccountByWecom('wx-alice')).toEqual(await store.getUser('wx-alice'))
    expect(client.getUser).toHaveBeenCalledTimes(2)
    expect(client.getUser).toHaveBeenNthCalledWith(1, 'wx-alice')
    expect(client.getUser).toHaveBeenNthCalledWith(2, 'wx-alice')
  })

  it('listUsers 去掉 groups、补两个恒定字段；listRoles 原样透传', async () => {
    const client = stubClient()
    const store = new CasdoorIdentityStore(client)
    expect(await store.listUsers()).toEqual([
      { name: 'alice', displayName: '爱丽丝', roles: [], isForbidden: false, isPlatformAdmin: false, wecomUserId: null },
      { name: 'bob', displayName: 'bob', roles: [], isForbidden: true, isPlatformAdmin: false, wecomUserId: null },
    ])
    expect(await store.listRoles()).toEqual([{ name: 'ops', displayName: '运营', users: ['acme/alice', 'bob'] }])
  })

  it('getGrants：一条权限记录里有几个码就展开成几行，users / roles 原样带走；没有码的记录不产行', async () => {
    const client = stubClient()
    const store = new CasdoorIdentityStore(client)
    expect(await store.getGrants()).toEqual([
      { code: 'ticket:view', users: ['alice'], roles: ['ops'] },
      { code: 'ticket:edit', users: ['alice'], roles: ['ops'] },
    ])
  })

  it('verifyPassword 落到客户端 verifyPassword，返回值原样透传', async () => {
    const client = stubClient()
    const store = new CasdoorIdentityStore(client)
    expect(await store.verifyPassword('alice', 'pw')).toEqual({ name: 'alice' })
    expect(client.verifyPassword).toHaveBeenCalledTimes(1)
    expect(client.verifyPassword).toHaveBeenCalledWith('alice', 'pw')
  })
})

describe('CasdoorIdentityStore：读（真机形状替身）', () => {
  let mock: MockCasdoor
  let client: CasdoorClient
  let store: CasdoorIdentityStore

  beforeAll(async () => {
    mock = seed()
    await mock.start()
    client = clientFor(mock)
    store = new CasdoorIdentityStore(client)
  })
  afterAll(async () => {
    await mock.stop()
  })

  it('getUser：有显示名的照搬；没显示名的用账号名；被禁用的带标记；不存在的返回 null', async () => {
    expect(await store.getUser('alice')).toEqual({
      name: 'alice', displayName: '爱丽丝', roles: ['ops'], isForbidden: false, isPlatformAdmin: false, wecomUserId: null,
    })
    expect(await store.getUser('bob')).toMatchObject({ name: 'bob', displayName: 'bob', isForbidden: true })
    expect(await store.getUser('nobody')).toBeNull()
  })

  it('getUser：上游报错时抛，不折成 null（折成 null 会让调用方误判「账号没了」而清会话）', async () => {
    mock.setGetUserFault('error')
    try {
      await expect(store.getUser('alice')).rejects.toThrow(/casdoor get-user/)
    } finally {
      mock.setGetUserFault('off')
    }
    expect(await store.getUser('alice')).not.toBeNull()
  })

  it('listUsers / listRoles：条数、顺序与原始客户端一致', async () => {
    const [rawUsers, users, rawRoles, roles] = await Promise.all([
      client.listUsers(), store.listUsers(), client.listRoles(), store.listRoles(),
    ])
    expect(users.map((u) => u.name)).toEqual(rawUsers.map((u) => u.name))
    expect(roles).toEqual(rawRoles)
  })

  it('getGrants：按码展开，顺序随权限记录；只挂角色的那条带着全形角色名', async () => {
    expect(await store.getGrants()).toEqual([
      { code: 'ticket:view', users: ['alice'], roles: ['ops'] },
      { code: 'ticket:edit', users: ['alice'], roles: ['ops'] },
      { code: 'ticket:admin', users: [], roles: [`${ORG}/finance`] },
    ])
  })

  it('verifyPassword：口令对 → { name }；口令错 → null', async () => {
    expect(await store.verifyPassword('alice', 'pw')).toEqual({ name: 'alice' })
    expect(await store.verifyPassword('alice', 'wrong')).toBeNull()
  })
})

describe('CasdoorIdentityStore：写（委托关系）', () => {
  it('createUser 不带企微 ID → ensureUser(name)：JIT 自动建号的最小账号', async () => {
    const client = stubClient()
    await new CasdoorIdentityStore(client).createUser({ name: 'dave', via: 'wecom-jit' })
    expect(client.ensureUser).toHaveBeenCalledTimes(1)
    expect(client.ensureUser).toHaveBeenCalledWith('dave')
    expect(client.ensureWecomUser).not.toHaveBeenCalled()
  })

  it('createUser 带企微 ID → ensureWecomUser(name, { wecom, displayName, forbidden })：通讯录同步建号', async () => {
    const client = stubClient()
    await new CasdoorIdentityStore(client)
      .createUser({ name: 'erin', displayName: '王五', wecomUserId: 'wx-erin', isForbidden: true, via: 'wecom-sync' })
    expect(client.ensureWecomUser).toHaveBeenCalledTimes(1)
    expect(client.ensureWecomUser).toHaveBeenCalledWith('erin', { wecom: 'wx-erin', displayName: '王五', forbidden: true })
    expect(client.ensureUser).not.toHaveBeenCalled()
  })

  it('十个写方法逐个落到对应的客户端方法，参数原样透传', async () => {
    const client = stubClient()
    const store = new CasdoorIdentityStore(client)
    await store.setUserForbidden('bob', true)
    await store.deleteUser('carol')
    await store.createRole({ name: 'auditors', displayName: '审计' })
    await store.deleteRole('auditors')
    await store.setRoleMembers('ops', ['alice', 'bob'])
    await store.grantToUser('ticket:view', 'dave')
    await store.revokeFromUser('ticket:view', 'dave')
    await store.grantToRole('ticket:edit', 'finance')
    await store.revokeFromRole('ticket:edit', 'finance')

    expect(client.setUserForbidden).toHaveBeenCalledWith('bob', true)
    expect(client.deleteUser).toHaveBeenCalledWith('carol')
    expect(client.createRole).toHaveBeenCalledWith({ name: 'auditors', displayName: '审计' })
    expect(client.deleteRole).toHaveBeenCalledWith('auditors')
    expect(client.setRoleMembers).toHaveBeenCalledWith('ops', ['alice', 'bob'])
    expect(client.grantPermissionToUser).toHaveBeenCalledWith('ticket:view', 'dave')
    expect(client.revokePermissionFromUser).toHaveBeenCalledWith('ticket:view', 'dave')
    expect(client.grantPermissionToRole).toHaveBeenCalledWith('ticket:edit', 'finance')
    expect(client.revokePermissionFromRole).toHaveBeenCalledWith('ticket:edit', 'finance')
  })
})

describe('CasdoorIdentityStore：写（真机形状替身）', () => {
  let mock: MockCasdoor
  let store: CasdoorIdentityStore

  beforeAll(async () => {
    mock = seed()
    await mock.start()
    store = new CasdoorIdentityStore(clientFor(mock))
  })
  afterAll(async () => {
    await mock.stop()
  })

  it('createUser 不带企微 ID：建出的号显示名就是账号名', async () => {
    await store.createUser({ name: 'dave', via: 'wecom-jit' })
    expect(await store.getUser('dave')).toMatchObject({ name: 'dave', displayName: 'dave', isForbidden: false })
    expect(mock.addUserCalls.at(-1)).toMatchObject({ owner: ORG, name: 'dave', displayName: 'dave' })
  })

  it('createUser 带企微 ID：企微字段与禁用态写进去，写后回读通过', async () => {
    await store.createUser({ name: 'erin', displayName: '王五', wecomUserId: 'wx-erin', isForbidden: true, via: 'wecom-sync' })
    expect(mock.userIn(ORG, 'erin')).toMatchObject({ displayName: '王五', wecom: 'wx-erin', isForbidden: true })
    expect(await store.getUser('erin')).toMatchObject({ isForbidden: true })
  })

  it('setUserForbidden / deleteUser：效果读得回来', async () => {
    await store.setUserForbidden('bob', false)
    expect((await store.getUser('bob'))?.isForbidden).toBe(false)
    await store.setUserForbidden('alice', true)
    expect((await store.getUser('alice'))?.isForbidden).toBe(true)
    await store.deleteUser('carol')
    expect(await store.getUser('carol')).toBeNull()
    expect(mock.deleteUserCalls).toContainEqual({ owner: ORG, name: 'carol' })
  })

  it('角色：建、改成员、删', async () => {
    await store.createRole({ name: 'auditors', displayName: '审计' })
    expect(await store.listRoles()).toContainEqual({ name: 'auditors', displayName: '审计', users: [] })
    await store.setRoleMembers('finance', ['alice'])
    expect((await store.listRoles()).find((r) => r.name === 'finance')?.users).toEqual([`${ORG}/alice`])
    await store.deleteRole('auditors')
    expect((await store.listRoles()).some((r) => r.name === 'auditors')).toBe(false)
  })

  it('授权：对账号、对角色各授一次再收回，读回来与期望一致', async () => {
    await store.grantToUser('ticket:admin', 'alice')
    expect((await store.getGrants()).find((g) => g.code === 'ticket:admin')?.users).toEqual([`${ORG}/alice`])
    await store.revokeFromUser('ticket:admin', 'alice')
    expect((await store.getGrants()).find((g) => g.code === 'ticket:admin')?.users).toEqual([])

    await store.grantToRole('ticket:view', 'finance')
    expect((await store.getGrants()).find((g) => g.code === 'ticket:view')?.roles).toEqual(['ops', `${ORG}/finance`])
    await store.revokeFromRole('ticket:view', 'finance')
    expect((await store.getGrants()).find((g) => g.code === 'ticket:view')?.roles).toEqual(['ops'])
  })
})

describe('惰性的结构保证：同一份 Casdoor 数据，经适配器算出的权限与旧算法逐值一致', () => {
  const universe = ['tenant:admin', 'ticket:view', 'ticket:edit', 'ticket:admin']

  it('每个账号：scopesFor(适配器的账号与授权) ≡ effectiveScopes(原始客户端的用户与权限)', async () => {
    const mock = seed()
    await mock.start()
    try {
      const client = clientFor(mock)
      const store = new CasdoorIdentityStore(client)
      const grants = await store.getGrants()
      const names = (await client.listUsers()).map((u) => u.name)
      expect(names).toEqual(['alice', 'bob', 'carol']) // 自证：样本确实是三个，不是空转
      const legacyPerms = await client.getPermissions()
      for (const name of names) {
        const [rawUser, account] = await Promise.all([client.getUser(name), store.getUser(name)])
        if (rawUser === null || account === null) {
          // 两边对「存不存在」的判断必须一致：要么都查到，要么都没查到
          expect(rawUser).toBe(account)
          continue
        }
        const legacy = effectiveScopes(name, rawUser.roles ?? [], legacyPerms)
        expect(scopesFor(account, account.roles, grants, universe)).toEqual(legacy)
      }
    } finally {
      await mock.stop()
    }
  })

  it('具体值也钉一遍（免得上面的等式两边一起错）：直挂、角色全形、没有授权三种形态', async () => {
    const mock = seed()
    await mock.start()
    try {
      const store = new CasdoorIdentityStore(clientFor(mock))
      const grants = await store.getGrants()
      const scopesOf = async (name: string): Promise<string[]> => {
        const account = await store.getUser(name)
        if (account === null) throw new Error(`样本账号 ${name} 查不到`)
        return scopesFor(account, account.roles, grants, universe)
      }
      expect(await scopesOf('alice')).toEqual(['ticket:edit', 'ticket:view']) // 直挂 + 角色 ops
      expect(await scopesOf('carol')).toEqual(['ticket:admin']) // 角色是 acme/finance 全形
      expect(await scopesOf('bob')).toEqual([]) // 谁也没授
    } finally {
      await mock.stop()
    }
  })
})
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `pnpm --filter @platform/auth-core exec vitest run src/casdoor-identity-store.test.ts`
Expected: FAIL，`Test Files  1 failed (1)`、`Tests  no tests`，报错形如 `Error: Failed to load url ./casdoor-identity-store (resolved id: ./casdoor-identity-store) in …/casdoor-identity-store.test.ts. Does the file exist?`。

- [ ] **Step 3: 实现适配器**

Create `packages/auth-core/src/casdoor-identity-store.ts`（**必须在这个目录**：放宿主会撞 B2，见 Step 7）:

```ts
// casdoor-identity-store.ts — IdentityStore 的 Casdoor 适配器（ADR 2026-12-16-platform-identity-self-hosted-design §4.1、§4.1.1）。
//
// 为什么住在 auth-core 而不是宿主：B2 的机械判据是「import 说明符含 casdoor 的只许出现在本包」
// （scripts/lint-architecture.mjs）——适配器动的是 Casdoor 的账号与授权，正是那条不变量要圈住的代码；
// 它也只依赖 CasdoorClient 的类型，不引数据库，与本包「无仓内依赖」的约束相容。
//
// 包住现有的 CasdoorClient，把它投影成 IdentityStore 的形状。**只在切换期存在**，清理 PR 删除。
//
// 两条铁律，改这个文件前先读：
//  ① 这里只做「形状翻译」，不做任何语义加工：users / roles 数组原样带走（全形 `org/name` 与短名
//     并存是历史数据的现状，短名/全形双认在 effectiveScopes 和管理路由里做），不过滤、不排序、不去重。
//     未切换时（身份源 = casdoor）所有调用点经本适配器拿到的，必须与此前直接拿 CasdoorClient 时逐值一致。
//  ② `isPlatformAdmin` 恒为 false：这个概念在 Casdoor 那边不存在。所以平台超管规则在未切换时
//     是惰性的——这是「未切换行为不变」的结构保证，不靠测试去兜。
//
// 契约（与 CasdoorClient.getUser 同款）：「真的不存在」返回 null；任何故障抛错。
//
// 唯一的调用方是宿主的装配工厂（apps/server/src/identity/identity-store-factory.ts），而那个工厂在本 PR 里
// 没有生产调用方（不接线）。
import type { CasdoorClient } from './casdoor-client'
import type {
  CreateAccountInput,
  IdentityAccount,
  IdentityGrant,
  IdentityRole,
  IdentityStore,
} from './identity-store'

/** 适配器需要的 Casdoor 能力：只声明用到的（真 CasdoorClient 结构上满足；测试好造形状） */
export type CasdoorIdentityClient = Pick<
  CasdoorClient,
  | 'verifyPassword'
  | 'getUser'
  | 'getPermissions'
  | 'ensureUser'
  | 'ensureWecomUser'
  | 'listUsers'
  | 'listRoles'
  | 'setRoleMembers'
  | 'grantPermissionToRole'
  | 'revokePermissionFromRole'
  | 'createRole'
  | 'deleteRole'
  | 'setUserForbidden'
  | 'deleteUser'
  | 'grantPermissionToUser'
  | 'revokePermissionFromUser'
>

export class CasdoorIdentityStore implements IdentityStore {
  readonly #client: CasdoorIdentityClient

  constructor(client: CasdoorIdentityClient) {
    this.#client = client
  }

  async getUser(name: string): Promise<IdentityAccount | null> {
    const u = await this.#client.getUser(name)
    if (u === null) return null
    return {
      name: u.name,
      displayName: u.displayName || u.name, // 与 CasdoorClient.listUsers 同一条兜底规则
      roles: u.roles ?? [],
      isForbidden: u.isForbidden,
      isPlatformAdmin: false,
      wecomUserId: null, // CasdoorClient 不投影企微字段；未切换时「账号名 = 企微 userid」
    }
  }

  /** 今天「账号名等于企微 userid」的行为（ADR §4.1.1） */
  findAccountByWecom(userid: string): Promise<IdentityAccount | null> {
    return this.getUser(userid)
  }

  async listUsers(): Promise<IdentityAccount[]> {
    const listed = await this.#client.listUsers()
    return listed.map((u) => ({
      name: u.name,
      displayName: u.displayName,
      roles: u.roles,
      isForbidden: u.isForbidden,
      isPlatformAdmin: false,
      wecomUserId: null,
    }))
  }

  listRoles(): Promise<IdentityRole[]> {
    return this.#client.listRoles()
  }

  /** 一条 Casdoor 权限记录可带多个码：按码展开成「一行一个码」，顺序随记录 */
  async getGrants(): Promise<IdentityGrant[]> {
    const perms = await this.#client.getPermissions()
    const grants: IdentityGrant[] = []
    for (const p of perms) {
      for (const code of p.resources ?? []) {
        grants.push({ code, users: p.users ?? [], roles: p.roles ?? [] })
      }
    }
    return grants
  }

  verifyPassword(username: string, password: string): Promise<{ name: string } | null> {
    return this.#client.verifyPassword(username, password)
  }

  /**
   * 建号。两种 Casdoor 建号路径按「带不带企微 ID」分流：
   *  · 带 → 通讯录同步的 ensureWecomUser（写企微字段、显示名、禁用态，写后回读）；
   *  · 不带 → JIT 自动建号的 ensureUser（最小账号，显示名就是账号名——Casdoor 这条路不收显示名与禁用态）。
   * 幂等由调用方保证（先 getUser 判存在）；两条路径自己处理 add 竞态。
   */
  createUser(input: CreateAccountInput): Promise<void> {
    if (input.wecomUserId !== undefined) {
      return this.#client.ensureWecomUser(input.name, {
        wecom: input.wecomUserId,
        displayName: input.displayName,
        forbidden: input.isForbidden,
      })
    }
    return this.#client.ensureUser(input.name)
  }

  setUserForbidden(name: string, forbidden: boolean): Promise<void> {
    return this.#client.setUserForbidden(name, forbidden)
  }

  deleteUser(name: string): Promise<void> {
    return this.#client.deleteUser(name)
  }

  createRole(input: { name: string; displayName?: string }): Promise<void> {
    return this.#client.createRole(input)
  }

  deleteRole(name: string): Promise<void> {
    return this.#client.deleteRole(name)
  }

  setRoleMembers(name: string, users: readonly string[]): Promise<void> {
    return this.#client.setRoleMembers(name, users)
  }

  grantToUser(code: string, user: string): Promise<void> {
    return this.#client.grantPermissionToUser(code, user)
  }

  revokeFromUser(code: string, user: string): Promise<void> {
    return this.#client.revokePermissionFromUser(code, user)
  }

  grantToRole(code: string, role: string): Promise<void> {
    return this.#client.grantPermissionToRole(code, role)
  }

  revokeFromRole(code: string, role: string): Promise<void> {
    return this.#client.revokePermissionFromRole(code, role)
  }
}
```

- [ ] **Step 4: 桶文件导出与护栏**

在 `packages/auth-core/src/public.ts` 的**文件末尾**追加：

```ts
export { CasdoorIdentityStore } from './casdoor-identity-store'
export type { CasdoorIdentityClient } from './casdoor-identity-store'
```

在 `packages/auth-core/src/public.test.ts` 的「桶文件运行时可加载（事故护栏）」用例里，`expect(typeof barrel.scopesFor).toBe('function')` 之后加：

```ts
    expect(typeof barrel.CasdoorIdentityStore).toBe('function')
```

在 `packages/auth-core/src/identity-store.test.ts` 的「接口在运行时没有重量」用例里，把 `'CasdoorIdentityClient'` 加进那张类型名清单（`'AccountSource'` 之后）。

- [ ] **Step 5: 跑测试，确认通过**

Run: `pnpm --filter @platform/auth-core exec vitest run src/casdoor-identity-store.test.ts src/public.test.ts src/identity-store.test.ts`
Expected: PASS，三个文件分别 21 / 6 / 1 个用例全过。

- [ ] **Step 6: 变异检查——确认对拍测试真会红**

对拍那两条一写就是绿的。先用 Write 工具把下面的脚本存到仓外的 `/tmp/mutate-parity.sh`，再 `bash /tmp/mutate-parity.sh`。它故意改坏适配器两处，每次都从 git 还原：

```bash
#!/usr/bin/env bash
# mutate-parity.sh — 变异检查：故意改坏适配器两处，确认对拍测试真的会红；每次改完都从 git 还原。
# 只动工作区里的 apps/server/src/identity/casdoor-identity-store.ts（已提交，故可 git checkout 还原）。
set -u
cd "$(git rev-parse --show-toplevel)"
F=apps/server/src/identity/casdoor-identity-store.ts
run() {
  pnpm --filter @platform/server exec vitest run src/identity/casdoor-identity-store.test.ts -t '惰性的结构保证' 2>&1 \
    | grep -E 'Tests |→' | awk '{$1=$1};1' | cut -c1-150 | head -6
}
git diff --quiet -- "$F" || { echo "适配器有未提交改动，先停下"; exit 1; }

echo "=== 变异 1：getUser 把角色丢掉（roles: []）==="
perl -0pi -e 's/roles: u\.roles \?\? \[\],/roles: [],/' "$F"
git diff --stat -- "$F" | tail -1
run
git checkout -q -- "$F"

echo "=== 变异 2：getGrants 每条记录只取第一个码 ==="
perl -0pi -e 's/for \(const code of p\.resources \?\? \[\]\) \{/for (const code of (p.resources ?? []).slice(0, 1)) {/' "$F"
git diff --stat -- "$F" | tail -1
run
git checkout -q -- "$F"

echo "=== 还原后 ==="
git status --short -- "$F" | wc -l | sed 's/^/未提交改动：/'
run
```

Expected:
- 变异 1（getUser 把角色丢掉）：`Tests 2 failed | 1 passed | 18 skipped (21)`，断言输出 `expected [] to deeply equal [ 'ticket:admin' ]`；
- 变异 2（getGrants 每条记录只取第一个码）：同样 2 failed，`expected [ 'ticket:view' ] to deeply equal [ 'ticket:edit', 'ticket:view' ]`；
- 还原后：`未提交改动： 0`，`Tests 3 passed | 18 skipped (21)`。

哪一处变异没让它红，就说明对拍没牙——停下查，别往下走。

- [ ] **Step 7: 类型检查、架构门禁、桶文件运行时加载**

```bash
pnpm --filter @platform/auth-core typecheck
pnpm exec tsx scripts/lint-architecture.mjs
pnpm --filter @platform/server exec tsx -e "import('@platform/auth-core').then(m => console.log(typeof m.CasdoorIdentityStore, Object.keys(m).length))"
```

Expected: tsc 无输出；`lint-architecture: OK`；最后一行 `function 25`（适配器是值导出，桶里现在 25 个值导出）。

> 这一步就是 B2 的来处：适配器若放在 `apps/server/src/identity/casdoor-identity-store.ts`、由宿主的工厂去 import，`lint-architecture` 会报
> `apps/server/src/identity/identity-store-factory.ts:15: [B2] 认证代码只许出现在 packages/auth-core/**：import "./casdoor-identity-store"`。
> 别去改守卫，也别靠改文件名绕——把适配器挪进 auth-core 才是对的。

- [ ] **Step 8: 提交**

```bash
git add packages/auth-core/src/casdoor-identity-store.ts packages/auth-core/src/casdoor-identity-store.test.ts \
  packages/auth-core/src/public.ts packages/auth-core/src/public.test.ts packages/auth-core/src/identity-store.test.ts
git commit -m "feat(auth): IdentityStore 的 Casdoor 适配器（只在切换期存在）" -m "Part of #3240"
```

---

### Task 3: 按身份源装配存储的工厂（宿主）

**Files:**
- Create: `apps/server/src/identity/identity-store-factory.ts`
- Create: `apps/server/src/identity/identity-store-factory.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `IdentitySource`；Task 2 的 `CasdoorIdentityStore`；PR1 的 `PgIdentityStore`。
- Produces: `type IdentityStoreFactory = (org: string) => IdentityStore`；`createIdentityStoreFactory(deps: { source; casdoorFor; pool }): IdentityStoreFactory`（按 org 缓存实例）。PR2b 起由 `app.ts` 调用它，各调用点的依赖从 `casdoor: CasdoorFactory` 换成 `identity: IdentityStoreFactory`。

- [ ] **Step 1: 写失败的测试**

Create `apps/server/src/identity/identity-store-factory.test.ts`:

```ts
// identity-store-factory.test.ts — 按身份源装配 IdentityStore 的工厂（ADR 2026-12-16-platform-identity-self-hosted-design §4.1、§8.1）。
// 不需要数据库：platform 源下只验证「造出来的是 PgIdentityStore 且不碰 Casdoor」，不真去查库。
import { describe, expect, it, vi } from 'vitest'
import { CasdoorIdentityStore, type CasdoorClient } from '@platform/auth-core'
import type { Pool } from 'pg'
import { createIdentityStoreFactory } from './identity-store-factory'
import { PgIdentityStore } from './pg-identity-store'

/** 一碰就抛的 pool：casdoor 源下访问它的任何属性都算违规 */
function forbiddenPool(label: string): Pool {
  return new Proxy({}, {
    get(_target, prop) {
      throw new Error(`${label}不该碰 pool（访问了 ${String(prop)}）`)
    },
  }) as unknown as Pool
}

describe('createIdentityStoreFactory', () => {
  it('casdoor 源：包的是 CasdoorIdentityStore；同一个 org 复用同一个实例（连带复用 admin 会话）；不碰 pool', () => {
    const casdoorFor = vi.fn((org: string): CasdoorClient => ({ org } as unknown as CasdoorClient))
    const factory = createIdentityStoreFactory({ source: 'casdoor', casdoorFor, pool: forbiddenPool('casdoor 源') })

    const acme1 = factory('acme')
    const acme2 = factory('acme')
    const beta = factory('beta')

    expect(acme1).toBeInstanceOf(CasdoorIdentityStore)
    expect(acme1).toBe(acme2)
    expect(beta).not.toBe(acme1)
    expect(casdoorFor).toHaveBeenCalledTimes(2)
    expect(casdoorFor).toHaveBeenNthCalledWith(1, 'acme')
    expect(casdoorFor).toHaveBeenNthCalledWith(2, 'beta')
  })

  it('platform 源：包的是 PgIdentityStore、按 org 缓存；绝不向 Casdoor 要客户端', () => {
    const casdoorFor = vi.fn((): CasdoorClient => {
      throw new Error('platform 源不该向 Casdoor 要客户端')
    })
    const factory = createIdentityStoreFactory({
      source: 'platform', casdoorFor, pool: forbiddenPool('platform 源的构造阶段'),
    })

    const acme1 = factory('acme')
    const acme2 = factory('acme')

    expect(acme1).toBeInstanceOf(PgIdentityStore)
    expect(acme1).toBe(acme2)
    expect(casdoorFor).not.toHaveBeenCalled()
  })
})
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `pnpm --filter @platform/server exec vitest run src/identity/identity-store-factory.test.ts`
Expected: FAIL，`Tests  no tests`，报错形如 `Error: Failed to load url ./identity-store-factory (resolved id: ./identity-store-factory) in …/identity-store-factory.test.ts. Does the file exist?`。

- [ ] **Step 3: 实现**

Create `apps/server/src/identity/identity-store-factory.ts`:

```ts
// identity-store-factory.ts — 按身份源装配 IdentityStore（ADR 2026-12-16-platform-identity-self-hosted-design §4.1、§8.1）。
//
// 调用点只认 `IdentityStoreFactory`（按租户 org 取存储），不认具体后端：
//  · casdoor 源：包住宿主现有的 CasdoorClient 工厂，得到 CasdoorIdentityStore（适配器本身在 auth-core，见 B2）；
//  · platform 源：按 org 造 PgIdentityStore（平台库）。
// 两个源互不触碰对方的依赖——这是结构保证，不是运行时判断：casdoor 源下 `pool` 不会被碰，
// platform 源下 `casdoorFor` 不会被调用。所以把开关拨到 platform，Casdoor 就从这条路上消失了。
//
// 按 org 缓存实例：casdoor 侧连带复用了 CasdoorClient 里的 admin 会话；platform 侧连带复用
// PgIdentityStore 里已解析的 tenant_id。
//
// 本文件在本 PR 里没有任何生产调用方（不接线）。
import { CasdoorIdentityStore, type CasdoorClient, type IdentityStore } from '@platform/auth-core'
import type { Pool } from 'pg'
import type { IdentitySource } from './identity-source'
import { PgIdentityStore } from './pg-identity-store'

/** 按租户 org 取身份存储（与宿主既有的 CasdoorFactory 同形状：org 随租户变） */
export type IdentityStoreFactory = (org: string) => IdentityStore

export interface IdentityStoreFactoryDeps {
  /** 身份源（开关解析后的结果，见 identity-source.ts） */
  source: IdentitySource
  /** casdoor 源才用：按 org 取 Casdoor 客户端（宿主现有的 casdoorFactory）。platform 源下不会被调用 */
  casdoorFor: (org: string) => CasdoorClient
  /** platform 源才用：平台库连接池。casdoor 源下不会被碰 */
  pool: Pool
}

export function createIdentityStoreFactory(deps: IdentityStoreFactoryDeps): IdentityStoreFactory {
  const byOrg = new Map<string, IdentityStore>()
  return (org) => {
    let store = byOrg.get(org)
    if (store === undefined) {
      store = deps.source === 'platform'
        ? new PgIdentityStore(deps.pool, org)
        : new CasdoorIdentityStore(deps.casdoorFor(org))
      byOrg.set(org, store)
    }
    return store
  }
}
```

- [ ] **Step 4: 跑测试、类型检查、架构门禁**

```bash
pnpm --filter @platform/server exec vitest run src/identity/identity-store-factory.test.ts
pnpm --filter @platform/server typecheck
pnpm exec tsx scripts/lint-architecture.mjs
```

Expected: 2 个用例全过；tsc 无输出；`lint-architecture: OK`。

- [ ] **Step 5: 提交**

```bash
git add apps/server/src/identity/identity-store-factory.ts apps/server/src/identity/identity-store-factory.test.ts
git commit -m "feat(auth): 按身份源装配 IdentityStore 的工厂（casdoor 源不碰库，platform 源不碰 Casdoor）" -m "Part of #3240"
```

---

### Task 4: ADR §4.1 追加订正注记

**Files:**
- Modify: `docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md`（§4.1，在「调用点只认 `IdentityStore`」那一行之后追加）

本仓的纪律是 `docs/superpowers/specs/**` 的正文不改、只追加带日期的订正注记。用 Edit 工具，把下面这段（连同它前后各一个空行）插到以 `- **调用点只认 `IdentityStore`` 开头的那一行之后：

> **2026-12-16 订正（PR2a，落地时实测）**：上面把 `casdoor-identity-store.ts` 列在宿主目录，落不了地——B2 的机械判据是「import 说明符含 `casdoor` 的只许出现在 `packages/auth-core/**`」（`scripts/lint-architecture.mjs`），宿主一 import 它就红。适配器动的是 Casdoor 的账号与授权，正是 B2 要圈住的代码，所以**适配器改落 `packages/auth-core/src/casdoor-identity-store.ts`**（它只依赖 `CasdoorClient` 的类型，不引数据库，经桶文件导出）。宿主目录里另有装配工厂 `identity-store-factory.ts`：按身份源造适配器或 `PgIdentityStore`，调用点只认它。
>
> 末句「`CasdoorClient` 从此只被适配器和迁移工具引用」要到 PR3 与清理 PR 之后才完全成立。PR2 阶段以下几处仍直接持有 `CasdoorClient`：管理路由里 Casdoor 独有的几个端点（带密码建号、改密、带 groups 的用户列表）、装载器的权限码供给与订阅读取、组织树为空时回退读 Casdoor 组的路径、集成探针的 `casdoor-admin-session`。它们随 PR3（管理面变化只在 platform 模式生效）与清理 PR 逐一改掉或删除。

Run: `pnpm exec tsx scripts/check-doc-citations.mjs origin/main`
Expected: `check-doc-citations: OK（变更中的文档 1 份，行号引用全部在范围内）`。

```bash
git add docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md
git commit -m "docs(arch): 身份自持 ADR 订正——适配器落在 auth-core；PR2 阶段仍直接持有 CasdoorClient 的几处" -m "Part of #3240"
```

---

### Task 5: 全量验证、开 PR、停下等合并授权

**Files:** 无新代码；产出是一个 CI 全绿的 PR。

- [ ] **Step 1: 全量测试（与 CI 的 unit job 同一条命令）**

```bash
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2a' pnpm test
```

Expected: 逐包一行、共 14 行全以 `✓` 开头，`test-all: 14 个包全绿`；随后守卫单测末尾 `Test Files  96 passed`、`Tests  1402 passed`（这两个数随 main 漂移，判据是没有 failed、退出码 0）。本机约 3 分钟。

- [ ] **Step 2: 类型检查与守卫（与 CI 的 gates job 同款命令）**

```bash
pnpm typecheck
pnpm exec tsx scripts/check-manifests.mjs
pnpm exec tsx scripts/lint-architecture.mjs
pnpm exec tsx scripts/check-env-example.mjs
pnpm exec tsx scripts/check-org-scope.mjs
bash scripts/check-dev-discipline.sh origin/main HEAD
pnpm exec tsx scripts/check-doc-citations.mjs origin/main
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2a' pnpm exec tsx scripts/check-tenant-isolation.mjs
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p2a' pnpm exec tsx scripts/check-data-dependencies.mjs
```

Expected（看每条命令的最后一行）：各包 `typecheck: Done` 且没有 `error TS`；`check-manifests: OK`；`lint-architecture: OK`；`check-env-example: OK`；`check-org-scope: OK（…）`；`✅ 开发纪律检查通过`；`check-doc-citations: OK（变更中的文档 2 份…）`（ADR 与本计划）；`check-tenant-isolation: OK（…）`、`check-data-dependencies: OK（…）`。括号里的计数随 main 漂移，只看开头。

任一条不是预期的样子：先别往下走，回到对应任务修。

- [ ] **Step 3: 确认「只动了预期的文件」**

```bash
git diff --name-only origin/main...HEAD | wc -l
git diff --name-only origin/main...HEAD | grep -vE '^(apps/server/src/identity/(identity-source|identity-store-factory)(\.test)?\.ts|packages/auth-core/src/casdoor-identity-store(\.test)?\.ts|packages/auth-core/src/(public|public\.test|identity-store\.test)\.ts|docs/superpowers/(specs/2026-12-16-platform-identity-self-hosted-design|plans/2026-12-16-platform-identity-p2a-adapter)\.md)$'
```

Expected: 第一条是 `11`；第二条**没有任何输出**（退出码 1 来自 grep 没匹配到东西）。多出任何别的文件，就是有不该改的东西被改了。

- [ ] **Step 4: 推分支、开 PR**

先用写文件的工具（不要用 shell heredoc——正文里有反引号）把下面的正文存到**仓外**的 `/tmp/pr2a-body.md`，把 `<ISSUE>` 换成 Task 0 Step 3 的编号，并把「怎么验的」里的数字与前几步的实际输出对一遍：

````markdown
Closes #<ISSUE>

## 做了什么

ADR `docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md` 的 PR2 第一步（2a），实施计划 `docs/superpowers/plans/2026-12-16-platform-identity-p2a-adapter.md`：

- `packages/auth-core`：`CasdoorIdentityStore`——把现有 `CasdoorClient` 投影成 `IdentityStore`，只在切换期存在；经桶文件导出。
- `apps/server/src/identity/`：`resolveIdentitySource`（开关 `PLATFORM_IDENTITY_SOURCE` 的解析，未设或非法一律 casdoor）；`createIdentityStoreFactory`（按身份源造适配器或 `PgIdentityStore`）。

## 不接线

新代码没有任何生产调用方；开关还没进配置，也没有人读它。合并后现网行为不变。

## 评审时请留意两处

- 适配器放在 auth-core，而不是 ADR 原先写的宿主目录：B2 的机械判据是「import 说明符含 casdoor 的只许出现在 auth-core」，放宿主过不了 `lint-architecture`。ADR §4.1 已追加带日期的订正注记，并写明 PR2 阶段仍有哪几处直接持有 `CasdoorClient`。
- 适配器里 `isPlatformAdmin` 恒为 false：未切换时平台超管规则是惰性的，这是结构保证，不靠测试兜。

## 怎么验的

- 新增 26 个用例全过（auth-core 21 个、server 5 个），都不需要数据库。其中 2 条是对拍：同一份 Casdoor 数据上，经适配器的 `scopesFor` 与旧算法 `effectiveScopes` 逐值一致；对拍做过变异检查（丢角色、每条记录只取第一个码，两处变异都让它红）。
- `pnpm typecheck`、`lint-architecture`、`check-env-example`、`check-org-scope`、`check-tenant-isolation`、`check-data-dependencies`、`check-doc-citations`、提交纪律均通过；带 `DATABASE_URL` 的全量 `pnpm test` 全绿。
````

```bash
git push -u origin feat/identity-adapter-p2a
gh pr create --base main --head feat/identity-adapter-p2a \
  --title "feat(auth): Casdoor 适配器、身份源开关解析与存储工厂（身份自持 P2a，不接线）" \
  --body-file /tmp/pr2a-body.md
gh pr view feat/identity-adapter-p2a --json closingIssuesReferences --jq '.closingIssuesReferences[].number'
```

Expected: PR 创建成功并打印链接；最后一条只打印一个编号，就是 Task 0 Step 3 的那个。打印出 `3240` 或多个编号，立刻改 PR body。

- [ ] **Step 5: 等 CI，停下**

Run: `gh pr checks --watch`
Expected: `unit`、`gates`、`web`、`smoke`、`discipline` 全部 pass（约 6–7 分钟）；`deploy`、`deploy-data`、`main-guard` 在 PR 上是 skipping。

**到此停下，把 PR 链接交给用户。合并 main 约 15 分钟后会自动部署到山海客户生产——CI 全绿也要由用户点头才合并。** 合并之后回查 umbrella issue #3240 仍是 open。
