// pg-identity-store.test.ts — PgIdentityStore 的行为（ADR 2026-12-16-platform-identity-self-hosted-design §4.1、§4.4）。
// 库的结构约束在 identity-schema.test.ts；这里断言的是存储方法的行为与可判别错误。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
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
