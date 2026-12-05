import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import type { Identity } from '@platform/sdk'
import { createGoalsRouter } from './routes'

function appWith(pool: unknown, scopes = ['goals:view', 'goals:manage']) {
  const app = new Hono<{ Variables: { identity: Identity } }>()
  app.use('*', async (c, next) => {
    c.set('identity', {
      orgId: 'acme', userId: 'u1', displayName: 'U', scopes,
      hasScope: (code: string) => scopes.includes(code),
    })
    await next()
  })
  app.route('/api/modules/goals', createGoalsRouter({ pool: pool as never }))
  return app
}

describe('GET /periods', () => {
  it('返回 reportId（null = 报表未生成）', async () => {
    const row = {
      org: 'acme', scheme_key: 'monthly_store_sale', period: '2026-12',
      round_id: null, report_id: 'rep-1', state: 'open', closed_at: null,
      created_at: new Date('2026-12-01T00:00:00Z'),
    }
    const pool = {
      query: async (sql: string) => {
        if (!sql.includes('from goals.goal_period')) throw new Error('unexpected sql: ' + sql)
        return { rows: [row] }
      },
    }
    const res = await appWith(pool).request('/api/modules/goals/periods')
    expect(res.status).toBe(200)
    const body = await res.json() as { periods: Array<{ reportId: string | null; schemeKey: string }> }
    expect(body.periods[0]).toMatchObject({ schemeKey: 'monthly_store_sale', reportId: 'rep-1' })
  })
})

describe('POST /periods/:schemeKey/:period/reopen（D9，2026-12-05）', () => {
  it('★ 把状态打回 open 并清 closed_at；返回 same shape', async () => {
    const row = {
      org: 'acme', scheme_key: 'monthly_store_sale', period: '2026-11',
      round_id: null, report_id: null, state: 'open', closed_at: null,
      created_at: new Date('2026-11-01T00:00:00Z'),
    }
    let sqlSeen = ''
    const pool = {
      query: async (sql: string) => {
        sqlSeen = sql
        return { rows: [row] }
      },
    }
    const res = await appWith(pool).request('/api/modules/goals/periods/monthly_store_sale/2026-11/reopen', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(sqlSeen).toMatch(/set state = 'open', closed_at = null/)
    const body = await res.json() as { period: { state: string; closedAt: string | null } }
    expect(body.period).toMatchObject({ state: 'open', closedAt: null })
  })

  it('期不存在 ⇒ 404', async () => {
    const pool = { query: async () => ({ rows: [] }) }
    const res = await appWith(pool).request('/api/modules/goals/periods/x/2099-01/reopen', { method: 'POST' })
    expect(res.status).toBe(404)
  })
})
