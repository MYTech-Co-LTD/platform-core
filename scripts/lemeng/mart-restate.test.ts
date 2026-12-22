// scripts/lemeng/mart-restate.mjs 的纯函数机检（#3018）。
//
// 钉四件：① 分块按自然月对齐且不越上界；② 只在夜间窗口内干活（白天跑会与实时车道抢资源）；
// ③ refresh（整表重建）**必须排在所有分块之后**——它读的是分块重算后的上游；
// ④ 重试用尽的步骤不再入选（要红给人看，不许无限重试）。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_ATTEMPTS, enqueueSteps, ensureTable, inWindow, monthChunks, nextStep, parseArgs, readConfig, ymd,
} from './mart-restate.mjs'

const at = (iso: string) => new Date(iso)

describe('mart-restate · monthChunks', () => {
  it('按自然月对齐，上界不含', () => {
    expect(monthChunks('2024-11-01', '2025-03-01')).toEqual([
      { from: '2024-11-01', to: '2024-12-01' },
      { from: '2024-12-01', to: '2025-01-01' },
      { from: '2025-01-01', to: '2025-02-01' },
      { from: '2025-02-01', to: '2025-03-01' },
    ])
  })
  it('★ 起点/终点不在月初：首块从起点起、末块到上界止，中间仍然按月对齐', () => {
    expect(monthChunks('2024-11-15', '2025-01-10')).toEqual([
      { from: '2024-11-15', to: '2024-12-01' },
      { from: '2024-12-01', to: '2025-01-01' },
      { from: '2025-01-01', to: '2025-01-10' },
    ])
  })
  it('跨年正确', () => {
    expect(monthChunks('2024-12-01', '2025-01-01')).toEqual([{ from: '2024-12-01', to: '2025-01-01' }])
  })
  it('下界不早于上界 / 日期非法 ⇒ 抛错（不生成空跑或垃圾块）', () => {
    expect(() => monthChunks('2025-01-01', '2025-01-01')).toThrow(/下界必须早于上界/)
    expect(() => monthChunks('2025-1-1', '2025-02-01')).toThrow(/非法日期/)
  })
})

describe('mart-restate · 夜间窗口', () => {
  it('★ 默认窗口 UTC 15:50–17:55（CST 23:50–01:55）：边界内才算', () => {
    expect(inWindow(at('2026-12-02T15:50:00Z'))).toBe(true)
    expect(inWindow(at('2026-12-02T17:54:59Z'))).toBe(true)
    expect(inWindow(at('2026-12-02T15:49:59Z'))).toBe(false)
    expect(inWindow(at('2026-12-02T17:55:00Z'))).toBe(false)
    expect(inWindow(at('2026-12-02T03:00:00Z'))).toBe(false) // 白天（CST 11:00）
  })
  it('跨午夜窗口按「或」判', () => {
    expect(inWindow(at('2026-12-02T23:45:00Z'), '23:30-01:00')).toBe(true)
    expect(inWindow(at('2026-12-03T00:30:00Z'), '23:30-01:00')).toBe(true)
    expect(inWindow(at('2026-12-03T01:00:00Z'), '23:30-01:00')).toBe(false)
    expect(inWindow(at('2026-12-03T12:00:00Z'), '23:30-01:00')).toBe(false)
  })
  it('格式不对 ⇒ 抛错（不静默当成全天）', () => {
    expect(() => inWindow(new Date(), '晚八点到早两点')).toThrow(/窗口格式/)
  })
})

