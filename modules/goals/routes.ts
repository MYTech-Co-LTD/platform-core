// routes.ts — 目标方案/期 CRUD（F0.1）。
//
// 门禁由宿主按 manifest.api.internal 施加（模块零认证代码）；身份从 c.get('identity') 拿。
// 结构校验在 domain/goal-scheme.ts（纯函数）；跨模块引用校验走宿主注入的 goalRefs
// （goals 不直读 forms/data 的表，B1）。
import { Hono } from 'hono'
import type { Pool } from 'pg'
import type { GoalReferencePort, Identity } from '@platform/sdk'
import {
  isPeriodKey,
  parseSchemeInput,
  validateReferences,
} from './domain/goal-scheme'
import type { GoalSchemeInput, ReferenceFacts } from './domain/goal-scheme'

export interface GoalsRouterDeps {
  pool: Pool
  goalRefs?: GoalReferencePort
}

interface SchemeDbRow {
  org: string
  key: string
  version: number
  label: string
  period_kind: string
  dimensions: string[]
  target_source: { formDef: string; valueFields: Record<string, string> }
  actuals: Record<string, string>
  status: 'draft' | 'published' | 'retired'
  owner_dept: string | null
  created_by: string
  created_at: Date
  updated_at: Date
}

interface PeriodDbRow {
  org: string
  scheme_key: string
  period: string
  round_id: string | null
  report_id: string | null
  state: 'open' | 'closed'
  closed_at: Date | null
  created_at: Date
}

const SCHEME_COLS = `org, key, version, label, period_kind, dimensions, target_source,
  actuals, status, owner_dept, created_by, created_at, updated_at`

const json = (row: SchemeDbRow) => ({
  org: row.org,
  key: row.key,
  version: row.version,
  label: row.label,
  periodKind: row.period_kind,
  dimensions: row.dimensions,
  targetSource: row.target_source,
  actuals: row.actuals,
  status: row.status,
  ownerDept: row.owner_dept,
  createdBy: row.created_by,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
})

const periodJson = (row: PeriodDbRow) => ({
  org: row.org,
  schemeKey: row.scheme_key,
  period: row.period,
  roundId: row.round_id,
  reportId: row.report_id,
  state: row.state,
  closedAt: row.closed_at?.toISOString() ?? null,
  createdAt: row.created_at.toISOString(),
})

const fail = (c: { json: (body: unknown, status: number) => Response }, status: number, error: string, extra?: Record<string, unknown>) =>
  c.json({ error, ...(extra ?? {}) }, status)

