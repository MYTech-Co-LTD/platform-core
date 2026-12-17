# 平台自持身份与权限 · P3a（平台源订阅语义 + 管理面变化只在 platform 模式生效）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 落 ADR §4.6（一个开关管两件事：`PLATFORM_IDENTITY_SOURCE=platform` 时订阅 = `platform.tenant_module` 显式 `enabled=true`）、§6-1/2/5/7 的管理面变化（只在 platform 模式生效）、§5.1 装载器「平台源下不供给权限码」。`casdoor` 模式行为与响应逐字不变。

**Architecture:** `identitySource` 从 `app.ts` 的 `config` 下传到 loader、platform 路由、admin 路由；三处各自按 `platform` 分支改变行为，`casdoor` 分支保持原逻辑。前端通过 platform 路由在 platform 模式多回一个 `identitySource: 'platform'` 字段获知模式（casdoor 模式响应不多字段）。管理路由新增 `IdentityStoreError` → `400 { error: code }` 映射（`ROLE_NOT_EMPTY` 等）。

**Tech Stack:** TypeScript、vitest、Hono、真 PostgreSQL（`platform_identity_p3a`）、React + antd。

**设计的事实源：** ADR `docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md` §4.6（订阅）、§6（切换后行为变化 1/2/5/7）、§5.1（loader 行）、§8.1（惰性）、§10（PR 序列）。umbrella issue #3240（保持 open）；本 PR issue #3285（PR body 写 `Closes #3285`）。分支 `feat/identity-p3`（叠在尚未合并的 `feat/identity-ports-p2c` / PR #3284 之上；PR base 指向 `feat/identity-ports-p2c`，**不合并到 main**）。

**与 PR3 后续拆分：** P3a = 订阅语义 + 管理面 + 装载器不供给；P3b = §5.2 脚本与作业改接；P3c = 本地开发栈与装载冒烟改用平台库。§6-6/7 的「命令」本体属 PR4（§9）；P3a 只做 platform 模式下不依赖 Casdoor 的管理面半边（订阅页读平台库；平台专属码在 platform 模式不经 Casdoor）。

## Global Constraints

- **casdoor 模式不变**：`identitySource` 缺省/未传一律按 `casdoor`；`PLATFORM_SUBSCRIPTION_SOURCE` 旧变量与旧语义（含「无行=启用」回滚档）在 casdoor 模式原样保留；branding/config 在 casdoor 模式不多字段；管理面新行为只在 platform 模式出现。
- **platform 源下不读 Casdoor 做订阅/供给**：loader 不向 Casdoor 写权限码、不调 `listSubscriptions`。
- 测试库：`platform_identity_p3a`（`DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p3a'`）。
- 不改 provenance trailer；CHANGELOG 不手写；合并不在本 PR 做（用户要等全部开发完一次性迁）。

---

### Task 1: 装载器平台源订阅语义 + 平台源不供给权限码

**Files:**
- Modify: `apps/server/src/loader.ts`
- Test: `apps/server/src/loader.test.ts`

**Interfaces:**
- `LoadModulesDeps` 新增 `identitySource?: IdentitySource`（缺省 `'casdoor'`，只为测试/注入式用法）。
- 引入 `import type { IdentitySource } from './identity/identity-source'`。

- [ ] **Step 1: 写失败测试（先红）**

`apps/server/src/loader.test.ts` 在既有 `enabledFor：无行=默认启用…` 用例后加：

