// identity-import.test.ts — 导入归一 / 比对纯核 + 真库幂等落库（身份自持 ADR §7）。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { normalizeImport, verifyImport, applyImport, readPlatformSnapshot } from './identity-import.mjs'
import { effectiveScopes } from '../packages/auth-core/src/public.ts'
import { runMigrations } from '../apps/server/src/migrate.ts'

const ORG = 'imp-p4a'
const SLUG = 'imp-p4a'
const NOW = Date.parse('2026-12-17T00:00:00Z')

describe('normalizeImport（ADR §7.2 归一规则）', () => {
  const base = {
    org: ORG,
    now: NOW,
    users: [
      { name: 'tenantsub', displayName: 'anchor', isForbidden: true },
      { name: 'alice', displayName: '爱丽丝', wecom: 'wx-alice', isForbidden: false },
      { name: 'bob', displayName: '', isForbidden: true },
      { name: `${ORG}/carol`, isForbidden: false },
      { name: 'dave', wecom: 'wx-alice', isForbidden: false },
    ],
    roles: [
      { name: 'ops', displayName: '运营', users: [`${ORG}/alice`, 'ghost', 'alice'] },
      { name: `${ORG}/auditors`, displayName: '', users: ['bob', 'tenantsub'] },
    ],
    permissions: [
      { users: [`${ORG}/alice`, 'ghost'], roles: [`${ORG}/ops`], resources: ['demo:view', 'demo:note'] },
      { users: ['alice'], roles: ['ops'], resources: ['demo:view'] },
      { users: ['bob'], roles: ['nope'], resources: ['orphan:code'] },
    ],
    subscriptions: [
      { plan: 'mod-demo', state: 'Active', endTime: '2099-01-01T00:00:00Z' },
      { plan: `${ORG}/mod-notify`, state: 'Active', endTime: '2099-01-01T00:00:00Z' },
      { plan: 'mod-old', state: 'Active', endTime: '2020-01-01T00:00:00Z' },
      { plan: 'mod-off', state: 'Suspended', endTime: '2099-01-01T00:00:00Z' },
      { plan: 'org/sub_123', state: 'Active', endTime: '2099-01-01T00:00:00Z' },
      { plan: 'mod-demo', state: 'Active', endTime: '2099-01-01T00:00:00Z' },
    ],
  }

  it('账号：跳过锚用户、短名、displayName 兜底、wecom 进 wecomUserId、重复企微首见保留', () => {
    const out = normalizeImport(base)
    expect(out.accounts).toEqual([
      { name: 'alice', displayName: '爱丽丝', wecomUserId: 'wx-alice', isForbidden: false },
      { name: 'bob', displayName: 'bob', wecomUserId: null, isForbidden: true },
      { name: 'carol', displayName: 'carol', wecomUserId: null, isForbidden: false },
      { name: 'dave', displayName: 'dave', wecomUserId: null, isForbidden: false },
    ])
    expect(out.anomalies).toContainEqual({ type: 'duplicate_wecom', wecom: 'wx-alice', accounts: ['alice', 'dave'] })
  })

  it('角色：去 org 前缀、displayName 兜底、丢弃不存在的成员并记异常、去重', () => {
    const out = normalizeImport(base)
    expect(out.roles).toEqual([
      { name: 'auditors', displayName: 'auditors', users: ['bob'] },
      { name: 'ops', displayName: '运营', users: ['alice'] },
    ])
    expect(out.anomalies).toContainEqual({ type: 'role_missing_member', role: 'ops', member: 'ghost' })
    expect(out.anomalies).toContainEqual({ type: 'role_missing_member', role: 'auditors', member: 'tenantsub' })
  })

  it('授权：按码展开并集、丢弃不存在的引用、孤儿码照迁', () => {
    const out = normalizeImport(base)
    expect(out.grants).toEqual([
      { code: 'demo:note', users: ['alice'], roles: ['ops'] },
      { code: 'demo:view', users: ['alice'], roles: ['ops'] },
      { code: 'orphan:code', users: ['bob'], roles: [] },
    ])
    expect(out.anomalies).toContainEqual({ type: 'grant_missing_user', code: 'demo:view', name: 'ghost' })
    expect(out.anomalies).toContainEqual({ type: 'grant_missing_role', code: 'orphan:code', name: 'nope' })
  })

  it('订阅：只留 mod-* / Active / 未过期（裸 mod- 与 org/mod- 都认），去重排序', () => {
    const out = normalizeImport(base)
    expect(out.subscriptions).toEqual(['demo', 'notify'])
  })
})

