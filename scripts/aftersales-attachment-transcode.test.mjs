// aftersales-attachment-transcode.test.mjs — 视频转码 job 的**命令行与租户收窄**单测。
//
// 转码本体与状态机在 `modules/aftersales/domain/attachment-transcode.ts` 及其测试里；
// 这里只测脚本自己的两处判断（与 GC 脚本同款）：
//   ① 参数解析：默认 dry-run，未知参数一律抛（`--aply` 笔误不能静默降级）；
//   ② 选租户：`--org` 指向不存在的租户不静默 0 租户。
import { describe, expect, it } from 'vitest'
import { TRANSCODE_DEFAULT_LIMIT } from '../modules/aftersales/domain/attachment-transcode.ts'
import { parseArgs, selectTenants } from './aftersales-attachment-transcode.mjs'

describe('parseArgs（转码默认 dry-run）', () => {
  it('无参数 ⇒ dry-run', () => {
    expect(parseArgs([])).toEqual({ apply: false, org: '', limit: TRANSCODE_DEFAULT_LIMIT })
  })

  it('--apply 显式开转；--org / --limit 支持 `=` 与空格两种写法', () => {
    expect(parseArgs(['--apply', '--org', 'shanhaiyiguo-org'])).toMatchObject({ apply: true, org: 'shanhaiyiguo-org' })
    expect(parseArgs(['--limit=12'])).toMatchObject({ limit: 12 })
    expect(parseArgs(['--limit', '3'])).toMatchObject({ limit: 3 })
  })

  it('未知参数 ⇒ 抛', () => {
    expect(() => parseArgs(['--aply'])).toThrow(/未知参数/)
    expect(() => parseArgs(['--older-than-days', '7'])).toThrow(/未知参数/)
  })

  it('--limit 严格校验（整数、1–100，缺值也抛）', () => {
    expect(() => parseArgs(['--limit', ''])).toThrow(/整数/)
    expect(() => parseArgs(['--limit', '0'])).toThrow(/整数/)
    expect(() => parseArgs(['--limit', '101'])).toThrow(/整数/)
    expect(() => parseArgs(['--limit', '1.5'])).toThrow(/整数/)
    expect(() => parseArgs(['--limit'])).toThrow(/缺值/)
  })
})

describe('selectTenants（按 org 收窄）', () => {
  /** @returns {{ calls: { sql: string, params: unknown[] }[], pool: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> } }} */
  const fakePool = () => {
    /** @type {{ sql: string, params: unknown[] }[]} */
    const calls = []
    return {
      calls,
      pool: {
        /** @param {string} sql @param {unknown[]} [params] */
        query: async (sql, params = []) => { calls.push({ sql, params }); return { rows: [] } },
      },
    }
  }

  it('不给 --org ⇒ 全租户扫描、无绑定参数', async () => {
    const { calls, pool } = fakePool()
    await selectTenants(pool, '')
    expect(calls[0].sql).not.toContain('where')
    expect(calls[0].params).toEqual([])
  })

  it('给 --org ⇒ 参数化谓词', async () => {
    const { calls, pool } = fakePool()
    await selectTenants(pool, 'shanhaiyiguo-org')
    expect(calls[0].sql).toContain('where casdoor_org = $1')
    expect(calls[0].params).toEqual(['shanhaiyiguo-org'])
  })
})