```ts
  it('★ 身份源=platform：订阅只认显式 enabled=true（无行=未启用）；不向 Casdoor 供给权限码、不调它的订阅源', async () => {
    cleanupModules.push('strictsubmod')
    const acme = await pool.query<{ id: number }>(
      "select id from platform.tenant where slug = 'acme'",
    )
    const tenantId = acme.rows[0]!.id

    const modulesDir = await newModulesDir()
    await writeModule(modulesDir, 'strictsubmod', {
      'manifest.yaml': manifestYaml('strictsubmod'),
      'index.ts': indexTs('strictsubmod', 'strictsubmod:view'),
    })

    let casdoorCalls = 0
    const casdoorFor = () => {
      casdoorCalls += 1
      return {
        upsertPermissions: async () => { casdoorCalls += 1 },
        listSubscriptions: async () => { casdoorCalls += 1; return [] },
      } as unknown as CasdoorClient
    }
    // 即使旧变量说 casdoor，身份源=platform 时也以平台库显式启用为准（ADR §4.6 一个开关管两件事）
    const runtime = await loadModules(modulesDir, {
      pool, casdoorFor, identitySource: 'platform', subscriptionSource: 'casdoor',
    })

    expect(casdoorCalls).toBe(0) // 平台源：不供给、不读 Casdoor 订阅
    expect((await runtime.enabledFor(tenantId)).has('strictsubmod')).toBe(false) // 无行 = 未启用

    await pool.query(
      `insert into platform.tenant_module(tenant_id, module_id, enabled)
       values ($1, 'strictsubmod', true)
       on conflict (tenant_id, module_id) do update set enabled = true`,
      [tenantId],
    )
    expect((await runtime.enabledFor(tenantId)).has('strictsubmod')).toBe(true)

    await pool.query(
      `update platform.tenant_module set enabled = false
        where tenant_id = $1 and module_id = 'strictsubmod'`,
      [tenantId],
    )
    expect((await runtime.enabledFor(tenantId)).has('strictsubmod')).toBe(false)
  })
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd apps/server && DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p3a' pnpm exec vitest run src/loader.test.ts -t "身份源=platform"`
Expected: FAIL（旧实现无行=启用 ⇒ 第一处 `has` 为 true；且 casdoorCalls > 0）。

- [ ] **Step 3: 改 `loader.ts`**

- 顶部加 `import type { IdentitySource } from './identity/identity-source'`。
- `LoadModulesDeps` 在 `identityFor` 后加：
  ```ts
  /**
   * 身份源（身份自持 ADR §4.6、§8.1）：platform 时订阅语义 = 平台库显式 enabled=true（没有行=未启用），
   * 且不向 Casdoor 供给权限码/读订阅；casdoor（缺省）时原有行为不变。
   */
  identitySource?: IdentitySource
  ```
- `loadModules` 开头附近：`const platformIdentity = deps.identitySource === 'platform'`。
- 权限码供给（⑤）分支改为：
  ```ts
  if (platformIdentity) {
    // 平台源下不供给（ADR §8.1：platform 模式不读 CASDOOR_*）；权限来自平台库授权行，超管持全集
  } else if (deps.casdoorFor) {
    ...原逻辑不变...
  } else if (allPermissions.length > 0) {
    ...原警告不变...
  }
  ```
- `enabledForImpl` 改为：
  ```ts
  const enabledForImpl = async (tenantId: number): Promise<Set<string>> => {
    if (!platformIdentity && deps.subscriptionSource === 'casdoor') {
      ...原 casdoor 订阅分支不变...
    }
    const { rows } = await deps.pool.query<{ module_id: string; enabled: boolean }>(
      'select module_id, enabled from platform.tenant_module where tenant_id = $1',
      [tenantId],
    )
    const explicit = new Map(rows.map((r) => [r.module_id, r.enabled]))
    const enabled = new Set<string>()
    for (const m of loaded) {
      const on = explicit.get(m.manifest.id)
      // platform 身份源（ADR §4.6）：显式 enabled=true 才算启用，无行即未启用；
      // casdoor 模式的旧 platform 回滚档保留「无行=启用」（惰性）。
      if (platformIdentity ? on === true : (on ?? true)) enabled.add(m.manifest.id)
    }
    return enabled
  }
  ```

- [ ] **Step 4: 跑测试确认绿**

