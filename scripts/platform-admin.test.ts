// platform-admin.test.ts — 命令解析纯核 + 真库命令面（身份自持 ADR §9）。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { parseCommand, runPlatformAdmin } from './platform-admin.mjs'
import { runMigrations } from '../apps/server/src/migrate.ts'

describe('parseCommand（纯解析）', () => {
  it('provision-tenant：位置参数/重复 flag/缺省值/参数校验', () => {
    const p = parseCommand([
      'provision-tenant', 'acme-x', '--org', 'acme-x-org', '--module', 'demo', '--module', 'notify',
      '--product-name', 'Acme X', '--login-methods', 'password,wecom-qr', '--domain', 'x.test',
      '--source', 'lemeng', '--admin', 'root',
    ])
    expect(p).toMatchObject({
      cmd: 'provision-tenant', slug: 'acme-x', org: 'acme-x-org', modules: ['demo', 'notify'],
      productName: 'Acme X', loginMethods: ['password', 'wecom-qr'], domain: 'x.test',
      sources: ['lemeng'], adminName: 'root',
    })
    expect(parseCommand(['provision-tenant', 's1'])).toMatchObject({
      org: 's1-org', adminName: 'admin', loginMethods: ['password'], modules: [], sources: [],
    })
    expect(() => parseCommand(['provision-tenant'])).toThrow(/slug/)
    expect(() => parseCommand(['provision-tenant', 's1', '--bogus', '1'])).toThrow(/未知参数/)
    expect(() => parseCommand(['provision-tenant', 's1', '--domain'])).toThrow(/缺值/)
  })

  it('admin / grant-code / module / jit / service-account / 只读命令', () => {
    expect(parseCommand(['admin', 'create', 'acme', 'root'])).toEqual({ cmd: 'admin.create', org: 'acme', name: 'root' })
    expect(parseCommand(['admin', 'set-password', 'acme', 'root'])).toEqual({ cmd: 'admin.set-password', org: 'acme', name: 'root' })
    expect(parseCommand(['grant-code', 'acme', 'demo:view', 'alice'])).toEqual({
      cmd: 'grant-code', org: 'acme', code: 'demo:view', targetKind: 'user', target: 'alice',
    })
    expect(parseCommand(['revoke-code', 'acme', 'demo:view', 'role:ops'])).toEqual({
      cmd: 'revoke-code', org: 'acme', code: 'demo:view', targetKind: 'role', target: 'ops',
    })
    expect(parseCommand(['enable-module', 'acme', 'demo'])).toMatchObject({ cmd: 'enable-module', enabled: true })
    expect(parseCommand(['disable-module', 'acme', 'demo'])).toMatchObject({ cmd: 'disable-module', enabled: false })
    expect(parseCommand(['set-jit', 'acme', 'on'])).toMatchObject({ cmd: 'set-jit', enabled: true })
    expect(parseCommand(['set-jit', 'acme', 'off'])).toMatchObject({ cmd: 'set-jit', enabled: false })
    expect(parseCommand(['service-account', 'create', 'acme', 'svc'])).toEqual({
      cmd: 'service-account.create', org: 'acme', name: 'svc',
    })
    expect(parseCommand(['who-has', 'acme', 'demo:view'])).toEqual({ cmd: 'who-has', org: 'acme', code: 'demo:view' })
    expect(parseCommand(['what-can', 'acme', 'alice'])).toEqual({ cmd: 'what-can', org: 'acme', user: 'alice' })
    expect(() => parseCommand([])).toThrow(/用法/)
    expect(() => parseCommand(['admin', 'nope', 'acme', 'x'])).toThrow(/admin/)
    expect(() => parseCommand(['set-jit', 'acme', 'maybe'])).toThrow(/set-jit/)
    expect(() => parseCommand(['grant-code', 'acme', 'c', 'role:'])).toThrow(/目标不能为空/)
    expect(() => parseCommand(['unknown'])).toThrow(/未知子命令/)
  })
})

const dbUrl = process.env.DATABASE_URL

