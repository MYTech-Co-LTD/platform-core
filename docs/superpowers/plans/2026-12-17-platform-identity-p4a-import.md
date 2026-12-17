# 平台自持身份与权限 · P4a（identity-import 导入与 --verify 比对工具）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (or subagent-driven-development). Steps use checkbox.

**Goal:** 落 ADR §7.1–§7.4 的 `scripts/identity-import.mjs`：读 Casdoor 用户/角色/权限记录/订阅，按 §7.2 归一；默认只出报告；`--apply` 幂等写入平台五张表 + `platform.tenant_module`；`--verify` 两侧算权限/角色/订阅并报差异（有差异 exit 1）。umbrella #3240；issue #3301（`Closes #3301`）；分支 `feat/identity-p4a`（叠在 `feat/identity-p3c3` / PR #3298 上；**不合并**）。

**事实源：** ADR `docs/superpowers/specs/2026-12-16-platform-identity-self-hosted-design.md` §4.2、§7.1–§7.4、§8.3。

## 改动

### 1. `packages/auth-core/src/casdoor-client.ts`

新增公开方法（admin 会话，get-users 原始行——导入工具要 `wecom` 字段，listUsers 投影掉了它）：
```ts
/** get-users 原始记录（迁移/导入工具用：带 wecom 等投影外字段）。 */
async listRawUsers(): Promise<Array<Record<string, unknown>>> {
  const j = await this.#adminJson(`get-users?owner=${encodeURIComponent(this.#o.org)}`)
  if (j.status !== 'ok') throw new Error(`casdoor get-users: ${j.msg || 'error'}`)
  return Array.isArray(j.data) ? (j.data as Array<Record<string, unknown>>) : []
}
```

### 2. `scripts/identity-import.mjs`

导出纯核（可单测，不碰 IO）：

- `normalizeImport({ org, users, roles, permissions, subscriptions, now })` → `{ accounts, roles, grants, subscriptions, anomalies }`
  - **账号**：跳过 `tenantsub`；`name` 取短名（去 `org/`）；`displayName` 空则用 name；`wecomUserId` 取原始 `wecom`（空串→null）；`isForbidden = raw.isForbidden === true`；重复 `wecom`：首见保留、后续置 null 并记 `{type:'duplicate_wecom', wecom, accounts:[...]}`。
  - **角色**：短名；`displayName || name`；成员短名、只留存在的账号（丢弃的记 `{type:'role_missing_member', role, member}`）并去重排序。
  - **授权**：一条权限记录多个 resources 按码展开；每个码聚合用户/角色（短名），丢弃不存在的引用并记 `{type:'grant_missing_user'|'grant_missing_role', code, name}`；码本身不筛（孤儿码照迁）；输出 `[{code, users[], roles[]}]` 按 code 排序。
  - **订阅**：`plan` 取最后一段、必须以 `mod-` 开头；`state === 'Active'` 且 `endTime` 非空且 `Date.parse(endTime) >= now` → `enabled` 模块 id（去重排序）。
- `readPlatformSnapshot(pool, org)`（导出，真库读）：`PgIdentityStore(pool, org)` 的 `listUsers()` / `listRoles()` / `getGrants()` + `select module_id from platform.tenant_module where tenant_id=$1 and enabled=true`（tenant_id 由 `platform.tenant where casdoor_org=$1` 取）。
- `verifyImport({ org, normalized, platform, builtinCodes })` → `{ accounts: [...], roles: [...], subscriptions: {casdoor, platform, missing, extra}, hasDifferences }`
  - 账号：两边并集；缺/多账号记录；共有账号比较 `roles`（source 角色成员倒排 vs platform account.roles）与 scopes——用 `effectiveScopes`（source: normalized grants 包成 `{users,roles,resources:[code]}` + source 角色；platform: platform grants 同样包 + platform 账号 roles）；`isPlatformAdmin === true` 的账号允许 scopes 多出全集（跳过 scopes 比较，只记 roles）。另外比 `isForbidden`/`wecomUserId`（差异记字段级）。
  - 角色：并集；缺/多角色 + 成员集合差异。
  - 订阅：`normalized.subscriptions` vs `platform.enabledModules` 的 missing/extra。
  - `hasDifferences = accounts 或 roles 或 subscription missing/extra 非空`。
- `applyImport(pool, tenantId, normalized, org)`：**单事务**幂等：
  - 账号 upsert `(tenant_id,name)` 只更新 `display_name, wecom_userid, is_forbidden, updated_at`（绝不碰 `is_platform_admin/password_hash`）；新行 `created_via='migration'`。
  - 角色 upsert；每个角色成员对齐（`delete` 该 role 的 account_role 后按 source 成员 `insert`）；source 没有的角色不删。
  - `account_grant`/`role_grant` 逐行 `insert ... on conflict do nothing`（`granted_by='identity-import'`）。
  - `tenant_module` 对 enabled 模块 `insert ... enabled=true on conflict do update set enabled=true`（不删也不禁其他行）。
- CLI `main`：
  - `--org <org>` 必填；`--apply` / `--verify` 互斥；env `DATABASE_URL`，casdoor 读侧从 `CASDOOR_*` 建 `CasdoorClient`（clientId ?? 'x' 等照 backfill）。
  - 读：`client.listRawUsers()`、`listRoles()`、`getPermissions()`、`listSubscriptions(org)`。
  - 默认报告：账户数/禁用数/角色数/角色成员数/授权码数/订阅数 + anomalies + §7.3 三类清单（无企微 ID 的账号 = `accounts.filter(a => !a.wecomUserId)`，同时标出只靠个人 Key 的：查 `platform.api_key` 中 casdoor_user 落入该清单且无 wecom 的账号——查不到表就跳过）。
  - `--apply`：事务落库后打印计数；`tenant` 行不存在抛错。
  - `--verify`：`verifyImport` 输出 JSON + 可读摘要；`hasDifferences` ⇒ `exitCode = 1`。

### 3. 测试 `scripts/identity-import.test.ts`

- 纯核：归一（跳过 tenantsub、wecom 进 wecomUserId、禁用态、显示名兜底；重复 wecom anomaly；角色去前缀/丢不存在成员；授权按码展开并集/丢不存在引用/孤儿码保留；订阅 mod-*/Active/过期/外来 plan 过滤）。
- `verifyImport`：完全一致 ⇒ hasDifferences false；差异（账号 scopes/roles、角色成员、订阅缺多）逐项报出；平台超管多码不算差异。
- 真库（`describe.skipIf(!dbUrl)`）：建 tenant/runMigrations → `applyImport` 两次结果一致（幂等，行数/内容不变）；已存在的平台超管 `is_platform_admin/password_hash` 不被 import 清掉；`readPlatformSnapshot` + `verifyImport` 一致。

## 验证

- 新测试 + `pnpm typecheck`（含 `typecheck:scripts`）+ `lint-architecture` + `check-dev-discipline`。
- 推 `feat/identity-p4a` → `gh pr create --base feat/identity-p3c3`（`Closes #3301`，不合并），等 CI 绿。

## 之后

P4b `scripts/platform-admin.mjs`（§9 命令面：provision-tenant / admin / grant-code / enable-module / set-jit / service-account / who-has / what-can）；切换；清理 PR。
