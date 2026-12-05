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

  it('goal_period.report_id 列存在（003）', async () => {
    await applyMigrations(pool)
    const r = await pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'goals' and table_name = 'goal_period' and column_name = 'report_id'`,
    )
    expect(r.rows.map((x) => x.column_name)).toEqual(['report_id'])
  })

  it('schema / 两表 / 稳定视图建成', async () => {
    await applyMigrations(pool)
    const t = await pool.query<{ table_name: string }>(
      `select table_name from information_schema.tables
        where table_schema = 'goals' order by table_name`,
    )
    expect(t.rows.map((r) => r.table_name)).toEqual(['goal_period', 'goal_scheme', 'period_freeze_audit', 'v_goal_scheme'])
  })
})