describe.skipIf(!dbUrl)('platform-admin 命令面（真 PG）', () => {
  let pool: any
  let store: any
  const OUT = { org: 'pa-test', slug: 'pa-test', provOrg: 'pa-prov-org', provSlug: 'pa-prov' }

  const capture = async (argv: string[]) => {
    const lines: string[] = []
    await runPlatformAdmin({ argv, pool, out: (line: string) => lines.push(line) })
    return lines
  }
  const passwordOf = (lines: string[]) => {
    const hit = lines.map((l) => /^password: (.+)$/.exec(l)).find(Boolean)
    if (!hit) throw new Error('输出里没有 password 行：' + JSON.stringify(lines))
    return hit[1]!
  }

  const cleanupOrg = async (org: string) => {
    const { rows } = await pool.query('select id from platform.tenant where casdoor_org = $1', [org])
    const tid = rows[0]?.id
    if (tid === undefined) return
    for (const table of ['tenant_module', 'tenant_source', 'account_grant', 'role_grant', 'account_role', 'role', 'account', 'tenant_domain', 'audit']) {
      await pool.query(`delete from platform.${table} where tenant_id = $1`, [tid]).catch(() => {})
    }
    await pool.query('delete from platform.tenant where id = $1', [tid])
  }

  beforeAll(async () => {
    const requireFromServer = createRequire(new URL('../apps/server/package.json', import.meta.url))
    const { Pool } = requireFromServer('pg')
    pool = new Pool({ connectionString: dbUrl })
    await runMigrations(pool, 'platform', fileURLToPath(new URL('../apps/server/src/migrations', import.meta.url)))
    await cleanupOrg(OUT.org)
    await cleanupOrg(OUT.provOrg)
    await pool.query(
      `insert into platform.tenant(slug, casdoor_org, product_name, login_methods)
       values ($1, $2, 'PA Test', '{password}')`,
      [OUT.slug, OUT.org],
    )
    const { PgIdentityStore } = await import('../apps/server/src/identity/pg-identity-store.ts')
    store = new PgIdentityStore(pool, OUT.org)
  })

  afterAll(async () => {
    await cleanupOrg(OUT.org)
    await cleanupOrg(OUT.provOrg)
    await pool.end()
  })

  it('provision-tenant：租户行 + 域名 + 启用模块 + 首个超管（密码可验、audit 不含密码）', async () => {
    const lines = await capture([
      'provision-tenant', OUT.provSlug, '--org', OUT.provOrg, '--module', 'demo',
      '--domain', 'pa-prov.test', '--admin', 'rootone',
    ])
    expect(lines.join('\n')).toContain('ok: provision-tenant pa-prov admin=rootone')
    const pw = passwordOf(lines)
    const { PgIdentityStore } = await import('../apps/server/src/identity/pg-identity-store.ts')
    const provStore = new PgIdentityStore(pool, OUT.provOrg)
    expect(await provStore.verifyPassword('rootone', pw)).toEqual({ name: 'rootone' })

    const t = await pool.query('select id, product_name from platform.tenant where casdoor_org=$1', [OUT.provOrg])
    expect(t.rows[0].product_name).toBe('pa-prov')
    const d = await pool.query('select domain from platform.tenant_domain where tenant_id=$1', [t.rows[0].id])
    expect(d.rows).toEqual([{ domain: 'pa-prov.test' }])
    const m = await pool.query('select module_id, enabled from platform.tenant_module where tenant_id=$1', [t.rows[0].id])
    expect(m.rows).toEqual([{ module_id: 'demo', enabled: true }])
    const audit = await pool.query(
      "select actor, action, detail from platform.audit where tenant_id=$1 and action='identity.provision-tenant'", [t.rows[0].id])
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0].actor).toBe('cli:platform-admin')
    expect(JSON.stringify(audit.rows[0].detail)).not.toContain(pw)
  })

  it('admin create/promote/set-password/demote：密码轮换与降级，audit 全落', async () => {
    const lines = await capture(['admin', 'create', OUT.org, 'boss'])
    const pw1 = passwordOf(lines)
    expect(await store.verifyPassword('boss', pw1)).toEqual({ name: 'boss' })

    const lines2 = await capture(['admin', 'set-password', OUT.org, 'boss'])
    const pw2 = passwordOf(lines2)
    expect(pw2).not.toBe(pw1)
    expect(await store.verifyPassword('boss', pw1)).toBeNull()
    expect(await store.verifyPassword('boss', pw2)).toEqual({ name: 'boss' })

    await capture(['service-account', 'create', OUT.org, 'svc1'])
    const lines3 = await capture(['admin', 'promote', OUT.org, 'svc1'])
    const pw3 = passwordOf(lines3)
    expect(await store.verifyPassword('svc1', pw3)).toEqual({ name: 'svc1' })

    await capture(['admin', 'demote', OUT.org, 'svc1'])
    expect(await store.verifyPassword('svc1', pw3)).toBeNull()
    expect((await store.getUser('svc1'))?.isPlatformAdmin).toBe(false)

    const audit = await pool.query(
      `select a.action from platform.audit a join platform.tenant t on t.id=a.tenant_id
        where t.casdoor_org=$1 and a.action like 'identity.admin.%' order by a.id`, [OUT.org])
    expect(audit.rows.map((r: { action: string }) => r.action)).toEqual([
      'identity.admin.create', 'identity.admin.set-password', 'identity.admin.promote', 'identity.admin.demote',
    ])
  })

  it('grant-code/revoke-code（user 与 role）、who-has、what-can（普通账号 / 平台超管）', async () => {
    await capture(['admin', 'create', OUT.org, 'boss2'])
    await capture(['service-account', 'create', OUT.org, 'svc2'])
    await store.createRole({ name: 'ops', displayName: '运营' })
    await store.setRoleMembers('ops', ['svc2'])

    await capture(['grant-code', OUT.org, 'demo:view', 'svc1'])
    await capture(['grant-code', OUT.org, 'demo:view', 'role:ops'])
    expect(await store.getGrants()).toEqual([
      { code: 'demo:view', users: ['svc1'], roles: ['ops'] },
    ])

    const holders = JSON.parse((await capture(['who-has', OUT.org, 'demo:view'])).at(-1)!) as {
      direct: string[]; viaRole: Array<{ user: string; roles: string[] }>
    }
    expect(holders.direct).toEqual(['svc1'])
    expect(holders.viaRole).toEqual([{ user: 'svc2', roles: ['ops'] }])

    const svcCan = JSON.parse((await capture(['what-can', OUT.org, 'svc2'])).at(-1)!) as {
      roles: string[]; scopes: string[]; isPlatformAdmin: boolean
    }
    expect(svcCan).toEqual({ org: OUT.org, name: 'svc2', roles: ['ops'], isPlatformAdmin: false, scopes: ['demo:view'] })

    const bossCan = JSON.parse((await capture(['what-can', OUT.org, 'boss2'])).at(-1)!) as {
      scopes: string[]; isPlatformAdmin: boolean
    }
    expect(bossCan.isPlatformAdmin).toBe(true)
    expect(bossCan.scopes).toEqual(expect.arrayContaining(['tenant:admin', 'demo:view', 'demo:note']))

    await capture(['revoke-code', OUT.org, 'demo:view', 'svc1'])
    await capture(['revoke-code', OUT.org, 'demo:view', 'role:ops'])
    expect(await store.getGrants()).toEqual([])

    const audit = await pool.query(
      `select count(*)::int n from platform.audit a join platform.tenant t on t.id=a.tenant_id
        where t.casdoor_org=$1 and a.action in ('identity.grant-code','identity.revoke-code')`, [OUT.org])
    expect(audit.rows[0].n).toBe(4)
  })

  it('enable-module/disable-module 与 set-jit', async () => {
    await capture(['enable-module', OUT.org, 'demo'])
    let row = await pool.query(
      `select tm.enabled from platform.tenant_module tm join platform.tenant t on t.id=tm.tenant_id
        where t.casdoor_org=$1 and tm.module_id='demo'`, [OUT.org])
    expect(row.rows).toEqual([{ enabled: true }])
    await capture(['disable-module', OUT.org, 'demo'])
    row = await pool.query(
      `select tm.enabled from platform.tenant_module tm join platform.tenant t on t.id=tm.tenant_id
        where t.casdoor_org=$1 and tm.module_id='demo'`, [OUT.org])
    expect(row.rows).toEqual([{ enabled: false }])

    await capture(['set-jit', OUT.org, 'on'])
    let t = await pool.query('select wecom_auto_signup from platform.tenant where casdoor_org=$1', [OUT.org])
    expect(t.rows[0].wecom_auto_signup).toBe(true)
    await capture(['set-jit', OUT.org, 'off'])
    t = await pool.query('select wecom_auto_signup from platform.tenant where casdoor_org=$1', [OUT.org])
    expect(t.rows[0].wecom_auto_signup).toBe(false)
  })

  it('未知 org 抛错', async () => {
    await expect(runPlatformAdmin({ argv: ['enable-module', 'nope-org', 'demo'], pool, out: () => {} }))
      .rejects.toThrow(/未知租户 org/)
  })
})
