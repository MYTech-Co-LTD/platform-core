// scripts/lemeng/job-liveness.test.ts — 「配好的 job 到底在跑吗」的纯函数机检（#2980）。
//
// 钉五件：① 没有节奏声明就不判（不猜）；② cron 的**窗口**要认（`1-17` 时、`16-23` 时的 job
// 夜里不该红——早期版本正是拿间隔硬推，对这两类必假红）；③ 时区要换（CST 排班按 UTC 读会错 8 小时）；
// ④ 刚开闸/一次迟到不算红；⑤ 大面积同时红 ⇒ 退化成一行 scheduler_stalled。
import { describe, expect, it } from 'vitest'
import { firstFireAfter, graceMs, livenessRows, parseCron } from './job-liveness.mjs'

const NOW = new Date('2026-11-29T04:00:00Z')
const sched = (key: string, cron: string, intervalSecs: number | null, nextRunAt: string | null = null, timezone = 'UTC') => ({
  key, cron, timezone, expected_interval_secs: intervalSecs, next_run_at: nextRunAt,
})

describe('job-liveness · 宽限', () => {
  it('3 个周期，夹在 [15m, 60m]', () => {
    expect(graceMs(300)).toBe(15 * 60_000)   // 5 分钟档 ⇒ 15 分钟
    expect(graceMs(1800)).toBe(60 * 60_000)  // 30 分钟档 ×3=90m ⇒ 夹到 60m
    expect(graceMs(3600)).toBe(60 * 60_000)
  })
})

describe('job-liveness · cron 求下一个触发点', () => {
  it('★ 窗口化 cron 只在窗口内触发（dbt_tick：1-17 时）', () => {
    // 18:30Z 之后再等，第一个点应是次日 01:02Z——而不是「18:32」。
    const next = firstFireAfter('2-59/10 1-17 * * *', 'UTC', Date.parse('2026-11-29T18:30:00Z'))
    expect(new Date(Number(next)).toISOString()).toBe('2026-11-30T01:02:00.000Z')
  })
  it('★ 时区要换（CST 01:30 = UTC 17:30 前一天）', () => {
    const next = firstFireAfter('30 17 * * *', 'UTC', Date.parse('2026-11-29T04:00:00Z'))
    expect(new Date(Number(next)).toISOString()).toBe('2026-11-29T17:30:00.000Z')
    const cst = firstFireAfter('30 1 * * *', 'Asia/Shanghai', Date.parse('2026-11-29T04:00:00Z'))
    expect(new Date(Number(cst)).toISOString()).toBe('2026-11-29T17:30:00.000Z')
  })
  it('cron 写错/为空 ⇒ null（算不出来不等于没跑）', () => {
    expect(firstFireAfter('', 'UTC', NOW.getTime())).toBeNull()
    expect(parseCron('').minutes.size).toBe(0)
  })
})

describe('job-liveness · 判红', () => {
  it('★ 从未运行且 next_run_at 已过 ⇒ 红（fingerprint 当初就是这个形状）', () => {
    const rows = livenessRows([sched('data.x', '*/5 * * * *', 300, '2026-11-29T03:00:00Z')], new Map(), NOW)
    expect(rows).toHaveLength(1)
    expect(rows[0].check).toBe('job_liveness:data.x')
    expect(rows[0].detail).toContain('从未运行')
  })

  it('刚开闸、next_run_at 还没到 ⇒ 不红', () => {
    expect(livenessRows([sched('data.x', '*/5 * * * *', 300, '2026-11-29T05:00:00Z')], new Map(), NOW)).toHaveLength(0)
  })

  it('★ 窗口外的 job 夜里不红（backfill_slice 16-23 时）', () => {
    // 上次 run 23:35Z，现在 04:00Z——窗口早就关了，下一个点今晚 16:05Z，不该红。
    const rows = livenessRows(
      [sched('data.backfill_slice', '5,35 16-23 * * *', 1800)],
      new Map([['data.backfill_slice', '2026-11-28T23:35:00Z']]),
      NOW,
    )
    expect(rows).toHaveLength(0)
  })

  it('★ 窗口内错过了就该红', () => {
    // 现在 20:00Z，窗口开着，上次 run 是昨天 23:35Z ⇒ 16:05 那轮没跑。
    const now = new Date('2026-11-29T20:00:00Z')
    const rows = livenessRows(
      [sched('data.backfill_slice', '5,35 16-23 * * *', 1800)],
      new Map([['data.backfill_slice', '2026-11-28T23:35:00Z']]),
      now,
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].detail).toContain('16:05')
  })

  it('一次迟到在宽限内 ⇒ 不红', () => {
    // 每小时 :20 触发；上次 03:20 跑了，现在 04:00，下一个点是 04:20（未到）。
    const rows = livenessRows(
      [sched('data.h', '20 * * * *', 3600)],
      new Map([['data.h', '2026-11-29T03:20:00Z']]),
      NOW,
    )
    expect(rows).toHaveLength(0)
  })

  it('没有节奏声明的 job 即使很旧也不判', () => {
    expect(livenessRows([sched('data.n', '0 1 * * *', null)], new Map([['data.n', '2026-01-01T00:00:00Z']]), NOW)).toHaveLength(0)
  })
})

describe('job-liveness · 防刷屏', () => {
  it('★ 过半同时红 ⇒ 只出一行 scheduler_stalled', () => {
    const rows = livenessRows(
      [sched('data.a', '*/5 * * * *', 300), sched('data.b', '*/5 * * * *', 300), sched('data.c', '*/5 * * * *', 300)],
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
      [sched('data.a', '*/5 * * * *', 300), sched('data.b', '*/5 * * * *', 300)],
      new Map([
        ['data.a', '2026-11-28T00:00:00Z'],
        ['data.b', '2026-11-29T03:59:00Z'],
      ]),
      NOW,
    )
    expect(rows.map((r) => r.check)).toEqual(['job_liveness:data.a'])
  })
})
