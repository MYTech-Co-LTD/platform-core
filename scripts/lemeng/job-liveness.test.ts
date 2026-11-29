// scripts/lemeng/job-liveness.test.ts — 「配好的 job 到底在跑吗」的纯函数机检（#2980）。
//
// 钉四件：① 没有节奏声明就不判（不拿 cron 硬推）；② 刚开闸、next_run_at 还没到 ⇒ 不算红；
// ③ 到点了却没 run、或超 3 个周期没动静 ⇒ 红；④ 大面积同时红 ⇒ 退化成一行 scheduler_stalled。
import { describe, expect, it } from 'vitest'
import { MIN_BOUND_MS, boundMs, livenessRows } from './job-liveness.mjs'

const NOW = new Date('2026-11-29T04:00:00Z')
const sched = (key: string, intervalSecs: number | null, nextRunAt: string | null = null) => ({
  key,
  expected_interval_secs: intervalSecs,
  next_run_at: nextRunAt,
})

describe('job-liveness · 阈值', () => {
  it('3 个周期，但下限 15 分钟', () => {
    expect(boundMs(300)).toBe(MIN_BOUND_MS)      // 5 分钟档 ⇒ 15 分钟
    expect(boundMs(3600)).toBe(3 * 3600_000)      // 1 小时档 ⇒ 3 小时
  })
  it('没有节奏声明 / 非法值 ⇒ 不判', () => {
    expect(boundMs(null)).toBeNull()
    expect(boundMs(0)).toBeNull()
    expect(boundMs(-5)).toBeNull()
  })
})

describe('job-liveness · 判红', () => {
  it('★ 从未运行且 next_run_at 已过 ⇒ 红（今天的 fingerprint 就是这个形状）', () => {
    const rows = livenessRows([sched('data.x', 300, '2026-11-29T03:00:00Z')], new Map(), NOW)
    expect(rows).toHaveLength(1)
    expect(rows[0].check).toBe('job_liveness:data.x')
    expect(rows[0].detail).toContain('从未运行')
  })

  it('★ 刚开闸、next_run_at 还没到 ⇒ 不红（否则每次新增 job 都先吵一次）', () => {
    expect(livenessRows([sched('data.x', 300, '2026-11-29T05:00:00Z')], new Map(), NOW)).toHaveLength(0)
  })

  it('★ 超过 3 个周期没跑 ⇒ 红；刚好在阈值内 ⇒ 不红', () => {
    const hit = livenessRows([sched('data.a', 3600)], new Map([['data.a', '2026-11-29T00:00:00Z']]), NOW)
    expect(hit).toHaveLength(1)
    expect(hit[0].detail).toContain('4h')
    const ok = livenessRows([sched('data.b', 3600)], new Map([['data.b', '2026-11-29T02:00:00Z']]), NOW)
    expect(ok).toHaveLength(0)
  })

  it('没有节奏声明的 job 即使很旧也不判（不猜）', () => {
    const rows = livenessRows([sched('data.n', null)], new Map([['data.n', '2026-01-01T00:00:00Z']]), NOW)
    expect(rows).toHaveLength(0)
  })
})

describe('job-liveness · 防刷屏', () => {
  it('★ 过半同时红 ⇒ 只出一行 scheduler_stalled', () => {
    const rows = livenessRows(
      [sched('data.a', 300), sched('data.b', 300), sched('data.c', 300)],
      new Map([
        ['data.a', '2026-11-28T00:00:00Z'],
        ['data.b', '2026-11-28T00:00:00Z'],
        ['data.c', '2026-11-28T00:00:00Z'],
      ]),
      NOW,
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].check).toBe('scheduler_stalled')
    expect(rows[0].detail).toContain('3/3')
  })

  it('少数红 ⇒ 逐个 key 出（各自独立冷却）', () => {
    const rows = livenessRows(
      [sched('data.a', 300), sched('data.b', 300)],
      new Map([
        ['data.a', '2026-11-28T00:00:00Z'],
        ['data.b', '2026-11-29T03:59:00Z'],
      ]),
      NOW,
    )
    expect(rows.map((r) => r.check)).toEqual(['job_liveness:data.a'])
  })
})
