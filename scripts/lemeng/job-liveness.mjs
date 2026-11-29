#!/usr/bin/env node
// job-liveness.mjs — 「配好的 job 到底在跑吗」的机器判据（#2980）
//
// ── 为什么有它（2026-11-29 的两起实例）──────────────────────────────────────────
// ① `data.source_day_fingerprint` 代码合了、CI 全绿、schedule 也 seed 了，但 `enabled=false`——
//    从没跑过。路线图上写着「等第二个观测日」，而那个日子永远不会来；
// ② `/opt` 的数据面投递同理：`SYNC_DRIFT` **只在手工 `--check` 时才打印**，没人跑就永远看不见，
//    实测漂了 4 个文件（含一个 dbt 模型 30 小时没生效），而 merge 绿、deploy 也绿。
// 两者是同一类：**没有判据去发现「它没在跑」**。本脚本是 ① 的判据；② 在宿主侧由 openship job
// `data-plane-sync-check` 承担（见 `deploy/jobs.md` §1.2）。
//
// ── 判据：按**排班本身**算「该跑的时刻」，不是拿间隔硬推 ─────────────────────────
// 早期实现只看「距上次 run 多久 > 3×interval」，**对窗口化 job 必假红**：
// `data.dbt_tick` 是 `2-59/10 1-17 * * *`（只跑 01–17 时），夜里按间隔算早就「超期」；
// `data.backfill_slice` 的 `5,35 16-23 * * *` 同理。所以改成：
//
//   · 取上次 run 之后**第一个本该触发的时刻** `fire`（按 cron 逐分钟求，含时区）；
//   · `now − fire > grace` 还没跑 ⇒ 红。`grace = clamp(3×expected_interval, 15m, 60m)`
//     ——一次迟到/重试不吵，连着几个周期没动静才响；
//   · 从未运行：`next_run_at` 未到 = 正常（刚开闸）；已过 = 红（调度器没认领它）；
//   · `expected_interval_secs` 为空 ⇒ **不判**（没有节奏声明就没有判据，不猜）。
//
// ── 红线（与 data-monitor 一致）────────────────────────────────────────────────
//   · **只投事实**，不改任何状态、不改别人的 enabled；
//   · 退出码只表示「算没算得出来」：0 算出来了（红由探针承担）／2 算不出来（必须让 job 红，
//     否则「体检没跑」本身又成了静默）；
//   · 大面积同时红 ⇒ 多半是调度器自己停了，退化成**一行** `scheduler_stalled`，不刷屏。
//
// 用法：DATABASE_URL=… node scripts/lemeng/job-liveness.mjs [--dry-run]

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { emitProbe } from '../probe-emit.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** grace 下限：再短的周期，也给它 15 分钟。 */
export const GRACE_MIN_MS = 15 * 60 * 1000
/** grace 上限：日更 job 也不该「晚一小时」才报。 */
export const GRACE_MAX_MS = 60 * 60 * 1000
/** 向前找「本该触发的时刻」最多看多久（覆盖周更/月更）。 */
const LOOKAHEAD_MIN = 40 * 24 * 60

/**
 * 宽限期。3 个周期，夹在 [15m, 60m]。
 * @param {number|null|undefined} intervalSecs
 * @returns {number}
 */
export function graceMs(intervalSecs) {
  const s = Number(intervalSecs)
  const base = Number.isFinite(s) && s > 0 ? s * 1000 * 3 : 0
  return Math.min(Math.max(base, GRACE_MIN_MS), GRACE_MAX_MS)
}

/* ── cron（5 段：分 时 日 月 周；支持 星号、a-b、a-b/n、星号/n 与逗号列表）────────── */

/** @param {string} field @param {number} lo @param {number} hi @returns {Set<number>} */
function fieldSet(field, lo, hi) {
  const out = new Set()
  for (const part of String(field).split(',')) {
    const p = part.trim()
    if (!p) continue
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(p)
    if (!m) continue
    const step = m[2] ? Math.max(1, Number(m[2])) : 1
    let a = lo
    let b = hi
    if (m[1] !== '*') {
      const r = m[1].split('-').map(Number)
      a = r[0]
      b = r.length === 2 ? r[1] : r[0]
    }
    for (let v = a; v <= b; v += step) if (v >= lo && v <= hi) out.add(v)
  }
  return out
}

/**
 * @param {string} expr
 * @returns {{minutes:Set<number>, hours:Set<number>, doms:Set<number>, months:Set<number>, dows:Set<number>, domAny:boolean, dowAny:boolean}}
 */
export function parseCron(expr) {
  const f = String(expr ?? '').trim().split(/\s+/)
  if (f.length < 5) return { minutes: new Set(), hours: new Set(), doms: new Set(), months: new Set(), dows: new Set(), domAny: true, dowAny: true }
  return {
    minutes: fieldSet(f[0], 0, 59),
    hours: fieldSet(f[1], 0, 23),
    doms: fieldSet(f[2], 1, 31),
    months: fieldSet(f[3], 1, 12),
    dows: fieldSet(f[4], 0, 6),
    domAny: f[2].trim() === '*',
    dowAny: f[4].trim() === '*',
  }
}

