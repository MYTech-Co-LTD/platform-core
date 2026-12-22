#!/usr/bin/env node
// mart-restate.mjs — 增量 mart 的「历史重述」驱动（#3018；平台调度器 `data.mart_restate`）
//
// ── 它解决什么 ──────────────────────────────────────────────────────────────────
// 增量模型只建「最近 N 天」。当一行事实的**派生属性**（战区归属）的取法变了，旧日期上的值
// 不会自己更新 —— 2026-12-02 实测：`fct_hq_outbound` 的战区从「建表当时的最新快照」改成
// as-of 之后，10 天窗口之外的历史全是旧值，必须整段重算。
//
// 为什么不能一把梭：全史聚合会打崩 pg_duckdb（`dbt/macros/backfill_bounds.sql` 头注，两次实证）
// ⇒ 必须**按月分块**，走 `materialize.sh` 的 backfill 档（delete+insert 按 unique_key 精确替换该块）。
//
// ── 形状（照搬 `backfill-slice.mjs` 的切片纪律）────────────────────────────────
//   · 进度**入库**（`data.mart_restate_step`）：每块一行，状态 pending → running → done/failed；
//     本轮耗尽时间预算就停，下一轮接着来 ⇒ 可中断、部署不杀、占槽有界；
//   · 只在**夜间窗口**跑（默认 UTC 15:50–17:55 = CST 23:50–01:55：小时车道已收、02:30 主档未起）；
//   · 一块失败不拖累其余块，但同一块重试有上限，用尽即判红（要人看，不许无限重试）；
//   · 「refresh」步骤排在所有分块之后：给**键里带派生维度**的下游模型整表重建
//     （`fct_outbound_region` 把战区桶放进了 unique_key ⇒ 历史一变，旧行 delete+insert 命不中）。
//
// ── 怎么触发一次重述（唯一的入口，走 PR）──────────────────────────────────────
// 改 registry 里本 job 的 `MART_RESTATE_RULE`（换成带日期的新名字）即可：首次运行会按新名字
// 生成全部分块。**没有新名字 ⇒ 没有新工作**（已完成的规则每轮都是空转）。不做「自动侦测维度变更」
// ——那需要再养一套判据；一次显式改名比一套会静默失效的自动机制便宜。
//
// 用法：node scripts/lemeng/mart-restate.mjs [--dry-run] [--max-steps N] [--allow-daytime]
// 退出码：0 = 没有用尽重试的步骤（全部完成，或预算用尽、余下的留到下一轮）；
//        1 = 有步骤重试用尽（job 该红）；2 = 配置/环境问题。

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { shanghaiDaysAgo, shiftDay } from '../lib/time-semantics.mjs'
import { emitProbe } from '../probe-emit.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SCRIPT_NAME = 'mart-restate'
const NAME_RE = /^[a-z][a-z0-9_]{0,62}$/
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const STEP = { CHUNK: 'chunk', REFRESH: 'refresh' }

/** 夜间窗口（UTC，`HH:MM-HH:MM`，支持跨午夜）。CST 23:50–01:55。 */
export const DEFAULT_WINDOW_UTC = '15:50-17:55'
/** 一轮的时间预算：留足余量给 20 分钟一次的排班，避免两轮叠在一起。 */
export const DEFAULT_BUDGET_MS = 12 * 60_000
/** 单步硬超时。 */
export const DEFAULT_STEP_TIMEOUT_MS = 10 * 60_000
/** 同一步的重试上限（含首发）。 */
export const DEFAULT_MAX_ATTEMPTS = 3

/**
 * 把 `[from, until)` 切成按自然月对齐的块。
 * @param {string} from `YYYY-MM-DD`（含）
 * @param {string} until `YYYY-MM-DD`（**不含**）
 * @returns {Array<{from: string, to: string}>}
 */
export function monthChunks(from, until) {
  if (!DAY_RE.test(from ?? '') || !DAY_RE.test(until ?? '')) throw new Error(`monthChunks: 非法日期 ${from} .. ${until}`)
  if (from >= until) throw new Error(`monthChunks: 下界必须早于上界（${from} .. ${until}）`)
  const out = []
  let cur = from
  // 上限 120 块：十年按月也才 120 块，超出说明参数写错了，别在库里堆垃圾。
  for (let guard = 0; guard < 120 && cur < until; guard += 1) {
    const [y, m] = cur.split('-').map(Number)
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
    out.push({ from: cur, to: next < until ? next : until })
    cur = next
  }
  return out
}