describe('mart-restate · nextStep', () => {
  const chunk = (from: string, status: string, attempts = 0) =>
    ({ step_key: `chunk:${from}`, kind: 'chunk', model: 'm', chunk_from: from, chunk_to: '2025-02-01', status, attempts })
  const refresh = (status: string, attempts = 0) =>
    ({ step_key: 'refresh', kind: 'refresh', model: 'r', chunk_from: null, chunk_to: null, status, attempts })

  it('★ 分块没做完时不碰 refresh（它读的是分块重算后的上游）', () => {
    const s = nextStep([chunk('2024-11-01', 'done'), chunk('2024-12-01', 'pending'), refresh('pending')])
    expect(s?.step_key).toBe('chunk:2024-12-01')
  })
  it('分块全部 done ⇒ 才轮到 refresh', () => {
    const s = nextStep([chunk('2024-11-01', 'done'), refresh('pending')])
    expect(s?.step_key).toBe('refresh')
  })
  it('★ 卡在 running 的分块 ⇒ refresh 不启动（上一轮被部署打断的形态）', () => {
    const s = nextStep([chunk('2024-11-01', 'done'), chunk('2024-12-01', 'running', 1), refresh('pending')])
    expect(s).toBeNull()
  })
  it('★ 重试用尽的步骤不再入选', () => {
    expect(nextStep([chunk('2024-11-01', 'failed', DEFAULT_MAX_ATTEMPTS)])).toBeNull()
    expect(nextStep([chunk('2024-11-01', 'failed', DEFAULT_MAX_ATTEMPTS - 1)])?.step_key).toBe('chunk:2024-11-01')
  })
  it('分块按日期序推进', () => {
    const s = nextStep([chunk('2025-01-01', 'pending'), chunk('2024-11-01', 'pending')])
    expect(s?.step_key).toBe('chunk:2024-11-01')
  })
})

describe('mart-restate · 参数', () => {
  it('未知 flag 报错；--max-steps 只收正整数', () => {
    expect(() => parseArgs(['--dry-run'])).not.toThrow()
    expect(parseArgs(['--max-steps', '3']).maxSteps).toBe(3)
    expect(() => parseArgs(['--max-steps', '0'])).toThrow(/正整数/)
    expect(() => parseArgs(['--force'])).toThrow(/未知参数/)
  })
  it('★ 没配 rule = 没有工作（空转），不报错', () => {
    expect(readConfig({})).toBeNull()
  })
  it('配了但形状不对 ⇒ 响亮失败（模型名不许带选择器符号，防对多模型做 full-refresh）', () => {
    const base = { MART_RESTATE_RULE: 'r1', MART_RESTATE_MODEL: 'fct_x', MART_RESTATE_FROM: '2024-11-01' }
    expect(() => readConfig({ ...base, MART_RESTATE_MODEL: 'fct_x+' })).toThrow(/MART_RESTATE_MODEL/)
    expect(() => readConfig({ ...base, MART_RESTATE_MODEL: 'fct_x fct_y+' })).toThrow(/MART_RESTATE_MODEL/)
    expect(() => readConfig({ ...base, MART_RESTATE_REFRESH: 'a b' })).toThrow(/MART_RESTATE_REFRESH/)
    expect(() => readConfig({ ...base, MART_RESTATE_FROM: '2024/11/01' })).toThrow(/MART_RESTATE_FROM/)
    expect(() => readConfig({ ...base, MART_RESTATE_UNTIL: '2024/11/05' })).toThrow(/MART_RESTATE_UNTIL/)
    expect(() => readConfig({ ...base, MART_RESTATE_UNTIL: '2024-11-01' })).toThrow(/日期区间为空/)
    expect(() => readConfig({ ...base, MART_RESTATE_RULE: 'Rule With Spaces' })).toThrow(/MART_RESTATE_RULE/)
  })
  it('上界 = 东八区的明天（不含）：UTC 17:30 已是 CST 次日 01:30', () => {
    const c = readConfig({ MART_RESTATE_RULE: 'r1', MART_RESTATE_MODEL: 'fct_x', MART_RESTATE_FROM: '2024-11-01' }, at('2026-12-02T17:30:00Z'))
    expect(c?.until).toBe('2026-12-04')
  })
  it('★ 有界补数：MART_RESTATE_UNTIL 显式上界；多个空格分隔模型名可同时回填（#3331）', () => {
    const c = readConfig({
      MART_RESTATE_RULE: 'transfer_out_64188_20261101',
      MART_RESTATE_MODEL: 'fct_hq_outbound fct_transfer_item fct_outbound_region',
      MART_RESTATE_FROM: '2026-11-01',
      MART_RESTATE_UNTIL: '2026-11-05',
    }, at('2026-12-22T08:00:00Z'))
    expect(c).toMatchObject({
      model: 'fct_hq_outbound fct_transfer_item fct_outbound_region',
      from: '2026-11-01',
      until: '2026-11-05',
    })
    expect(monthChunks(c!.from, c!.until)).toEqual([{ from: '2026-11-01', to: '2026-11-05' }])
  })
})

