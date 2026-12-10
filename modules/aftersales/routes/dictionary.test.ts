// routes/dictionary.test.ts — 选项字典（真 PG）：默认回落 / 整体替换 / 审计 / 访客白名单。
import { Hono } from 'hono'
import { Pool } from 'pg'
import type { Identity } from '@platform/sdk'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { applyMigrations, ensureDimTables } from '../test-util'
import { registerDictionary } from './dictionary'

const ORG = 'test-aftersales-dict'
const OTHER = 'test-aftersales-dict-other'
const pool = new Pool({ connectionString: process.env.DATABASE_URL })

function app(org = ORG) {
  const r = new Hono<{ Variables: { identity: Identity } }>()
  r.use('*', async (c, next) => {
    c.set('identity', { userId: 'u1', orgId: org, displayName: 'u1', scopes: [], hasScope: () => true })
    await next()
  })
  registerDictionary(r, { pool })
  return r
}

describe('选项字典', () => {
  beforeAll(async () => {
    await applyMigrations(pool)
    await ensureDimTables(pool)
  })
  beforeEach(async () => {
    await pool.query('delete from aftersales.dict_item where org = any($1::text[])', [[ORG, OTHER]])
    await pool.query('delete from aftersales.audit where org = any($1::text[])', [[ORG, OTHER]])
  })
  afterAll(async () => {
    await pool.query('delete from aftersales.dict_item where org = any($1::text[])', [[ORG, OTHER]])
    await pool.end().catch(() => {})
  })

  it('没有行 ⇒ 回默认值（提报规范性保留原 5 个 code）', async () => {
    const res = await app().request('/dictionaries')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      dictionaries: Record<string, { code: string; label: string; enabled: boolean }[]>
      defs: Record<string, { label: string; multi: boolean }>
    }
    expect(body.dictionaries.submission_quality!.map((x) => x.code))
      .toEqual(['normal', 'false_claim', 'late', 'duplicate', 'incomplete'])
    expect(body.dictionaries.damage_reason).toHaveLength(5)
    expect(body.defs.damage_reason!.multi).toBe(true)
  })

  it('PUT 整体替换：新增/改名/停用缺席项，并写审计', async () => {
    const put = await app().request('/dictionaries/submission_quality', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        items: [
          { code: 'normal', label: '正常提交（改）' },
          { label: '现场核实中' },
        ],
      }),
    })
    expect(put.status).toBe(200)
    const saved = (await put.json()) as { items: { code: string; enabled: boolean }[] }
    expect(saved.items).toHaveLength(2)

    const after = (await (await app().request('/dictionaries')).json()) as {
      dictionaries: Record<string, { code: string; label: string; enabled: boolean }[]>
    }
    const q = after.dictionaries.submission_quality!
    expect(q.find((x) => x.code === 'normal')).toMatchObject({ label: '正常提交（改）', enabled: true })
    // 缺席的旧项只停用不删除
    expect(q.find((x) => x.code === 'false_claim')?.enabled).toBe(false)
    expect(q.find((x) => x.label === '现场核实中')?.enabled).toBe(true)

    const audit = await pool.query(
      `select detail from aftersales.audit where org = $1 and action = 'dict.update' and target = 'submission_quality'`,
      [ORG])
    expect(audit.rows[0]!.detail.after).toHaveLength(2)
  })

  it('同键内 label 重复 / 未知键 ⇒ 400 / 404', async () => {
    const dup = await app().request('/dictionaries/loss_category', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ label: '运输损耗' }, { label: '运输损耗' }] }),
    })
    expect(dup.status).toBe(400)
    const bad = await app().request('/dictionaries/nope', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [] }),
    })
    expect(bad.status).toBe(404)
  })

  it('访客只读白名单键（damage_reason），且只回启用项', async () => {
    await pool.query(
      `insert into aftersales.dict_item(org, dict_key, code, label, enabled) values
        ($1,'damage_reason','a','公开原因',true),
        ($1,'damage_reason','b','停用原因',false),
        ($1,'loss_category','lc','内部损耗',true)`, [ORG])
    const res = await app().request('/guest/dictionaries?keys=damage_reason,loss_category')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { dictionaries: Record<string, { code: string }[]> }
    expect(Object.keys(body.dictionaries)).toEqual(['damage_reason'])
    expect(body.dictionaries.damage_reason!.map((x) => x.code)).toEqual(['a'])
  })
})
