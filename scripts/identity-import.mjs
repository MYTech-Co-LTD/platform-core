// @ts-nocheck —— CLI 薄壳（pg 经 createRequire 锚到 apps/server；纯核有同名 .test.ts）
// identity-import.mjs — Casdoor → 平台身份库的导入与比对（身份自持 ADR §7.1–§7.4）。
//
// 用法：
//   pnpm exec tsx scripts/identity-import.mjs --org <租户 org>            # 只出报告
//   pnpm exec tsx scripts/identity-import.mjs --org <租户 org> --apply    # 落库（幂等 upsert，不删多余行）
//   pnpm exec tsx scripts/identity-import.mjs --org <租户 org> --verify   # 两侧比对（有非预期差异 exit 1）
//
// 读：经 CasdoorClient 取用户（原始行，带 wecom）、角色、权限记录、订阅。
// 写：platform.account / role / account_role / account_grant / role_grant + platform.tenant_module。
// 归一规则见 ADR §7.2；报告清单见 §7.3；比对闸门见 §7.4。
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const ANCHOR_USER = 'tenantsub'

/** 去 org 前缀/全形 → 短名（与 auth-core shortName 同口径）。 */
function shortName(raw) {
  const s = String(raw ?? '')
  if (s === '') return ''
  return s.includes('/') ? (s.split('/').pop() ?? s) : s
}

/**
 * 归一（纯核）：按 ADR §7.2 把 Casdoor 侧原始数据转成平台库行形状 + 异常清单。
 * @param {{
 *   org: string,
 *   users: Array<Record<string, unknown>>,
 *   roles: Array<{ name: string, displayName?: string, users?: string[] }>,
 *   permissions: Array<{ users?: string[], roles?: string[], resources?: string[] }>,
 *   subscriptions: Array<{ plan: string, state: string, endTime?: string | null }>,
 *   now?: number,
 * }} input
 */
export function normalizeImport({ org, users, roles, permissions, subscriptions, now = Date.now() }) {
  const anomalies = []

  // ── 账号：跳过订阅锚用户；企微字段进 wecom_userid；同企微 ID 重复：首见保留、后续置 null ──
  const seenWecom = new Map()
  const accounts = []
  for (const raw of users ?? []) {
    const name = shortName(raw?.name)
    if (name === '' || name === ANCHOR_USER) continue
    const displayName = typeof raw.displayName === 'string' && raw.displayName.trim() !== ''
      ? raw.displayName
      : name
    let wecomUserId = typeof raw.wecom === 'string' && raw.wecom.trim() !== '' ? raw.wecom.trim() : null
    if (wecomUserId !== null) {
      const first = seenWecom.get(wecomUserId)
      if (first !== undefined) {
        anomalies.push({ type: 'duplicate_wecom', wecom: wecomUserId, accounts: [first, name] })
        wecomUserId = null
      } else {
        seenWecom.set(wecomUserId, name)
      }
    }
    accounts.push({
      name,
      displayName,
      wecomUserId,
      isForbidden: raw.isForbidden === true,
    })
  }
  accounts.sort((a, b) => a.name.localeCompare(b.name))
  const accountNames = new Set(accounts.map((a) => a.name))

  // ── 角色：短名；成员短名，丢弃不存在的账号并计数 ──
  const roleMap = new Map()
  for (const r of roles ?? []) {
    const name = shortName(r?.name)
    if (name === '') continue
    if (roleMap.has(name)) continue
    const members = new Set()
    for (const rawUser of r.users ?? []) {
      const member = shortName(rawUser)
      if (!accountNames.has(member)) {
        anomalies.push({ type: 'role_missing_member', role: name, member })
        continue
      }
      members.add(member)
    }
    roleMap.set(name, {
      name,
      displayName: typeof r.displayName === 'string' && r.displayName !== '' ? r.displayName : name,
      users: [...members].sort(),
    })
  }
  const rolesOut = [...roleMap.values()].sort((a, b) => a.name.localeCompare(b.name))
  const roleNames = new Set(rolesOut.map((r) => r.name))

  // ── 授权：按码展开，同码多条取并集；丢弃不存在的用户/角色引用；码本身不筛 ──
  const grantMap = new Map()
  for (const p of permissions ?? []) {
    for (const rawCode of p.resources ?? []) {
      const code = String(rawCode ?? '')
      if (code === '') continue
      let g = grantMap.get(code)
      if (g === undefined) {
        g = { code, users: new Set(), roles: new Set() }
        grantMap.set(code, g)
      }
      for (const rawUser of p.users ?? []) {
        const user = shortName(rawUser)
        if (user === '' || user === ANCHOR_USER) continue
        if (!accountNames.has(user)) {
          anomalies.push({ type: 'grant_missing_user', code, name: user })
          continue
        }
        g.users.add(user)
      }
      for (const rawRole of p.roles ?? []) {
        const role = shortName(rawRole)
        if (role === '') continue
        if (!roleNames.has(role)) {
          anomalies.push({ type: 'grant_missing_role', code, name: role })
          continue
        }
        g.roles.add(role)
      }
    }
  }
  const grants = [...grantMap.values()]
    .map((g) => ({
      code: g.code,
      users: [...g.users].sort(),
      roles: [...g.roles].sort(),
    }))
    .sort((a, b) => a.code.localeCompare(b.code))

  // ── 订阅：mod-* / Active / 未过期 ──
  const enabled = new Set()
  for (const s of subscriptions ?? []) {
    const last = String(s.plan ?? '').split('/').pop() ?? ''
    if (!last.startsWith('mod-')) continue
    const id = last.slice(4)
    if (id === '') continue
    if (s.state !== 'Active') continue
    if (!s.endTime || Date.parse(s.endTime) < now) continue
    enabled.add(id)
  }

  return {
    org,
    accounts,
    roles: rolesOut,
    grants,
    subscriptions: [...enabled].sort(),
    anomalies,
  }
}

