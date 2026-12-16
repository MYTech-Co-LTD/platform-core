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
