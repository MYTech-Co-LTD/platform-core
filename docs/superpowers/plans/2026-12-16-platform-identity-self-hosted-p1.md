# 平台自持身份与权限 · P1（平台库身份存储，不接线）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在平台库里建好账号、角色、成员、授权五张表，并交付带完整单测的 `PgIdentityStore`、密码哈希与权限计算——不接任何生产调用点，合并后现网行为不变。

**Architecture:** 契约与纯函数放 `packages/auth-core`（`IdentityStore` 接口、`scopesFor`、scrypt 哈希），SQL 实现放宿主 `apps/server/src/identity/`（只碰 `platform.*`）。本计划只做 ADR 的 PR1：新代码没有任何生产调用方；随后的 PR2 才把 15 个调用点改接到 `IdentityStore`。

**Tech Stack:** TypeScript（ESM、strict）、PostgreSQL 16（`pg`）、node:crypto 的 scrypt、vitest（PG 用例靠 `DATABASE_URL`，没有就自动 skip）。

**设计的事实源：** `docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md`（下称 ADR，已定）。umbrella issue：#3240。

**演练记录（2026-12-16）：** 本计划的代码块已在 main `83c80d3f` 的隔离检出上整份落盘跑过一遍——新增 53 个用例全过（auth-core 15 个、server 38 个，其中 33 个挂真 PG）；`pnpm typecheck`、`lint-architecture`、`check-env-example`、`check-org-scope`、`check-tenant-isolation`、`check-data-dependencies` 全部通过；带 `DATABASE_URL` 的全量 `pnpm test` 跑了三遍，两遍 14 个包全绿，一遍只有既有的 `routes/auth-wecom.test.ts`「★ 坏 code 流量自己把租户失败计数推满」撞了 5 秒超时（负载敏感，见 Task 10 Step 1）。各步骤的 Expected 行写的是这次演练的实际输出。演练里改出来过两个真缺陷（企微 ID 与账号名撞车时回退排序错、`listRoles` 把蛇形列名漏给了调用方），都已落在下面的代码里。正式执行时又订正了两处与实际不符的步骤说明：Task 3 的红灯在类型检查而不在 vitest；Task 8 的测试要补一行 import。

**任务之间是串行的。** Task 5–8 改的是同两个文件（`pg-identity-store.ts` 与它的测试），后一个任务接着前一个的终稿往下写——不要并行派发，也不要打乱顺序。

## Global Constraints

- **本 PR 不接线。** 新代码没有任何生产调用方。现有文件只动两个：`packages/auth-core/src/public.ts`（文件末尾追加导出）与同目录的 `public.test.ts`（护栏用例补四条断言）。合并 main 约 15 分钟后自动部署到山海客户生产；部署时只是在平台库里多建五张空表。
- **B1**：`apps/`、`packages/` 的源码里，SQL 只许引用 `platform.` schema。
- **B2**：认证代码只在 `packages/auth-core`；`@platform/auth-core` 只许 `apps/server` 引。
- **B8**：源码（含字符串字面量；注释除外）里不出现 `hookflow.cn` 与点分 IPv4 字面量（`127.0.0.1` 除外）。测试文件不在 B1/B2/B8 的扫描面内。
- **桶文件** `packages/auth-core/src/public.ts`：值导出清单里绝不混入 interface / type；类型只能走 `export type { … }`。
- **迁移幂等**：DDL 全带 `if not exists`；不写 DML。
- **测试约定**：PG 用例写成 `const describePg = dbUrl ? describe : describe.skip`；用例自己建租户行、自己清。**测试文件也纳入 `tsc` 类型检查**（两个包的 tsconfig 都是 `include: ["src"]`）——测试里的类型错会让 CI 的 `pnpm typecheck` 红。
- **本地跑 PG 用例一律用专属库 `platform_identity_p1`**，不要用共享库 `platform`（本机还有别的 worktree 在用它）。
- **提交**：Conventional Commits `<type>(<scope>): <一句话>`（scope 只写一个）；不写 `--no-verify`；不删改钩子自动加的 `X-Orca-*` / `X-Agent-Session` / `X-Issue` trailer。提交信息的正文写 `Part of #3240`。
- **issue 关联**：本 PR 的 body 写 `Closes #<本 PR 自己的 issue>`（Task 0 Step 4 建）。umbrella issue #3240 要保持 open——**PR body 与提交信息里都不要出现 `Closes` / `Fixes` / `Resolves` 紧跟 `#3240`**（门禁与 GitHub 都按文本匹配，放进反引号也算数）。
- **分支名与 `X-Issue`**：分支固定叫 `feat/identity-store-p1`，名字里不带 issue 编号——保持这样。提交钩子会按 Orca 工作树的 linkedIssue 或分支名给提交盖 `X-Issue`，PR 门禁要求它与 body 的 `Closes #N` 一致。所以在 Orca 工作树里做这件事时，linkedIssue **要么不设、要么设成 Task 0 建的那个 issue**，不要挂 #3240。
- **合并**：只等 CI 全绿，且合并前要用户点头。
- **工作区**：路径只用 ASCII（中文路径会让 vitest 出问题）。

---

### Task 0: 准备工作区、依赖、专属测试库与本 PR 的 issue

**Files:** 无代码改动。

- [ ] **Step 1: 在既有分支上建隔离工作区，并追平 main**

分支 `feat/identity-store-p1` 已经存在（远端也有），它的第一个提交就是本计划文件。按 `superpowers:using-git-worktrees` 的做法为**这个分支**建隔离工作区（检出现有分支，不要新建；路径只用 ASCII），然后在仓根执行：

```bash
git fetch origin main
git rebase origin/main
pnpm install --frozen-lockfile
```

Expected: rebase 一句话完成、没有冲突（分支上只有一个文档提交）；依赖安装成功。

> 工作区放哪：Orca 工作树，或仓外的路径，都行——名字用 ASCII（Orca 的默认中文名会让 vitest 出问题）。**不要**为了让某个仓内目录被忽略而去改 `.gitignore`：那会给本 PR 多带一个无关文件，Task 10 Step 3 的清单就对不上了。

- [ ] **Step 2: 确认起点包含 ADR**

Run: `git log --oneline -1 origin/main -- docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md`
Expected: 打印一行提交记录（ADR 已合入 main）。什么都没打印就先停下——ADR 的 PR #3241 没合，本计划不能开工。

- [ ] **Step 3: 建专属测试库**

```bash
PGPASSWORD=platform psql -h 127.0.0.1 -U platform -d postgres -At \
  -c "select 'drop database if exists ' || quote_ident(datname) || ';' from pg_database where datname like 'platform\_identity\_p1\_%'" \
  | PGPASSWORD=platform psql -h 127.0.0.1 -U platform -d postgres -f -
PGPASSWORD=platform psql -h 127.0.0.1 -U platform -d postgres \
  -c "drop database if exists platform_identity_p1" \
  -c "create database platform_identity_p1"
```

Expected: 第一段把专属库**派生出来的每包测试库**（`platform_identity_p1_…`，Task 10 才会有）全部 drop——第一次跑没有派生库，这一段没有输出；第二段末尾是 `DROP DATABASE` 与 `CREATE DATABASE` 各一行。

> 说明：本机 `127.0.0.1:5432` 上是 Homebrew 原生 PostgreSQL，账号 `platform` / 口令 `platform`。迁移是「记了账就不再重跑」的：**以后改了已跑过的迁移文件（026），必须回到这一步换干净库**，否则库里还是旧结构。

- [ ] **Step 4: 建本 PR 的 issue（feat 类 PR 必须有）**

```bash
gh issue create \
  --title "feat(identity): 平台库身份存储与迁移 026（身份自持 P1）" \
  --body "umbrella #3240 的 PR1。按 docs/superpowers/plans/2026-12-16-platform-identity-self-hosted-p1.md 实施：迁移 026（五张表）、PgIdentityStore、scrypt 密码哈希、scopesFor、resolveIdentity，各自带单测。不接线，合并后现网行为不变。"
```

Expected: 打印新 issue 的 URL。把它末尾的编号记作 **ISSUE**，Task 10 Step 4 要用（每条命令是独立的 shell，变量不会跨步骤保留，到时直接写数字）。**不要**对 #3240 用 Closes。

---

### Task 1: 密码的哈希、校验与生成（auth-core）

**Files:**
- Create: `packages/auth-core/src/password.ts`
- Create: `packages/auth-core/src/password.test.ts`
- Modify: `packages/auth-core/src/public.ts`（文件末尾追加导出）
- Modify: `packages/auth-core/src/public.test.ts`（桶文件护栏补断言）

**Interfaces:**
- Consumes: 无。
- Produces: `hashPassword(plain: string): Promise<string>`、`verifyPasswordHash(plain: string, stored: string): Promise<boolean>`、`generatePassword(length = 24): string`；常量 `PASSWORD_HASH_PREFIX = 'scrypt'`、`PASSWORD_MIN_LENGTH = 24`、`PASSWORD_ALPHABET`（56 个字符）。Task 5 的 `verifyPassword` 会用 `verifyPasswordHash`。

- [ ] **Step 1: 写失败的测试**

Create `packages/auth-core/src/password.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import {
  PASSWORD_ALPHABET,
  PASSWORD_HASH_PREFIX,
  PASSWORD_MIN_LENGTH,
  generatePassword,
  hashPassword,
  verifyPasswordHash,
} from './password'

const SECRET = 'correct horse battery staple'

describe('hashPassword / verifyPasswordHash', () => {
  it('格式是 scrypt$N$r$p$盐$哈希 六段，N=32768、r=8、p=1；盐 32 字节、哈希 64 字节', async () => {
    const h = await hashPassword(SECRET)
    const parts = h.split('$')
    expect(parts).toHaveLength(6)
    expect(parts.slice(0, 4)).toEqual([PASSWORD_HASH_PREFIX, '32768', '8', '1'])
    expect(Buffer.from(parts[4], 'base64url')).toHaveLength(32)
    expect(Buffer.from(parts[5], 'base64url')).toHaveLength(64)
    expect(h).not.toContain(SECRET)
  })

  it('同一口令两次哈希的盐不同，但都能校验通过', async () => {
    const [a, b] = await Promise.all([hashPassword(SECRET), hashPassword(SECRET)])
    expect(a.split('$')[4]).not.toBe(b.split('$')[4])
    expect(await verifyPasswordHash(SECRET, a)).toBe(true)
    expect(await verifyPasswordHash(SECRET, b)).toBe(true)
  })

  it('口令不对 ⇒ false', async () => {
    expect(await verifyPasswordHash('wrong password', await hashPassword(SECRET))).toBe(false)
  })

  it('串的形状不对 ⇒ false 且不抛', async () => {
    expect(await verifyPasswordHash(SECRET, '')).toBe(false)
    expect(await verifyPasswordHash(SECRET, 'plaintext-ish')).toBe(false)
    expect(await verifyPasswordHash(SECRET, 'bcrypt$10$8$1$a$b')).toBe(false)
    expect(await verifyPasswordHash(SECRET, 'scrypt$32768$8$1$')).toBe(false)
    expect(await verifyPasswordHash(SECRET, 'scrypt$x$8$1$a$b')).toBe(false)
    expect(await verifyPasswordHash(SECRET, 'scrypt$32768$8$1$!!!$***')).toBe(false)
  })

  it('参数超出上界 ⇒ false：哈希串被篡改成天文数字时不会被拖死', async () => {
    expect(await verifyPasswordHash(SECRET, 'scrypt$2097152$8$1$WAAAAA$WAAAAA')).toBe(false)
  })

  it('空口令不能哈希', async () => {
    await expect(hashPassword('')).rejects.toThrow(/不能为空/)
  })
})

describe('generatePassword', () => {
  it('缺省长度 24，全部落在字符表内', () => {
    const p = generatePassword()
    expect(p).toHaveLength(PASSWORD_MIN_LENGTH)
    for (const ch of p) expect(PASSWORD_ALPHABET).toContain(ch)
  })

  it('两次生成不相同', () => {
    expect(generatePassword()).not.toBe(generatePassword())
  })

  it('可以指定更长的长度；短于下限 ⇒ 抛', () => {
    expect(generatePassword(32)).toHaveLength(32)
    expect(() => generatePassword(23)).toThrow(/至少/)
  })
})
```

- [ ] **Step 2: 跑测试，确认是「找不到模块」而失败**

Run: `pnpm --filter @platform/auth-core exec vitest run src/password.test.ts`
Expected: FAIL，`Test Files 1 failed`、`Tests no tests`，报错形如 `Error: Failed to load url ./password (resolved id: ./password) in …/password.test.ts. Does the file exist?`。

- [ ] **Step 3: 实现**

Create `packages/auth-core/src/password.ts`:

```ts
// password.ts — 平台超管密码的哈希、校验与生成（ADR 2026-12-16-platform-identity-self-hosted-design §4.3）。
//
// 为什么是 scrypt：node 内置（auth-core 不引第三方依赖）、抗 GPU，参数写进哈希串里，以后可以直接加固。
// 为什么没有兼容负担：Casdoor 的 bcrypt 哈希**不迁移**（ADR §13），切换时由命令给平台超管生成新密码。
//
// 哈希串格式（`$` 分隔，六段）：scrypt$N$r$p$<盐 base64url>$<哈希 base64url>
//   · 盐 32 字节，输出 64 字节；
//   · `maxmem` 必须显式给：node 默认 32MB，而 N=2^15、r=8 恰好顶到这个上限，不给会报
//     ERR_CRYPTO_INVALID_SCRYPT_PARAMS（memory limit exceeded）。
//
// 「只有平台超管有密码」由库里的检查约束保证（account_password_needs_admin），本文件只管算法。
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import type { ScryptOptions } from 'node:crypto'

export const PASSWORD_HASH_PREFIX = 'scrypt'
/** 命令生成密码的缺省长度（ADR §4.3：不少于 24 位） */
export const PASSWORD_MIN_LENGTH = 24
/** 密码字符表（56 个）：去掉易混的 0/O/o、1/l/I */
export const PASSWORD_ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'

const SCRYPT_N = 2 ** 15
const SCRYPT_R = 8
const SCRYPT_P = 1
const SALT_BYTES = 32
const KEY_BYTES = 64
const SCRYPT_MAXMEM = 64 * 1024 * 1024
/** 校验时接受的参数上界：哈希串若被篡改成天文数字，在这里被挡下，而不是把进程拖死 */
const N_MAX = 2 ** 20
const R_MAX = 16
const P_MAX = 16

function scryptAsync(plain: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(plain, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key)))
  })
}

/** 哈希口令。空口令直接抛——「有没有密码」是账号行的语义，不该由一个空串的哈希来表达 */
export async function hashPassword(plain: string): Promise<string> {
  if (plain.length === 0) throw new Error('hashPassword: 口令不能为空')
  const salt = randomBytes(SALT_BYTES)
  const key = await scryptAsync(plain, salt, KEY_BYTES, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  })
  return [
    PASSWORD_HASH_PREFIX, SCRYPT_N, SCRYPT_R, SCRYPT_P,
    salt.toString('base64url'), key.toString('base64url'),
  ].join('$')
}

/** 校验口令。任何形状问题都返回 false，不抛：调用方只关心「对不对」 */
export async function verifyPasswordHash(plain: string, stored: string): Promise<boolean> {
  const parts = stored.split('$')
  if (parts.length !== 6 || parts[0] !== PASSWORD_HASH_PREFIX) return false
  const n = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false
  // N 必须是 2 的幂（scrypt 的要求），且三个参数都落在保守的上界内
  if (n < 2 || n > N_MAX || (n & (n - 1)) !== 0 || r < 1 || r > R_MAX || p < 1 || p > P_MAX) return false
  const salt = Buffer.from(parts[4], 'base64url')
  const expected = Buffer.from(parts[5], 'base64url')
  if (salt.length === 0 || expected.length === 0 || expected.length > 512) return false
  try {
    const actual = await scryptAsync(plain, salt, expected.length, { N: n, r, p, maxmem: SCRYPT_MAXMEM })
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

/**
 * 生成随机密码。拒绝采样：只接受小于 `256 - 256 % 字符表长度` 的字节再取模，避免取模偏差
 * （字符表 56 个，256 不是它的整数倍，直接 `% 56` 会让前 32 个字符略更常见）。
 */
export function generatePassword(length: number = PASSWORD_MIN_LENGTH): string {
  if (!Number.isInteger(length) || length < PASSWORD_MIN_LENGTH) {
    throw new Error(`generatePassword: 长度至少 ${PASSWORD_MIN_LENGTH} 位`)
  }
  const limit = 256 - (256 % PASSWORD_ALPHABET.length)
  let out = ''
  while (out.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte >= limit) continue
      out += PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length]
      if (out.length === length) break
    }
  }
  return out
}
```

在 `packages/auth-core/src/public.ts` 的**文件末尾**追加（值导出；本任务没有类型要转出）：

```ts
export { hashPassword, verifyPasswordHash, generatePassword } from './password'
```

- [ ] **Step 4: 桶文件护栏补断言**

在 `packages/auth-core/src/public.test.ts` 的用例「桶文件运行时可加载（事故护栏）」里，`expect(typeof barrel.normalizeScopes).toBe('function')` 这一行**之后**加：

```ts
    expect(typeof barrel.hashPassword).toBe('function')
    expect(typeof barrel.verifyPasswordHash).toBe('function')
    expect(typeof barrel.generatePassword).toBe('function')
```

- [ ] **Step 5: 跑测试，确认通过**

Run: `pnpm --filter @platform/auth-core exec vitest run src/password.test.ts src/public.test.ts`
Expected: PASS，`password.test.ts` 9 个用例、`public.test.ts` 6 个用例全过（一次 scrypt 约 100ms）。

- [ ] **Step 6: 类型检查与架构门禁**

Run: `pnpm --filter @platform/auth-core typecheck && pnpm exec tsx scripts/lint-architecture.mjs`
Expected: tsc 无输出；最后一行 `lint-architecture: OK`。

- [ ] **Step 7: 提交**

```bash
git add packages/auth-core/src/password.ts packages/auth-core/src/password.test.ts \
  packages/auth-core/src/public.ts packages/auth-core/src/public.test.ts
git commit -m "feat(auth): 平台超管密码的 scrypt 哈希、校验与生成" -m "Part of #3240"
```

---

### Task 2: `scopesFor`——权限计算的唯一入口（auth-core）

**Files:**
- Create: `packages/auth-core/src/scopes-for.ts`
- Create: `packages/auth-core/src/scopes-for.test.ts`
- Modify: `packages/auth-core/src/public.ts`（末尾追加导出）
- Modify: `packages/auth-core/src/public.test.ts`

**Interfaces:**
- Consumes: 既有的 `effectiveScopes(userName, roles, perms)`、`normalizeScopes(claims)`。
- Produces: 本文件用到一个本任务**只定义类型**的形状 `{ code: string; users: string[]; roles: string[] }`（Task 3 把它命名为 `IdentityGrant`）。签名：`scopesFor(account: { name: string; isPlatformAdmin: boolean }, roles: readonly string[], grants: ReadonlyArray<{ code: string; users: string[]; roles: string[] }>, universe: readonly string[]): string[]`。

- [ ] **Step 1: 写失败的测试**

Create `packages/auth-core/src/scopes-for.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { effectiveScopes } from './effective-scopes'
import { scopesFor } from './scopes-for'

const grants = [
  { code: 'ticket:view', users: ['alice'], roles: [] },
  { code: 'ticket:edit', users: [], roles: ['ops'] },
  { code: 'ticket:admin', users: ['bob'], roles: ['finance'] },
]
const universe = ['tenant:admin', 'ticket:view', 'ticket:edit', 'ticket:admin', 'forms:global-manage']

describe('scopesFor', () => {
  it('普通账号：直挂 ∪ 角色关联，与 effectiveScopes 逐值一致', () => {
    const got = scopesFor({ name: 'alice', isPlatformAdmin: false }, ['ops'], grants, universe)
    expect(got).toEqual(['ticket:edit', 'ticket:view'])
    expect(got).toEqual(effectiveScopes(
      'alice',
      ['ops'],
      grants.map((g) => ({ users: g.users, roles: g.roles, resources: [g.code] })),
    ))
  })

  it('普通账号拿不到没人授的码，哪怕码在全集里', () => {
    expect(scopesFor({ name: 'nobody', isPlatformAdmin: false }, [], grants, universe)).toEqual([])
  })

  it('平台超管：恰好是全集（含平台专属码），排序去重；不看它自己的授权行', () => {
    expect(scopesFor({ name: 'root', isPlatformAdmin: true }, ['ops'], grants, universe))
      .toEqual(['forms:global-manage', 'tenant:admin', 'ticket:admin', 'ticket:edit', 'ticket:view'])
  })

  it('平台超管：全集里的空串被过滤', () => {
    expect(scopesFor({ name: 'root', isPlatformAdmin: true }, [], [], ['b:2', '', 'a:1']))
      .toEqual(['a:1', 'b:2'])
  })

  it('授权行里不在全集中的码（已下线模块遗留）对普通账号照常算进来——与迁移前一致，门卫不认它，所以无害', () => {
    expect(scopesFor(
      { name: 'alice', isPlatformAdmin: false },
      [],
      [{ code: 'gone:code', users: ['alice'], roles: [] }],
      universe,
    )).toEqual(['gone:code'])
  })
})
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `pnpm --filter @platform/auth-core exec vitest run src/scopes-for.test.ts`
Expected: FAIL，`Test Files 1 failed`、`Tests no tests`，报错形如 `Error: Failed to load url ./scopes-for (resolved id: ./scopes-for) in …/scopes-for.test.ts. Does the file exist?`。

- [ ] **Step 3: 实现**

Create `packages/auth-core/src/scopes-for.ts`:

```ts
// scopes-for.ts — 「这个账号能做什么」的唯一计算入口（ADR 2026-12-16-platform-identity-self-hosted-design §4.1.2）。
//
// 两条规则，只在这里生效：
//   · 普通账号：直挂 ∪ 角色关联——委托给 effectiveScopes，语义与迁移前逐字一致；
//   · 平台超管：权限码全集（含平台专属码）。
// 全集来自 manifest（PLATFORM_BUILTIN_PERMISSIONS + 各模块声明），由调用方传入，库里不存。
// 「全持有」只是 scopes 这一维：部门门、报表资产授权等数据门在模块里照常判，不归本函数。
import { effectiveScopes } from './effective-scopes'
import { normalizeScopes } from './normalize-scopes'

export function scopesFor(
  account: { name: string; isPlatformAdmin: boolean },
  roles: readonly string[],
  grants: ReadonlyArray<{ code: string; users: string[]; roles: string[] }>,
  universe: readonly string[],
): string[] {
  if (account.isPlatformAdmin) return normalizeScopes({ scopes: [...universe] })
  // 授权是一行一个码；effectiveScopes 吃的是「一条记录带一组 resources」的形状，逐行包一层
  return effectiveScopes(
    account.name,
    [...roles],
    grants.map((g) => ({ users: g.users, roles: g.roles, resources: [g.code] })),
  )
}
```

在 `packages/auth-core/src/public.ts` 文件末尾追加：

```ts
export { scopesFor } from './scopes-for'
```

- [ ] **Step 4: 桶文件护栏补断言**

在 `packages/auth-core/src/public.test.ts` 的「桶文件运行时可加载（事故护栏）」用例里，`expect(typeof barrel.generatePassword).toBe('function')` 之后加：

```ts
    expect(typeof barrel.scopesFor).toBe('function')
```

- [ ] **Step 5: 跑测试，确认通过**

Run: `pnpm --filter @platform/auth-core exec vitest run src/scopes-for.test.ts src/public.test.ts`
Expected: PASS，`scopes-for.test.ts` 5 个用例、`public.test.ts` 6 个用例全过。

- [ ] **Step 6: 提交**

```bash
git add packages/auth-core/src/scopes-for.ts packages/auth-core/src/scopes-for.test.ts \
  packages/auth-core/src/public.ts packages/auth-core/src/public.test.ts
git commit -m "feat(auth): scopesFor——普通账号与平台超管的权限计算入口" -m "Part of #3240"
```

---

### Task 3: `IdentityStore` 契约类型（auth-core）

**Files:**
- Create: `packages/auth-core/src/identity-store.ts`
- Create: `packages/auth-core/src/identity-store.test.ts`
- Modify: `packages/auth-core/src/public.ts`（末尾追加类型导出）

**Interfaces:**
- Produces: `IdentityAccount`、`IdentityRole`、`IdentityGrant`、`CreateAccountInput`、`AccountSource`、`IdentityStore`（形状见代码）。Task 5 的 `PgIdentityStore` 实现 `IdentityStore`；Task 9 的 `resolveIdentity` 以它为参数。
- 与 ADR 的一处细化：ADR §4.1.1 里写的是 `via: string`，这里收窄成四个值的字面量联合 `AccountSource`（就是 ADR §4.2 注释里列的四个来源 `migration | wecom-sync | wecom-jit | cli`）。PR2 的调用点只会传这四个值。

- [ ] **Step 1: 写失败的测试**

Create `packages/auth-core/src/identity-store.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import type { IdentityAccount, IdentityGrant, IdentityStore } from './identity-store'
import * as barrel from './public'

const account: IdentityAccount = {
  name: 'alice', displayName: 'Alice', roles: [], isForbidden: false, isPlatformAdmin: false, wecomUserId: null,
}
const grant: IdentityGrant = { code: 'a:b', users: ['alice'], roles: [] }