Run: 同 Step 2（整文件 `src/loader.test.ts` 也跑一遍确认既有 casdoor 用例不回归）。
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add apps/server/src/loader.ts apps/server/src/loader.test.ts
git commit -m "feat(auth): 平台源订阅只认显式启用；装载器平台源下不供给权限码"
```

---

### Task 2: platform 路由在 platform 模式回传 identitySource

**Files:**
- Modify: `apps/server/src/routes/platform.ts`
- Test: `apps/server/src/tenant.test.ts`

- [ ] **Step 1: 写失败测试**

`apps/server/src/tenant.test.ts` 在 branding/config 测试组后加：

```ts
  it('platform 身份源：branding/config 额外带 identitySource=platform；casdoor 模式不带（既有断言已钉）', async () => {
    const platformDeps = { pool, identitySource: 'platform' as const }
    const app = testClient(
      new Hono<TenantEnv>()
        .use('*', resolveTenantMiddleware({ pool, mode: 'multi', platformOrg: '' }))
        .route('/api/platform', platformRoutes(platformDeps)),
    )
    const branding = await (await app.request('/api/platform/branding', { headers: { host: 'beta.test' } })).json()
    expect(branding).toMatchObject({ productName: 'Beta 平台', identitySource: 'platform' })
    const config = await (await app.request('/api/platform/config', { headers: { host: 'beta.test' } })).json()
    expect(config).toMatchObject({ tenant: { slug: 'beta', org: 'beta' }, identitySource: 'platform' })
  })
