# 平台自持身份与权限 · P2b-守卫（跨模式惰性守卫 + 自动建号补企微 ID）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 ADR §8.1 / §11 要求的端到端惰性守卫落成测试，并修掉摸底时发现的一处缺口（企微自动建号在平台源下没带上企微 ID）。合并后现网行为逐字不变。

**Architecture:** 守卫用真装配（`buildApp`）+ 真 PG + `MockCasdoor`：同一份身份数据放两处（Casdoor 侧、平台库五张表），起两个只有身份源不同的 app，对同一批鉴权请求逐项比对；再把一侧改坏，证明两个源各读各的。企微回调与公众号正式态要假上游，在各自的路由测试里按平台源补一组。缺口那处只动两行：路由建号时带上企微 ID，Casdoor 适配器对 `via = wecom-jit` 仍走原来的 `ensureUser`。

**Tech Stack:** TypeScript、vitest、Hono `app.request()`、`MockCasdoor`、真 PostgreSQL。

**设计的事实源：** `docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md`（下称 ADR，已定）§4.5（账号从哪来）、§6-1（密码登录只属平台超管）、§8.1（惰性）、§11（验证）。umbrella issue：#3240；本 PR 的 issue：#3270。

**这份计划是怎么来的：** 先落盘（本文件先于代码提交）；附录 A 的新文件全文与附录 B 的各提交补丁，定稿后由脚本从分支原样抽出（不是手抄）。执行中若计划与现实不符，在对应任务下追加带日期的订正，不改写原文。

## 这个 PR 为什么不是纯测试

P2b 合并后我说明过「守卫是下一个纯测试 PR」。摸底时从代码直接看出一处缺口，守卫一写就会红：

- `routes/auth-wecom.ts` 的自动建号调的是 `store.createUser({ name, via: 'wecom-jit' })`，**没带企微 ID**。
- Casdoor 源下无妨（适配器本来就调 `ensureUser`）。平台源下 `PgIdentityStore` 建出的账号 `wecom_userid` 是空的。
- ADR §4.5 的原话：「账号名、显示名与企微 ID 都是 userid，零授权」。不符。

修法不能简单让路由带上企微 ID 了事：Casdoor 适配器是按「带不带企微 ID」分流的，带了就会走 `ensureWecomUser`（载荷多 `wecom` / `registerSource`、写后回读），**现网的建号行为就变了**。所以适配器改成按 `via` 分流：`wecom-jit` 一律 `ensureUser`（载荷一字不变），其余带企微 ID 的才走 `ensureWecomUser`。

这是一处生产代码改动（两行逻辑），对外行为只在平台源下有区别，而平台源目前没有任何实例在用。

## 守卫设计

### 数据：同一份身份数据放两处

| 账号 | Casdoor 侧（MockCasdoor） | 平台库（迁移 026 的五张表） | 期望权限 |
|---|---|---|---|
| `guard-alice` | 角色 `g-ops`；直挂 + 角色都挂了 demo 两个码 | 同左 | `demo:note`、`demo:view` |
| `guard-bob` | 已禁用 | 已禁用 | 被拒 |
| `guard-carol` | 角色 `g-auditors`，码全靠角色 | 同左 | `tenant:admin` |
| `guard-root` | 普通账号、有密码 | **平台超管**、有密码 | 只用来比密码登录 |

建模依据：真机 get-user 回的 `roles` 是短名；权限记录和角色成员里的名字历史上短名、全形并存。所以角色成员给全形、权限记录里的角色给全形、`users[].roles` 给短名。平台库那边全是短名（导入按 ADR §7.2 取短名）。

### 请求矩阵（同一个请求原样发给两个 app）

| 类别 | 探针 |
|---|---|
| 匿名 | 会话接口、模块 API |
| 会话刷新（手签一枚 scopes 已过期的会话） | alice / carol / 正式态（wechat-oa 带 acct）/ 已禁用的 bob / 无此账号的 ghost |
| 会话带着访问 | alice：模块 ping、`me/apps`；carol：模块 ping 与 notes（都该 403） |
| 个人 Key | alice / carol 打模块；carol 的 notes（403）；已禁用的 bob；无效凭证 |
| 渠道 C | alice；已禁用的 bob；未关联的陌生人；渠道凭证错 |
| 密码登录（单独一条用例） | 平台超管两边一致；普通账号在平台源下没有密码（ADR §6-1 的既定差异，显式钉住）；已禁用账号与密码错两边都拒 |

比对口径：状态码、回包正文、重签出来的会话载荷、cookie 属性、是否清会话。两处天然会变的值比对前去掉：会话载荷的 `iat` / `exp` / `sfa`（两个 app 不在同一秒重签），`/session` 回包里的 `csrfToken`（它是 `HMAC(sub + '.' + iat)`）。

### 三条隔离探针（「惰性」的硬证据）

只证明「两边相等」不够——相等也可能是两边都没读到东西。所以再让一侧坏掉：

1. **casdoor 源跑完一整轮鉴权，平台身份表一行没被动过**（行数 + `max(updated_at)` 指纹前后相等）。
2. **casdoor 源不读平台库**：把平台库里的 alice 置为禁用——casdoor app 一整轮逐项不变，platform app 开始拒 alice。
3. **platform 源不读 Casdoor 身份**：让 MockCasdoor 的 get-user 报错——platform app 一切照旧；casdoor app 的会话降级（沿用旧 scopes、不重签），个人 Key 与渠道 C 回 503。

### 不覆盖什么