/**
 * 时区偏移（ms）。取 `at` 那一刻的偏移；本项目排班只用 UTC 与东八区（无夏令时），
 * 跨季切换的时区不适用——那类时区要按「逐日重算偏移」重做，别直接套。
 * @param {string} tz @param {number} atMs
 */
function tzOffsetMs(tz, atMs) {
  if (!tz || tz === 'UTC') return 0
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  })
  const p = Object.fromEntries(dtf.formatToParts(new Date(atMs)).map((x) => [x.type, x.value]))
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute), Number(p.second))
  return asUtc - atMs
}

/** 本地分钟数（自 epoch）↔ 该分钟是否命中 cron。
 * @param {ReturnType<typeof parseCron>} cron @param {number} lm */
function firesAtLocalMinute(cron, lm) {
  const mod = ((lm % 1440) + 1440) % 1440
  if (!cron.minutes.has(mod % 60)) return false
  if (!cron.hours.has(Math.floor(mod / 60))) return false
  const day = Math.floor(lm / 1440)
  const d = new Date(day * 86_400_000)
  if (!cron.months.has(d.getUTCMonth() + 1)) return false
  const domHit = cron.doms.has(d.getUTCDate())
  const dowHit = cron.dows.has(d.getUTCDay())
  // 标准 cron 语义：日与周都限定时是「或」。
  if (!cron.domAny && !cron.dowAny) return domHit || dowHit
  if (!cron.domAny) return domHit
  if (!cron.dowAny) return dowHit
  return true
}

/**
 * 严格晚于 `afterMs` 的第一个触发时刻（ms）。找不到返回 null（cron 写错或超出前瞻窗）。
 * @param {string} expr @param {string} tz @param {number} afterMs
 * @returns {number|null}
 */
export function firstFireAfter(expr, tz, afterMs) {
  const cron = parseCron(expr)
  if (cron.minutes.size === 0 || cron.hours.size === 0) return null
  const off = tzOffsetMs(tz, afterMs)
  let lm = Math.floor((afterMs + off) / 60_000) + 1
  for (let i = 0; i < LOOKAHEAD_MIN; i += 1, lm += 1) {
    if (firesAtLocalMinute(cron, lm)) return lm * 60_000 - off
  }
  return null
}

/** 人类可读时长（只进 detail，不参与判定）。 @param {number} ms */
function human(ms) {
  const m = Math.round(ms / 60_000)
  if (m < 1) return `${Math.round(ms / 1000)}s`
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h${m % 60 ? `${m % 60}m` : ''}`
}

/**
 * 判定 + 汇总成探针行（纯函数，单测用）。
 *
 * `check` 带上 job key（`job_liveness:<key>`）：桥的冷却按 check 名分桶，一个 job 卡住只吵它自己。
 * 大面积同时红 ⇒ 一行 `scheduler_stalled`（那更可能是调度器停了，而不是 N 个 job 约好一起停）。
 *
 * @param {Array<{key:string, cron?:string|null, timezone?:string|null, expected_interval_secs?:number|null, next_run_at?:string|Date|null}>} schedules
 * @param {Map<string, string|Date|null>} lastRunByKey 各 key 的**最近一次 started_at**
 * @param {Date} [now]
 * @returns {Array<{probe:string, check:string, verdict:'OK'|'ERR', detail:string, mode:string}>}
 */
export function livenessRows(schedules, lastRunByKey, now = new Date()) {
  const stale = []
  let judged = 0
  for (const s of schedules ?? []) {
    const interval = Number(s?.expected_interval_secs)
    if (!Number.isFinite(interval) || interval <= 0) continue // 没声明节奏 ⇒ 不判
    const key = String(s.key)
    const last = lastRunByKey?.get?.(key) ?? null
    if (!last) {
      const next = s?.next_run_at ? new Date(s.next_run_at) : null
      if (next && next.getTime() > now.getTime()) continue // 刚开闸，等第一轮
      judged += 1
      stale.push({ key, detail: `从未运行；next_run_at=${next ? next.toISOString() : '(空)'} 已过` })
      continue
    }
    const lastMs = new Date(last).getTime()
    const fire = s?.cron ? firstFireAfter(s.cron, s.timezone || 'UTC', lastMs) : null
    if (fire === null) continue // cron 缺失/写错 ⇒ 不判（算不出来不等于没跑）
    judged += 1
    const grace = graceMs(interval)
    const late = now.getTime() - fire
    if (late > grace) {
      stale.push({
        key,
        detail: `上次运行 ${new Date(last).toISOString()}；本该 ${new Date(fire).toISOString()} 起跑，已晚 ${human(late)}（宽限 ${human(grace)}）`,
      })
    }
  }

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
      `select key, cron, timezone, expected_interval_secs, next_run_at
         from platform.job_schedule
        where enabled and deleted_at is null
        order by key`,
    )
    const last = await pool.query('select key, max(started_at) as last from platform.job_run group by 1')
    /** @type {Map<string, string>} */
    const lastRunByKey = new Map(last.rows.map((/** @type {any} */ r) => [r.key, r.last]))
    rows = livenessRows(sch.rows, lastRunByKey)
    console.log(`JOB_LIVENESS watched=${sch.rows.length} stale=${rows.length}`)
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