/**
 * 读平台侧快照（真库）：账号/角色/授权 + 显式启用模块。
 * @param {any} pool @param {string} org
 */
export async function readPlatformSnapshot(pool, org) {
  const { PgIdentityStore } = await import('../apps/server/src/identity/pg-identity-store.ts')
  const { rows } = await pool.query('select id from platform.tenant where casdoor_org = $1', [org])
  const tenantId = rows[0]?.id
  if (tenantId === undefined) throw new Error(`platform.tenant 无租户：${org}`)
  const store = new PgIdentityStore(pool, org)
  const [accounts, roles, grants, mods] = await Promise.all([
    store.listUsers(),
    store.listRoles(),
    store.getGrants(),
    pool.query(
      'select module_id from platform.tenant_module where tenant_id = $1 and enabled = true order by module_id',
      [tenantId],
    ),
  ])
  return {
    accounts,
    roles,
    grants,
    enabledModules: mods.rows.map((r) => r.module_id),
  }
}

/**
 * 比对（纯核，ADR §7.4）：source（normalizeImport 产物）vs 平台快照；effectiveScopes 由调用方注入。
 */
export function verifyImport({ org, normalized, platform, effectiveScopes }) {
  const anomalies = []
  const sourceRolesByUser = new Map()
  for (const r of normalized.roles) {
    for (const u of r.users) {
      if (!sourceRolesByUser.has(u)) sourceRolesByUser.set(u, [])
      sourceRolesByUser.get(u).push(r.name)
    }
  }
  for (const list of sourceRolesByUser.values()) list.sort()

  const sourceRecords = normalized.grants.map((g) => ({ users: g.users, roles: g.roles, resources: [g.code] }))
  const platformRecords = (platform.grants ?? []).map((g) => ({
    users: g.users, roles: g.roles, resources: [g.code],
  }))

  const srcByName = new Map(normalized.accounts.map((a) => [a.name, a]))
  const platByName = new Map((platform.accounts ?? []).map((a) => [a.name, a]))
  const accountDiffs = []
  const names = [...new Set([...srcByName.keys(), ...platByName.keys()])].sort()
  for (const name of names) {
    const src = srcByName.get(name)
    const plat = platByName.get(name)
    if (src === undefined) {
      accountDiffs.push({ name, issue: 'extra_on_platform' })
      continue
    }
    if (plat === undefined) {
      accountDiffs.push({ name, issue: 'missing_on_platform' })
      continue
    }
    const srcRoles = sourceRolesByUser.get(name) ?? []
    const platRoles = [...(plat.roles ?? [])].sort()
    const diff = { name }
    let has = false
    if (JSON.stringify(srcRoles) !== JSON.stringify(platRoles)) {
      diff.roles = { source: srcRoles, platform: platRoles }
      has = true
    }
    if (plat.isPlatformAdmin !== true) {
      const srcScopes = effectiveScopes(name, srcRoles, sourceRecords).slice().sort()
      const platScopes = effectiveScopes(name, platRoles, platformRecords).slice().sort()
      if (JSON.stringify(srcScopes) !== JSON.stringify(platScopes)) {
        diff.scopes = { source: srcScopes, platform: platScopes }
        has = true
      }
    }
    if (src.isForbidden !== (plat.isForbidden === true)) {
      diff.isForbidden = { source: src.isForbidden, platform: plat.isForbidden === true }
      has = true
    }
    if ((src.wecomUserId ?? null) !== (plat.wecomUserId ?? null)) {
      diff.wecomUserId = { source: src.wecomUserId ?? null, platform: plat.wecomUserId ?? null }
      has = true
    }
    if (has) accountDiffs.push({ ...diff, issue: 'diff' })
  }

  const srcRoleMap = new Map(normalized.roles.map((r) => [r.name, r]))
  const platRoleMap = new Map((platform.roles ?? []).map((r) => [r.name, r]))
  const roleDiffs = []
  const roleNamesAll = [...new Set([...srcRoleMap.keys(), ...platRoleMap.keys()])].sort()
  for (const role of roleNamesAll) {
    const src = srcRoleMap.get(role)
    const plat = platRoleMap.get(role)
    if (src === undefined) {
      roleDiffs.push({ role, issue: 'extra_on_platform' })
      continue
    }
    if (plat === undefined) {
      roleDiffs.push({ role, issue: 'missing_on_platform' })
      continue
    }
    const srcUsers = [...(src.users ?? [])].sort()
    const platUsers = [...(plat.users ?? [])].sort()
    if (JSON.stringify(srcUsers) !== JSON.stringify(platUsers)) {
      roleDiffs.push({ role, issue: 'diff', source: srcUsers, platform: platUsers })
    }
  }

  const srcMods = [...new Set(normalized.subscriptions)].sort()
  const platMods = [...new Set(platform.enabledModules ?? [])].sort()
  const missing = srcMods.filter((m) => !platMods.includes(m))
  const extra = platMods.filter((m) => !srcMods.includes(m))
  const subscriptions = { source: srcMods, platform: platMods, missing, extra }

  const hasDifferences = accountDiffs.length > 0 || roleDiffs.length > 0 || missing.length > 0 || extra.length > 0
  return { org, accounts: accountDiffs, roles: roleDiffs, subscriptions, hasDifferences }
}

