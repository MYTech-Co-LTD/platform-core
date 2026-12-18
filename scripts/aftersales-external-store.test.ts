// scripts/aftersales-external-store.test.ts — 外部客户登记工具（#3313）的纯函数与真库行为。
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runMigrations } from '../apps/server/src/migrate.ts'
import {
  defaultCode,
  listExternalStores,
  parseArgs,
  SCRIPT_NAME,
  upsertExternalStore,
  validateRegistration,
} from './aftersales-external-store.mjs'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip

describe(`${SCRIPT_NAME} 纯函数`, () => {
  it('默认编码 = X + 客户号（真实形状：X003120990000250），不自己拼随机码', () => {
    expect(defaultCode('003120990000250')).toBe('X003120990000250')
  })

  it('parseArgs：list 与 upsert 两种命令', () => {
    expect(parseArgs(['list', 'acme'])).toEqual({ command: 'list', org: 'acme' })
    expect(parseArgs(['upsert', 'acme', '--client-fid', 'CFID-1', '--name', '腾冲1店'])).toEqual({
      command: 'upsert', org: 'acme', clientFid: 'CFID-1', name: '腾冲1店', code: '',
    })
    expect(parseArgs(['upsert', 'acme', '--client-fid', 'CFID-1', '--name', '腾冲1店', '--code', 'CUSTOM-1'])).toMatchObject({ code: 'CUSTOM-1' })
  })

  it('parseArgs：命令缺参 ⇒ error 是一句能照着改的话，不是 undefined 崩溃', () => {
    expect(parseArgs([])).toMatchObject({ command: 'help' })
    expect(parseArgs(['upsert'])).toMatchObject({ command: 'error' })
    expect(parseArgs(['upsert', 'acme', '--client-fid', 'CFID-1'])).toMatchObject({ command: 'error' })
    expect(parseArgs(['list', 'acme', '--name', 'x'])).toMatchObject({ command: 'error' })
    const bad = parseArgs(['upsert', 'acme', '--client-fid', 'CFID-1', '--name', '腾冲1店'])!
    expect(bad).not.toHaveProperty('error')
  })

  it('validateRegistration：名字空 / 编码形状不符 ⇒ 报错；合法 ⇒ 空数组', () => {
    expect(validateRegistration({ org: 'acme', clientFid: 'CFID-1', name: '  ', code: 'XCFID-1' }))
      .toEqual(['--name 不能为空（它是门店搜索里显示的名字）'])
    expect(validateRegistration({ org: 'acme', clientFid: 'CFID-1', name: '腾冲1店', code: '带 空格/的码' }).length)
      .toBeGreaterThan(0)
    expect(validateRegistration({ org: 'acme', clientFid: 'CFID-1', name: '腾冲1店', code: 'XCFID-1' })).toEqual([])
  })
})