// 编译期检查：接口按 ADR §4.1.1 的形状可以被打满（少一个方法、多一个必填参数都会在这里红）
const store: IdentityStore = {
  getUser: async () => account,
  findAccountByWecom: async () => account,
  listUsers: async () => [account],
  listRoles: async () => [{ name: 'ops', displayName: '运营', users: ['alice'] }],
  getGrants: async () => [grant],
  verifyPassword: async () => ({ name: 'alice' }),
  createUser: async () => {},
  setUserForbidden: async () => {},
  deleteUser: async () => {},
  createRole: async () => {},
  deleteRole: async () => {},
  setRoleMembers: async () => {},
  grantToUser: async () => {},
  revokeFromUser: async () => {},
  grantToRole: async () => {},
  revokeFromRole: async () => {},
}

describe('IdentityStore 契约', () => {
  it('接口在运行时没有重量：桶文件里没有以值身份出现的类型', () => {
    expect(store.getUser).toBeTypeOf('function')
    expect(grant.code).toBe('a:b')
    for (const name of [
      'IdentityAccount', 'IdentityRole', 'IdentityGrant', 'IdentityStore', 'CreateAccountInput', 'AccountSource',
    ]) {
      expect(name in barrel).toBe(false)
    }
  })
})
```

- [ ] **Step 2: 确认红灯在类型检查这一侧**

Run: `pnpm --filter @platform/auth-core typecheck`
Expected: 报 `src/identity-store.test.ts(2,68): error TS2307: Cannot find module './identity-store' or its corresponding type declarations.`，退出码 2。

> 这个任务别拿 vitest 当红灯：测试只做 `import type`，类型导入在运行时被擦掉，文件不存在时 vitest 照样 `1 passed`——那是空转的绿。

- [ ] **Step 3: 实现类型文件**

Create `packages/auth-core/src/identity-store.ts`:

```ts
// identity-store.ts — 身份存储的契约类型（ADR 2026-12-16-platform-identity-self-hosted-design §4.1.1）。
//
// 纯类型文件，没有任何运行时代码：契约与纯函数留在 auth-core（不引数据库依赖），
// SQL 实现在宿主（apps/server/src/identity/）。
//
// 方法名与参数刻意和 CasdoorClient 的公开方法**同形**——调用点的改接是机械替换，不改语义。
// 契约（与 CasdoorClient.getUser 同款）：「真的不存在」返回 null；任何故障抛错。
//
// 桶文件（public.ts）只能以 `export type` 转出这里的东西（桶文件纪律：值导出清单里绝不混入类型）。

/** 账号。`name` 就是各处既有的 Casdoor 用户名（身份绑定、个人 Key、审计都用它）——不改名 */
export interface IdentityAccount {
  name: string
  displayName: string
  /** 角色短名（不带 org 前缀） */
  roles: string[]
  isForbidden: boolean
  /** 平台超管标记：持本租户全部权限码，对租户管理员只读（ADR §4.4） */
  isPlatformAdmin: boolean
  /** 企微 userid；null = 没有绑定企微身份 */
  wecomUserId: string | null
}

export interface IdentityRole {
  name: string
  displayName: string
  /** 成员账号名（短名） */
  users: string[]
}

/** 一行授权：一个权限码，以及直挂它的账号和持有它的角色（都是短名） */
export interface IdentityGrant {
  code: string
  users: string[]
  roles: string[]
}

/** 账号来源（迁移报告与排障时用来回答「这个号是怎么来的」） */
export type AccountSource = 'migration' | 'wecom-sync' | 'wecom-jit' | 'cli'

export interface CreateAccountInput {
  name: string
  /** 缺省用账号名 */
  displayName?: string
  wecomUserId?: string
  /** 缺省 false */
  isForbidden?: boolean
  via: AccountSource
}

export interface IdentityStore {
  // ── 读 ──
  /** 只有「真的不存在」返回 null；存储故障抛错 */
  getUser(name: string): Promise<IdentityAccount | null>
  /** 企微登录找账号：先按企微 ID，找不到再按「账号名等于 userid」 */
  findAccountByWecom(userid: string): Promise<IdentityAccount | null>
  listUsers(): Promise<IdentityAccount[]>
  listRoles(): Promise<IdentityRole[]>
  getGrants(): Promise<IdentityGrant[]>
  /**
   * 密码登录。只有带平台超管标记、未禁用、设了密码的账号才可能通过；
   * 其余一律返回 null——与「密码不对」不可区分，不暴露账号是否存在。
   */
  verifyPassword(username: string, password: string): Promise<{ name: string } | null>
  // ── 写 ──
  createUser(input: CreateAccountInput): Promise<void>
  setUserForbidden(name: string, forbidden: boolean): Promise<void>
  deleteUser(name: string): Promise<void>
  createRole(input: { name: string; displayName?: string }): Promise<void>
  deleteRole(name: string): Promise<void>
  setRoleMembers(name: string, users: readonly string[]): Promise<void>
  grantToUser(code: string, user: string): Promise<void>
  revokeFromUser(code: string, user: string): Promise<void>
  grantToRole(code: string, role: string): Promise<void>
  revokeFromRole(code: string, role: string): Promise<void>
}
```

在 `packages/auth-core/src/public.ts` 文件末尾追加（**必须是 `export type`**）：

```ts
export type {
  AccountSource,
  CreateAccountInput,
  IdentityAccount,
  IdentityGrant,
  IdentityRole,
  IdentityStore,
} from './identity-store'
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `pnpm --filter @platform/auth-core exec vitest run src/identity-store.test.ts src/public.test.ts`
Expected: PASS，`identity-store.test.ts` 1 个用例、`public.test.ts` 6 个用例全过。

- [ ] **Step 5: 类型检查与架构门禁**

Run: `pnpm --filter @platform/auth-core typecheck && pnpm exec tsx scripts/lint-architecture.mjs`
Expected: tsc 无输出；`lint-architecture: OK`。

- [ ] **Step 6: 提交**

```bash
git add packages/auth-core/src/identity-store.ts packages/auth-core/src/identity-store.test.ts packages/auth-core/src/public.ts
git commit -m "feat(auth): IdentityStore 契约类型（与 Casdoor 客户端同形）" -m "Part of #3240"
```

---

### Task 4: 迁移 026——账号、角色、成员、授权五张表

**Files:**
- Create: `apps/server/src/migrations/026_identity.sql`
- Create: `apps/server/src/identity/identity-schema.test.ts`

**Interfaces:**
- Consumes: 既有的 `runMigrations(pool, 'platform', dir)`（`apps/server/src/migrate.ts`）。
- Produces: `platform.account`、`platform.role`、`platform.account_role`、`platform.account_grant`、`platform.role_grant`；约束名 `account_password_needs_admin`、`account_wecom_uq`。Task 5–8 的 SQL 依赖这些表与约束名。

- [ ] **Step 1: 写失败的测试**

Create `apps/server/src/identity/identity-schema.test.ts`:

```ts
// identity-schema.test.ts — 迁移 026 的五张表与结构约束（ADR 2026-12-16-platform-identity-self-hosted-design §4.2）。
// 直接用 SQL 探约束：这里的断言对象是「库的结构」；PgIdentityStore 的行为在 pg-identity-store.test.ts。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { runMigrations } from '../migrate'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip

const TENANT_A = 92620
const TENANT_B = 92621

describePg('迁移 026：身份五张表的结构', () => {
  const pool = new Pool({ connectionString: dbUrl })
  const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url))

  beforeAll(async () => {
    await runMigrations(pool, 'platform', migrationsDir)
    await pool.query(
      `insert into platform.tenant(id, slug, casdoor_org) values ($1,'idp1-schema-a','org-idp1-schema-a'), ($2,'idp1-schema-b','org-idp1-schema-b')
        on conflict (id) do nothing`,
      [TENANT_A, TENANT_B],
    )
  }, 30_000)

  afterAll(async () => {
    await pool.query('delete from platform.tenant where id = any($1)', [[TENANT_A, TENANT_B]]).catch(() => {})
    await pool.end().catch(() => {})
  })

  it('五张表都在 platform schema 里', async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      `select table_name from information_schema.tables
        where table_schema = 'platform' and table_name = any($1::text[]) order by table_name`,
      [['account', 'role', 'account_role', 'account_grant', 'role_grant']],
    )
    expect(rows.map((r) => r.table_name)).toEqual(['account', 'account_grant', 'account_role', 'role', 'role_grant'])
  })

  it('有密码的必须是平台超管（检查约束 account_password_needs_admin）', async () => {
    await expect(pool.query(
      `insert into platform.account(tenant_id, name, display_name, password_hash, created_via)
       values ($1,'pw-not-admin','pw-not-admin','scrypt$x','cli')`,
      [TENANT_A],
    )).rejects.toMatchObject({ code: '23514', constraint: 'account_password_needs_admin' }) // 23514 = 检查约束
    // 超管可以带密码
    await pool.query(
      `insert into platform.account(tenant_id, name, display_name, password_hash, is_platform_admin, created_via)
       values ($1,'pw-admin','pw-admin','scrypt$x',true,'cli')`,
      [TENANT_A],
    )
  })

  it('同一租户内企微 ID 唯一；不同租户可以用同一个；没有企微 ID 的账号不受限', async () => {
    const insert = (tenant: number, name: string, wecom: string | null) => pool.query(
      `insert into platform.account(tenant_id, name, display_name, wecom_userid, created_via) values ($1,$2,$2,$3,'cli')`,
      [tenant, name, wecom],
    )
    await insert(TENANT_A, 'wx-a', 'wx001')
    await expect(insert(TENANT_A, 'wx-b', 'wx001'))
      .rejects.toMatchObject({ code: '23505', constraint: 'account_wecom_uq' })
    await insert(TENANT_B, 'wx-c', 'wx001')
    await insert(TENANT_A, 'svc-1', null)
    await insert(TENANT_A, 'svc-2', null)
  })

  it('删账号：它的角色成员关系与账号授权随外键级联消失；角色上的授权不受影响', async () => {
    await pool.query(`insert into platform.role(tenant_id, name, display_name) values ($1,'r-cascade','r-cascade')`, [TENANT_A])
    await pool.query(`insert into platform.account(tenant_id, name, display_name, created_via) values ($1,'gone','gone','cli')`, [TENANT_A])
    await pool.query(`insert into platform.account_role(tenant_id, role_name, account_name) values ($1,'r-cascade','gone')`, [TENANT_A])
    await pool.query(`insert into platform.account_grant(tenant_id, code, account_name) values ($1,'x:y','gone')`, [TENANT_A])
    await pool.query(`insert into platform.role_grant(tenant_id, code, role_name) values ($1,'x:z','r-cascade')`, [TENANT_A])
    await pool.query(`delete from platform.account where tenant_id = $1 and name = 'gone'`, [TENANT_A])
    const gone = await pool.query<{ n: number }>(
      `select (select count(*)::int from platform.account_role where tenant_id = $1 and account_name = 'gone')
            + (select count(*)::int from platform.account_grant where tenant_id = $1 and account_name = 'gone') as n`,
      [TENANT_A],
    )
    expect(gone.rows[0].n).toBe(0)
    const kept = await pool.query<{ n: number }>(
      `select count(*)::int as n from platform.role_grant where tenant_id = $1 and role_name = 'r-cascade'`,
      [TENANT_A],
    )
    expect(kept.rows[0].n).toBe(1)
  })

  it('删角色：还有成员时删不掉（restrict）', async () => {
    await pool.query(`insert into platform.role(tenant_id, name, display_name) values ($1,'r-members','r-members')`, [TENANT_A])
    await pool.query(`insert into platform.account(tenant_id, name, display_name, created_via) values ($1,'m1','m1','cli')`, [TENANT_A])
    await pool.query(`insert into platform.account_role(tenant_id, role_name, account_name) values ($1,'r-members','m1')`, [TENANT_A])
    await expect(pool.query(`delete from platform.role where tenant_id = $1 and name = 'r-members'`, [TENANT_A]))
      .rejects.toMatchObject({ code: '23503' })
  })

  it('删角色：还有授权时删不掉（restrict）', async () => {
    await pool.query(`insert into platform.role(tenant_id, name, display_name) values ($1,'r-grants','r-grants')`, [TENANT_A])
    await pool.query(`insert into platform.role_grant(tenant_id, code, role_name) values ($1,'x:g','r-grants')`, [TENANT_A])
    await expect(pool.query(`delete from platform.role where tenant_id = $1 and name = 'r-grants'`, [TENANT_A]))
      .rejects.toMatchObject({ code: '23503' })
  })

  it('迁移可重跑：第二次零 applied', async () => {
    expect(await runMigrations(pool, 'platform', migrationsDir)).toEqual([])
  })
})
```

- [ ] **Step 2: 跑测试，确认因为表不存在而失败**

```bash
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' \
  pnpm --filter @platform/server exec vitest run src/identity/identity-schema.test.ts
```

Expected: FAIL，`Tests  6 failed | 1 passed (7)`。第一个用例报 `expected [] to deeply equal [ 'account', … ]`（表还没建）；中间四个报 `relation "platform.account" does not exist`；「迁移可重跑」那条在 026 存在之前是空转通过的——它单独绿不算数。确认输出里**没有 skipped**（有 `DATABASE_URL`，用例真的跑了）。

- [ ] **Step 3: 写迁移**

Create `apps/server/src/migrations/026_identity.sql`:

```sql
-- 026_identity.sql — 平台自持身份与权限：账号、角色、成员、授权五张表
--（ADR docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md §4.2，umbrella #3240）。
--
-- 为什么要有这五张表：账号、角色、权限授予的权威从共享 Casdoor 迁到平台库。
-- 切换开关 PLATFORM_IDENTITY_SOURCE 默认仍走 Casdoor——本迁移只建表、不写任何行；
-- 存量数据由导入工具在切换前灌入（后续 PR）。
--
-- 结构上的三个硬约束（不靠调用方自觉）：
--   ① account_password_needs_admin：有密码的必须是平台超管（ADR D1、§4.3）；
--   ② account_wecom_uq：同一租户内一个企微 ID 只对应一个账号。是**部分**唯一索引——没有企微 ID 的账号
--      可以有任意多个（服务账号、命令建的账号都属这一类）；
--   ③ 删账号时它的成员关系与账号授权随外键级联消失；角色还有成员或授权时删不掉（restrict，ADR §6 第 5 条）
--      ——不靠代码里「先查后删」。
--
-- 不建权限码目录表：码的全集来自 manifest，库里只有授予关系（ADR §4.2）。
-- 订阅沿用既有的 platform.tenant_module，本迁移不动它。
--
-- 编号 026：取 main 上的下一个空号（025 是 identity_link 的订正）。
-- 幂等：create table / index if not exists；不含 DML，可随每次部署重跑。
create table if not exists platform.account (
  tenant_id         integer not null references platform.tenant(id) on delete cascade,
  name              text    not null,            -- 账号名 = 各处既有的 Casdoor 用户名（不改名，ADR D5）
  display_name      text    not null,
  wecom_userid      text,                        -- 企微 userid；NULL = 没有绑定企微身份
  is_forbidden      boolean not null default false,
  is_platform_admin boolean not null default false,
  password_hash     text,                        -- scrypt 哈希串；NULL = 不能密码登录
  created_via       text    not null,            -- migration | wecom-sync | wecom-jit | cli
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  primary key (tenant_id, name),
  constraint account_password_needs_admin
    check (password_hash is null or is_platform_admin)
);
-- 同租户内企微 ID 唯一；只对「有企微 ID」的行生效
create unique index if not exists account_wecom_uq
  on platform.account (tenant_id, wecom_userid) where wecom_userid is not null;

create table if not exists platform.role (
  tenant_id    integer not null references platform.tenant(id) on delete cascade,
  name         text    not null,                 -- 角色短名 = 数据范围分配里的主体名（不改名）
  display_name text    not null,
  created_at   timestamptz not null default now(),
  primary key (tenant_id, name)
);

create table if not exists platform.account_role (
  tenant_id    integer not null,
  role_name    text    not null,
  account_name text    not null,
  primary key (tenant_id, role_name, account_name),
  -- restrict：角色还有成员时删不掉（先摘干净再删，ADR §6 第 5 条）
  constraint account_role_role_fk
    foreign key (tenant_id, role_name) references platform.role(tenant_id, name) on delete restrict,
  -- cascade：删账号时它的成员关系一并消失
  constraint account_role_account_fk
    foreign key (tenant_id, account_name) references platform.account(tenant_id, name) on delete cascade
);
create index if not exists account_role_account_idx
  on platform.account_role (tenant_id, account_name);

-- 账号直接持有的权限码
create table if not exists platform.account_grant (
  tenant_id    integer not null references platform.tenant(id) on delete cascade,
  code         text    not null,                 -- manifest 里声明的权限码；已下线模块遗留的孤儿码允许存在（ADR §4.2）
  account_name text    not null,
  granted_by   text,                             -- 操作者账号；导入工具写 migration
  granted_at   timestamptz not null default now(),
  primary key (tenant_id, code, account_name),
  constraint account_grant_account_fk
    foreign key (tenant_id, account_name) references platform.account(tenant_id, name) on delete cascade
);
create index if not exists account_grant_account_idx
  on platform.account_grant (tenant_id, account_name);

-- 角色持有的权限码
create table if not exists platform.role_grant (
  tenant_id integer not null references platform.tenant(id) on delete cascade,
  code      text    not null,
  role_name text    not null,
  granted_by text,
  granted_at timestamptz not null default now(),
  primary key (tenant_id, code, role_name),
  -- restrict：角色还有授权时删不掉（今天在 Casdoor 里删角色不清引用，重建同名角色会继承旧授权）
  constraint role_grant_role_fk
    foreign key (tenant_id, role_name) references platform.role(tenant_id, name) on delete restrict
);
create index if not exists role_grant_role_idx
  on platform.role_grant (tenant_id, role_name);
```

- [ ] **Step 4: 跑测试，确认通过**

Run（同 Step 2 的命令）: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' pnpm --filter @platform/server exec vitest run src/identity/identity-schema.test.ts`
Expected: PASS，7 个用例全过、0 skipped。

> 如果报的却是别的旧迁移的错（专属库里残留了半截状态），回到 Task 0 Step 3 重建专属库再跑。

- [ ] **Step 5: 提交**

```bash
git add apps/server/src/migrations/026_identity.sql apps/server/src/identity/identity-schema.test.ts
git commit -m "feat(auth): 迁移 026——账号/角色/成员/授权五张表" -m "Part of #3240"
```

---

### Task 5: 错误类型与 `PgIdentityStore` 的读方法、密码校验

**Files:**
- Create: `apps/server/src/identity/identity-errors.ts`
- Create: `apps/server/src/identity/pg-identity-store.ts`
- Create: `apps/server/src/identity/pg-identity-store.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `verifyPasswordHash`；Task 3 的 `IdentityStore` / `IdentityAccount` / `IdentityRole` / `IdentityGrant`；既有的 `resolveTenantIdByOrg(exec, org): Promise<number | null>`（`apps/server/src/tenant-source.ts`）。
- Produces:
  - `class IdentityStoreError extends Error { readonly code: IdentityStoreErrorCode }`，`IdentityStoreErrorCode` 是字符串联合（见代码）。
  - `class PgIdentityStore implements IdentityStore`，构造 `new PgIdentityStore(pool: Pool, org: string)`；本任务实现 `getUser`、`findAccountByWecom`、`listUsers`、`listRoles`、`getGrants`、`verifyPassword`。常量 `RESERVED_ACCOUNT_NAMES`（Task 6 用）。
- 错误类型放在宿主、不放进契约：Casdoor 适配器（PR2）抛的是它自己的故障，调用点对不是 `IdentityStoreError` 的抛错按既有口径（降级或 503）处理。PR2 若需要适配器也给出可判别码，再把它上提进契约。

- [ ] **Step 1: 写失败的测试**

Create `apps/server/src/identity/pg-identity-store.test.ts`（本任务只放「读」这一组；后面的任务往同一个文件里追加）:

```ts
// pg-identity-store.test.ts — PgIdentityStore 的行为（ADR 2026-12-16-platform-identity-self-hosted-design §4.1、§4.4）。
// 库的结构约束在 identity-schema.test.ts；这里断言的是存储方法的行为与可判别错误。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { verifyPasswordHash } from '@platform/auth-core'
import { runMigrations } from '../migrate'
import { IdentityStoreError, type IdentityStoreErrorCode } from './identity-errors'
import { PgIdentityStore } from './pg-identity-store'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip

const ORG = 'org-idp1-store'
const TENANT = 92610

/** 断言一个 Promise 以指定 code 的 IdentityStoreError 拒绝 */
async function expectCode(p: Promise<unknown>, code: IdentityStoreErrorCode): Promise<void> {
  const err = await p.then(() => null, (e: unknown) => e)
  expect(err).toBeInstanceOf(IdentityStoreError)
  expect((err as IdentityStoreError).code).toBe(code)
}

describePg('PgIdentityStore', () => {
  const pool = new Pool({ connectionString: dbUrl })
  const store = new PgIdentityStore(pool, ORG)

  beforeAll(async () => {
    await runMigrations(pool, 'platform', fileURLToPath(new URL('../migrations', import.meta.url)))
    await pool.query(
      `insert into platform.tenant(id, slug, casdoor_org) values ($1,'idp1-store',$2) on conflict (id) do nothing`,
      [TENANT, ORG],
    )
  }, 30_000)

  afterAll(async () => {
    await pool.query('delete from platform.tenant where id = $1', [TENANT]).catch(() => {})
    await pool.end().catch(() => {})
  })

  /** 直接用 SQL 造账号（写方法在后面的任务里才有；读用例不该依赖它们） */
  async function seedAccount(name: string, opts: { wecom?: string; forbidden?: boolean } = {}): Promise<void> {
    await pool.query(
      `insert into platform.account(tenant_id, name, display_name, wecom_userid, is_forbidden, created_via)
       values ($1, $2, $2, $3, $4, 'cli')
       on conflict (tenant_id, name) do update set wecom_userid = excluded.wecom_userid, is_forbidden = excluded.is_forbidden`,
      [TENANT, name, opts.wecom ?? null, opts.forbidden === true],
    )
  }

  describe('读', () => {
    beforeAll(async () => {
      await seedAccount('alice', { wecom: 'wx-alice' })
      await seedAccount('bob') // 存量形态：没有企微 ID，账号名就是企微 userid
      await pool.query(
        `insert into platform.role(tenant_id, name, display_name) values ($1,'ops','运营') on conflict (tenant_id, name) do nothing`,
        [TENANT],
      )
      await pool.query(
        `insert into platform.account_role(tenant_id, role_name, account_name) values ($1,'ops','alice') on conflict do nothing`,
        [TENANT],
      )
      await pool.query(
        `insert into platform.account_grant(tenant_id, code, account_name) values ($1,'ticket:view','alice'), ($1,'ticket:edit','alice') on conflict do nothing`,
        [TENANT],
      )
      await pool.query(
        `insert into platform.role_grant(tenant_id, code, role_name) values ($1,'ticket:view','ops') on conflict do nothing`,
        [TENANT],
      )
    })

    it('getUser：不存在 → null；存在 → 账号形状（角色短名、企微 ID、两个标记）', async () => {
      expect(await store.getUser('no-such-account')).toBeNull()
      expect(await store.getUser('alice')).toEqual({
        name: 'alice', displayName: 'alice', roles: ['ops'],
        isForbidden: false, isPlatformAdmin: false, wecomUserId: 'wx-alice',
      })
    })

    it('findAccountByWecom：先按企微 ID；没有企微 ID 的存量账号按账号名回退；都没有 → null', async () => {
      expect((await store.findAccountByWecom('wx-alice'))?.name).toBe('alice')
      expect((await store.findAccountByWecom('bob'))?.name).toBe('bob')
      expect(await store.findAccountByWecom('nobody')).toBeNull()
    })

    it('listUsers / listRoles：按名排序；成员是账号短名', async () => {
      expect((await store.listUsers()).map((u) => u.name)).toEqual(['alice', 'bob'])
      expect(await store.listRoles()).toEqual([{ name: 'ops', displayName: '运营', users: ['alice'] }])
    })

    it('getGrants：账号授权与角色授权按码合并成一行，按码排序', async () => {
      expect(await store.getGrants()).toEqual([
        { code: 'ticket:edit', users: ['alice'], roles: [] },
        { code: 'ticket:view', users: ['alice'], roles: ['ops'] },
      ])
    })

    it('findAccountByWecom：账号名与别人的企微 ID 撞车时，企微 ID 那条优先', async () => {
      await seedAccount('carol', { wecom: 'dave' })
      await seedAccount('dave')
      expect((await store.findAccountByWecom('dave'))?.name).toBe('carol')
    })

    it('verifyPassword：账号不存在、账号没有密码 → 都是 null（与密码错不可区分）', async () => {
      expect(await store.verifyPassword('no-such-account', 'whatever-pass')).toBeNull()
      expect(await store.verifyPassword('alice', 'whatever-pass')).toBeNull()
    })
  })

  it('org 在 platform.tenant 里不存在 → UNKNOWN_ORG', async () => {
    await expectCode(new PgIdentityStore(pool, 'org-idp1-no-such').getUser('alice'), 'UNKNOWN_ORG')
  })
})
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' pnpm --filter @platform/server exec vitest run src/identity/pg-identity-store.test.ts`
Expected: FAIL，`Test Files 1 failed`、`Tests no tests`，报错形如 `Error: Failed to load url ./identity-errors (resolved id: ./identity-errors) in …/pg-identity-store.test.ts. Does the file exist?`（测试先引到的是 `./identity-errors`）。

- [ ] **Step 3: 实现错误类型**

Create `apps/server/src/identity/identity-errors.ts`:

```ts
// identity-errors.ts — 身份存储的可判别错误（ADR 2026-12-16-platform-identity-self-hosted-design §4.1）。
// 调用点（登录路、管理路由、命令）按 code 分支；message 只给人看，不承载契约。
export type IdentityStoreErrorCode =
  // org 在 platform.tenant 里不存在
  | 'UNKNOWN_ORG'
  | 'ACCOUNT_NOT_FOUND'
  | 'ACCOUNT_EXISTS'
  // tenantsub：旧订阅锚用户名，保留禁用
  | 'RESERVED_NAME'
  // 同一租户内企微 ID 已被别的账号占用
  | 'WECOM_ID_CONFLICT'
  | 'INVALID_INPUT'
  | 'ROLE_NOT_FOUND'
  | 'ROLE_EXISTS'
  // 角色还有成员或授权：先摘干净再删（ADR §6 第 5 条）
  | 'ROLE_NOT_EMPTY'
  // 对非平台超管账号做了只有超管才能做的操作（设密码、降级）
  | 'NOT_PLATFORM_ADMIN'

export class IdentityStoreError extends Error {
  readonly code: IdentityStoreErrorCode

  constructor(code: IdentityStoreErrorCode, message: string) {
    super(message)
    this.name = 'IdentityStoreError'
    this.code = code
  }
}
```

- [ ] **Step 4: 实现存储的读部分**

Create `apps/server/src/identity/pg-identity-store.ts`:

```ts
// pg-identity-store.ts — IdentityStore 的平台库实现（ADR 2026-12-16-platform-identity-self-hosted-design §4.1、§4.2）。
//
// 只碰 platform.*（B1）。一个实例服务一个租户 org：tenant_id 首次用到时解析并缓存。
// 契约（与 CasdoorClient.getUser 同款）：「真的不存在」返回 null；任何故障抛错。
// 可判别的失败（账号已存在、角色非空……）抛 IdentityStoreError，调用点按 code 分支。
//
// 平台超管的写保护**不在这里**：通用方法对超管账号一视同仁，命令（改密、降级）要靠它们；
// 「租户管理员不能改超管」是管理路由那一层的职责（ADR §4.4），随调用点改接的 PR 落地。
//
// 本文件在本 PR 里没有任何生产调用方（不接线）。
import { DatabaseError, type Pool } from 'pg'
import {
  verifyPasswordHash,
  type IdentityAccount,
  type IdentityGrant,
  type IdentityRole,
  type IdentityStore,
} from '@platform/auth-core'
import { resolveTenantIdByOrg } from '../tenant-source'
import { IdentityStoreError } from './identity-errors'

/**
 * 不满足密码登录条件时也跑一次 scrypt 用的固定哈希。
 * 不这么做的话，「账号不是超管 / 不存在」比「密码不对」快一百多毫秒，耗时本身就泄露了账号类别。
 * 它是固定口令加固定盐的 scrypt 串（N=32768、r=8、p=1），不是任何真实账号的密码。
 */
const DUMMY_HASH = 'scrypt$32768$8$1$WlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlo$N5OIK7rEi4HNktmRPZbH3H3df-fkoed4GAof3JLwqJpxTBL1ZJ0AwFDV9szLktstkLLVxM6HHIznqjAIH7CN8g'

/** 账号行 + 角色短名数组（子查询一次取齐，调用方不必再查一轮） */
interface AccountRow {
  name: string
  display_name: string
  wecom_userid: string | null
  is_forbidden: boolean
  is_platform_admin: boolean
  roles: string[]
}

const ACCOUNT_SELECT = `select a.name, a.display_name, a.wecom_userid, a.is_forbidden, a.is_platform_admin,
       coalesce((select array_agg(r.role_name order by r.role_name) from platform.account_role r
                  where r.tenant_id = a.tenant_id and r.account_name = a.name), '{}') as roles
  from platform.account a`

function toAccount(r: AccountRow): IdentityAccount {
  return {
    name: r.name,
    displayName: r.display_name,
    roles: r.roles,
    isForbidden: r.is_forbidden,
    isPlatformAdmin: r.is_platform_admin,
    wecomUserId: r.wecom_userid,
  }
}

export class PgIdentityStore implements IdentityStore {
  readonly org: string
  readonly #pool: Pool
  #tenantId: Promise<number> | null = null

  constructor(pool: Pool, org: string) {
    this.#pool = pool
    this.org = org
  }

  /** org → tenant_id。解析成功后缓存；org 不存在 ⇒ UNKNOWN_ORG；失败不缓存，下次重新解析 */
  async #tenant(): Promise<number> {
    if (this.#tenantId !== null) return this.#tenantId
    const resolved = resolveTenantIdByOrg(this.#pool, this.org).then((id) => {
      if (id === null) throw new IdentityStoreError('UNKNOWN_ORG', `org 不存在：${this.org}`)
      return id
    })
    this.#tenantId = resolved
    resolved.catch(() => {
      this.#tenantId = null
    })
    return resolved
  }

  async getUser(name: string): Promise<IdentityAccount | null> {
    const { rows } = await this.#pool.query<AccountRow>(
      `${ACCOUNT_SELECT} where a.tenant_id = $1 and a.name = $2`,
      [await this.#tenant(), name],
    )
    return rows[0] ? toAccount(rows[0]) : null
  }

  async findAccountByWecom(userid: string): Promise<IdentityAccount | null> {
    // 先按企微 ID，找不到再按「账号名等于 userid」（存量账号没有企微 ID 字段，一直靠账号名登录）。
    // 两边都命中时企微 ID 那条排前面。排序键必须写 `is not distinct from` 而不是 `=`：
    // 没有企微 ID 的账号上 `wecom_userid = $2` 是 NULL，而 DESC 的缺省排序是 NULLS FIRST——
    // 用 `=` 时「按账号名回退」的那条反而排到了前面（演练实测踩到）。
    const { rows } = await this.#pool.query<AccountRow>(
      `${ACCOUNT_SELECT}
        where a.tenant_id = $1 and (a.wecom_userid = $2 or a.name = $2)
        order by (a.wecom_userid is not distinct from $2) desc, a.name
        limit 1`,
      [await this.#tenant(), userid],
    )
    return rows[0] ? toAccount(rows[0]) : null
  }

  async listUsers(): Promise<IdentityAccount[]> {
    const { rows } = await this.#pool.query<AccountRow>(
      `${ACCOUNT_SELECT} where a.tenant_id = $1 order by a.name`,
      [await this.#tenant()],
    )
    return rows.map(toAccount)
  }

  async listRoles(): Promise<IdentityRole[]> {
    const { rows } = await this.#pool.query<{ name: string; display_name: string; users: string[] }>(
      `select r.name, r.display_name,
              coalesce((select array_agg(m.account_name order by m.account_name) from platform.account_role m
                         where m.tenant_id = r.tenant_id and m.role_name = r.name), '{}') as users
         from platform.role r
        where r.tenant_id = $1
        order by r.name`,
      [await this.#tenant()],
    )
    // 列名是蛇形、契约是驼峰：在这里换名，别把库的形状漏给调用方
    return rows.map((r) => ({ name: r.name, displayName: r.display_name, users: r.users }))
  }

  async getGrants(): Promise<IdentityGrant[]> {
    const tenantId = await this.#tenant()
    const byCode = new Map<string, IdentityGrant>()
    const rowOf = (code: string): IdentityGrant => {
      let g = byCode.get(code)
      if (g === undefined) {
        g = { code, users: [], roles: [] }
        byCode.set(code, g)
      }
      return g
    }
    const userRows = await this.#pool.query<{ code: string; account_name: string }>(
      'select code, account_name from platform.account_grant where tenant_id = $1 order by code, account_name',
      [tenantId],
    )
    for (const r of userRows.rows) rowOf(r.code).users.push(r.account_name)
    const roleRows = await this.#pool.query<{ code: string; role_name: string }>(
      'select code, role_name from platform.role_grant where tenant_id = $1 order by code, role_name',
      [tenantId],
    )
    for (const r of roleRows.rows) rowOf(r.code).roles.push(r.role_name)
    return [...byCode.keys()].sort().map((code) => byCode.get(code) as IdentityGrant)
  }

  async verifyPassword(username: string, password: string): Promise<{ name: string } | null> {
    const { rows } = await this.#pool.query<{
      name: string
      password_hash: string | null
      is_forbidden: boolean
      is_platform_admin: boolean
    }>(
      `select name, password_hash, is_forbidden, is_platform_admin
         from platform.account where tenant_id = $1 and name = $2`,
      [await this.#tenant(), username],
    )
    const row = rows[0]
    if (row === undefined || !row.is_platform_admin || row.is_forbidden || row.password_hash === null) {
      // 照样跑一次 scrypt：不满足条件与「密码不对」耗时一致
      await verifyPasswordHash(password, DUMMY_HASH)
      return null
    }
    return (await verifyPasswordHash(password, row.password_hash)) ? { name: row.name } : null
  }
}
```

- [ ] **Step 5: 跑测试，确认通过**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' pnpm --filter @platform/server exec vitest run src/identity/pg-identity-store.test.ts`
Expected: PASS，7 个用例全过（「读」6 个 + `UNKNOWN_ORG` 1 个），0 skipped。

- [ ] **Step 6: 提交**

```bash
git add apps/server/src/identity/identity-errors.ts apps/server/src/identity/pg-identity-store.ts apps/server/src/identity/pg-identity-store.test.ts
git commit -m "feat(auth): PgIdentityStore 的读方法、密码校验与可判别错误" -m "Part of #3240"
```

---

### Task 6: `PgIdentityStore` 的账号写方法

**Files:**
- Modify: `apps/server/src/identity/pg-identity-store.ts`（加模块级常量与函数、三个方法）
- Modify: `apps/server/src/identity/pg-identity-store.test.ts`（追加一组用例）

**Interfaces:**
- Consumes: Task 5 的 `PgIdentityStore`、`IdentityStoreError`。
- Produces: `createUser(input: CreateAccountInput): Promise<void>`、`setUserForbidden(name, forbidden): Promise<void>`、`deleteUser(name): Promise<void>`；模块级 `RESERVED_ACCOUNT_NAMES: ReadonlySet<string>`、`assertName(raw: string): string`（Task 8 复用）。

- [ ] **Step 1: 写失败的测试**

在 `apps/server/src/identity/pg-identity-store.test.ts` 里，**「读」那一组的 `describe('读', …)` 结束之后、`UNKNOWN_ORG` 用例之前**插入：

```ts
  describe('账号的写', () => {
    it('createUser：显示名缺省用账号名；禁用态缺省 false；来源落库', async () => {
      await store.createUser({ name: 'newcomer', via: 'wecom-jit' })
      expect(await store.getUser('newcomer')).toEqual({
        name: 'newcomer', displayName: 'newcomer', roles: [],
        isForbidden: false, isPlatformAdmin: false, wecomUserId: null,
      })
      const src = await pool.query<{ created_via: string }>(
        'select created_via from platform.account where tenant_id = $1 and name = $2',
        [TENANT, 'newcomer'],
      )
      expect(src.rows[0].created_via).toBe('wecom-jit')
    })

    it('createUser：可以带显示名、企微 ID 与禁用态', async () => {
      await store.createUser({ name: 'synced', displayName: '同步来的人', wecomUserId: 'wx-synced', isForbidden: true, via: 'wecom-sync' })
      expect(await store.getUser('synced')).toEqual({
        name: 'synced', displayName: '同步来的人', roles: [],
        isForbidden: true, isPlatformAdmin: false, wecomUserId: 'wx-synced',
      })
    })

    it('createUser：账号已存在 → ACCOUNT_EXISTS', async () => {
      await expectCode(store.createUser({ name: 'alice', via: 'cli' }), 'ACCOUNT_EXISTS')
    })

    it('createUser：企微 ID 已被占用 → WECOM_ID_CONFLICT（账号名本身是新的）', async () => {
      await expectCode(store.createUser({ name: 'someone-new', wecomUserId: 'wx-alice', via: 'cli' }), 'WECOM_ID_CONFLICT')
      expect(await store.getUser('someone-new')).toBeNull()
    })

    it('createUser：名字不合法 → INVALID_INPUT（空串、带空白、带 /、超过 64 个字符）', async () => {
      for (const bad of ['', 'a b', 'a/b', 'x'.repeat(65)]) {
        await expectCode(store.createUser({ name: bad, via: 'cli' }), 'INVALID_INPUT')
      }
    })

    it('createUser：保留名 tenantsub → RESERVED_NAME', async () => {
      await expectCode(store.createUser({ name: 'tenantsub', via: 'cli' }), 'RESERVED_NAME')
    })

    it('setUserForbidden：翻转禁用态；账号不存在 → ACCOUNT_NOT_FOUND', async () => {
      await store.setUserForbidden('bob', true)
      expect((await store.getUser('bob'))?.isForbidden).toBe(true)
      await store.setUserForbidden('bob', false)
      expect((await store.getUser('bob'))?.isForbidden).toBe(false)
      await expectCode(store.setUserForbidden('no-such-account', true), 'ACCOUNT_NOT_FOUND')
    })

    it('deleteUser：角色成员关系与账号授权一并消失；账号不存在 → ACCOUNT_NOT_FOUND', async () => {
      await pool.query(
        `insert into platform.account_role(tenant_id, role_name, account_name) values ($1,'ops','bob') on conflict do nothing`,
        [TENANT],
      )
      await pool.query(
        `insert into platform.account_grant(tenant_id, code, account_name) values ($1,'ticket:view','bob') on conflict do nothing`,
        [TENANT],
      )
      await store.deleteUser('bob')
      expect(await store.getUser('bob')).toBeNull()
      expect((await store.listRoles()).find((r) => r.name === 'ops')?.users).toEqual(['alice'])
      expect((await store.getGrants()).find((g) => g.code === 'ticket:view')?.users).toEqual(['alice'])
      await expectCode(store.deleteUser('bob'), 'ACCOUNT_NOT_FOUND')
    })
  })
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' pnpm --filter @platform/server exec vitest run src/identity/pg-identity-store.test.ts`
Expected: FAIL，「账号的写」8 个用例全红，报错含 `store.createUser is not a function`。