/**
 * 当前 UTC 时刻是否落在窗口内。
 * @param {Date} now @param {string} spec `HH:MM-HH:MM`（UTC；起止相等 = 全天）
 * @returns {boolean}
 */
export function inWindow(now, spec = DEFAULT_WINDOW_UTC) {
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(String(spec ?? ''))
  if (!m) throw new Error(`inWindow: 窗口格式应为 HH:MM-HH:MM（UTC），收到 ${spec}`)
  const mins = (/** @type {number} */ h, /** @type {number} */ mi) => h * 60 + mi
  const a = mins(Number(m[1]), Number(m[2]))
  const b = mins(Number(m[3]), Number(m[4]))
  const t = now.getUTCHours() * 60 + now.getUTCMinutes()
  if (a === b) return true
  return a < b ? t >= a && t < b : t >= a || t < b
}

/**
 * 日期归一成 `YYYY-MM-DD`。
 * 为什么需要：pg 的 `date` 列读回来是 **JS Date 对象**，`String(date)` 得到
 * `Fri Aug 01 2025 …`——拼进 dbt 变量成了 `date '2025-08-01T00:00:00.000Z'`（类型错误），
 * 按它排序等于按星期几的英文排序（2025-08 排到了 2024-11 前面）。2026-12-02 试跑两个都踩到。
 * @param {unknown} v
 * @returns {string}
 */
export function ymd(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v ?? ''))
  if (!m) throw new Error(`ymd: 不是日期：${JSON.stringify(v)}`)
  return m[1]
}

/**
 * 下一步该跑什么：分块优先（按日期序），全部分块 done 之后才轮到 refresh。
 * 重试用尽的步骤不再入选（留给判红）。
 * @param {Array<{kind: string, chunk_from: string|Date|null, status: string, attempts: number}>} rows
 *   `chunk_from` 写成 `string|Date`：pg 的 date 列默认回 Date 对象（调用方即使已转文本，这里也不假设）。
 * @param {number} [maxAttempts]
 * @returns {any|null}
 */
export function nextStep(rows, maxAttempts = DEFAULT_MAX_ATTEMPTS) {
  const eligible = (/** @type {any} */ r) =>
    (r.status === 'pending' || r.status === 'failed') && Number(r.attempts) < maxAttempts
  const chunk = rows
    .filter((r) => r.kind === STEP.CHUNK)
    .sort((x, y) => ymd(x.chunk_from).localeCompare(ymd(y.chunk_from)))
    .find(eligible)
  if (chunk) return chunk
  const chunksPending = rows.some((r) => r.kind === STEP.CHUNK && r.status !== 'done')
  if (chunksPending) return null
  return rows.find((r) => r.kind === STEP.REFRESH && eligible(r)) ?? null
}

/**
 * argv → 选项。**未知 flag 是错**（静默忽略会让人以为带了某个开关）。
 * @param {readonly string[]} argv 不含 node 与脚本路径
 * @returns {{dryRun: boolean, maxSteps: number, allowDaytime: boolean}}
 */
export function parseArgs(argv) {
  /** @type {{dryRun: boolean, maxSteps: number, allowDaytime: boolean}} */
  const o = { dryRun: false, maxSteps: Number.POSITIVE_INFINITY, allowDaytime: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--dry-run') o.dryRun = true
    else if (a === '--allow-daytime') o.allowDaytime = true
    else if (a === '--max-steps') {
      i += 1
      const n = Number(argv[i])
      if (!Number.isInteger(n) || n < 1) throw new Error('--max-steps 需要正整数')
      o.maxSteps = n
    } else throw new Error(`未知参数：${a}`)
  }
  return o
}

/**
 * env → 本次重述的定义。缺 rule = 没有工作（合法，空转）；给了但形状不对 = 响亮失败。
 * @param {Record<string, string|undefined>} env
 * @returns {null | {rule: string, model: string, from: string, refresh: string, until: string,
 *   budgetMs: number, stepTimeoutMs: number, maxAttempts: number, windowUtc: string}}
 */