describe('mart-restate · 入队与建表（SQL 文本级机检）', () => {
  /** 记录所有执行过的 SQL 与参数的假 pool。 */
  const recorder = () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = []
    const pool = { query: async (sql: string, params?: unknown[]) => { calls.push({ sql, params }); return { rows: [], rowCount: 1 } } }
    return { pool, calls }
  }

  it('★ status 必须有默认值（2026-12-02 试跑：not null 无默认 ⇒ 第一条 insert 就违反非空约束）', async () => {
    const { pool, calls } = recorder()
    await ensureTable(pool)
    const ddl = calls.map((c) => c.sql).join('\n')
    expect(ddl).toMatch(/status\s+text\s+not null default 'pending'/)
    // 已建出来的表靠这句补默认值；必须幂等
    expect(ddl).toContain('alter column status set default \'pending\'')
    expect(ddl).toContain('create table if not exists data.mart_restate_step')
  })

  it('★ 每条入队语句都显式写 status（不依赖表默认值）', async () => {
    const { pool, calls } = recorder()
    await enqueueSteps(pool, { rule: 'r1', model: 'fct_x', refresh: 'fct_y' }, [{ from: '2024-11-01', to: '2024-12-01' }, { from: '2024-12-01', to: '2025-01-01' }])
    expect(calls).toHaveLength(3) // 2 块 + 1 refresh
    for (const c of calls) {
      expect(c.sql).toMatch(/insert into data\.mart_restate_step \(([^)]*)\)/)
      const cols = /insert into data\.mart_restate_step \(([^)]*)\)/.exec(c.sql)?.[1] ?? ''
      expect(cols.replace(/\s+/g, '')).toContain('status')
      expect(c.sql).toContain("'pending'")
      expect(c.sql).toContain('on conflict do nothing') // 幂等：重跑不重复入队
    }
    expect(calls[0].params?.[0]).toBe('r1')
    expect(calls[0].params?.[1]).toBe('chunk:2024-11-01')
    expect(calls[2].params?.[1]).toBe('fct_y')
  })

  it('没配 refresh 就不生成 refresh 步骤', async () => {
    const { pool, calls } = recorder()
    await enqueueSteps(pool, { rule: 'r1', model: 'fct_x', refresh: '' }, [{ from: '2024-11-01', to: '2024-12-01' }])
    expect(calls).toHaveLength(1)
    expect(calls[0].sql).not.toContain("'refresh'")
  })
})

describe('mart-restate · pg 的 date 列是 Date 对象（2026-12-02 试跑踩到）', () => {
  const pgDate = (iso: string) => new Date(`${iso}T00:00:00Z`)
  const row = (from: string | Date, status = 'pending') =>
    ({ step_key: 'x', kind: 'chunk', model: 'm', chunk_from: from, chunk_to: null, status, attempts: 0 })

  it('★ ymd：Date 对象 / 文本都归一成 YYYY-MM-DD；其它形状响亮失败', () => {
    expect(ymd(pgDate('2025-08-01'))).toBe('2025-08-01')
    expect(ymd('2024-11-01')).toBe('2024-11-01')
    expect(ymd('2024-11-01T00:00:00.000Z')).toBe('2024-11-01')
    expect(() => ymd('Fri Aug 01 2025')).toThrow(/不是日期/)
    expect(() => ymd(null)).toThrow(/不是日期/)
  })

  it('★ 分块顺序按日期，而不是按 String(Date) 的星期几（试跑：2025-08 排到了 2024-11 前面）', () => {
    const s = nextStep([row(pgDate('2025-08-01')), row(pgDate('2024-11-01')), row(pgDate('2025-01-01'))])
    expect(ymd(s?.chunk_from)).toBe('2024-11-01')
  })
})

describe('mart-restate · 读进度表的查询（源码级机检）', () => {
  it('★ 每条读进度表的 select 都把 date 列转成文本（否则回来的是 Date 对象）', () => {
    const src = readFileSync(join(import.meta.dirname, 'mart-restate.mjs'), 'utf8')
    const selects = src.match(/select [^`'"\n]*from data\.mart_restate_step/g) ?? []
    expect(selects.length).toBeGreaterThanOrEqual(2)
    for (const q of selects) {
      expect(q).toContain('chunk_from::text')
      expect(q).toContain('chunk_to::text')
    }
  })
})