- 企微回调、公众号正式态在应用级的跨模式比对：它们要假的上游，`buildApp` 不给注入口。改为在各自的路由测试里按平台源补一组（Task 3）。
- casdoor 源下「经适配器」与「直接拿 CasdoorClient」逐值一致：由 2a 的适配器对拍负责。
- 管理路由、装载器、身份绑定、收件人解析等还没改接的调用点：它们仍直接拿 `CasdoorClient`，两种源下行为当然一致，不在这里比（PR2c 的范围）。

## Global Constraints

- **现网行为逐字不变。** 身份源缺省 casdoor；Task 1 的改动在 casdoor 源下不改变任何出站请求（JIT 建号载荷与改前逐字节相同，有测试钉）。
- **守卫要有牙。** 「两边相等」的断言旁边必须有具体值断言与「该拒的确实拒了」的反证，免得两边一起错。
- **测试文件也纳入 `tsc`**；测试里的类型错会让 CI 的 `pnpm typecheck` 红。
- **测试数据带专用前缀**（账号 `guard-*`、角色 `g-*`、企微号 `pg_*`、openid `o_pg_*`），自己清自己埋的，不碰别的用例。
- **自己建池、自己关**：不要对 `getPool` 的缓存池调 `end()`（它按连接串全局缓存，后面的文件会拿到死池）。
- **改含中文的文件用 Edit / Write / Node（UTF-8 读写）**，不要把中文经 shell 参数传给 perl（会写出乱码）。
- **提交**：Conventional Commits；正文写 `Part of #3240`；不写 `--no-verify`；不删改钩子加的 trailer。
- **issue 关联**：PR body 写 `Closes #3270`。umbrella #3240 保持 open。
- **分支名**：`feat/identity-guard-p2b`。`git worktree add -b` 建出的分支会默认跟踪 `origin/main`，先 `git branch --unset-upstream`。
- **合并**：只等 CI 全绿，且合并前要用户点头。

---

### Task 0: 工作区、专属测试库与本 PR 的 issue

**Files:** 无代码改动。

- [ ] **Step 1: 建隔离工作区**

按 `superpowers:using-git-worktrees` 的做法，从最新的 `origin/main` 建分支 `feat/identity-guard-p2b` 的隔离工作区（路径只用 ASCII），然后：

```bash
git fetch origin main
git branch --unset-upstream
pnpm install --frozen-lockfile
```

- [ ] **Step 2: 建专属测试库**

基库名 `platform_identity_p2b` 换成 `platform_identity_guard`，写法同 P2b 计划 Task 0 Step 2。

- [ ] **Step 3: 建本 PR 的 issue**

Expected: 打印新 issue 的 URL（这次是 #3270）。编号记作 **ISSUE**，Task 4 要用。

- [ ] **Step 4: 先把本计划提交**

本文件先于任何代码提交进分支（`docs(plan): …`）。

---

### Task 1: 自动建号在平台源下带上企微 ID（ADR §4.5）

**Files:**
- Modify: `packages/auth-core/src/casdoor-identity-store.ts`（`createUser` 改为按 `via` 分流）
- Modify: `packages/auth-core/src/casdoor-identity-store.test.ts`（加一条用例）
- Modify: `apps/server/src/routes/auth-wecom.ts`（JIT 建号时带 `wecomUserId`）

**Interfaces:**
- `CasdoorIdentityStore.createUser(input)`：
  - `via === 'wecom-jit'` → `client.ensureUser(name)`，**不论带不带企微 ID**（载荷与改前逐字节相同）；
  - 其余情况带企微 ID → `client.ensureWecomUser(name, { wecom, displayName, forbidden })`；不带 → `client.ensureUser(name)`。

- [ ] **Step 1: 适配器先写失败的测试**

在「CasdoorIdentityStore：写（委托关系）」那组里加一条：`createUser({ name: 'wo_new', wecomUserId: 'wo_new', via: 'wecom-jit' })` 必须落到 `ensureUser('wo_new')`，且 `ensureWecomUser` 一次都不被调用。

Run: `pnpm --filter @platform/auth-core exec vitest run src/casdoor-identity-store.test.ts`
Expected: FAIL，1 个用例红——现在带企微 ID 就走 `ensureWecomUser`。

- [ ] **Step 2: 改适配器，确认通过**

Run（同上）
Expected: PASS，22 个用例全过（原 21 + 新 1）。原有的「带企微 ID → ensureWecomUser」那条用例走的是 `via: 'wecom-sync'`，不受影响。

- [ ] **Step 3: 路由那一步并入 Task 3**

路由带上企微 ID 的改动，由 Task 3 里企微回调的平台源用例（断言建出的账号 `wecom_userid` 就是 userid）先红后绿地带出来——那里才看得出它修了什么。

---

### Task 2: 应用级跨模式守卫（新文件）

**Files:**
- Create: `apps/server/src/identity/identity-source.e2e.test.ts`（全文见附录 A）

- [ ] **Step 1: 建文件**

按附录 A 原样创建。

- [ ] **Step 2: 跑，看它说了什么**

```bash
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_guard' \
  pnpm --filter @platform/server exec vitest run src/identity/identity-source.e2e.test.ts
```

Expected: PASS，6 个用例全过（① 一致性、① 具体值、② 密码登录、③ 三条隔离探针）。

**这个文件的价值在于它可能红。** 哪一条红了，先别改断言——那是守卫在报告两种身份源之间的真实差异。判断它是「既定差异」（写进 ADR 的）还是「缺陷」（要修的），带证据报给用户。