export function readConfig(env, now = new Date()) {
  const rule = String(env.MART_RESTATE_RULE ?? '').trim()
  if (rule === '') return null
  const model = String(env.MART_RESTATE_MODEL ?? '').trim()
  const from = String(env.MART_RESTATE_FROM ?? '').trim()
  const untilRaw = String(env.MART_RESTATE_UNTIL ?? '').trim()
  const refresh = String(env.MART_RESTATE_REFRESH ?? '').trim()
  if (!NAME_RE.test(rule)) throw new Error(`MART_RESTATE_RULE 非法：${rule}`)
  // 允许空格分隔的多个模型名（dbt --select 并集；一次有界回填可补多个同窗增量 mart）。
  // 仍逐 token 校验 NAME_RE：不许选择器修饰符（+/*）——防止误把分块回填做成全史。
  const modelTokens = model.split(/\s+/).filter(Boolean)
  if (modelTokens.length === 0 || modelTokens.length > 8 || modelTokens.some((m) => !NAME_RE.test(m))) {
    throw new Error(`MART_RESTATE_MODEL 非法（单个或多个空格分隔的模型名）：${model}`)
  }
  if (!DAY_RE.test(from)) throw new Error(`MART_RESTATE_FROM 非法（YYYY-MM-DD）：${from}`)
  if (untilRaw !== '' && !DAY_RE.test(untilRaw)) throw new Error(`MART_RESTATE_UNTIL 非法（YYYY-MM-DD）：${untilRaw}`)
  if (refresh !== '' && !NAME_RE.test(refresh)) throw new Error(`MART_RESTATE_REFRESH 非法（要单个模型名）：${refresh}`)
  const until = untilRaw !== '' ? untilRaw : shiftDay(shanghaiDaysAgo(0, now), 1)
  if (from >= until) throw new Error(`MART_RESTATE 日期区间为空：${from} >= ${until}`)
  const num = (/** @type {string|undefined} */ v, /** @type {number} */ d) => {
    const n = v === undefined || v === '' ? d : Number(v)
    if (!Number.isInteger(n) || n <= 0) throw new Error(`非法数值参数：${v}`)
    return n
  }
  return {
    rule, model, from, refresh,
    // 缺省上界 = 明天（东八区），不含：今天还在被写；显式 MART_RESTATE_UNTIL 用于有界补数。
    until,
    budgetMs: num(env.MART_RESTATE_BUDGET_MS, DEFAULT_BUDGET_MS),
    stepTimeoutMs: num(env.MART_RESTATE_STEP_TIMEOUT_MS, DEFAULT_STEP_TIMEOUT_MS),
    maxAttempts: num(env.MART_RESTATE_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS),
    windowUtc: String(env.MART_RESTATE_WINDOW_UTC ?? DEFAULT_WINDOW_UTC).trim(),
  }
}

/** 幂等建表：进度入库，部署重启不丢。 @param {any} pool */
export async function ensureTable(pool) {
  await pool.query(`
    create schema if not exists data;
    create table if not exists data.mart_restate_step (
      rule        text        not null,
      step_key    text        not null,
      kind        text        not null check (kind in ('chunk','refresh')),
      model       text        not null,
      chunk_from  date,
      chunk_to    date,
      status      text        not null default 'pending' check (status in ('pending','running','done','failed')),
      attempts    integer     not null default 0 check (attempts >= 0),
      last_error  text,
      started_at  timestamptz,
      finished_at timestamptz,
      primary key (rule, step_key)
    );
    -- 2026-12-02 试跑踩到：首版建表 status 是 not null 却**没有默认值**，入队语句也没给它赋值
    -- ⇒ 第一条 insert 就违反非空约束。表已建出来的环境靠这句补上默认值（幂等，可重复跑）。
    alter table data.mart_restate_step alter column status set default 'pending';
    comment on table data.mart_restate_step is
      '增量 mart 的历史重述进度（mart-restate.mjs）：一块一行；改 MART_RESTATE_RULE 才会有新工作';
  `)
}