describe('verifyImport（ADR §7.4）', () => {
  const normalized = normalizeImport({
    org: ORG,
    now: NOW,
    users: [
      { name: 'alice', wecom: 'wx-a', isForbidden: false },
      { name: 'root', isForbidden: false },
    ],
    roles: [{ name: 'ops', displayName: 'ops', users: ['alice'] }],
    permissions: [{ users: ['alice'], roles: ['ops'], resources: ['demo:view'] }],
    subscriptions: [{ plan: 'mod-demo', state: 'Active', endTime: '2099-01-01T00:00:00Z' }],
  })
  const platform = {
    accounts: [
      { name: 'alice', displayName: 'alice', roles: ['ops'], isForbidden: false, isPlatformAdmin: false, wecomUserId: 'wx-a' },
      // 平台超管：比 source 多出全集是允许差异（不计 scopes）
      { name: 'root', displayName: 'root', roles: [], isForbidden: false, isPlatformAdmin: true, wecomUserId: null },
    ],
    roles: [{ name: 'ops', displayName: 'ops', users: ['alice'] }],
    grants: [{ code: 'demo:view', users: ['alice'], roles: ['ops'] }],
    enabledModules: ['demo'],
  }

  it('一致（平台超管多码不算差异）⇒ hasDifferences=false', () => {
    const r = verifyImport({ org: ORG, normalized, platform, effectiveScopes })
    expect(r.hasDifferences).toBe(false)
    expect(r.accounts).toEqual([])
    expect(r.roles).toEqual([])
    expect(r.subscriptions).toEqual({ source: ['demo'], platform: ['demo'], missing: [], extra: [] })
  })

  it('有差异 ⇒ 逐项报出（账号 scopes/roles、角色成员、订阅缺多、平台多账号）', () => {
    const drifted = {
      accounts: [
        { ...platform.accounts[0], roles: [], wecomUserId: null },
        { name: 'ghost', displayName: 'ghost', roles: [], isForbidden: false, isPlatformAdmin: false, wecomUserId: null },
      ],
      roles: [{ name: 'ops', displayName: 'ops', users: [] }],
      grants: [],
      enabledModules: ['demo', 'extra'],
    }
    const r = verifyImport({ org: ORG, normalized, platform: drifted, effectiveScopes })
    expect(r.hasDifferences).toBe(true)
    expect(r.accounts.find((a: { name: string }) => a.name === 'alice')).toMatchObject({
      issue: 'diff', roles: { source: ['ops'], platform: [] }, scopes: { source: ['demo:view'], platform: [] },
      wecomUserId: { source: 'wx-a', platform: null },
    })
    expect(r.accounts.find((a: { name: string }) => a.name === 'root')).toMatchObject({ issue: 'missing_on_platform' })
    expect(r.accounts.find((a: { name: string }) => a.name === 'ghost')).toMatchObject({ issue: 'extra_on_platform' })
    expect(r.roles).toEqual([{ role: 'ops', issue: 'diff', source: ['alice'], platform: [] }])
    expect(r.subscriptions).toEqual({ source: ['demo'], platform: ['demo', 'extra'], missing: [], extra: ['extra'] })
  })
})

const dbUrl = process.env.DATABASE_URL