/**
 * 落库（单事务、幂等 upsert，不删平台库多出来的行；角色成员按 source 对齐）。
 * @param {any} pool @param {number} tenantId @param {ReturnType<typeof normalizeImport>} normalized @param {string} org
 */
export async function applyImport(pool, tenantId, normalized, org) {
  void org
  const client = await pool.connect()
  try {
    await client.query('begin')
    for (const a of normalized.accounts) {
      await client.query(
        `insert into platform.account(tenant_id, name, display_name, wecom_userid, is_forbidden, created_via)
         values ($1, $2, $3, $4, $5, 'migration')
         on conflict (tenant_id, name) do update set
           display_name = excluded.display_name,
           wecom_userid = excluded.wecom_userid,
           is_forbidden = excluded.is_forbidden,
           updated_at = now()`,
        [tenantId, a.name, a.displayName, a.wecomUserId, a.isForbidden],
      )
    }
    for (const r of normalized.roles) {
      await client.query(
        `insert into platform.role(tenant_id, name, display_name) values ($1, $2, $3)
         on conflict (tenant_id, name) do update set display_name = excluded.display_name`,
        [tenantId, r.name, r.displayName],
      )
      await client.query(
        'delete from platform.account_role where tenant_id = $1 and role_name = $2',
        [tenantId, r.name],
      )
      if (r.users.length > 0) {
        await client.query(
          `insert into platform.account_role(tenant_id, role_name, account_name)
           select $1, $2, unnest($3::text[]) on conflict do nothing`,
          [tenantId, r.name, r.users],
        )
      }
    }
    for (const g of normalized.grants) {
      for (const user of g.users) {
        await client.query(
          `insert into platform.account_grant(tenant_id, code, account_name, granted_by)
           values ($1, $2, $3, 'identity-import')
           on conflict (tenant_id, code, account_name) do nothing`,
          [tenantId, g.code, user],
        )
      }
      for (const role of g.roles) {
        await client.query(
          `insert into platform.role_grant(tenant_id, code, role_name, granted_by)
           values ($1, $2, $3, 'identity-import')
           on conflict (tenant_id, code, role_name) do nothing`,
          [tenantId, g.code, role],
        )
      }
    }
    for (const moduleId of normalized.subscriptions) {
      await client.query(
        `insert into platform.tenant_module(tenant_id, module_id, enabled) values ($1, $2, true)
         on conflict (tenant_id, module_id) do update set enabled = true`,
        [tenantId, moduleId],
      )
    }
    await client.query('commit')
  } catch (err) {
    await client.query('rollback').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

async function main() {
  const args = process.argv.slice(2)
  const flag = (/** @type {string} */ name) => {
    const i = args.indexOf(name)
    return i >= 0 ? args[i + 1] : undefined
  }
  const org = flag('--org')
  const apply = args.includes('--apply')
  const verify = args.includes('--verify')
  if (!org) throw new Error('用法: identity-import.mjs --org <org> [--apply | --verify]')
  if (apply && verify) throw new Error('--apply 与 --verify 互斥')
  const dbUrl = process.env.DATABASE_URL
  if (!dbUrl) throw new Error('需要 DATABASE_URL')
  const missing = ['CASDOOR_URL', 'CASDOOR_ADMIN_USER', 'CASDOOR_ADMIN_PWD'].filter((k) => !process.env[k])
  if (missing.length > 0) throw new Error(`需要 ${missing.join(' / ')}`)

  const { Pool } = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg')
  const { CasdoorClient } = await import('../packages/auth-core/src/public.ts')
  const { effectiveScopes } = await import('../packages/auth-core/src/public.ts')
  const pool = new Pool({ connectionString: dbUrl })
  try {
    const { rows } = await pool.query('select id from platform.tenant where casdoor_org = $1', [org])
    const tenantId = rows[0]?.id
    if (tenantId === undefined) throw new Error(`platform.tenant 无租户：${org}`)

    const client = new CasdoorClient({
      origin: process.env.CASDOOR_URL,
      clientId: process.env.CASDOOR_CLIENT_ID ?? 'x',
      clientSecret: process.env.CASDOOR_CLIENT_SECRET ?? 'x',
      org,
      adminUser: process.env.CASDOOR_ADMIN_USER,
      adminPwd: process.env.CASDOOR_ADMIN_PWD,
    })
    const [users, roles, permissions, subscriptions] = await Promise.all([
      client.listRawUsers(),
      client.listRoles(),
      client.getPermissions(),
      client.listSubscriptions(org),
    ])
    const normalized = normalizeImport({ org, users, roles, permissions, subscriptions })

    if (verify) {
      const platform = await readPlatformSnapshot(pool, org)
      const result = verifyImport({ org, normalized, platform, effectiveScopes })
      console.log(JSON.stringify(result, null, 2))
      if (result.hasDifferences) process.exitCode = 1
      return
    }

    // 报告（§7.3）：计数 + 异常 + 无登录方式/靠账号名回退的账号 + 只靠个人 Key 的服务账号
    const apiKeyUsers = new Set(
      (await pool.query('select distinct casdoor_user from platform.api_key where org = $1', [org]))
        .rows.map((r) => r.casdoor_user),
    )
    const noWecom = normalized.accounts.filter((a) => a.wecomUserId === null).map((a) => a.name)
    const apiKeyOnly = noWecom.filter((n) => apiKeyUsers.has(n))
    const disabled = normalized.accounts.filter((a) => a.isForbidden).length
    const memberCount = normalized.roles.reduce((n, r) => n + r.users.length, 0)
    const report = {
      org,
      counts: {
        accounts: normalized.accounts.length,
        disabled,
        roles: normalized.roles.length,
        roleMembers: memberCount,
        grantCodes: normalized.grants.length,
        subscriptions: normalized.subscriptions.length,
      },
      anomalies: normalized.anomalies,
      accountsWithoutWecom: noWecom,
      apiKeyOnlyServiceAccounts: apiKeyOnly,
    }
    if (!apply) {
      console.log(JSON.stringify(report, null, 2))
      console.log('(dry-run：未写库；加 --apply 落库，--verify 比对)')
      return
    }
    await applyImport(pool, tenantId, normalized, org)
    console.log(JSON.stringify({ ...report, applied: true }, null, 2))
  } finally {
    await pool.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error('identity-import 失败:', e instanceof Error ? e.message : e)
    process.exitCode = 1
  })
}