- [ ] **Step 3: 变异检查——确认守卫真会红**

守卫一写就是绿的，所以对生产代码做三处变异，每处都应让守卫红，改完还原：

| 变异 | 应该红在哪 |
|---|---|
| `app.ts` 里给 `sessionMiddleware` 漏传 `permissionUniverse` | 不一定红（普通账号不看它）——**如果没红，记下来**：说明守卫对超管路径没有牙，补一条超管会话的探针 |
| `apps/server/src/identity/pg-identity-store.ts` 的 `listRoles`/`getUser` 把 roles 丢掉 | ① 一致性（alice / carol 的会话载荷 `roles` 两边不同）与 ① 具体值 |
| `apps/server/src/identity/resolve-identity.ts` 让 `resolveIdentityByWecom` 改走 `getUser` | 不红（casdoor 源下两者等价）——符合预期；平台库「先按企微 ID」的差异由 `pg-identity-store.test.ts` 钉 |

- [ ] **Step 4: 提交**

```bash
git add apps/server/src/identity/identity-source.e2e.test.ts
git commit -m "test(auth): 跨模式惰性守卫——同一份数据在两种身份源下鉴权响应逐字一致，且各读各的" -m "Part of #3240"
```

---

### Task 3: 企微回调与公众号正式态的平台源用例（带出 Task 1 的路由改动）

**Files:**
- Modify: `apps/server/src/routes/auth-wecom.test.ts`（`makeApp` 加一个可选的身份存储工厂参数；文件末尾加一组 describe）
- Modify: `apps/server/src/routes/auth-wechat-oa.test.ts`（`MakeAppOpts` 加 `routeIdentity`；文件末尾加一组 describe）
- Modify: `apps/server/src/routes/auth-wecom.ts`（JIT 建号带 `wecomUserId: name`）

**接口变化（仅测试装配）：** 两个测试文件的 `makeApp` 各多一个可选参数，给了就用它、不给就还是 `identityOf(casdoorFor)`——既有用例一行不动。

企微回调 × 平台身份库，五条：

| 用例 | 断言 |
|---|---|
| 存量账号（没有企微 ID，靠账号名回退） | 302 `/`；会话 `name` 是该账号，`scopes` 来自平台库授权行 |
| 自动建号（旗标开 + 陌生企微号） | 302 `/`；会话 `scopes` 为空；平台库里多出一行：`name` / `display_name` / `wecom_userid` **都是 userid**、`created_via = wecom-jit`、不是超管、零授权；audit `jit: true` |
| 旗标关 | 302 `/login?error=NO_ACCOUNT`；平台库**没有**多出账号 |
| 已禁用账号 | 302 `/login?error=NO_ACCOUNT` |
| 存储故障 | 302 `/login?error=CASDOOR_UNAVAILABLE` |

公众号正式态 × 平台身份库，四条：

| 用例 | 断言 |
|---|---|
| active 绑定 + 平台库有账号 | 正式态：token 带 `acct` / `ext`，`scopes` = 平台库的直挂 ∪ 角色 |
| active 绑定 + 平台库无账号（悬空） | 降级成中间态会话；audit `degraded: dangling` |
| 平台库账号被禁用 | 302 `/login?error=NO_ACCOUNT`，不发会话 |
| 存储故障 | 降级；audit `degraded: casdoor-down` |

- [ ] **Step 1: 先写「自动建号」那条，确认它红**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_guard' pnpm --filter @platform/server exec vitest run src/routes/auth-wecom.test.ts -t '平台身份库'`
Expected: FAIL——`wecom_userid` 是 `null`（这就是 Task 1 要修的缺口）。

- [ ] **Step 2: 改路由，确认通过**

`routes/auth-wecom.ts` 的 JIT 建号改成 `store.createUser({ name, wecomUserId: name, via: 'wecom-jit' })`。

Run（同上）
Expected: PASS，企微那组 5 条全过。

- [ ] **Step 3: 确认 casdoor 源的建号载荷没变**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_guard' pnpm --filter @platform/server exec vitest run src/routes/auth-wecom.test.ts`
Expected: PASS，全文件全过（原 30 条 + 新 5 条）。原 JIT 用例断言的 `mock.userIn(...)` 建号载荷（`signupApplication: 'app-built-in'` 等）照旧成立。

- [ ] **Step 4: 公众号正式态那四条**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_guard' pnpm --filter @platform/server exec vitest run src/routes/auth-wechat-oa.test.ts`
Expected: PASS，全文件全过（原 29 条 + 新 4 条）。

- [ ] **Step 5: 类型检查并提交**

```bash
pnpm --filter @platform/auth-core typecheck
pnpm --filter @platform/server typecheck
git add packages/auth-core/src/casdoor-identity-store.ts packages/auth-core/src/casdoor-identity-store.test.ts \
  apps/server/src/routes/auth-wecom.ts apps/server/src/routes/auth-wecom.test.ts apps/server/src/routes/auth-wechat-oa.test.ts
git commit -m "fix(auth): 企微自动建号在平台源下带上企微 ID（ADR §4.5）；Casdoor 侧仍走原来的 ensureUser" -m "Part of #3240"
git commit -m "test(auth): 企微回调与公众号正式态的平台源用例" -m "Part of #3240"
```

---

### Task 4: 全量验证、开 PR、停下等合并授权

- [ ] **Step 1: 全量测试**

```bash
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_guard' pnpm test
```