```

（`testClient` 用法照本文件既有用例；如文件里没有 `testClient` 包装则以 `app.request` 为准，边框类型不强求。）

- [ ] **Step 2: 跑测试确认失败**

Run: `cd apps/server && pnpm exec vitest run src/tenant.test.ts -t "platform 身份源"`
Expected: FAIL（无 identitySource 字段）。

- [ ] **Step 3: 改 `routes/platform.ts`**

- import `import type { IdentitySource } from '../identity/identity-source'`
- `PlatformRoutesDeps` 加 `identitySource?: IdentitySource`（缺省 casdoor）
- `/branding`：
  ```ts
  const branding: { ...原形状; identitySource?: 'platform' } = { ...原字段 }
  ...
  if (deps.identitySource === 'platform') branding.identitySource = 'platform'
  ```
- `/config`：
  ```ts
  const body = {
    tenant: { slug: t.slug, org: t.casdoor_org },
    modules,
    ...(deps.identitySource === 'platform' ? { identitySource: 'platform' as const } : {}),
  }
  return c.json(body)
  ```

- [ ] **Step 4: 跑测试确认绿**

Run: 同 Step 2，再整文件跑 `src/tenant.test.ts`（既有 casdoor `toEqual` 断言不得变）。
Expected: PASS。

- [ ] **Step 5: 提交（与 Task 3-5 一起提交也可；独立提交亦可）**

```bash
git add apps/server/src/routes/platform.ts apps/server/src/tenant.test.ts
git commit -m "feat(auth): platform 路由按身份源回传 identitySource 标记"
```

---

### Task 3: 管理路由 platform 模式：去掉建号/改密、订阅读平台库、IdentityStoreError 映射

**Files:**
- Modify: `apps/server/src/routes/admin.ts`
- Test: `apps/server/src/routes/admin.test.ts`

**Interfaces:**
- `AdminRoutesDeps` 新增 `identitySource?: IdentitySource`（缺省 casdoor）
- 引入 `import { IdentityStoreError } from '../identity/identity-errors'`、`import type { IdentitySource } from '../identity/identity-source'`

- [ ] **Step 1: 写失败测试**

在 `admin.test.ts` 末尾加：

```ts
// ---- platform 模式的管理面变化（ADR §6-2/§6-5/§6-7；身份自持 P3a）----
describe('admin 路由：platform 模式管理面（ADR §6-2/5/7）', () => {
  const noCasdoor: CasdoorFactory = () => {
    throw new Error('platform 模式管理面不应触达 Casdoor')
  }

  /** 用 storeWith（见上方超管 describe 内的同名助手——此处复制一份最小 store，避免跨 describe 引用） */
  function platformStore(opts: {
    users?: Array<{ name: string }>
    roles?: IdentityRole[]
    onDeleteRole?: (name: string) => Promise<void>
  } = {}) {
    const accounts = (opts.users ?? []).map((u) => ({
      name: u.name, displayName: u.name, roles: [] as string[], isForbidden: false,
      isPlatformAdmin: false, wecomUserId: null,
    }))
    const store: IdentityStore = {
      getUser: async (name) => accounts.find((a) => a.name === name) ?? null,
      findAccountByWecom: async () => null,
      listUsers: async () => accounts,
      listRoles: async () => opts.roles ?? [],
      getGrants: async () => [],
      verifyPassword: async () => null,
      createUser: async () => {},
      setUserForbidden: async () => {},
      deleteUser: async () => {},
      createRole: async () => {},
      deleteRole: opts.onDeleteRole ?? (async () => {}),
      setRoleMembers: async () => {},
      grantToUser: async () => {},
      revokeFromUser: async () => {},
      grantToRole: async () => {},
      revokeFromRole: async () => {},
    }
    return store
  }

  it('POST /users 与 PATCH /users/:name/password 在 platform 模式 404 NOT_AVAILABLE（不触达 Casdoor）', async () => {
    const store = platformStore()
    const app = mount(deps({ casdoor: noCasdoor, identity: () => store, identitySource: 'platform' }), { scopes: ['tenant:admin'] })
    const create = await app.request('/api/platform/admin/users', {
      method: 'POST', headers: withCsrf, body: JSON.stringify({ username: 'carol', password: 'InitPass123' }),
    })
    expect(create.status).toBe(404)
    expect(await create.json()).toEqual({ error: 'NOT_AVAILABLE' })
    const reset = await app.request('/api/platform/admin/users/alice/password', {
      method: 'PATCH', headers: withCsrf, body: JSON.stringify({ password: 'NewPass456' }),
    })
    expect(reset.status).toBe(404)
    expect(await reset.json()).toEqual({ error: 'NOT_AVAILABLE' })
  })

  it('DELETE /roles/:name：存储抛 ROLE_NOT_EMPTY ⇒ 400 {error:"ROLE_NOT_EMPTY"}（ADR §6-5 删角色更严格）', async () => {
    const store = platformStore({
      roles: [{ name: '店长', displayName: '店长', users: ['u1'] }],
      onDeleteRole: async (name) => {
        throw new IdentityStoreError('ROLE_NOT_EMPTY', `角色还有成员或授权：${name}`)
      },
    })
    const app = mount(deps({ casdoor: noCasdoor, identity: () => store, identitySource: 'platform' }), { scopes: ['tenant:admin'] })
    const res = await app.request('/api/platform/admin/roles/%E5%BA%97%E9%95%BF', { method: 'DELETE', headers: withCsrf })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'ROLE_NOT_EMPTY' })
  })

  it('GET /subscriptions：platform 模式读 platform.tenant_module enabled=true 行，不读 Casdoor（ADR §6-7）', async () => {
    const rows: unknown[] = [{ module_id: 'demo' }, { module_id: 'off' }]
    const pool = {
      query: async (sql: string) => {
        expect(sql).toContain('platform.tenant_module')
        return { rows }
      },
    } as unknown as Pool
    const app = mount(deps({
      pool, casdoor: noCasdoor, identity: () => platformStore(), identitySource: 'platform',
    }), { scopes: ['tenant:admin'] })
    const res = await app.request('/api/platform/admin/subscriptions')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      subscriptions: [
        { moduleId: 'demo', moduleName: '演示模块', state: 'Active', startTime: null, endTime: null },
        { moduleId: 'off', moduleName: null, state: 'Active', startTime: null, endTime: null },
      ],
    })
  })
})
```

注意顶部 import 补 `IdentityStoreError`（`../identity/identity-errors`）。若 `deps()` 里 `pool` 被 override 正常（已有 `...overrides`）。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd apps/server && pnpm exec vitest run src/routes/admin.test.ts -t "platform 模式管理面"`
Expected: FAIL（POST/PATCH 走 Casdoor 抛错 → 500；DELETE 无映射 → 500；GET 订阅调 Casdoor 抛错）。

- [ ] **Step 3: 改 `routes/admin.ts`**

- imports 加 `IdentityStoreError`、`type IdentitySource`。
- `AdminRoutesDeps` 加：
  ```ts
  /** 身份源（ADR §4.6、§6）：platform 时启用管理面变化（去建号/改密、订阅读平台库、错误映射）；缺省 casdoor */
  identitySource?: IdentitySource
  ```
- `adminRoutes` 顶部 `const platformIdentity = deps.identitySource === 'platform'`。
- `POST /users` 首行：
  ```ts
    // ADR §6-2：platform 模式下账号只来自通讯录同步 / 首次扫码 / 命令，控制台不再建号
    if (platformIdentity) return c.json({ error: 'NOT_AVAILABLE' }, 404)
  ```