export function createGoalsRouter({ pool, goalRefs }: GoalsRouterDeps) {
  const r = new Hono<{ Variables: { identity: Identity } }>()

  // ── 方案 ────────────────────────────────────────────────────────────────
  r.get('/schemes', async (c) => {
    const org = c.get('identity').orgId
    const { rows } = await pool.query<SchemeDbRow>(
      `select distinct on (key) ${SCHEME_COLS}
         from goals.goal_scheme
        where org = $1
        order by key, version desc`,
      [org],
    )
    return c.json({ schemes: rows.map(json) })
  })

  r.post('/schemes', async (c) => {
    const identity = c.get('identity')
    const parsed = parseSchemeInput(await c.req.json().catch(() => null))
    if (!parsed.ok) return fail(c, 400, 'SCHEME_INVALID', { issues: parsed.issues })

    try {
      const { rows } = await pool.query<SchemeDbRow>(
        `insert into goals.goal_scheme
           (org, key, version, label, period_kind, dimensions, target_source, actuals, status, owner_dept, created_by)
         values ($1, $2, 1, $3, $4, $5, $6::jsonb, $7::jsonb, 'draft', $8, $9)
         returning ${SCHEME_COLS}`,
        [
          identity.orgId,
          parsed.value.key,
          parsed.value.label,
          parsed.value.periodKind,
          parsed.value.dimensions,
          JSON.stringify(parsed.value.targetSource),
          JSON.stringify(parsed.value.actuals),
          parsed.value.ownerDept,
          identity.userId,
        ],
      )
      return c.json({ scheme: json(rows[0]!) }, 201)
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return fail(c, 409, 'SCHEME_EXISTS')
      throw e
    }
  })

  r.get('/schemes/:key', async (c) => {
    const org = c.get('identity').orgId
    const { rows } = await pool.query<SchemeDbRow>(
      `select ${SCHEME_COLS} from goals.goal_scheme
        where org = $1 and key = $2 order by version desc limit 1`,
      [org, c.req.param('key')],
    )
    if (rows[0] === undefined) return fail(c, 404, 'SCHEME_NOT_FOUND')
    return c.json({ scheme: json(rows[0]) })
  })

  r.put('/schemes/:key', async (c) => {
    const org = c.get('identity').orgId
    const key = c.req.param('key')
    const body = await c.req.json().catch(() => null)
    const base = body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {}
    const parsed = parseSchemeInput({ ...base, key })
    if (!parsed.ok) return fail(c, 400, 'SCHEME_INVALID', { issues: parsed.issues })

    const { rows } = await pool.query<SchemeDbRow>(
      `update goals.goal_scheme
          set label = $3, period_kind = $4, dimensions = $5,
              target_source = $6::jsonb, actuals = $7::jsonb,
              owner_dept = $8, updated_at = now()
        where org = $1 and key = $2
          and version = (select max(version) from goals.goal_scheme where org = $1 and key = $2)
          and status = 'draft'
        returning ${SCHEME_COLS}`,
      [
        org, key, parsed.value.label, parsed.value.periodKind, parsed.value.dimensions,
        JSON.stringify(parsed.value.targetSource), JSON.stringify(parsed.value.actuals),
        parsed.value.ownerDept,
      ],
    )
    if (rows[0] === undefined) return fail(c, 404, 'SCHEME_NOT_FOUND_OR_NOT_DRAFT')
    return c.json({ scheme: json(rows[0]) })
  })

  r.post('/schemes/:key/publish', async (c) => {
    const identity = c.get('identity')
    const org = identity.orgId
    const key = c.req.param('key')
    const { rows } = await pool.query<SchemeDbRow>(
      `select ${SCHEME_COLS} from goals.goal_scheme
        where org = $1 and key = $2 order by version desc limit 1`,
      [org, key],
    )
    const row = rows[0]
    if (row === undefined) return fail(c, 404, 'SCHEME_NOT_FOUND')
    if (row.status === 'published') return c.json({ scheme: json(row) })
    if (row.status === 'retired') return fail(c, 409, 'SCHEME_RETIRED')
    if (goalRefs === undefined) return fail(c, 503, 'GOAL_REFS_UNAVAILABLE')

    const input: GoalSchemeInput = {
      key: row.key,
      label: row.label,
      periodKind: 'month',
      dimensions: row.dimensions,
      targetSource: row.target_source,
      actuals: row.actuals,
      ownerDept: row.owner_dept,
    }
    const form = await goalRefs.formContract(org, input.targetSource.formDef)
    const metrics: ReferenceFacts['metrics'] = {}
    for (const [metricKey, metricId] of Object.entries(input.actuals)) {
      metrics[metricKey] = await goalRefs.metric(org, metricId)
    }
    const issues = validateReferences(input, { form, metrics }, (code) => identity.hasScope(code))
    if (issues.length > 0) return fail(c, 400, 'SCHEME_REFERENCES_INVALID', { issues })

    const updated = await pool.query<SchemeDbRow>(
      `update goals.goal_scheme set status = 'published', updated_at = now()
        where org = $1 and key = $2 and version = $3
        returning ${SCHEME_COLS}`,
      [org, key, row.version],
    )
    return c.json({ scheme: json(updated.rows[0]!) })
  })

  // ── 期 ─────────────────────────────────────────────────────────────────
  r.get('/periods', async (c) => {
    const org = c.get('identity').orgId
    const scheme = c.req.query('scheme') ?? ''
    const { rows } = await pool.query<PeriodDbRow>(
      `select org, scheme_key, period, round_id, report_id, state, closed_at, created_at
         from goals.goal_period
        where org = $1 and ($2 = '' or scheme_key = $2)
        order by period desc, scheme_key`,
      [org, scheme],
    )
    return c.json({ periods: rows.map(periodJson) })
  })

  r.post('/periods', async (c) => {
    const identity = c.get('identity')
    const org = identity.orgId
    const body = await c.req.json().catch(() => null) as
      { schemeKey?: unknown; period?: unknown; roundId?: unknown } | null
    const schemeKey = typeof body?.schemeKey === 'string' ? body.schemeKey : ''
    const period = body?.period
    if (schemeKey === '' || !isPeriodKey(period)) return fail(c, 400, 'PERIOD_INVALID')
    const roundId = typeof body?.roundId === 'string' && body.roundId !== '' ? body.roundId : null

    const scheme = await pool.query<{ status: string }>(
      `select status from goals.goal_scheme
        where org = $1 and key = $2 order by version desc limit 1`,
      [org, schemeKey],
    )
    if (scheme.rows[0] === undefined) return fail(c, 404, 'SCHEME_NOT_FOUND')
    if (scheme.rows[0].status !== 'published') return fail(c, 409, 'SCHEME_NOT_PUBLISHED')

    try {
      const { rows } = await pool.query<PeriodDbRow>(
        `insert into goals.goal_period (org, scheme_key, period, round_id)
         values ($1, $2, $3, $4)
         returning org, scheme_key, period, round_id, report_id, state, closed_at, created_at`,
        [org, schemeKey, period, roundId],
      )
      return c.json({ period: periodJson(rows[0]!) }, 201)
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return fail(c, 409, 'PERIOD_EXISTS')
      throw e
    }
  })

  // 重开（2026-12-05，D9）：解冻由数据面收敛器按 state 执行（下个周期清掉冻结行）；
  // 本接口只把状态打回 open 并清 closed_at，台账保留。
  r.post('/periods/:schemeKey/:period/reopen', async (c) => {
    const org = c.get('identity').orgId
    const { rows } = await pool.query<PeriodDbRow>(
      `update goals.goal_period
          set state = 'open', closed_at = null
        where org = $1 and scheme_key = $2 and period = $3
        returning org, scheme_key, period, round_id, report_id, state, closed_at, created_at`,
      [org, c.req.param('schemeKey'), c.req.param('period')],
    )
    if (rows[0] === undefined) return fail(c, 404, 'PERIOD_NOT_FOUND')
    return c.json({ period: periodJson(rows[0]) })
  })

  r.post('/periods/:schemeKey/:period/close', async (c) => {
    const org = c.get('identity').orgId
    const { rows } = await pool.query<PeriodDbRow>(
      `update goals.goal_period
          set state = 'closed', closed_at = coalesce(closed_at, now())
        where org = $1 and scheme_key = $2 and period = $3
        returning org, scheme_key, period, round_id, report_id, state, closed_at, created_at`,
      [org, c.req.param('schemeKey'), c.req.param('period')],
    )
    if (rows[0] === undefined) return fail(c, 404, 'PERIOD_NOT_FOUND')
    return c.json({ period: periodJson(rows[0]) })
  })

  return r
}