/**
 * 入队（幂等）：同名规则已有的步骤不重复生成。每个分块一行 + 可选的 refresh 一行。
 * `status` **显式写**，不依赖表默认值——入队语句自己必须是完整的一行（试跑踩过非空约束）。
 * @param {any} pool
 * @param {{rule: string, model: string, refresh: string}} cfg
 * @param {Array<{from: string, to: string}>} chunks
 * @returns {Promise<void>}
 */
export async function enqueueSteps(pool, cfg, chunks) {
  for (const c of chunks) {
    await pool.query(
      `insert into data.mart_restate_step (rule, step_key, kind, model, chunk_from, chunk_to, status)
       values ($1, $2, 'chunk', $3, $4::date, $5::date, 'pending') on conflict do nothing`,
      [cfg.rule, `${STEP.CHUNK}:${c.from}`, cfg.model, c.from, c.to],
    )
  }
  if (cfg.refresh) {
    await pool.query(
      `insert into data.mart_restate_step (rule, step_key, kind, model, status)
       values ($1, 'refresh', 'refresh', $2, 'pending') on conflict do nothing`,
      [cfg.rule, cfg.refresh],
    )
  }
}

async function main() {
  let opts
  let cfg
  try {
    opts = parseArgs(process.argv.slice(2))
    cfg = readConfig(process.env)
  } catch (e) {
    console.error(`MART_RESTATE_FAILED: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(2)
  }
  if (!cfg) { console.log('MART_RESTATE_NOOP（未配置 MART_RESTATE_RULE —— 没有待重述的规则）'); return }

  const url = process.env.DATA_WAREHOUSE_URL
  if (!url) { console.error('MART_RESTATE_FAILED: 缺 DATA_WAREHOUSE_URL'); process.exit(2) }
  const { Pool } = (() => {
    for (const base of [import.meta.url, pathToFileURL(join(ROOT, 'apps/server/package.json')).href]) {
      try { return createRequire(base)('pg') } catch { /* next */ }
    }
    throw new Error('找不到 pg 模块')
  })()
  const pool = new Pool({ connectionString: url, statement_timeout: 60_000 })
  try {
    await ensureTable(pool)

    // ① 入队（幂等）：已有同名规则的行不重复生成。
    const chunks = monthChunks(cfg.from, cfg.until)
    await enqueueSteps(pool, cfg, chunks)
    // ② 上一轮若被部署重启打断，会留下 running：本 job 同一时刻只有一个实例 ⇒ 一律视作未完成。
    const stale = await pool.query(
      `update data.mart_restate_step set status = 'pending'
        where rule = $1 and status = 'running' and (started_at is null or started_at < now() - interval '30 minutes')`,
      [cfg.rule],
    )
    const { rows } = await pool.query(
      'select step_key, kind, model, chunk_from::text as chunk_from, chunk_to::text as chunk_to, status, attempts from data.mart_restate_step where rule = $1 order by kind desc, chunk_from',
      [cfg.rule],
    )
    const count = (/** @type {(r: any) => boolean} */ f) => rows.filter(f).length
    console.log(`${SCRIPT_NAME}: rule=${cfg.rule} model=${cfg.model} chunks=${chunks.length}`
      + ` refresh=${cfg.refresh || '(无)'} done=${count((/** @type {any} */ r) => r.status === 'done')}`
      + ` pending=${count((/** @type {any} */ r) => r.status === 'pending')} failed=${count((/** @type {any} */ r) => r.status === 'failed')}`
      + `${stale.rowCount ? ` 归队(被中断)=${stale.rowCount}` : ''}`)

    if (opts.dryRun) { console.log(`${SCRIPT_NAME}: --dry-run，不跑`); return }
    if (!inWindow(new Date(), cfg.windowUtc) && !opts.allowDaytime) {
      console.log(`MART_RESTATE_NOOP（不在夜间窗口 UTC ${cfg.windowUtc}；白天跑会与实时车道抢资源）`)
      return
    }

    // ③ 逐块推进，预算用尽即停。
    const deadline = Date.now() + cfg.budgetMs
    let ran = 0
    for (;;) {
      const cur = await pool.query(
        'select step_key, kind, model, chunk_from::text as chunk_from, chunk_to::text as chunk_to, status, attempts from data.mart_restate_step where rule = $1',
        [cfg.rule],
      )
      const step = nextStep(cur.rows, cfg.maxAttempts)
      if (!step) break
      if (ran >= opts.maxSteps) { console.log(`${SCRIPT_NAME}: 达到 --max-steps=${opts.maxSteps}，余下留到下一轮`); break }
      const remain = deadline - Date.now()
      if (remain < 60_000) { console.log(`${SCRIPT_NAME}: 本轮预算用尽，余下留到下一轮`); break }
      const timeout = Math.min(cfg.stepTimeoutMs, remain)
      const isRefresh = step.kind === STEP.REFRESH
      const bfFrom = isRefresh ? cfg.from : ymd(step.chunk_from)
      const bfTo = isRefresh ? cfg.until : ymd(step.chunk_to)
      await pool.query(
        `update data.mart_restate_step set status = 'running', attempts = attempts + 1,
                started_at = now(), finished_at = null where rule = $1 and step_key = $2`,
        [cfg.rule, step.step_key],
      )
      const env = {
        ...process.env,
        MATERIALIZE_SCOPE: 'backfill',
        MATERIALIZE_SELECT: step.model,
        MATERIALIZE_DBT_VARS: JSON.stringify({ bf_from: bfFrom, bf_to: bfTo }),
        ...(isRefresh ? { MATERIALIZE_FULL_REFRESH: '1' } : {}),
      }
      const t0 = Date.now()
      console.log(`── ${step.step_key} model=${step.model} bf=[${bfFrom}, ${bfTo})${isRefresh ? ' full-refresh' : ''} ──`)
      const r = spawnSync('sh', [join(ROOT, 'scripts/lemeng/materialize.sh')], {
        env, encoding: 'utf8', timeout, killSignal: 'SIGTERM',
      })
      if (r.stdout) process.stdout.write(r.stdout)
      if (r.stderr) process.stderr.write(r.stderr)
      const durS = Math.round((Date.now() - t0) / 1000)
      ran += 1
      const okRun = r.status === 0
      const tail = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
      const errLine = tail.split('\n').find((l) => /MATERIALIZE_FAILED/.test(l))
        ?? (r.signal ? `被超时终止（signal=${r.signal}，上限 ${Math.round(timeout / 1000)}s）` : null)
        ?? (r.error ? r.error.message : null)
      await pool.query(
        `update data.mart_restate_step set status = $3, finished_at = now(), last_error = $4
          where rule = $1 and step_key = $2`,
        [cfg.rule, step.step_key, okRun ? 'done' : 'failed', okRun ? null : String(errLine ?? `退出码 ${r.status}`).slice(0, 500)],
      )
      console.log(`MART_RESTATE_STEP step=${step.step_key} status=${okRun ? 'done' : 'failed'} dur=${durS}s`)
    }

    const fin = await pool.query(
      `select status, count(*)::int as n, coalesce(max(attempts), 0) as max_attempts
         from data.mart_restate_step where rule = $1 group by 1`, [cfg.rule],
    )
    const n = (/** @type {string} */ s) => Number((fin.rows.find((/** @type {any} */ r) => r.status === s) ?? {}).n ?? 0)
    const exhausted = fin.rows.some((/** @type {any} */ r) => r.status === 'failed' && Number(r.max_attempts) >= cfg.maxAttempts)
    console.log(`MART_RESTATE_SUMMARY rule=${cfg.rule} ran=${ran} done=${n('done')} pending=${n('pending')}`
      + ` failed=${n('failed')} running=${n('running')} exhausted=${exhausted}`)
    if (exhausted) {
      // 只投事实、不改判定（probe-emit 红线）；缺 OO 三元组时 emitProbe 自己跳过。
      await emitProbe({
        probe: 'mart_restate', check: `mart_restate:${cfg.rule}`, verdict: 'ERR', mode: 'hard',
        detail: `${cfg.rule} 有步骤重试用尽（failed=${n('failed')}）——历史重述停在半路，需人处理`,
      })
      process.exitCode = 1
    } else {
      console.log('MART_RESTATE_OK')
    }
  } catch (e) {
    console.error(`MART_RESTATE_FAILED: ${e instanceof Error ? e.message : String(e)}`)
    process.exitCode = 2
  } finally {
    await pool.end().catch(() => {})
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