- `PATCH /users/:name/password` 首行同款（在 `name === ANCHOR_USER` 检查前即可——platform 模式一律 404）。
- `GET /subscriptions`：
  ```ts
  app.get('/subscriptions', async (c) => {
    const t = c.get('tenant')
    if (platformIdentity) {
      // ADR §4.6/§6-7：platform 模式订阅真身在平台库（显式启用行）；只读展示，发放走命令（PR4）
      const modules = new Map(deps.modules().map((m) => [m.id, m.name]))
      const { rows } = await deps.pool.query<{ module_id: string }>(
        'select module_id from platform.tenant_module where tenant_id = $1 and enabled = true order by module_id',
        [t.id],
      )
      return c.json({
        subscriptions: rows.map((r) => ({
          moduleId: r.module_id,
          moduleName: modules.get(r.module_id) ?? null,
          state: 'Active',
          startTime: null,
          endTime: null,
        })),
      })
    }
    const org = t.casdoor_org
    ...原 Casdoor 逻辑不变...
  })
  ```
- 在 `return app` 前加错误映射：
  ```ts
  // 身份存储的可判别错误（ROLE_NOT_EMPTY / ACCOUNT_NOT_FOUND / INVALID_INPUT …）→ 400 {error: code}；
  // casdoor 模式适配器抛的是 Casdoor 自己的错误（不是 IdentityStoreError），保持原 500 行为。
  app.onError((err, c) => {
    if (err instanceof IdentityStoreError) return c.json({ error: err.code }, 400)
    return c.text('Internal Server Error', 500)
  })
  ```

- [ ] **Step 4: 跑测试确认绿**

Run: 同 Step 2，再整文件 `src/routes/admin.test.ts`。
Expected: PASS（既有 52 条 + 新增 3 条）。

- [ ] **Step 5: 提交**

```bash
git add apps/server/src/routes/admin.ts apps/server/src/routes/admin.test.ts
git commit -m "feat(auth): 管理面变化按身份源生效（去建号改密/删角色错误/订阅读平台库）"
```

---

### Task 4: 控制台按身份源切换文案与入口

**Files:**
- Modify: `apps/web/src/lib/api.ts`
- Modify: `apps/web/src/pages/Login.tsx`
- Modify: `apps/web/src/pages/admin/Users.tsx`
- Test: `apps/web/src/pages/Login.test.tsx`
- Test: `apps/web/src/pages/admin/Users.test.tsx`

- [ ] **Step 1: 写失败测试**

`Login.test.tsx` 加：
```ts
  it('④ platform 身份源：密码 Tab 显示「仅平台超管使用账号密码」提示', async () => {
    mockApi({
      '/api/platform/branding': () => jsonResponse({ ...BRANDING_DUAL, identitySource: 'platform' }),
    })
    render(<LoginPage />)
    expect(await screen.findByText('仅平台超管使用账号密码，其他成员请用企业微信扫码')).toBeInTheDocument()
  })
```
（并确认既有 casdoor 用例里该文案不出现——可选补 `queryByText`。）

`Users.test.tsx` 加：
```ts
describe('platform 模式成员页（ADR §6-2）', () => {
  it('没有「新建成员」入口；更多菜单里没有「重置密码」', async () => {
    const platformCtx: ConsoleOutletContext = {
      ...ctx,
      config: { ...ctx.config, identitySource: 'platform' },
    }
    render(
      <AntdApp>
        <MemoryRouter>
          <Routes>
            <Route path="/" element={<Outlet context={platformCtx} />}>
              <Route index element={<UsersPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </AntdApp>,
    )
    await screen.findByText('alice')
    expect(screen.queryByRole('button', { name: '新建成员' })).not.toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: '更多' })[0]!)
    await screen.findByText('删除成员')
    expect(screen.queryByText('重置密码')).not.toBeInTheDocument()
  })
})
```
Run: `pnpm --filter @platform/web exec vitest run src/pages/Login.test.tsx src/pages/admin/Users.test.tsx`
Expected: FAIL。

- [ ] **Step 2: 改 `lib/api.ts` 类型**

