import { afterAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { applyMigrations } from './test-util'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip

describePg('迁移（需要 DATABASE_URL）', () => {
  const pool = new Pool({ connectionString: dbUrl })

  afterAll(async () => {
    await pool.end().catch(() => {})
  })

  it('applyMigrations 幂等：连跑两次，第二次不新应用任何版本', async () => {
    await applyMigrations(pool)
    expect(await applyMigrations(pool)).toEqual([])
  })

  it('schema / 两表 / 稳定视图建成', async () => {
    await applyMigrations(pool)
    const t = await pool.query<{ table_name: string }>(
      `select table_name from information_schema.tables
        where table_schema = 'goals' order by table_name`,
    )
    expect(t.rows.map((r) => r.table_name)).toEqual(['goal_period', 'goal_scheme', 'v_goal_scheme'])
  })
})
