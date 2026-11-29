#!/usr/bin/env node
// job-liveness.mjs — 「配好的 job 到底在跑吗」的机器判据（#2980）
//
// ── 为什么有它（2026-11-29 的两起实例）──────────────────────────────────────────
// ① `data.source_day_fingerprint` 代码合了、CI 全绿、schedule 也 seed 了，但 `enabled=false`——
//    从没跑过。路线图上写着「等第二个观测日」，而那个日子永远不会来；
// ② `/opt` 的数据面投递同理：`SYNC_DRIFT` **只在手工 `--check` 时才打印**，没人跑就永远看不见，
//    实测漂了 4 个文件（含一个 dbt 模型 30 小时没生效），而 merge 绿、deploy 也绿。
// 两者是同一类：**没有判据去发现「它没在跑」**。本脚本是 ① 的判据；② 在宿主侧由 openship job
// `data-plane-sync-check` 承担（见 `deploy/jobs.md`）。
//
// ── 判据（不猜、只比别人写下来的数）────────────────────────────────────────────
// 对每个 **enabled 且未删除** 的 schedule，看它距上次 run 过去了多久：
//   · `expected_interval_secs` 为空 ⇒ **不判**（没有节奏声明就没有判据，不拿 cron 硬推）；
//   · 从没跑过、且 `next_run_at` 还没到 ⇒ 正常（刚开闸、等第一轮）；
//   · 从没跑过、且 `next_run_at` 已过 ⇒ ERR（调度器没把它认领起来）；
//   · 上次 run 早于 `now − 3×interval`（下限 15 分钟）⇒ ERR。
// 3 倍的理由：偶发一次 tick 迟到/重试不该吵醒人；连着 3 个周期没动静才说明它停了。
//
// ── 红线（与 data-monitor 一致）────────────────────────────────────────────────
//   · **只投事实**，不改任何状态、不改别人的 enabled；
//   · 退出码只表示「算没算得出来」：0 算出来了（红由探针承担）／2 算不出来（必须让 job 红，
//     否则「体检没跑」本身又成了静默）。
//   · 大面积同时红 ⇒ 多半是调度器自己停了，退化成**一行** `scheduler_stalled`，不刷屏。
//
// 用法：DATABASE_URL=… node scripts/lemeng/job-liveness.mjs [--dry-run]

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { emitProbe } from '../probe-emit.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 判红下限：再短的周期，也不因为「15 分钟内没跑」就报警。 */
export const MIN_BOUND_MS = 15 * 60 * 1000
/** 倍率：连续 3 个周期没动静 = 停了（1 次迟到/重试不算）。 */
export const BOUND_FACTOR = 3

/**
 * 单个 schedule 的判红阈值。
 * @param {number|null|undefined} intervalSecs `expected_interval_secs`
 * @returns {number|null} null = 不判
 */
export function boundMs(intervalSecs) {
  const s = Number(intervalSecs)
  if (!Number.isFinite(s) || s <= 0) return null
  return Math.max(s * 1000 * BOUND_FACTOR, MIN_BOUND_MS)
}

/** 人类可读的时长（ms → `3h12m` / `45s`），只进 detail，不参与判定。 @param {number} ms */
function human(ms) {
  const m = Math.round(ms / 60000)
  if (m < 1) return `${Math.round(ms / 1000)}s`
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h${m % 60 ? `${m % 60}m` : ''}`
}

/**
 * 判定 + 汇总成探针行（纯函数，单测用）。
 *
 * `check` 带上 job key（`job_liveness:<key>`）：桥的冷却按 check 名分桶，一个 job 卡住就只吵它自己的。
 * 大面积同时红 ⇒ 一行 `scheduler_stalled`（那更可能是调度器停了，而不是 N 个 job 同时出问题）。
 *
 * @param {Array<{key:string, expected_interval_secs?:number|null, next_run_at?:string|Date|null}>} schedules
 * @param {Map<string, string|Date|null>} lastRunByKey 各 key 的**最近一次 started_at**
 * @param {Date} [now]
 * @returns {Array<{probe:string, check:string, verdict:'OK'|'ERR', detail:string, mode:string}>}
 */
export function livenessRows(schedules, lastRunByKey, now = new Date()) {
  const stale = []
  let judged = 0
  for (const s of schedules ?? []) {
    const bound = boundMs(s?.expected_interval_secs)
    if (bound === null) continue
    judged += 1
    const key = String(s.key)
    const last = lastRunByKey?.get?.(key) ?? null
    if (!last) {
      const next = s?.next_run_at ? new Date(s.next_run_at) : null
      // 刚开闸：还没到点 ⇒ 正常。到点了却没 run ⇒ 调度器没认领。
      if (next && next.getTime() > now.getTime()) continue
      stale.push({ key, detail: `从未运行；next_run_at=${next ? next.toISOString() : '(空)'} 已过（阈值 ${human(bound)}）` })
      continue
    }
    const age = now.getTime() - new Date(last).getTime()
    if (age > bound) {
      stale.push({ key, detail: `上次运行 ${new Date(last).toISOString()}，距今 ${human(age)}（阈值 ${human(bound)}）` })
    }
  }

  // 过半同时红 ⇒ 调度器自己停了（不然 N 个 job 不会约好一起停）。
  if (judged > 1 && stale.length * 2 > judged) {
    return [{
      probe: 'job_liveness',
      check: 'scheduler_stalled',
      verdict: 'ERR',
      detail: `${stale.length}/${judged} 个 job 同时超期——更像是调度器停了：${stale.slice(0, 4).map((x) => x.key).join(', ')}${stale.length > 4 ? ' …' : ''}`,
      mode: 'hard',
    }]
  }
  return stale.slice(0, 20).map((x) => ({
    probe: 'job_liveness',
    check: `job_liveness:${x.key}`,
    verdict: 'ERR',
    detail: x.detail,
    mode: 'hard',
  }))
}

async function main() {
  const dry = process.argv.slice(2).includes('--dry-run')
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('JOB_LIVENESS_FAILED: 缺 DATABASE_URL')
    process.exit(2)
  }
  const { Pool } = (() => {
    for (const base of [import.meta.url, pathToFileURL(join(ROOT, 'apps/server/package.json')).href]) {
      try { return createRequire(base)('pg') } catch { /* next */ }
    }
    throw new Error('找不到 pg 模块')
  })()

  const pool = new Pool({ connectionString: url, statement_timeout: 30_000 })
  let rows
  try {
    const sch = await pool.query(
      `select key, expected_interval_secs, next_run_at
         from platform.job_schedule
        where enabled and deleted_at is null
        order by key`,
    )
    const last = await pool.query(
      'select key, max(started_at) as last from platform.job_run group by 1',
    )
    /** @type {Map<string, string>} */
    const lastRunByKey = new Map(last.rows.map((/** @type {any} */ r) => [r.key, r.last]))
    rows = livenessRows(sch.rows, lastRunByKey)
    console.log(`JOB_LIVENESS judged=${sch.rows.length} stale=${rows.filter((r) => r.verdict === 'ERR').length}`)
    for (const r of rows) console.log(`${r.verdict} ${r.check} ${r.detail}`)
    if (!dry) for (const r of rows) await emitProbe(r)
  } catch (e) {
    console.error(`JOB_LIVENESS_FAILED: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(2)
  } finally {
    await pool.end().catch(() => {})
  }
  console.log('JOB_LIVENESS_OK')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