```ts
export interface Branding {
  ...
  /** platform 身份源时由服务端附带（ADR §6-1）；casdoor 模式不下发 */
  identitySource?: 'platform'
}
export interface PlatformConfig {
  tenant: ...
  modules: ...
  /** platform 身份源时由服务端附带（ADR §6-2）；casdoor 模式不下发 */
  identitySource?: 'platform'
}
```

- [ ] **Step 3: 改 `Login.tsx`**

- `items` 里 password children：`<PasswordForm onFail={setErrorCode} adminOnly={branding.identitySource === 'platform'} />`
- `PasswordForm({ onFail, adminOnly }: { onFail: (code: string) => void; adminOnly?: boolean })`，在 `<Form>` 前加：
  ```tsx
  {adminOnly ? (
    <Alert
      type="info"
      showIcon
      message="仅平台超管使用账号密码，其他成员请用企业微信扫码"
      style={{ marginBottom: 16 }}
    />
  ) : null}
  ```
  （`Alert` 已在文件 import 中。）

- [ ] **Step 4: 改 `Users.tsx`**

- 组件内：`const platformIdentity = config.identitySource === 'platform'`
- 顶部 extra：`{!platformIdentity && <Button type="primary" onClick={() => setCreating(true)}>新建成员</Button>}`
- 空态：`platformIdentity ? <Typography.Text type="secondary">账号来自通讯录同步与首次扫码。</Typography.Text> : (原空态文案+按钮)`
- Dropdown items：`reset` 项改为 `...(platformIdentity ? [] : [{ key: 'reset', label: '重置密码', disabled: u.isPlatformAdmin }])`，其余 delete 项不变。

- [ ] **Step 5: 跑测试确认绿**

Run: 同 Step 1。Expected: PASS；再跑 `pnpm --filter @platform/web test` 确认既有 83 条不回归。

- [ ] **Step 6: 提交**

```bash
git add apps/web/src/lib/api.ts apps/web/src/pages/Login.tsx apps/web/src/pages/admin/Users.tsx apps/web/src/pages/Login.test.tsx apps/web/src/pages/admin/Users.test.tsx
git commit -m "feat(auth): 控制台按身份源切换登录提示与建号/改密入口"
```

---

### Task 5: `app.ts` 接线 + 守卫测试订阅数据对齐

**Files:**
- Modify: `apps/server/src/app.ts`
- Modify: `apps/server/src/identity/identity-source.e2e.test.ts`

- [ ] **Step 1: 改 `app.ts`**

- `loadModules` deps 加 `identitySource: config.identitySource`。
- `platformRoutes({ ... })` 加 `identitySource: config.identitySource`（在 `app.ts` 的 ⑦ 段）。
- `adminRoutes({ ... })` 加 `identitySource: config.identitySource`。
- 订阅源日志块（③段）：platform 身份源时不再按旧变量打误导日志：
  ```ts
    const rawSubscriptionSource = process.env.PLATFORM_SUBSCRIPTION_SOURCE
    const subscriptionSource = resolveSubscriptionSource(rawSubscriptionSource)
    if (config.identitySource === 'platform') {
      console.info('[modules] 身份源=platform：订阅语义=平台库显式启用（忽略 PLATFORM_SUBSCRIPTION_SOURCE）')
    } else if (rawSubscriptionSource === undefined) { ...原三条日志... }
  ```

- [ ] **Step 2: 守卫测试对齐订阅数据**

`identity-source.e2e.test.ts` 的 `beforeAll`：
- import `{ readdir } from 'node:fs/promises'`
- 在 `seedDemo(pool)` + 取到 `tenantId` 后，给 `modules/` 下每个模块目录插一行 `tenant_module enabled=true`（`on conflict ... do update set enabled = true` 或 do nothing）：
  ```ts
  const moduleIds = (await readdir(fileURLToPath(new URL('../../../modules', import.meta.url)), { withFileTypes: true }))
    .filter((e) => e.isDirectory()).map((e) => e.name)
  for (const id of moduleIds) {
    await pool.query(
      `insert into platform.tenant_module(tenant_id, module_id, enabled) values ($1, $2, true)
       on conflict (tenant_id, module_id) do update set enabled = true`,
      [tenantId, id],
    )
  }
  ```
