// aftersales-store-view.test.ts — 063 迁移：对照表加两列 + 稳定视图 `data.v_aftersales_store`
// （设计：docs/superpowers/specs/2026-12-18-aftersales-external-customer-store-design.md）。
//
// 为什么在 data 模块测：这两样都是 data 模块**发布的契约**（售后经 manifest dataDependencies 只读消费）。
// 售后侧怎么用归售后的路由测试；这里只钉「发布物长什么样」。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { applyMigrations } from '../test-util'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip

const ORG = 'test-data-aftersales-store-view'

describePg('063 外部客户门店：对照表两列 + v_aftersales_store', () => {
  const pool = new Pool({ connectionString: dbUrl })

  beforeAll(async () => {
    await applyMigrations(pool)
    await pool.query('delete from data.client_store_override where org = $1', [ORG])
    await pool.query('delete from data.dim_branch where org = $1', [ORG])
    await pool.query(
      `insert into data.dim_branch(org, code, name, enable, source_book, snapshot)
       values ($1, 'B01', '门店一', true, '3120', current_date)`,
      [ORG],
    )
  })
  afterAll(async () => {
    await pool.query('delete from data.client_store_override where org = $1', [ORG])
    await pool.query('delete from data.dim_branch where org = $1', [ORG])
    expect(pool.ended, '池在本 afterAll 之前已被 end——有别的钩子提前收摊').toBe(false)
    await pool.end().catch(() => {})
  })

  const rows = async () =>
    (await pool.query<{ code: string; name: string; kind: string; enable: boolean | null; branch_code: string | null }>(
      'select code, name, kind, enable, branch_code from data.v_aftersales_store where org = $1 order by code',
      [ORG],
    )).rows

  it('对照表多两列：store_name 默认空串、enable 默认 true（不带名字的行 = 普通对照）', async () => {
    const cols = await pool.query<{ column_name: string; data_type: string; column_default: string | null; is_nullable: string }>(
      `select column_name, data_type, column_default, is_nullable from information_schema.columns
        where table_schema = 'data' and table_name = 'client_store_override'
          and column_name in ('store_name', 'enable') order by column_name`,
    )
    expect(cols.rows).toEqual([
      { column_name: 'enable', data_type: 'boolean', column_default: 'true', is_nullable: 'NO' },
      { column_name: 'store_name', data_type: 'text', column_default: "''::text", is_nullable: 'NO' },
    ])
    // 只给老三列也能插（存量语义不变）：这行是普通对照，不该在视图里多出一个「门店」
    await pool.query(
      `insert into data.client_store_override(org, client_fid, store_code)
       values ($1, 'CFID-PLAIN', 'B01')`, [ORG])
    expect((await rows()).map((r) => r.code)).toEqual(['B01'])
  })

  it('★ 视图 = 门店维 ∪ 启用的外部客户；外部客户带登记名、kind=external', async () => {
    await pool.query(
      `insert into data.client_store_override(org, client_fid, store_code, store_name)
       values ($1, 'CFID-1', 'XCFID-1', '腾冲1店')`, [ORG])
    expect(await rows()).toEqual([
      { code: 'B01', name: '门店一', kind: 'branch', enable: true, branch_code: '' },
      { code: 'XCFID-1', name: '腾冲1店', kind: 'external', enable: true, branch_code: null },
    ])
  })

  it('编码撞门店维的对照行不算外部客户（那是普通对照），门店在视图里只出现一次', async () => {
    await pool.query(
      `insert into data.client_store_override(org, client_fid, store_code, store_name)
       values ($1, 'CFID-3', 'B01', '撞门店编码的行')`, [ORG])
    const got = await rows()
    expect(got.filter((r) => r.code === 'B01')).toEqual([{ code: 'B01', name: '门店一', kind: 'branch', enable: true, branch_code: '' }])
    expect(got.map((r) => r.code)).toEqual(['B01', 'XCFID-1'])
  })

  it('停用（enable=false）的外部客户不进视图', async () => {
    await pool.query(
      `insert into data.client_store_override(org, client_fid, store_code, store_name, enable)
       values ($1, 'CFID-2', 'XCFID-2', '停用的客户', false)`, [ORG])
    expect((await rows()).map((r) => r.code)).toEqual(['B01', 'XCFID-1'])
  })

  it('视图的列形状与门店维对齐（售后按名字读列，不按位置）', async () => {
    const cols = await pool.query<{ column_name: string; data_type: string }>(
      `select column_name, data_type from information_schema.columns
        where table_schema = 'data' and table_name = 'v_aftersales_store' order by ordinal_position`,
    )
    expect(cols.rows).toEqual([
      { column_name: 'org', data_type: 'text' },
      { column_name: 'code', data_type: 'text' },
      { column_name: 'name', data_type: 'text' },
      { column_name: 'enable', data_type: 'boolean' },
      { column_name: 'address', data_type: 'text' },
      { column_name: 'phone', data_type: 'text' },
      { column_name: 'kind', data_type: 'text' },
      { column_name: 'source_book', data_type: 'text' },
      { column_name: 'branch_code', data_type: 'text' },
    ])
  })

  it('★ #3321：两账套同源编码的不同门店各自成行（canonical key = 账套:源编码）', async () => {
    await pool.query(
      `insert into data.dim_branch(org, code, branch_code, name, enable, source_book, snapshot)
       values ($1, '3120:永仁01', '永仁01', '熊喵楚雄永仁1店', true, '3120', current_date),
              ($1, '64188:永仁01', '永仁01', '品品甜楚雄永仁1店', true, '64188', current_date)`,
      [ORG],
    )
    const hits = await pool.query<{ code: string; name: string; branch_code: string }>(
      `select code, name, branch_code from data.v_aftersales_store
        where org = $1 and branch_code = '永仁01' order by code`,
      [ORG],
    )
    expect(hits.rows).toEqual([
      { code: '3120:永仁01', name: '熊喵楚雄永仁1店', branch_code: '永仁01' },
      { code: '64188:永仁01', name: '品品甜楚雄永仁1店', branch_code: '永仁01' },
    ])
    await pool.query(`delete from data.dim_branch where org = $1 and branch_code = '永仁01'`, [ORG])
  })
})