- [ ] **Step 3: 实现**

在 `apps/server/src/identity/pg-identity-store.ts` 里做三处改动。

① `import { verifyPasswordHash, …` 那一段的类型清单里加上 `CreateAccountInput`（改成按字母序）：

```ts
import {
  verifyPasswordHash,
  type CreateAccountInput,
  type IdentityAccount,
  type IdentityGrant,
  type IdentityRole,
  type IdentityStore,
} from '@platform/auth-core'
```

② 在 `const ACCOUNT_SELECT = …` 之前加：

```ts
/**
 * 账号名、企微 ID、角色成员名的共同约束：1–64 个非空白字符，且不含 `/`
 *（旧数据用 org/name 全形，名字里带 `/` 会被当成两段）。
 * 存储层只守这几条硬边界，不替入口收紧字符集：ADR §4.2 说的「字母数字」是命令与控制台入口的校验，
 * 而通讯录同步建出来的账号名就是企微 userid。
 */
const NAME_RE = /^[^\s/]{1,64}$/

/** 旧订阅锚用户名：保留禁用（ADR §4.2） */
export const RESERVED_ACCOUNT_NAMES: ReadonlySet<string> = new Set(['tenantsub'])

function assertName(raw: string): string {
  if (!NAME_RE.test(raw)) {
    throw new IdentityStoreError('INVALID_INPUT', `名称不合法（1–64 个非空白字符，且不含 /）：${JSON.stringify(raw)}`)
  }
  if (RESERVED_ACCOUNT_NAMES.has(raw)) throw new IdentityStoreError('RESERVED_NAME', `保留名不可用：${raw}`)
  return raw
}
```

③ 在类的 `verifyPassword` 方法**之后**（类的右大括号之前）加三个方法：

```ts
  async createUser(input: CreateAccountInput): Promise<void> {
    const name = assertName(input.name)
    const wecomUserId = input.wecomUserId === undefined ? null : input.wecomUserId
    if (wecomUserId !== null && !NAME_RE.test(wecomUserId)) {
      throw new IdentityStoreError('INVALID_INPUT', `企微 ID 不合法：${JSON.stringify(wecomUserId)}`)
    }
    try {
      await this.#pool.query(
        `insert into platform.account(tenant_id, name, display_name, wecom_userid, is_forbidden, created_via)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          await this.#tenant(),
          name,
          (input.displayName ?? '').trim() || name,
          wecomUserId,
          input.isForbidden === true,
          input.via,
        ],
      )
    } catch (err) {
      if (isPgError(err, '23505')) {
        if (pgConstraint(err) === 'account_wecom_uq') {
          throw new IdentityStoreError('WECOM_ID_CONFLICT', `企微 ID 已被占用：${String(wecomUserId)}`)
        }
        throw new IdentityStoreError('ACCOUNT_EXISTS', `账号已存在：${name}`)
      }
      throw err
    }
  }

  async setUserForbidden(name: string, forbidden: boolean): Promise<void> {
    const { rowCount } = await this.#pool.query(
      'update platform.account set is_forbidden = $3, updated_at = now() where tenant_id = $1 and name = $2',
      [await this.#tenant(), name, forbidden],
    )
    if (rowCount === 0) throw new IdentityStoreError('ACCOUNT_NOT_FOUND', `账号不存在：${name}`)
  }

  async deleteUser(name: string): Promise<void> {
    // 成员关系与账号授权由外键级联清理
    const { rowCount } = await this.#pool.query(
      'delete from platform.account where tenant_id = $1 and name = $2',
      [await this.#tenant(), name],
    )
    if (rowCount === 0) throw new IdentityStoreError('ACCOUNT_NOT_FOUND', `账号不存在：${name}`)
  }
```

同时在 `toAccount` 函数之后、`export class PgIdentityStore` 之前加两个模块级辅助函数（本任务与 Task 7 都用）：

```ts
/** 是不是 pg 的某个错误码（23505 = 唯一约束，23503 = 外键；检查约束是 23514，本文件不拦它） */
function isPgError(err: unknown, code: string): boolean {
  return err instanceof DatabaseError && err.code === code
}

/** pg 错误命中的约束名（没有则空串） */
function pgConstraint(err: unknown): string {
  return err instanceof DatabaseError ? (err.constraint ?? '') : ''
}
```

> `PgIdentityStore implements IdentityStore`：加上这三个方法后，接口十六个方法里还差角色与授权的七个。`tsc` 在那之前会报缺方法的错——那是预期的，Task 7 补齐。本任务只跑 vitest（vitest 不做类型检查）。

- [ ] **Step 4: 跑测试，确认通过**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' pnpm --filter @platform/server exec vitest run src/identity/pg-identity-store.test.ts`
Expected: PASS，15 个用例全过。

- [ ] **Step 5: 提交**

```bash
git add apps/server/src/identity/pg-identity-store.ts apps/server/src/identity/pg-identity-store.test.ts
git commit -m "feat(auth): PgIdentityStore 的账号写方法" -m "Part of #3240"
```

---

### Task 7: `PgIdentityStore` 的角色与授权写方法

**Files:**
- Modify: `apps/server/src/identity/pg-identity-store.ts`（七个方法 + 两个模块级函数）
- Modify: `apps/server/src/identity/pg-identity-store.test.ts`

**Interfaces:**
- Produces（补全 `IdentityStore` 接口）: `createRole`、`deleteRole`、`setRoleMembers`、`grantToUser`、`revokeFromUser`、`grantToRole`、`revokeFromRole`；模块级 `ROLE_NAME_RE`、`assertCode`。

- [ ] **Step 1: 写失败的测试**

在 `pg-identity-store.test.ts` 的 `describe('账号的写', …)` 之后插入：

```ts
  describe('角色与授权的写', () => {
    it('createRole：显示名缺省用角色名；重复 → ROLE_EXISTS；名字不合法 → INVALID_INPUT', async () => {
      await store.createRole({ name: 'auditors' })
      await store.createRole({ name: 'leads', displayName: '组长' })
      expect((await store.listRoles()).filter((r) => r.name === 'auditors' || r.name === 'leads'))
        .toEqual([
          { name: 'auditors', displayName: 'auditors', users: [] },
          { name: 'leads', displayName: '组长', users: [] },
        ])
      await expectCode(store.createRole({ name: 'auditors' }), 'ROLE_EXISTS')
      // 与控制台既有规则同源：不含 / ? : # & % = + ; ，1–64 个字符
      for (const bad of ['', 'a/b', 'a:b', 'x'.repeat(65)]) {
        await expectCode(store.createRole({ name: bad }), 'INVALID_INPUT')
      }
    })

    it('setRoleMembers：整组替换并去重；读回来按名排序', async () => {
      await store.setRoleMembers('auditors', ['alice', 'carol', 'alice'])
      expect((await store.listRoles()).find((r) => r.name === 'auditors')?.users).toEqual(['alice', 'carol'])
      await store.setRoleMembers('auditors', ['carol'])
      expect((await store.listRoles()).find((r) => r.name === 'auditors')?.users).toEqual(['carol'])
      await store.setRoleMembers('auditors', [])
      expect((await store.listRoles()).find((r) => r.name === 'auditors')?.users).toEqual([])
    })

    it('setRoleMembers：成员里有不存在的账号 → ACCOUNT_NOT_FOUND，且原成员不变（事务回滚）', async () => {
      await store.setRoleMembers('auditors', ['alice'])
      await expectCode(store.setRoleMembers('auditors', ['alice', 'ghost']), 'ACCOUNT_NOT_FOUND')
      expect((await store.listRoles()).find((r) => r.name === 'auditors')?.users).toEqual(['alice'])
    })

    it('setRoleMembers：角色不存在 → ROLE_NOT_FOUND', async () => {
      await expectCode(store.setRoleMembers('no-such-role', ['alice']), 'ROLE_NOT_FOUND')
    })

    it('deleteRole：有成员 → ROLE_NOT_EMPTY；有授权 → ROLE_NOT_EMPTY；摘干净后可删；再删 → ROLE_NOT_FOUND', async () => {
      await store.setRoleMembers('auditors', ['alice'])
      await expectCode(store.deleteRole('auditors'), 'ROLE_NOT_EMPTY')
      await store.setRoleMembers('auditors', [])
      await store.grantToRole('ticket:view', 'auditors')
      await expectCode(store.deleteRole('auditors'), 'ROLE_NOT_EMPTY')
      await store.revokeFromRole('ticket:view', 'auditors')
      await store.deleteRole('auditors')
      expect((await store.listRoles()).some((r) => r.name === 'auditors')).toBe(false)
      await expectCode(store.deleteRole('auditors'), 'ROLE_NOT_FOUND')
    })

    it('grant / revoke（对账号、对角色）：幂等；目标不存在 → 对应的 NOT_FOUND；收回不存在的行不报错', async () => {
      await store.grantToUser('forms:fill', 'alice')
      await store.grantToUser('forms:fill', 'alice') // 再授一次不报错
      await store.grantToRole('forms:review', 'ops')
      await store.grantToRole('forms:review', 'ops')
      expect((await store.getGrants()).filter((g) => g.code.startsWith('forms:'))).toEqual([
        { code: 'forms:fill', users: ['alice'], roles: [] },
        { code: 'forms:review', users: [], roles: ['ops'] },
      ])
      await expectCode(store.grantToUser('forms:fill', 'ghost'), 'ACCOUNT_NOT_FOUND')
      await expectCode(store.grantToRole('forms:fill', 'no-such-role'), 'ROLE_NOT_FOUND')
      // 权限码只校验形状：是否在 manifest 里由调用方判
      await expectCode(store.grantToUser('', 'alice'), 'INVALID_INPUT')

      await store.revokeFromUser('forms:fill', 'alice')
      await store.revokeFromUser('forms:fill', 'alice') // 再收一次不报错
      await store.revokeFromRole('forms:review', 'ops')
      expect((await store.getGrants()).filter((g) => g.code.startsWith('forms:'))).toEqual([])
    })
  })
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' pnpm --filter @platform/server exec vitest run src/identity/pg-identity-store.test.ts`
Expected: FAIL，「角色与授权的写」6 个用例全红，报错含 `store.createRole is not a function`。

- [ ] **Step 3: 实现**

① 在 `assertName` 函数之后、`const ACCOUNT_SELECT = …` 之前加：

```ts
/** 角色名约束：与管理路由既有的 `RoleNameSchema` 同源（不含 / ? : # & % = + ; ，1–64 个字符） */
const ROLE_NAME_RE = /^[^/?:#&%=+;]{1,64}$/

/** 权限码只校验形状（1–128 个非空白字符）；码是否在 manifest 里由调用方判 */
const CODE_RE = /^\S{1,128}$/

function assertCode(code: string): string {
  if (!CODE_RE.test(code)) {
    throw new IdentityStoreError('INVALID_INPUT', `权限码不合法：${JSON.stringify(code)}`)
  }
  return code
}
```

② 在类的 `deleteUser` 方法之后（类的右大括号之前）加：

