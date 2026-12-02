// scripts/lemeng/mart-restate.mjs 的纯函数机检（#3018）。
//
// 钉四件：① 分块按自然月对齐且不越上界；② 只在夜间窗口内干活（白天跑会与实时车道抢资源）；
// ③ refresh（整表重建）**必须排在所有分块之后**——它读的是分块重算后的上游；
// ④ 重试用尽的步骤不再入选（要红给人看，不许无限重试）。
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_ATTEMPTS, inWindow, monthChunks, nextStep, parseArgs, readConfig,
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
    expect(() => readConfig({ ...base, MART_RESTATE_REFRESH: 'a b' })).toThrow(/MART_RESTATE_REFRESH/)
    expect(() => readConfig({ ...base, MART_RESTATE_FROM: '2024/11/01' })).toThrow(/MART_RESTATE_FROM/)
    expect(() => readConfig({ ...base, MART_RESTATE_RULE: 'Rule With Spaces' })).toThrow(/MART_RESTATE_RULE/)
  })
  it('上界 = 东八区的明天（不含）：UTC 17:30 已是 CST 次日 01:30', () => {
    const c = readConfig({ MART_RESTATE_RULE: 'r1', MART_RESTATE_MODEL: 'fct_x', MART_RESTATE_FROM: '2024-11-01' }, at('2026-12-02T17:30:00Z'))
    expect(c?.until).toBe('2026-12-04')
  })
})
