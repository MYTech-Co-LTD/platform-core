// scripts/lemeng/source-day-fingerprint.test.ts — 可变窗口测量（#2972）的纯函数机检。
//
// 钉三件：① 观测窗口只取**已封日**（T-1 起，T-0 还在被写）；② 对象路径与**实测湖布局**逐字一致
// （`system_book=<b>/bizday=<YYYY-MM-DD>/chunk=all.parquet`——猜错路径是这条线最常见的坑）；
// ③ 表结构把**观测日**放进主键（同一天可被多次观测，历史保留），否则「变化」永远看不出来。
import { describe, expect, it } from 'vitest'
import { SOURCES, ensureTable, fingerprintOf, isNotPublished, observeDays, rowsOf, rowsOfWithRetry } from './source-day-fingerprint.mjs'

describe('source-day-fingerprint · 观测窗口', () => {
  const now = new Date('2026-11-28T05:00:00Z') // 13:00 CST

  it('默认从 T-1 起，不含 T-0（当天还在被写，指纹没意义）', () => {
    expect(observeDays(3, 1, now)).toEqual(['2026-11-27', '2026-11-26', '2026-11-25'])
  })
  it('★ 起点按源的发布滞后：lagDays=2 ⇒ 从 T-2 起（inventory_snapshot 实测没有 T-1）', () => {
    expect(observeDays(3, 2, now)).toEqual(['2026-11-26', '2026-11-25', '2026-11-24'])
  })
  it('lagDays 非法（0/负数）按 1 处理，不观测 T-0', () => {
    expect(observeDays(2, 0, now)[0]).toBe('2026-11-27')
    expect(observeDays(2, -3, now)[0]).toBe('2026-11-27')
  })
  it('跨月正确', () => {
    const m = new Date('2026-12-02T05:00:00Z')
    expect(observeDays(3, 1, m)).toEqual(['2026-12-01', '2026-11-30', '2026-11-29'])
  })
})

describe('source-day-fingerprint · 路径', () => {
  it('★ 与实测湖布局逐字一致（bizday=YYYY-MM-DD/chunk=all.parquet）', () => {
    const s = SOURCES[0]
    expect(s.source).toBe('inventory_snapshot')
    expect(s.lagDays).toBe(2) // 源端 D+1 22:35 发布（#1079 实测）
    expect(s.file(3120, '2026-11-27')).toBe(
      's3://shanhai-data/lemeng/inventory_snapshot/system_book=3120/bizday=2026-11-27/chunk=all.parquet',
    )
  })
})

describe('source-day-fingerprint · 表与读取', () => {
  it('★ 表主键含 observed_on（否则「变化」看不出来）', async () => {
    let ddl = ''
    const pool = { query: async (sql: string) => { ddl = sql; return { rows: [] } } }
    await ensureTable(pool)
    expect(ddl).toContain('primary key (source, system_book, bizday, observed_on)')
    expect(ddl).toContain('check (rows >= 0)')
  })

  it('rowsOf 只做 count，不做任何写', async () => {
    let sql = ''
    const pool = { query: async (s: string) => { sql = s; return { rows: [{ n: '4208' }] } } }
    await expect(rowsOf(pool, 's3://x/y.parquet')).resolves.toBe(4208)
    expect(sql).toContain('count(*)')
    expect(sql).not.toMatch(/\b(insert|update|delete|create)\b/i)
  })
})

describe('source-day-fingerprint · 跳过 vs 读坏（2026-11-30 实测）', () => {
  it('★ 文件不存在 ⇒ 正常跳过（源端还没发布，补不补都无所谓）', () => {
    expect(isNotPublished('HTTP Error: HTTP GET error reading \'s3://…\': 404 (Not Found)')).toBe(true)
    expect(isNotPublished("IO Error: No files found that match the pattern 's3://x/*.parquet'")).toBe(true)
  })

  it('★ 连不上/超时 ⇒ 不是「未发布」，必须当故障（那天实测就是这种）', () => {
    expect(isNotPublished('HTTP Error: Unable to connect to URL "http://x/y.parquet"')).toBe(false)
    expect(isNotPublished('timed out after 180s')).toBe(false)
    expect(isNotPublished('permission denied')).toBe(false)
  })

  it('★ 瞬态失败会重试，成功即返回', async () => {
    let n = 0
    const pool = { query: async () => { n += 1; if (n < 3) throw new Error('Unable to connect'); return { rows: [{ n: '7', content_hash: 'h', subjects: '2', subjects_hash: 's' }] } } }
    const fp = await rowsOfWithRetry(pool, 's3://x/y.parquet', 3, async () => {})
    expect(fp.rows).toBe(7)
    expect(fp.subjects).toBe(2)
    expect(n).toBe(3)
  })

  it('★ 用尽仍失败 ⇒ 抛出去（由调用方记 BROKEN + 投探针，不静默）', async () => {
    const pool = { query: async () => { throw new Error('Unable to connect') } }
    await expect(rowsOfWithRetry(pool, 's3://x/y.parquet', 2, async () => {})).rejects.toThrow(/Unable to connect/)
  })
})

describe('source-day-fingerprint · 主体键与三件套（#2985 之后）', () => {
  it('★ SOURCES 的主体键必须与契约声明一致（两处漂开 = 覆盖度判据静默空转）', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    for (const s of SOURCES) {
      const rel = `contracts/common/lemeng.${s.source}.json`
      const doc = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', rel), 'utf8'))
      const declared = Array.isArray(doc.subject) ? doc.subject : (doc.subject ? [doc.subject] : [])
      expect(declared, `${rel} 没声明 subject`).not.toHaveLength(0)
      expect(declared).toContain(s.subject)
    }
  })

  it('★ fingerprintOf 一次扫描拿三样，且排除 run 变量列 batch_id', async () => {
    let sql = ''
    const pool = { query: async (s: string) => { sql = s; return { rows: [{ n: '10', content_hash: 'h1', subjects: '3', subjects_hash: 's1' }] } } }
    const fp = await fingerprintOf(pool, 's3://x/y.parquet', 'branch_num')
    expect(fp).toEqual({ rows: 10, contentHash: 'h1', subjects: 3, subjectsHash: 's1' })
    expect(sql).toContain('exclude (batch_id)')
    // ★ 外层包装必须真的是 query($$ … $$)——模板字面量会把 `$${sql}` 拆坏（2026-12-01 真机踩到）
    expect(sql.startsWith('select * from duckdb.query($$with base')).toBe(true)
    expect(sql.endsWith('$$)')).toBe(true)
    expect(sql).toContain('cast(branch_num as varchar)')
    expect(sql).not.toMatch(/\b(insert|update|delete)\b/i)
  })

  it('主体键列名非法 ⇒ 响亮失败（不拿用户输入拼 SQL）', async () => {
    const pool = { query: async () => ({ rows: [] }) }
    await expect(fingerprintOf(pool, 's3://x/y.parquet', "branch_num; drop table x")).rejects.toThrow(/非法/)
  })
})