```ts
  async createRole(input: { name: string; displayName?: string }): Promise<void> {
    if (!ROLE_NAME_RE.test(input.name)) {
      throw new IdentityStoreError('INVALID_INPUT', `角色名不合法：${JSON.stringify(input.name)}`)
    }
    try {
      await this.#pool.query(
        'insert into platform.role(tenant_id, name, display_name) values ($1, $2, $3)',
        [await this.#tenant(), input.name, (input.displayName ?? '').trim() || input.name],
      )
    } catch (err) {
      if (isPgError(err, '23505')) throw new IdentityStoreError('ROLE_EXISTS', `角色已存在：${input.name}`)
      throw err
    }
  }

  async deleteRole(name: string): Promise<void> {
    try {
      const { rowCount } = await this.#pool.query(
        'delete from platform.role where tenant_id = $1 and name = $2',
        [await this.#tenant(), name],
      )
      if (rowCount === 0) throw new IdentityStoreError('ROLE_NOT_FOUND', `角色不存在：${name}`)
    } catch (err) {
      // 外键 restrict：角色还有成员或授权。先放行上面自己抛的 ROLE_NOT_FOUND
      if (err instanceof IdentityStoreError) throw err
      if (isPgError(err, '23503')) {
        throw new IdentityStoreError('ROLE_NOT_EMPTY', `角色还有成员或授权，先摘干净再删：${name}`)
      }
      throw err
    }
  }

  async setRoleMembers(name: string, users: readonly string[]): Promise<void> {
    const tenantId = await this.#tenant()
    const members = [...new Set(users)]
    for (const m of members) {
      if (!NAME_RE.test(m)) {
        throw new IdentityStoreError('INVALID_INPUT', `成员名不合法：${JSON.stringify(m)}`)
      }
    }
    // 整组替换在同一事务里：成员里有不存在的账号时整组回滚，原成员保持不变
    const client = await this.#pool.connect()
    try {
      await client.query('begin')
      const role = await client.query(
        'select 1 from platform.role where tenant_id = $1 and name = $2',
        [tenantId, name],
      )
      if (role.rowCount === 0) throw new IdentityStoreError('ROLE_NOT_FOUND', `角色不存在：${name}`)
      await client.query('delete from platform.account_role where tenant_id = $1 and role_name = $2', [tenantId, name])
      if (members.length > 0) {
        await client.query(
          `insert into platform.account_role(tenant_id, role_name, account_name)
           select $1, $2, unnest($3::text[]) on conflict do nothing`,
          [tenantId, name, members],
        )
      }
      await client.query('commit')
    } catch (err) {
      await client.query('rollback').catch(() => {})
      if (err instanceof IdentityStoreError) throw err
      if (isPgError(err, '23503')) {
        throw new IdentityStoreError('ACCOUNT_NOT_FOUND', `成员里有不存在的账号（角色 ${name}）`)
      }
      throw err
    } finally {
      client.release()
    }
  }

  async grantToUser(code: string, user: string): Promise<void> {
    assertCode(code)
    try {
      await this.#pool.query(
        'insert into platform.account_grant(tenant_id, code, account_name) values ($1, $2, $3) on conflict do nothing',
        [await this.#tenant(), code, user],
      )
    } catch (err) {
      if (isPgError(err, '23503')) throw new IdentityStoreError('ACCOUNT_NOT_FOUND', `账号不存在：${user}`)
      throw err
    }
  }

  async revokeFromUser(code: string, user: string): Promise<void> {
    assertCode(code)
    await this.#pool.query(
      'delete from platform.account_grant where tenant_id = $1 and code = $2 and account_name = $3',
      [await this.#tenant(), code, user],
    )
  }

  async grantToRole(code: string, role: string): Promise<void> {
    assertCode(code)
    try {
      await this.#pool.query(
        'insert into platform.role_grant(tenant_id, code, role_name) values ($1, $2, $3) on conflict do nothing',
        [await this.#tenant(), code, role],
      )
    } catch (err) {
      if (isPgError(err, '23503')) throw new IdentityStoreError('ROLE_NOT_FOUND', `角色不存在：${role}`)
      throw err
    }
  }

  async revokeFromRole(code: string, role: string): Promise<void> {
    assertCode(code)
    await this.#pool.query(
      'delete from platform.role_grant where tenant_id = $1 and code = $2 and role_name = $3',
      [await this.#tenant(), code, role],
    )
  }
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' pnpm --filter @platform/server exec vitest run src/identity/pg-identity-store.test.ts`
Expected: PASS，21 个用例全过。

- [ ] **Step 5: 类型检查（此时接口十六个方法已全部实现）**

Run: `pnpm --filter @platform/server typecheck`
Expected: 无输出（退出码 0）。如果报 `PgIdentityStore` 缺方法或签名不符，回到 Step 3 核对方法名与参数。

- [ ] **Step 6: 提交**

```bash
git add apps/server/src/identity/pg-identity-store.ts apps/server/src/identity/pg-identity-store.test.ts
git commit -m "feat(auth): PgIdentityStore 的角色与授权写方法" -m "Part of #3240"
```

---

### Task 8: 平台超管专用方法

**Files:**
- Modify: `apps/server/src/identity/pg-identity-store.ts`
- Modify: `apps/server/src/identity/pg-identity-store.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `hashPassword`、`generatePassword`；Task 6 的 `assertName`、`isPgError`。
- Produces（只在 `PgIdentityStore` 上，不属于 `IdentityStore` 接口）:
  - `createPlatformAdmin(input: { name: string; displayName?: string }): Promise<{ name: string; password: string }>`
  - `promotePlatformAdmin(name: string): Promise<{ name: string; password: string }>`
  - `setPlatformAdminPassword(name: string): Promise<{ name: string; password: string }>`
  - `demotePlatformAdmin(name: string): Promise<void>`

- [ ] **Step 1: 写失败的测试**

先在 `pg-identity-store.test.ts` 顶部的 import 区加一行（放在 `import { Pool } from 'pg'` 之后）——下面的用例要用它核对库里存的确实是哈希：

```ts
import { verifyPasswordHash } from '@platform/auth-core'
```

然后在 `pg-identity-store.test.ts` 的 `describe('角色与授权的写', …)` 之后、`UNKNOWN_ORG` 用例之前插入：

```ts
  describe('平台超管（只在 PgIdentityStore 上，不走 IdentityStore 接口）', () => {
    it('createPlatformAdmin：返回 24 位密码，能密码登录；库里只有哈希；重复 → ACCOUNT_EXISTS', async () => {
      const { name, password } = await store.createPlatformAdmin({ name: 'root-a', displayName: '运维甲' })
      expect(password).toHaveLength(24)
      expect(await store.verifyPassword(name, password)).toEqual({ name })
      expect(await store.verifyPassword(name, `${password}x`)).toBeNull()
      const raw = await pool.query<{ password_hash: string | null; is_platform_admin: boolean; display_name: string }>(
        'select password_hash, is_platform_admin, display_name from platform.account where tenant_id = $1 and name = $2',
        [TENANT, name],
      )
      expect(raw.rows[0].is_platform_admin).toBe(true)
      expect(raw.rows[0].display_name).toBe('运维甲')
      expect(raw.rows[0].password_hash).not.toContain(password)
      expect(await verifyPasswordHash(password, raw.rows[0].password_hash as string)).toBe(true)
      await expectCode(store.createPlatformAdmin({ name }), 'ACCOUNT_EXISTS')
    })

    it('被禁用的超管不能密码登录；解禁后恢复', async () => {
      const { name, password } = await store.createPlatformAdmin({ name: 'root-b' })
      await store.setUserForbidden(name, true)
      expect(await store.verifyPassword(name, password)).toBeNull()
      await store.setUserForbidden(name, false)
      expect(await store.verifyPassword(name, password)).toEqual({ name })
    })

    it('promotePlatformAdmin：现有账号提升后能密码登录，标记为超管；不存在 → ACCOUNT_NOT_FOUND', async () => {
      const { password } = await store.promotePlatformAdmin('alice')
      const alice = await store.getUser('alice')
      expect(alice?.isPlatformAdmin).toBe(true)
      expect(alice?.wecomUserId).toBe('wx-alice') // 提升不动原有字段
      expect(await store.verifyPassword('alice', password)).toEqual({ name: 'alice' })
      await expectCode(store.promotePlatformAdmin('no-such-account'), 'ACCOUNT_NOT_FOUND')
    })

    it('setPlatformAdminPassword：旧密码失效、新密码生效；非超管 → NOT_PLATFORM_ADMIN；不存在 → ACCOUNT_NOT_FOUND', async () => {
      const first = await store.promotePlatformAdmin('carol')
      const second = await store.setPlatformAdminPassword('carol')
      expect(second.password).not.toBe(first.password)
      expect(await store.verifyPassword('carol', first.password)).toBeNull()
      expect(await store.verifyPassword('carol', second.password)).toEqual({ name: 'carol' })
      await expectCode(store.setPlatformAdminPassword('dave'), 'NOT_PLATFORM_ADMIN')
      await expectCode(store.setPlatformAdminPassword('no-such-account'), 'ACCOUNT_NOT_FOUND')
    })

    it('demotePlatformAdmin：之后不能密码登录、库里密码清空；非超管 → NOT_PLATFORM_ADMIN', async () => {
      await store.demotePlatformAdmin('carol')
      expect((await store.getUser('carol'))?.isPlatformAdmin).toBe(false)
      expect(await store.verifyPassword('carol', 'anything-at-all-24-chars')).toBeNull()
      const raw = await pool.query<{ password_hash: string | null }>(
        'select password_hash from platform.account where tenant_id = $1 and name = $2',
        [TENANT, 'carol'],
      )
      expect(raw.rows[0].password_hash).toBeNull()
      await expectCode(store.demotePlatformAdmin('dave'), 'NOT_PLATFORM_ADMIN')
    })
  })
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' pnpm --filter @platform/server exec vitest run src/identity/pg-identity-store.test.ts`
Expected: FAIL，「平台超管」5 个用例全红，报错含 `store.createPlatformAdmin is not a function`。

- [ ] **Step 3: 实现**

① 把文件顶部的 `@platform/auth-core` 导入块（Task 6 改过的那一段）整个换成下面这段——值导入从 `verifyPasswordHash` 一个扩成三个：

```ts
import {
  generatePassword,
  hashPassword,
  verifyPasswordHash,
  type CreateAccountInput,
  type IdentityAccount,
  type IdentityGrant,
  type IdentityRole,
  type IdentityStore,
} from '@platform/auth-core'
```

② 在类的 `revokeFromRole` 方法之后（类的右大括号之前）加：

```ts
  // ── 平台超管专用（不在 IdentityStore 接口里：只有命令调用，ADR §4.4）──

  /** 新建一个平台超管账号。密码只在返回值里出现一次——调用方负责交给运维，不落日志、不进审计 */
  async createPlatformAdmin(input: { name: string; displayName?: string }): Promise<{ name: string; password: string }> {
    const name = assertName(input.name)
    const password = generatePassword()
    try {
      await this.#pool.query(
        `insert into platform.account(tenant_id, name, display_name, is_platform_admin, password_hash, created_via)
         values ($1, $2, $3, true, $4, 'cli')`,
        [await this.#tenant(), name, (input.displayName ?? '').trim() || name, await hashPassword(password)],
      )
    } catch (err) {
      if (isPgError(err, '23505')) throw new IdentityStoreError('ACCOUNT_EXISTS', `账号已存在：${name}`)
      throw err
    }
    return { name, password }
  }

  /** 把一个**现有**账号标为平台超管并生成密码（比如运维自己那个走企微登录的账号） */
  async promotePlatformAdmin(name: string): Promise<{ name: string; password: string }> {
    const password = generatePassword()
    const { rowCount } = await this.#pool.query(
      `update platform.account
          set is_platform_admin = true, password_hash = $3, updated_at = now()
        where tenant_id = $1 and name = $2`,
      [await this.#tenant(), name, await hashPassword(password)],
    )
    if (rowCount === 0) throw new IdentityStoreError('ACCOUNT_NOT_FOUND', `账号不存在：${name}`)
    return { name, password }
  }

  async setPlatformAdminPassword(name: string): Promise<{ name: string; password: string }> {
    const password = generatePassword()
    const { rowCount } = await this.#pool.query(
      `update platform.account
          set password_hash = $3, updated_at = now()
        where tenant_id = $1 and name = $2 and is_platform_admin`,
      [await this.#tenant(), name, await hashPassword(password)],
    )
    if (rowCount === 0) await this.#notAdminOrMissing(name)
    return { name, password }
  }

  /** 撤销超管标记，同时清掉密码（库里要求「有密码必须是超管」） */
  async demotePlatformAdmin(name: string): Promise<void> {
    const { rowCount } = await this.#pool.query(
      `update platform.account
          set is_platform_admin = false, password_hash = null, updated_at = now()
        where tenant_id = $1 and name = $2 and is_platform_admin`,
      [await this.#tenant(), name],
    )
    if (rowCount === 0) await this.#notAdminOrMissing(name)
  }

  /** 「按超管过滤后没更新到任何行」的原因：账号不存在，还是它不是超管 */
  async #notAdminOrMissing(name: string): Promise<never> {
    if ((await this.getUser(name)) === null) {
      throw new IdentityStoreError('ACCOUNT_NOT_FOUND', `账号不存在：${name}`)
    }
    throw new IdentityStoreError('NOT_PLATFORM_ADMIN', `只有平台超管能做这个操作：${name}`)
  }
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' pnpm --filter @platform/server exec vitest run src/identity/pg-identity-store.test.ts`
Expected: PASS，26 个用例全过。

- [ ] **Step 5: 类型检查与架构门禁**

Run: `pnpm --filter @platform/server typecheck && pnpm exec tsx scripts/lint-architecture.mjs`
Expected: tsc 无输出；`lint-architecture: OK`。

- [ ] **Step 6: 提交**

```bash
git add apps/server/src/identity/pg-identity-store.ts apps/server/src/identity/pg-identity-store.test.ts
git commit -m "feat(auth): 平台超管专用方法——创建、提升、改密、降级" -m "Part of #3240"
```

---

### Task 9: `resolveIdentity`——取账号与算权限的唯一入口