describe.skipIf(!dbUrl)('applyImport + readPlatformSnapshot（真 PG）', () => {
  let pool: any
  let tenantId: number

  beforeAll(async () => {
    const requireFromServer = createRequire(new URL('../apps/server/package.json', import.meta.url))
    const { Pool } = requireFromServer('pg')
    pool = new Pool({ connectionString: dbUrl })
    await runMigrations(pool, 'platform', fileURLToPath(new URL('../apps/server/src/migrations', import.meta.url)))
    await pool.query('delete from platform.tenant_module where tenant_id in (select id from platform.tenant where casdoor_org=$1)', [ORG])
    await pool.query('delete from platform.tenant where casdoor_org=$1', [ORG]).catch(() => {})
    const t = await pool.query(
      `insert into platform.tenant(slug, casdoor_org, product_name, login_methods)
       values ($1,$2,'Import Test','{password}') returning id`,
      [SLUG, ORG],
    )
    tenantId = t.rows[0].id
    // 预置平台超管（带密码哈希）：import 不得清掉 is_platform_admin / password_hash
    await pool.query(
      `insert into platform.account(tenant_id, name, display_name, is_platform_admin, password_hash, created_via)
       values ($1, 'root', 'Root', true, 'scrypt$fake$hash', 'cli')`,
      [tenantId],
    )
  })

  afterAll(async () => {
    await pool.query('delete from platform.tenant_module where tenant_id=$1', [tenantId]).catch(() => {})
    await pool.query('delete from platform.account_grant where tenant_id=$1', [tenantId]).catch(() => {})
    await pool.query('delete from platform.role_grant where tenant_id=$1', [tenantId]).catch(() => {})
    await pool.query('delete from platform.account_role where tenant_id=$1', [tenantId]).catch(() => {})
    await pool.query('delete from platform.role where tenant_id=$1', [tenantId]).catch(() => {})
    await pool.query('delete from platform.account where tenant_id=$1', [tenantId]).catch(() => {})
    await pool.query('delete from platform.audit where tenant_id=$1', [tenantId]).catch(() => {})
    await pool.query('delete from platform.tenant where id=$1', [tenantId]).catch(() => {})
    await pool.end()
  })

  const normalized = normalizeImport({
    org: ORG,
    now: NOW,
    users: [
      { name: 'root', displayName: 'Root Renamed', isForbidden: false },
      { name: 'alice', displayName: '爱丽丝', wecom: 'wx-a', isForbidden: false },
      { name: 'bob', displayName: 'Bob', isForbidden: true },
    ],
    roles: [{ name: 'ops', displayName: '运营', users: ['alice'] }],
    permissions: [{ users: ['alice'], roles: ['ops'], resources: ['demo:view'] }],
    subscriptions: [{ plan: 'mod-demo', state: 'Active', endTime: '2099-01-01T00:00:00Z' }],
  })

  it('applyImport 幂等：跑两次结果一致；平台超管标记/密码哈希不被清掉；verify 无差异', async () => {
    await applyImport(pool, tenantId, normalized, ORG)
    await applyImport(pool, tenantId, normalized, ORG)
    const accounts = await pool.query(
      'select name, display_name, wecom_userid, is_forbidden, is_platform_admin, password_hash from platform.account where tenant_id=$1 order by name',
      [tenantId],
    )
    expect(accounts.rows).toEqual([
      { name: 'alice', display_name: '爱丽丝', wecom_userid: 'wx-a', is_forbidden: false, is_platform_admin: false, password_hash: null },
      { name: 'bob', display_name: 'Bob', wecom_userid: null, is_forbidden: true, is_platform_admin: false, password_hash: null },
      { name: 'root', display_name: 'Root Renamed', wecom_userid: null, is_forbidden: false, is_platform_admin: true, password_hash: 'scrypt$fake$hash' },
    ])
    const roles = await pool.query('select name, display_name from platform.role where tenant_id=$1', [tenantId])
    expect(roles.rows).toEqual([{ name: 'ops', display_name: '运营' }])
    const members = await pool.query('select role_name, account_name from platform.account_role where tenant_id=$1', [tenantId])
    expect(members.rows).toEqual([{ role_name: 'ops', account_name: 'alice' }])
    const grants = await pool.query(
      'select code, account_name from platform.account_grant where tenant_id=$1 order by code, account_name', [tenantId])
    expect(grants.rows).toEqual([{ code: 'demo:view', account_name: 'alice' }])
    const rgrants = await pool.query('select code, role_name from platform.role_grant where tenant_id=$1', [tenantId])
    expect(rgrants.rows).toEqual([{ code: 'demo:view', role_name: 'ops' }])
    const mods = await pool.query('select module_id, enabled from platform.tenant_module where tenant_id=$1', [tenantId])
    expect(mods.rows).toEqual([{ module_id: 'demo', enabled: true }])

    const snapshot = await readPlatformSnapshot(pool, ORG)
    const result = verifyImport({ org: ORG, normalized, platform: snapshot, effectiveScopes })
    // root 是平台超管（允许 scopes 差异）；其余应无差异
    expect(result.hasDifferences).toBe(false)
  })

  it('角色成员随 source 收敛（第二次只有空成员 ⇒ account_role 清空）', async () => {
    const emptied = normalizeImport({
      org: ORG,
      now: NOW,
      users: [
        { name: 'root', displayName: 'Root Renamed', isForbidden: false },
        { name: 'alice', displayName: '爱丽丝', wecom: 'wx-a', isForbidden: false },
        { name: 'bob', displayName: 'Bob', isForbidden: true },
      ],
      roles: [{ name: 'ops', displayName: '运营', users: [] }],
      permissions: [{ users: ['alice'], roles: ['ops'], resources: ['demo:view'] }],
      subscriptions: [{ plan: 'mod-demo', state: 'Active', endTime: '2099-01-01T00:00:00Z' }],
    })
    await applyImport(pool, tenantId, emptied, ORG)
    const members = await pool.query('select count(*)::int n from platform.account_role where tenant_id=$1', [tenantId])
    expect(members.rows[0].n).toBe(0)
  })
})