Expected: `test-all: 14 个包全绿`。本机并发跑时若只有已知的两族负载敏感用例红（`auth-wecom` 的限速一族、`loader.test` 的 #579），单独重跑 server 包确认。

- [ ] **Step 2: 类型检查与守卫（与 CI 的 gates job 同款）**

`pnpm typecheck`、`lint-architecture`、`check-env-example`、`check-org-scope`、`check-dev-discipline`、`check-doc-citations`、`check-tenant-isolation`、`check-data-dependencies` 全过。

- [ ] **Step 3: 反证「生产代码只动了该动的」**

```bash
git diff --name-only origin/main...HEAD -- apps packages ':!*.test.ts'
```

Expected: 只有三行——`apps/server/src/routes/auth-wecom.ts`、`packages/auth-core/src/casdoor-identity-store.ts`，加上本计划与（若有）订正过的文档。

- [ ] **Step 4: 推分支、开 PR**

PR 标题：`fix(auth): 跨模式惰性守卫落地；自动建号在平台源下带上企微 ID（身份自持 P2b-守卫）`。正文写清三件事：守卫验了什么、那处缺口是什么、casdoor 源下行为逐字不变的证据。body 只 `Closes #<ISSUE>`。

- [ ] **Step 5: 等 CI，停下**

**到此停下，把 PR 链接交给用户。合并 main 约 15 分钟后会自动部署到山海客户生产——CI 全绿也要由用户点头才合并。**

---

## 附录 A：`apps/server/src/identity/identity-source.e2e.test.ts` 全文