**Files:**
- Create: `apps/server/src/identity/resolve-identity.ts`
- Create: `apps/server/src/identity/resolve-identity.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `scopesFor`；Task 3 的 `IdentityStore` / `IdentityAccount`。
- Produces: `interface ResolvedIdentity { account: IdentityAccount; roles: string[]; scopes: string[] }`；`resolveIdentity(store: IdentityStore, name: string, universe: readonly string[]): Promise<ResolvedIdentity | null>`。后续改接调用点的 PR 用它替换五处重复逻辑。

- [ ] **Step 1: 写失败的测试**

Create `apps/server/src/identity/resolve-identity.test.ts`:

```ts
// resolve-identity.test.ts — 「取账号、取授权、算 scopes」唯一入口的行为（ADR §4.1.2）。不需要数据库。
import { describe, expect, it } from 'vitest'
import type { IdentityAccount, IdentityGrant, IdentityStore } from '@platform/auth-core'
import { resolveIdentity } from './resolve-identity'

const universe = ['tenant:admin', 'ticket:view', 'ticket:edit']

function account(name: string, isPlatformAdmin = false, roles: string[] = []): IdentityAccount {
  return { name, displayName: name, roles, isForbidden: false, isPlatformAdmin, wecomUserId: null }
}

/** 只实现 resolveIdentity 会调到的两个方法；别的方法被调到就直接红（说明它越界了） */
function fakeStore(accounts: IdentityAccount[], grants: IdentityGrant[]): IdentityStore {
  const unused = async (): Promise<never> => {
    throw new Error('resolveIdentity 不该调用这个方法')
  }
  return {
    getUser: async (name) => accounts.find((a) => a.name === name) ?? null,
    getGrants: async () => grants,
    findAccountByWecom: unused,
    listUsers: unused,
    listRoles: unused,
    verifyPassword: unused,
    createUser: unused,
    setUserForbidden: unused,
    deleteUser: unused,
    createRole: unused,
    deleteRole: unused,
    setRoleMembers: unused,
    grantToUser: unused,
    revokeFromUser: unused,
    grantToRole: unused,
    revokeFromRole: unused,
  }
}

describe('resolveIdentity', () => {
  it('账号不存在 → null', async () => {
    expect(await resolveIdentity(fakeStore([], []), 'ghost', universe)).toBeNull()
  })

  it('普通账号：scopes = 直挂 ∪ 角色关联；roles 与 account 原样带回', async () => {
    const alice = account('alice', false, ['ops'])
    const got = await resolveIdentity(
      fakeStore([alice], [{ code: 'ticket:view', users: [], roles: ['ops'] }, { code: 'ticket:edit', users: ['alice'], roles: [] }]),
      'alice',
      universe,
    )
    expect(got).toEqual({ account: alice, roles: ['ops'], scopes: ['ticket:edit', 'ticket:view'] })
  })

  it('平台超管：scopes 是全集（排序去重后的结果）', async () => {
    const root = account('root', true)
    expect((await resolveIdentity(fakeStore([root], []), 'root', universe))?.scopes)
      .toEqual(['tenant:admin', 'ticket:edit', 'ticket:view'])
  })

  it('禁用态不在这里拦：原样带回，由调用方按各自的口径处理', async () => {
    const banned: IdentityAccount = { ...account('banned'), isForbidden: true }
    expect((await resolveIdentity(fakeStore([banned], []), 'banned', universe))?.account.isForbidden).toBe(true)
  })

  it('存储故障原样抛：调用方按既有口径降级或回 503', async () => {
    const boom = new Error('db down')
    const store = fakeStore([], [])
    store.getUser = async () => {
      throw boom
    }
    await expect(resolveIdentity(store, 'alice', universe)).rejects.toBe(boom)
  })
})
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `pnpm --filter @platform/server exec vitest run src/identity/resolve-identity.test.ts`
Expected: FAIL，`Test Files 1 failed`、`Tests no tests`，报错形如 `Error: Failed to load url ./resolve-identity (resolved id: ./resolve-identity) in …/resolve-identity.test.ts. Does the file exist?`。

- [ ] **Step 3: 实现**

Create `apps/server/src/identity/resolve-identity.ts`:

```ts
// resolve-identity.ts — 「取账号、取授权、算 scopes」的唯一入口（ADR 2026-12-16-platform-identity-self-hosted-design §4.1.2）。
//
// 今天这段逻辑在五个调用点各写了一遍（账密登录、企微登录、公众号正式态、会话刷新、个人 Key 与渠道 C）；
// 调用点改接时全部换成这里。
//
// 返回 null = 账号真的不存在（调用方据此走「没有账户」分支）；存储故障原样抛错，调用方按既有口径降级或回 503。
// **禁用态不在这里处理**：调用方对 isForbidden 各有各的呈现（密码路 401、企微路 NO_ACCOUNT、会话刷新清 cookie），
// 这里把账号原样带回。
import { scopesFor, type IdentityAccount, type IdentityStore } from '@platform/auth-core'

export interface ResolvedIdentity {
  account: IdentityAccount
  /** 角色短名，会话载荷的 roles 字段用它 */
  roles: string[]
  scopes: string[]
}

export async function resolveIdentity(
  store: IdentityStore,
  name: string,
  universe: readonly string[],
): Promise<ResolvedIdentity | null> {
  const account = await store.getUser(name)
  if (account === null) return null
  const grants = await store.getGrants()
  return { account, roles: account.roles, scopes: scopesFor(account, account.roles, grants, universe) }
}
```

- [ ] **Step 4: 跑测试，确认通过**

Run: `pnpm --filter @platform/server exec vitest run src/identity/resolve-identity.test.ts`
Expected: PASS，5 个用例全过（这个文件不需要 `DATABASE_URL`）。

- [ ] **Step 5: 提交**

```bash
git add apps/server/src/identity/resolve-identity.ts apps/server/src/identity/resolve-identity.test.ts
git commit -m "feat(auth): resolveIdentity——取账号与算 scopes 的唯一入口" -m "Part of #3240"
```

---

### Task 10: 全量验证、开 PR、停下等合并授权

**Files:** 无新代码；产出是一个 CI 全绿的 PR。

- [ ] **Step 1: 全量测试（与 CI 的 unit job 同一条命令）**

`pnpm test` 给每个包一套独立库跑 vitest，再跑仓根 `scripts/` 的守卫单测。有 `DATABASE_URL` 时它按包派生库名 `<基库名>_<包名转写>`（如 `@platform/server` → `platform_identity_p1_platform_server`），不存在就建。派生库里的迁移同样「记了账就不再重跑」——**改过迁移文件之后要先回 Task 0 Step 3 重建，再跑这一步**。

```bash
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' pnpm test
```

Expected: 逐包一行、共 14 行，全以 `✓` 开头，接着 `test-all: 14 个包全绿`；随后守卫单测的末尾是 `Test Files  96 passed`，退出码 0。本机约 3 分钟（`data` 包最慢）。包数与守卫用例数会随 main 漂移——判据是「没有 `✗`、退出码 0」。

一族已知的负载敏感用例：`@platform/server` 里的 `routes/auth-wecom.test.ts` 有六条以 `★` 开头、「…自己把…推满 ⇒ 第 N+1 次…」的限速用例，各要连打 300 次上游。机器忙时其中会有一条报 `Test timed out in 5000ms`，哪一条不固定（单独跑每条只要几十到两百毫秒；演练与正式执行的五遍全量里红过两遍，是两条不同的；在未含本改动的 main 上同样复现，红的是同族第三条）。**只有这一族的用例红**的时候，单独重跑 server 包确认：

```bash
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' pnpm --filter @platform/server test
```

Expected: 没有 failed、退出码 0（演练时是 `Test Files  54 passed`、`Tests  755 passed | 1 skipped`——那 1 个 skipped 是既有的）。重跑后仍有红、或者红的是这一族之外的用例，就停下查原因——不要去改那一族用例，它们不在本 PR 范围里。

- [ ] **Step 2: 类型检查与守卫（与 CI 的 gates job 同款命令）**

```bash
pnpm typecheck
pnpm exec tsx scripts/check-manifests.mjs
pnpm exec tsx scripts/lint-architecture.mjs
pnpm exec tsx scripts/check-env-example.mjs
pnpm exec tsx scripts/check-org-scope.mjs
bash scripts/check-dev-discipline.sh origin/main HEAD
pnpm exec tsx scripts/check-doc-citations.mjs origin/main
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' pnpm exec tsx scripts/check-tenant-isolation.mjs
DATABASE_URL='postgres://platform:platform@127.0.0.1:5432/platform_identity_p1' pnpm exec tsx scripts/check-data-dependencies.mjs
```

Expected（看每条命令的最后一行）：

- `pnpm typecheck`：各包 `typecheck: Done`，没有 `error TS` 行（约 35 秒）；
- `check-manifests: OK`；
- `lint-architecture: OK`；
- `check-env-example: OK`；
- `check-org-scope: OK（…）`——括号里的计数会随 main 漂移，只看开头；
- `✅ 开发纪律检查通过`（逐条提交都是 `✓ …: feat`，第一个提交是 `docs`）；
- `check-doc-citations: OK（变更中的文档 1 份，行号引用全部在范围内）`——那一份文档就是本计划；
- `check-tenant-isolation: OK（…）`、`check-data-dependencies: OK（…）`——这两个会各建一个一次性库对真库对账，跑完自己清掉。**括号里数的只是模块的表，不含 platform 的五张新表**：新表不在这两条守卫的判据面里，它们的行为由 `identity-schema.test.ts` 作证。

任一条不是预期的样子：先别往下走，回到对应任务修。

- [ ] **Step 3: 确认「没有接线」**

```bash
git diff --name-only origin/main...HEAD
git diff --name-only origin/main...HEAD -- apps packages \
  | grep -vE '^(apps/server/src/identity/.*|apps/server/src/migrations/026_identity\.sql|packages/auth-core/src/(password|scopes-for|identity-store)(\.test)?\.ts)$'
```

Expected: 第一条列出 16 个文件——本计划文件；`apps/server/src/identity/` 下六个；`026_identity.sql`；`packages/auth-core/src/` 下 `password` / `scopes-for` / `identity-store` 各自的源文件与测试（六个）；`public.ts`；`public.test.ts`。第二条（把新文件滤掉之后）**只剩两行**：`packages/auth-core/src/public.test.ts` 与 `packages/auth-core/src/public.ts`。多出任何别的文件，就是有不该改的东西被改了。

- [ ] **Step 4: 推分支、开 PR**

先用写文件的工具（不要用 shell heredoc——正文里有反引号）把下面的正文存到**仓外**的 `/tmp/pr1-body.md`，把 `<ISSUE>` 换成 Task 0 Step 4 的 issue 编号，并把「怎么验的」里的两个数字（新增用例数、挂真 PG 的数）与前几步的实际输出对一遍——对不上就改成实际数：

````markdown
Closes #<ISSUE>

## 做了什么

ADR `docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md` 的 PR1（实施计划 `docs/superpowers/plans/2026-12-16-platform-identity-self-hosted-p1.md`）：

- 迁移 026：账号、角色、成员、账号授权、角色授权五张表。密码只属于平台超管、企微 ID 租户内唯一、角色带成员或授权时删不掉，都是库的结构约束。
- `packages/auth-core`：scrypt 密码哈希与生成、`scopesFor`、`IdentityStore` 契约类型。
- `apps/server/src/identity/`：`PgIdentityStore`（含平台超管的创建、提升、改密、降级）、`resolveIdentity`、可判别错误。

## 不接线

新代码没有任何生产调用方。现有文件只动了 `packages/auth-core/src/public.ts`（追加导出）和 `public.test.ts`（护栏补断言）。合并后现网行为不变；部署时只是在平台库里多建五张空表。

## 怎么验的

- 新增 53 个用例全过（auth-core 15 个、server 38 个，其中 33 个挂真 PG）。
- `pnpm typecheck`、`lint-architecture`、`check-env-example`、`check-org-scope`、`check-tenant-isolation`、`check-data-dependencies` 均通过；带 `DATABASE_URL` 的全量 `pnpm test` 全绿。
````

```bash
git push -u origin feat/identity-store-p1
gh pr create --base main --head feat/identity-store-p1 \
  --title "feat(auth): 平台库身份存储与迁移 026（身份自持 P1，不接线）" \
  --body-file /tmp/pr1-body.md
gh pr view --json closingIssuesReferences --jq '.closingIssuesReferences[].number'
```

Expected: PR 创建成功并打印链接；最后一条只打印一个编号，就是 Task 0 Step 4 的那个 issue。如果打印出 `3240` 或一个以上的编号，立刻改 PR body——那会在合并时关掉 umbrella。

- [ ] **Step 5: 等 CI，停下**

Run: `gh pr checks --watch`
Expected: `unit`、`gates`、`web`、`smoke`、`discipline` 全部 pass（约 6–7 分钟）；`deploy`、`deploy-data`、`main-guard` 三个在 PR 上是 skipping（它们只在合并到 main 之后才跑）。

**到此停下，把 PR 链接交给用户。合并 main 约 15 分钟后会自动部署到山海客户生产——CI 全绿也要由用户点头才合并。** 合并之后回查 umbrella issue #3240 仍是 open。
