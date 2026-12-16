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

  it('org 在 platform.tenant 里不存在 → UNKNOWN_ORG', async () => {
    await expectCode(new PgIdentityStore(pool, 'org-idp1-no-such').getUser('alice'), 'UNKNOWN_ORG')
  })
})