describePg(`${SCRIPT_NAME} 真库`, () => {
  const ORG = 'test-script-external-store'
  // pg 不是根依赖：从 server 包解析（与 platform-admin.test.ts 同一个绕法）
  const { Pool } = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg')
  const pool = new Pool({ connectionString: dbUrl })

  beforeAll(async () => {
    // 审计表 platform.audit 归宿主迁移建（与生产同源，不手搓表）
    await runMigrations(pool, 'platform', fileURLToPath(new URL('../apps/server/src/migrations', import.meta.url)))
    await runMigrations(pool, 'data', fileURLToPath(new URL('../modules/data/migrations', import.meta.url)), { onMissingDir: 'error' })
    await pool.query('delete from data.client_store_override where org = $1', [ORG])
    await pool.query('delete from platform.audit where actor = $1 and detail::text like $2', [`cli:${SCRIPT_NAME}`, `%"org":"${ORG}"%`])
    await pool.query('delete from data.dim_branch where org = $1', [ORG])
    await pool.query(
      `insert into data.dim_branch(org, code, name, source_book, snapshot) values ($1, 'B01', '门店一', '3120', current_date)`,
      [ORG])
  })
  afterAll(async () => {
    await pool.query('delete from data.client_store_override where org = $1', [ORG])
    await pool.query('delete from data.dim_branch where org = $1', [ORG])
    await pool.query('delete from platform.audit where actor = $1 and detail::text like $2', [`cli:${SCRIPT_NAME}`, `%"org":"${ORG}"%`])
    await pool.end()
  })

  it('★ upsert：登记后出现在视图里（kind=external）、写审计；重跑幂等不改行数', async () => {
    const out = await upsertExternalStore(pool, { org: ORG, clientFid: 'CFID-1', name: '腾冲1店', code: defaultCode('CFID-1') })
    expect(out).toMatchObject({ action: 'inserted', code: 'XCFID-1' })

    const view = await pool.query(
      'select code, name, kind from data.v_aftersales_store where org = $1 order by code', [ORG])
    expect(view.rows).toEqual([
      { code: 'B01', name: '门店一', kind: 'branch' },
      { code: 'XCFID-1', name: '腾冲1店', kind: 'external' },
    ])
    const audit = await pool.query(
      'select action, detail from platform.audit where actor = $1 and detail->>\'org\' = $2 order by id desc limit 1',
      [`cli:${SCRIPT_NAME}`, ORG])
    expect(audit.rows[0]).toMatchObject({
      action: 'aftersales.external_store.upsert',
      detail: { org: ORG, clientFid: 'CFID-1', code: 'XCFID-1', name: '腾冲1店', before: null },
    })

    const again = await upsertExternalStore(pool, { org: ORG, clientFid: 'CFID-1', name: '腾冲1店', code: defaultCode('CFID-1') })
    expect(again).toMatchObject({ action: 'unchanged', code: 'XCFID-1' })
    expect((await pool.query('select 1 from data.client_store_override where org = $1', [ORG])).rowCount).toBe(1)
  })

  it('★ 编码撞门店维 ⇒ 拒绝（那是普通对照，不该带名字），库里不落行', async () => {
    await expect(upsertExternalStore(pool, { org: ORG, clientFid: 'CFID-2', name: '撞码', code: 'B01' }))
      .rejects.toThrow(/B01 是门店维里已有的编码/)
    expect((await pool.query('select 1 from data.client_store_override where org = $1 and client_fid = $2', [ORG, 'CFID-2'])).rowCount).toBe(0)
  })

  it('★ 同一编码登记给第二个客户 ⇒ 拒绝（一个编码只能是一家）', async () => {
    await expect(upsertExternalStore(pool, { org: ORG, clientFid: 'CFID-3', name: '另一家', code: 'XCFID-1' }))
      .rejects.toThrow(/已被客户 CFID-1 占用/)
  })

  it('list：带取价面行数与最近业务日（登记后没发布一眼可见：face_rows=0）', async () => {
    const rows = await listExternalStores(pool, ORG)
    expect(rows).toEqual([
      expect.objectContaining({ clientFid: 'CFID-1', code: 'XCFID-1', name: '腾冲1店', enable: true, faceRows: 0, faceLastBizday: null }),
    ])
  })

  it('改名重跑 ⇒ action=renamed，审计 before 记旧名', async () => {
    const out = await upsertExternalStore(pool, { org: ORG, clientFid: 'CFID-1', name: '腾冲一店', code: defaultCode('CFID-1') })
    expect(out).toMatchObject({ action: 'renamed', code: 'XCFID-1' })
    const audit = await pool.query(
      'select detail from platform.audit where actor = $1 and detail->>\'org\' = $2 order by id desc limit 1',
      [`cli:${SCRIPT_NAME}`, ORG])
    expect(audit.rows[0]!.detail).toMatchObject({ name: '腾冲一店', before: { name: '腾冲1店', code: 'XCFID-1' } })
  })

  it('无参数跑 ⇒ 打印用法并 exit 2（不静默成功）', () => {
    const r = spawnSync('node', ['scripts/aftersales-external-store.mjs'], { encoding: 'utf8' })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('用法')
  })
})