- 更新上方注释：订阅语义现在跟随身份源（PR3a）——platform 模式只认显式行，故把已装载模块都种成 `enabled=true`；casdoor 模式（`PLATFORM_SUBSCRIPTION_SOURCE=platform` 旧分支）无行=启用，两边因此等价。
- `afterAll` 清掉本文件插的非 demo 行：
  ```ts
  await pool.query("delete from platform.tenant_module where tenant_id = $1 and module_id <> 'demo'", [tenantId]).catch(() => {})
  ```
  （`tenantId` 在 beforeAll 赋值；若 beforeAll 中途失败需容错，用 `try` 或移至 beforeAll 末尾。）

- [ ] **Step 3: 跑守卫与相关测试**

Run:
```bash
cd apps/server
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p3a' pnpm exec vitest run \
  src/identity/identity-source.e2e.test.ts src/loader.test.ts src/routes/admin.test.ts src/tenant.test.ts
```
Expected: PASS（守卫 ① 一致性通过：/me/apps 与 demo ping 两边一致）。

- [ ] **Step 4: 提交**

```bash
git add apps/server/src/app.ts apps/server/src/identity/identity-source.e2e.test.ts
git commit -m "feat(auth): app 装配下传身份源；守卫测试对齐 platform 订阅数据"
```

---

### Task 6: 全量验证 + 变异 + PR（stacked）

- [ ] **Step 1: 专属库 + 全量测试**

```bash
bash /tmp/plan-p1/recreate-db-prefix.sh platform_identity_p3a
cd /Users/duo/mytechcode/platform-core/.claude/worktrees/identity-p3
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p3a' pnpm test
```
Expected: exit 0。若遇已知负载敏感偶发，单跑该包复验并记录。

- [ ] **Step 2: 类型 / 门禁 / web**

- `pnpm typecheck`
- `pnpm exec tsx scripts/lint-architecture.mjs` / `check-env-example.mjs` / `check-manifests.mjs` / `check-compose.mjs` / `check-integrations.mjs` / `check-org-scope.mjs` / `check-doc-citations.mjs origin/main` / `check-dev-discipline.sh origin/main HEAD`
- `pnpm --filter @platform/web test`、`pnpm --filter @platform/web build`（build 后若改了 `console-registry.gen.ts` 还原，勿提交）

- [ ] **Step 3: 变异验证（至少 4 处，红后还原）**

1. `enabledForImpl` 把 platform 分支改回 `(on ?? true)` → loader 新用例红。
2. 去掉供给分支 `if (platformIdentity)`（回到 `if (deps.casdoorFor)`）→ loader 新用例 `casdoorCalls===0` 红。
3. 去掉 `POST /users` 的 platform 提前返回 → admin platform 用例红（500）。
4. 去掉 `app.onError` 的 IdentityStoreError 分支 → DELETE 角色用例红（500）。
5. `GET /subscriptions` platform 分支去掉 → admin platform 订阅用例红。
6. 前端 `adminOnly` 去掉 → Login 用例红；`platformIdentity` 去掉 → Users 用例红。

- [ ] **Step 4: 推分支 + 开 stacked PR**

```bash
git push -u origin feat/identity-p3
gh pr create --base feat/identity-ports-p2c --head feat/identity-p3 \
  --title "feat(auth): 平台源订阅语义与管理面变化只在 platform 模式生效（身份自持 P3a）" \
  --body-file <body>
```
Body 写 `Closes #3285`；说明 casdoor 模式不变、更动文件、验证结果；**不得出现指向 #3240 的 Closes/Fixes/Resolves**。**不合并**（用户要等全部开发完一次性迁）；等 CI 绿后停下汇报。

## 做完之后（不在本 PR）

- P3b：§5.2 脚本与作业改接（notify-worker/preflight、org-sync-all、notify-inbox-role-sync、backfill-identity-links、audit-permission-holders、provision-tenant）。
- P3c：dev-stack、smoke-load、oa-p1-smoke 改用平台库（去掉 MockCasdoor 依赖）。
- PR4：`identity-import` 工具 + `platform-admin.mjs` 命令（§9，含 §6-6/7 的命令本体）；切换；清理 PR。