<!-- code:apps/server/src/identity/identity-source.e2e.test.ts -->
```ts
// identity-source.e2e.test.ts — 跨模式惰性守卫（ADR 2026-12-16-platform-identity-self-hosted-design §8.1、§11）。
//
// ADR 的原话：「惰性是结构保证加测试钉死……另有一条端到端守卫测试，要求同一份数据在切换前后
// 每个鉴权相关的 HTTP 响应逐字一致。」本文件就是那条测试。
//
// 做法：真装配（buildApp）+ 真 PG + MockCasdoor。同一份身份数据放两处——
//   A：Casdoor 侧（MockCasdoor 播种）；
//   B：平台库五张表（迁移 026，手写 SQL 灌入；导入工具在 PR4）。
// 起两个 app，**只有身份源不同**（casdoor / platform），对同一批请求逐项比对：
//   ① 一致性：同一份数据 ⇒ 响应逐字一致（会话刷新、个人 Key、渠道 C、密码登录）；
//   ② 各读各的：把一侧改坏，只有读它的那个 app 受影响——这才是「惰性」的硬证据，
//      比起「两边相等」更强：两边相等也可能是两边都没读到东西。
//
// 建模依据（真机形状，别按想象改）：
//   · get-user 回的 roles 是**短名**（Casdoor 的 role name 在 org 内唯一，owner 另存一列）；
//     权限记录与角色成员里的 users / roles 历史上短名、全形并存——所以角色成员给全形、
//     权限记录里的角色给全形，而 users[].roles 给短名。平台库那边全是短名（导入按 ADR §7.2 取短名）。
//   · 密码登录的「一致性」只在平台超管账号上比：ADR §6-1 规定平台源下普通账号没有密码，
//     普通账号的密码登录在两种源下**本来就该不一样**——这里把这条差异显式钉住，而不是绕开。
//
// 不覆盖：企微回调、公众号正式态——它们要假的上游（企微 / 微信），buildApp 不给注入口；
// 在各自的路由测试里按平台源各补了一组（routes/auth-wecom.test.ts、routes/auth-wechat-oa.test.ts）。
// casdoor 源下「经适配器」与「直接拿 CasdoorClient」逐值一致，由 2a 的适配器对拍负责。
//
// 真 PG（无 DATABASE_URL 整体跳过）。两个 app 共用同一个库与同一个 MockCasdoor。
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import {
  SCOPES_TTL_SEC,
  hashPassword,
  signSession,
  verifySession,
  type SessionPayload,
} from '@platform/auth-core'
import { MockCasdoor } from '@platform/auth-core/src/test-util/mock-casdoor'
import { buildApp } from './app'
import { createPatKey } from './api-key-store'
import type { AppConfig } from './config'
import { seedDemo } from './seed'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip

type App = Awaited<ReturnType<typeof buildApp>>['app']

const ORG = 'acme'
const HOST = 'acme.test'
const SECRET = 'guard-session-secret-0123456789abcdef!'
const PW = 'guard-pw-1'
const CHANNEL_KEY = 'guard-channel-key'
/** 本文件专用的账号名前缀：清埋与「一行没被动过」的断言都按它圈，不碰别的用例的数据 */
const P = 'guard'
const ROLE_OPS = 'g-ops'
const ROLE_AUDITORS = 'g-auditors'

const SESSION = '/api/platform/auth/session'
const LOGIN = '/api/platform/auth/login'
const PING = '/api/modules/demo/ping'

/** A：Casdoor 侧。alice 直挂 + 角色两路都有码；bob 被禁用；carol 的码全靠角色；root 只用来比密码登录 */
function seedCasdoor(): MockCasdoor {
  return new MockCasdoor({
    users: [
      { name: `${P}-alice`, password: PW, owner: ORG, roles: [ROLE_OPS], displayName: '守卫·爱丽丝' },
      { name: `${P}-bob`, password: PW, owner: ORG, isForbidden: true },
      { name: `${P}-carol`, password: PW, owner: ORG, roles: [ROLE_AUDITORS] },
      { name: `${P}-root`, password: PW, owner: ORG },
    ],
    perms: [
      { owner: ORG, name: 'p-demo', users: [`${P}-alice`], roles: [ROLE_OPS], resources: ['demo:note', 'demo:view'] },
      { owner: ORG, name: 'p-admin', users: [], roles: [`${ORG}/${ROLE_AUDITORS}`], resources: ['tenant:admin'] },
      { owner: ORG, name: 'p-root', users: [`${P}-root`], resources: ['demo:view'] },
    ],
    roles: [
      { owner: ORG, name: ROLE_OPS, displayName: '运营', users: [`${ORG}/${P}-alice`] },
      { owner: ORG, name: ROLE_AUDITORS, displayName: '审计', users: [`${ORG}/${P}-carol`] },
    ],
  })
}

/**
 * B：把 A 原样灌进平台库五张表。先清本文件上一轮的残留（删账号会级联带走成员关系与账号授权）。
 * 与 A 的唯一不同：root 在平台库里是**平台超管**——平台源下只有超管有密码（ADR D1），
 * 所以密码登录的一致性拿它来比。
 */
async function seedPlatform(pool: Pool, tenantId: number): Promise<void> {
  const names = [`${P}-alice`, `${P}-bob`, `${P}-carol`, `${P}-root`]
  await pool.query('delete from platform.account where tenant_id = $1 and name = any($2::text[])', [tenantId, names])
  await pool.query('delete from platform.role where tenant_id = $1 and name = any($2::text[])', [tenantId, [ROLE_OPS, ROLE_AUDITORS]])
  const account = (name: string, opts: { displayName?: string; forbidden?: boolean; admin?: boolean } = {}) =>
    pool.query(
      `insert into platform.account(tenant_id, name, display_name, is_forbidden, is_platform_admin, password_hash, created_via)
       values ($1, $2, $3, $4, $5, $6, 'migration')
       on conflict (tenant_id, name) do update set
         display_name = excluded.display_name, is_forbidden = excluded.is_forbidden,
         is_platform_admin = excluded.is_platform_admin, password_hash = excluded.password_hash`,
      [
        tenantId,
        name,
        opts.displayName ?? name,
        opts.forbidden === true,
        opts.admin === true,
        opts.admin === true ? await hashPassword(PW) : null,
      ],
    )
  await account(`${P}-alice`, { displayName: '守卫·爱丽丝' })
  await account(`${P}-bob`, { forbidden: true })
  await account(`${P}-carol`)
  await account(`${P}-root`, { admin: true })
  await pool.query(
    `insert into platform.role(tenant_id, name, display_name) values ($1, $2, '运营'), ($1, $3, '审计')
     on conflict (tenant_id, name) do update set display_name = excluded.display_name`,
    [tenantId, ROLE_OPS, ROLE_AUDITORS],
  )
  await pool.query(
    `insert into platform.account_role(tenant_id, role_name, account_name) values ($1, $2, $3), ($1, $4, $5)
     on conflict do nothing`,
    [tenantId, ROLE_OPS, `${P}-alice`, ROLE_AUDITORS, `${P}-carol`],
  )
  await pool.query(
    `insert into platform.account_grant(tenant_id, code, account_name, granted_by)
     values ($1, 'demo:note', $2, 'guard'), ($1, 'demo:view', $2, 'guard'), ($1, 'demo:view', $3, 'guard')
     on conflict do nothing`,
    [tenantId, `${P}-alice`, `${P}-root`],
  )
  await pool.query(
    `insert into platform.role_grant(tenant_id, code, role_name, granted_by)
     values ($1, 'demo:note', $2, 'guard'), ($1, 'demo:view', $2, 'guard'), ($1, 'tenant:admin', $3, 'guard')
     on conflict do nothing`,
    [tenantId, ROLE_OPS, ROLE_AUDITORS],
  )
}

/** 两个 app 的配置只差身份源这一项 */
function configWith(identitySource: AppConfig['identitySource'], mockUrl: string): AppConfig {
  return {
    port: 13000,
    databaseUrl: dbUrl!,
    tenantMode: 'multi',
    platformOrg: '',
    sessionSecret: SECRET,
    casdoor: {
      url: mockUrl,
      clientId: 'test-client',
      clientSecret: '',
      application: 'app-built-in',
      adminUser: 'admin',
      adminPwd: 'pw',
    },
    publicOrigin: 'http://127.0.0.1:13000',
    seedDemo: true,
    dataQueryRatePerMin: 60,
    identitySource,
    dataWecomChannelKey: CHANNEL_KEY,
  }
}

/** 手签一枚「scopes 已过期」的会话：sfa 落在过去 ⇒ 中间件这次请求一定走刷新。exp 仍远，不触发续期 */
async function staleCookie(p: Omit<SessionPayload, 'iat' | 'exp' | 'sfa'>): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return signSession({ ...p, scopes: ['stale:scope'] }, SECRET, now - SCOPES_TTL_SEC - 60)
}

interface Fixtures {
  alice: string
  carol: string
  bob: string
  ghost: string
  /** 公众号正式态会话（wechat-oa 带 acct）：中间件走账户分支，按 acct 刷新 */
  formal: string
  pat: Record<'alice' | 'carol' | 'bob', string>
}

async function makeFixtures(pool: Pool): Promise<Fixtures> {
  const suffix = String(Date.now()).slice(-8)
  const patKey = async (who: 'alice' | 'carol' | 'bob') =>
    (await createPatKey(pool, ORG, `${P}-${who}`, `guard-${who}-${suffix}`)).token
  return {
    alice: await staleCookie({ sub: `${P}-alice`, org: ORG, name: `${P}-alice`, authVia: 'password' }),
    carol: await staleCookie({ sub: `${P}-carol`, org: ORG, name: `${P}-carol`, authVia: 'password' }),
    bob: await staleCookie({ sub: `${P}-bob`, org: ORG, name: `${P}-bob`, authVia: 'password' }),
    ghost: await staleCookie({ sub: `${P}-ghost`, org: ORG, name: `${P}-ghost`, authVia: 'password' }),
    formal: await staleCookie({
      sub: 'o_guard_alice', org: ORG, name: `${P}-alice`, authVia: 'wechat-oa', acct: `${P}-alice`, ext: ['o_guard_alice'],
    }),
    pat: { alice: await patKey('alice'), carol: await patKey('carol'), bob: await patKey('bob') },
  }
}

interface Probe {
  label: string
  path: string
  init: RequestInit
}

const withCookie = (cookie: string): RequestInit => ({ headers: { cookie } })
const withPat = (token: string): RequestInit => ({ headers: { authorization: `Bearer ${token}` } })
const asWecom = (userid: string, channelKey: string = CHANNEL_KEY): RequestInit =>
  ({ headers: { 'x-channel-key': channelKey, 'x-wecom-userid': userid } })

/** alice 的三个探针：会话接口（触发刷新）、个人 Key 打模块、渠道 C 打模块——③ 的后两条都要用 */
function aliceProbes(f: Fixtures): { session: Probe; patPing: Probe; wecomPing: Probe } {
  return {
    session: { label: 'alice：会话接口', path: SESSION, init: withCookie(f.alice) },
    patPing: { label: 'alice：个人 Key 打模块', path: PING, init: withPat(f.pat.alice) },
    wecomPing: { label: 'alice：渠道 C 打模块', path: PING, init: asWecom(`${P}-alice`) },
  }
}

/** 请求矩阵。同一个 Probe 对象原样发给两个 app */
function probesOf(f: Fixtures): Probe[] {
  const notes = '/api/modules/demo/notes'
  return [
    { label: '匿名：会话接口', path: SESSION, init: {} },
    { label: '匿名：模块 API', path: PING, init: {} },
    { label: 'alice：会话接口（触发 scopes 刷新）', path: SESSION, init: withCookie(f.alice) },
    { label: 'alice：模块 ping', path: PING, init: withCookie(f.alice) },
    { label: 'alice：me/apps', path: '/api/platform/me/apps', init: withCookie(f.alice) },
    { label: 'carol：会话接口', path: SESSION, init: withCookie(f.carol) },
    { label: 'carol：模块 ping（没有 demo:view）', path: PING, init: withCookie(f.carol) },
    { label: 'carol：notes（没有 demo:note）', path: notes, init: withCookie(f.carol) },
    { label: '正式态会话（wechat-oa 带 acct）：走账户分支刷新', path: SESSION, init: withCookie(f.formal) },
    { label: 'bob（已禁用）：会话接口', path: SESSION, init: withCookie(f.bob) },
    { label: 'ghost（无此账号）：会话接口', path: SESSION, init: withCookie(f.ghost) },
    { label: '个人 Key·alice：模块 ping', path: PING, init: withPat(f.pat.alice) },
    { label: '个人 Key·carol：模块 ping', path: PING, init: withPat(f.pat.carol) },
    { label: '个人 Key·carol：notes', path: notes, init: withPat(f.pat.carol) },
    { label: '个人 Key·bob（已禁用）：模块 ping', path: PING, init: withPat(f.pat.bob) },
    { label: '个人 Key·无效凭证：模块 ping', path: PING, init: withPat('dkq_not-a-real-token') },
    { label: '渠道 C·alice：模块 ping', path: PING, init: asWecom(`${P}-alice`) },
    { label: '渠道 C·bob（已禁用）：模块 ping', path: PING, init: asWecom(`${P}-bob`) },
    { label: '渠道 C·陌生人（未关联）：模块 ping', path: PING, init: asWecom(`${P}-nobody`) },
    { label: '渠道 C·渠道凭证错：模块 ping', path: PING, init: asWecom(`${P}-alice`, 'wrong-channel-key') },
  ]
}

type StableSession = Omit<SessionPayload, 'iat' | 'exp' | 'sfa'>

/** 会话载荷去掉三个时间字段：两个 app 不在同一秒重签，这三个值本来就会不同 */
function stable(p: SessionPayload): StableSession {
  return {
    sub: p.sub, org: p.org, name: p.name, scopes: p.scopes, authVia: p.authVia,
    acct: p.acct, ext: p.ext, roles: p.roles,
  }
}

/** /session 回包里的 csrfToken = HMAC(sub + '.' + iat)，随重签时刻变——比对前去掉 */
function stripVolatile(body: string): string {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    if (parsed !== null && typeof parsed === 'object' && 'csrfToken' in parsed) {
      delete parsed.csrfToken
      return JSON.stringify(parsed)
    }
  } catch {
    // 不是 JSON：原样比
  }
  return body
}

interface Outcome {
  status: number
  body: string
  /** 响应里新签的会话载荷（去掉时间字段）；没有新签就是 null */
  session: StableSession | null
  /** 是否下发了清会话 cookie */
  cleared: boolean
  /** 会话 cookie 的属性段（值之外的部分） */
  cookieAttrs: string[]
}

async function send(app: App, probe: Probe): Promise<Outcome> {
  const res = await app.request(probe.path, {
    ...probe.init,
    headers: { host: HOST, ...(probe.init.headers as Record<string, string> | undefined) },
  })
  const body = await res.text()
  const sessionCookies = res.headers.getSetCookie().filter((c) => c.startsWith('platform_session='))
  const token = sessionCookies
    .map((c) => c.slice('platform_session='.length).split(';')[0])
    .find((v) => v !== '')
  const payload = token === undefined ? null : await verifySession(token, SECRET)
  return {
    status: res.status,
    body: stripVolatile(body),
    session: payload === null ? null : stable(payload),
    cleared: sessionCookies.some((c) => /^platform_session=;/.test(c)),
    cookieAttrs: sessionCookies.map((c) => c.replace(/^platform_session=[^;]*/, '')),
  }
}

const loginProbe = (username: string, password: string): Probe => ({
  label: `密码登录 ${username}`,
  path: LOGIN,
  init: {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  },
})

describePg('跨模式惰性守卫（真装配：buildApp + PG + MockCasdoor）', () => {
  const mock = seedCasdoor()
  // 自己建池：不用 getPool 的缓存池——那个按连接串全局缓存，这里 end 掉会让后面的文件拿到死池
  const pool = new Pool({ connectionString: dbUrl })
  let casdoorApp: App
  let platformApp: App
  let tenantId: number
  let fixtures: Fixtures
  let alice: ReturnType<typeof aliceProbes>

  beforeAll(async () => {
    // 订阅走旧表（seedDemo 给 acme 启用了 demo 模块）：本文件验的是身份源，订阅源与它正交
    process.env.PLATFORM_SUBSCRIPTION_SOURCE = 'platform'
    await mock.start()
    await seedDemo(pool)
    const { rows } = await pool.query<{ id: number }>('select id from platform.tenant where casdoor_org = $1', [ORG])
    tenantId = rows[0]!.id
    await seedPlatform(pool, tenantId)
    fixtures = await makeFixtures(pool)
    alice = aliceProbes(fixtures)
    casdoorApp = (await buildApp({ config: configWith('casdoor', mock.origin) })).app
    platformApp = (await buildApp({ config: configWith('platform', mock.origin) })).app
  }, 90_000)

  afterAll(async () => {
    delete process.env.PLATFORM_SUBSCRIPTION_SOURCE
    await mock.stop()
    await pool.end().catch(() => {})
  })

  it('① 同一份数据 ⇒ 鉴权相关的 HTTP 响应逐字一致（状态码、回包、重签的会话载荷、cookie 属性）', async () => {
    for (const probe of probesOf(fixtures)) {
      const a = await send(casdoorApp, probe)
      const b = await send(platformApp, probe)
      expect(b, probe.label).toEqual(a)
    }
  })

  it('① 顺手钉住具体值，免得上面的等式两边一起错', async () => {
    const alice = await send(platformApp, { label: '', path: SESSION, init: withCookie(fixtures.alice) })
    expect(alice.status).toBe(200)
    expect(alice.session?.scopes).toEqual(['demo:note', 'demo:view']) // 直挂 ∪ 角色关联，不再是 stale:scope
    expect(alice.session?.roles).toEqual([ROLE_OPS])
    expect(JSON.parse(alice.body)).toMatchObject({
      user: { id: `${P}-alice`, name: `${P}-alice` }, org: ORG, scopes: ['demo:note', 'demo:view'],
    })
    const carol = await send(platformApp, { label: '', path: SESSION, init: withCookie(fixtures.carol) })
    expect(carol.session?.scopes).toEqual(['tenant:admin']) // 全靠角色
    const formal = await send(platformApp, { label: '', path: SESSION, init: withCookie(fixtures.formal) })
    expect(formal.session).toMatchObject({ acct: `${P}-alice`, scopes: ['demo:note', 'demo:view'], ext: [] })
    const ping = await send(platformApp, { label: '', path: PING, init: withCookie(fixtures.alice) })
    expect(ping.status).toBe(200)
    expect(JSON.parse(ping.body)).toEqual({ pong: true, identity: { userId: `${P}-alice`, orgId: ORG } })
    // 该拒的确实拒了（不是「两边都放行」的假一致）
    const denied = await send(platformApp, { label: '', path: '/api/modules/demo/notes', init: withCookie(fixtures.carol) })
    expect(denied.status).toBe(403)
    const bob = await send(platformApp, { label: '', path: SESSION, init: withCookie(fixtures.bob) })
    expect(bob.status).toBe(401)
    expect(bob.cleared).toBe(true)
    const patAlice = await send(platformApp, { label: '', path: PING, init: withPat(fixtures.pat.alice) })
    expect(JSON.parse(patAlice.body).identity.userId).toBe(`${P}-alice`)
    const wecomAlice = await send(platformApp, { label: '', path: PING, init: asWecom(`${P}-alice`) })
    expect(JSON.parse(wecomAlice.body).identity.userId).toBe(`${P}-alice`)
  })

  it('② 密码登录：平台超管两边一致；普通账号在平台源下没有密码——这是 ADR §6-1 的既定差异，显式钉住', async () => {
    const rootA = await send(casdoorApp, loginProbe(`${P}-root`, PW))
    const rootP = await send(platformApp, loginProbe(`${P}-root`, PW))
    expect({ status: rootA.status, body: rootA.body }).toEqual({ status: 200, body: '{"ok":true}' })
    expect({ status: rootP.status, body: rootP.body, cookieAttrs: rootP.cookieAttrs })
      .toEqual({ status: rootA.status, body: rootA.body, cookieAttrs: rootA.cookieAttrs })
    expect(rootA.session?.scopes).toEqual(['demo:view']) // casdoor 源下 root 只是个普通账号
    expect(rootP.session?.scopes?.length ?? 0).toBeGreaterThan(3) // 平台源下它是超管：持全集

    // 普通账号：casdoor 源能登；平台源下没有密码 ⇒ 与「密码错」同一个回包
    const aliceA = await send(casdoorApp, loginProbe(`${P}-alice`, PW))
    const aliceP = await send(platformApp, loginProbe(`${P}-alice`, PW))
    expect({ status: aliceA.status, body: aliceA.body }).toEqual({ status: 200, body: '{"ok":true}' })
    expect(aliceA.session?.scopes).toEqual(['demo:note', 'demo:view'])
    expect({ status: aliceP.status, body: aliceP.body }).toEqual({ status: 401, body: '{"error":"BAD_CREDENTIALS"}' })

    // 两边都拒的：已禁用账号、密码错
    for (const [username, password] of [[`${P}-bob`, PW], [`${P}-alice`, 'wrong-password'], [`${P}-root`, 'wrong-password']]) {
      const a = await send(casdoorApp, loginProbe(username, password))
      const b = await send(platformApp, loginProbe(username, password))
      expect({ status: a.status, body: a.body }, `${username} / ${password}`)
        .toEqual({ status: 401, body: '{"error":"BAD_CREDENTIALS"}' })
      expect({ status: b.status, body: b.body }, `${username} / ${password}`).toEqual({ status: a.status, body: a.body })
    }
  })

  it('③ 各读各的之一：casdoor 源跑完一整轮鉴权，平台身份表一行没被动过', async () => {
    const fingerprint = async (): Promise<unknown> => (await pool.query(
      `select (select count(*)::int from platform.account where tenant_id = $1 and name like $2)
            + (select count(*)::int from platform.account_grant where tenant_id = $1 and account_name like $2)
            + (select count(*)::int from platform.account_role where tenant_id = $1 and account_name like $2) as n,
             (select max(updated_at) from platform.account where tenant_id = $1 and name like $2) as touched`,
      [tenantId, `${P}-%`],
    )).rows[0]
    const before = await fingerprint()
    for (const probe of probesOf(fixtures)) await send(casdoorApp, probe)
    await send(casdoorApp, loginProbe(`${P}-alice`, PW))
    expect(await fingerprint()).toEqual(before)
  })

  it('③ 各读各的之二：casdoor 源不读平台库——把平台库里的 alice 禁用，只有 platform app 受影响', async () => {
    const probes = probesOf(fixtures)
    const baseline = new Map<string, Outcome>()
    for (const probe of probes) baseline.set(probe.label, await send(casdoorApp, probe))
    await pool.query('update platform.account set is_forbidden = true where tenant_id = $1 and name = $2', [tenantId, `${P}-alice`])
    try {
      // casdoor app：一整轮逐项不变
      for (const probe of probes) expect(await send(casdoorApp, probe), probe.label).toEqual(baseline.get(probe.label))
      // platform app：alice 这下被拒
      const session = await send(platformApp, alice.session)
      expect({ status: session.status, cleared: session.cleared }).toEqual({ status: 401, cleared: true })
      for (const probe of [alice.patPing, alice.wecomPing]) {
        const r = await send(platformApp, probe)
        expect({ status: r.status, body: r.body }, probe.label).toEqual({ status: 401, body: '{"error":"USER_DISABLED"}' })
      }
    } finally {
      await pool.query('update platform.account set is_forbidden = false where tenant_id = $1 and name = $2', [tenantId, `${P}-alice`])
    }
  })

  it('③ 各读各的之三：platform 源不读 Casdoor 身份——Casdoor 的 get-user 报错，只有 casdoor app 受影响', async () => {
    // casdoor 源会打降级 warn（那是它该有的信号），这里只为不刷屏
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mock.setGetUserFault('error')
    try {
      // platform app：一切照旧
      const session = await send(platformApp, alice.session)
      expect({ status: session.status, scopes: session.session?.scopes }).toEqual({ status: 200, scopes: ['demo:note', 'demo:view'] })
      expect((await send(platformApp, alice.patPing)).status).toBe(200)
      expect((await send(platformApp, alice.wecomPing)).status).toBe(200)

      // casdoor app：会话降级（沿用旧 scopes、不重签）；个人 Key 与渠道 C 没有旧权限可降级 ⇒ 503
      const degraded = await send(casdoorApp, alice.session)
      expect(degraded.status).toBe(200)
      expect(JSON.parse(degraded.body).scopes).toEqual(['stale:scope'])
      expect(degraded.session).toBeNull()
      for (const probe of [alice.patPing, alice.wecomPing]) {
        const r = await send(casdoorApp, probe)
        expect({ status: r.status, body: r.body }, probe.label).toEqual({ status: 503, body: '{"error":"CASDOOR_UNAVAILABLE"}' })
      }
    } finally {
      mock.setGetUserFault('off')
      warn.mockRestore()
    }
    // Casdoor 恢复后，两边又一致
    expect(await send(platformApp, alice.patPing)).toEqual(await send(casdoorApp, alice.patPing))
  })
})
```
<!-- /code:apps/server/src/identity/identity-source.e2e.test.ts -->

## 附录 B：各提交的补丁（定稿后由脚本从分支抽出）

<!-- patches -->
<!-- /patches -->
