#!/usr/bin/env node
// source-day-fingerprint.mjs — 给「可变窗口」补上**测量**（时序方法论 §4 缺口①，issue #2972）
//
// ── 它解决什么 ────────────────────────────────────────────────────────────────
// 时序方法论第 ① 步要三个参数：发布滞后 / **可变窗口** / 节奏。发布滞后有 SLA 在测，
// 可变窗口一直只是 `phase-audit.mjs` 里**人写的声明**（而且 2026-11-28 核对发现 6 条里错了 4 条）。
//
// 更值钱的问题：**为什么 T-1/T-2 要整天重采？** 若只有 1% 的行会变，现在就是拿 100% 的成本
// 处理 1% 的变化。要回答它，先得能量化「一个已采过的营业日，之后还会变多少」。
//
// ── 为什么是「记录」而不是「回查」（设计决断）──────────────────────────────────
// 湖是**按日覆盖写**的，旧版本不保留 ⇒ 「首采 vs 次日重采」**事后无法比较**。
//   ① 重新调源 API 取一次再比：每个源一套探针参数，且不可回溯；
//   ② **从今天起把每天的指纹记下来**：零额外 API、可回溯、攒 N 天自然有对比。
// 本脚本走 ②：**只读湖、只写一张窄表**，不改任何采集/物化行为。
//
// ── 怎么读这张表 ──────────────────────────────────────────────────────────────
//   select s.source, s.bizday,
//          max(s.rows) filter (where s.observed_on = current_date - 1) as rows_yesterday,
//          max(s.rows) filter (where s.observed_on = current_date)     as rows_today
//     from data.source_day_fingerprint s
//    where s.bizday < current_date
//    group by 1,2 having count(*) > 1;
//   ⇒ rows 相同 = 这一天首采后**没再变**（该源可变窗口可缩短）；不同 = 变了 |Δ| 行。
//   ⚠️ 至少 2 个观测日才有意义；单日只是基线。
//
// 用法：DATA_WAREHOUSE_URL=… node scripts/lemeng/source-day-fingerprint.mjs [--dry-run] [--days N]

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { shanghaiDaysAgo } from '../lib/time-semantics.mjs'
import { emitProbe } from '../probe-emit.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const BUCKET = process.env.LEMENG_ZOS_BUCKET ?? 'shanhai-data'

/**
 * 要测的源。
 * `file` 是该源某账套某日的**精确对象**（已按 2026-11-28 实测的湖布局写死：
 * `inventory_snapshot/system_book=<b>/bizday=<YYYY-MM-DD>/chunk=all.parquet`）。
 * v1 只收一个源：它每小时重采 T-2、每天重采 T-3，是最激进的可变面；跑通攒够数据再加下一个。
 * `lagDays` 是该源的**发布滞后**（源端 D 日的快照在 D+lagDays 才拿得到）——观测窗口从它开始，
 * 否则每天都会对它 SKIP 一次「文件不存在」（2026-11-28 实测：inventory_snapshot 没有 T-1，
 * 因为源端 D+1 22:35 才发布，见正典 §7 #1079）。
 * @type {Array<{source: string, books: number[], lagDays: number, subject: string, file: (book: number, day: string) => string}>}
 */
export const SOURCES = [
  {
    source: 'inventory_snapshot',
    books: [3120, 64188],
    lagDays: 2,
    // 主体键：与 contracts/common/lemeng.inventory_snapshot.json 的 `subject` 一致（护栏测试比对，
    // 不在运行时读契约——脚本要能在没有仓的容器里跑，一致性靠机检保证）。
    subject: 'branch_num', // 源端 D+1 22:35 发布 ⇒ 采集主窗 T-2、兜底 T-3（#1079 实测）
    file: (book, day) => `s3://${BUCKET}/lemeng/inventory_snapshot/system_book=${book}/bizday=${day}/chunk=all.parquet`,
  },
]

/**
 * 观测窗口：T-lagDays .. T-(lagDays+n-1)。**起点必须按源的发布滞后**，否则会对着不存在的日子空转。
 * @param {number} n 观测几个营业日
 * @param {number} lagDays 该源的发布滞后（≥1；T-0 还在被写，指纹没意义）
 * @param {Date} [now]
 * @returns {string[]}
 */
export function observeDays(n = 3, lagDays = 1, now = new Date()) {
  const from = Math.max(1, lagDays)
  return Array.from({ length: n }, (_, i) => shanghaiDaysAgo(from + i, now))
}

/** 幂等建表：**观测日进主键**（同一天可被观测多次，历史保留）。 @param {any} pool */
export async function ensureTable(pool) {
  await pool.query(`
    create schema if not exists data;
    create table if not exists data.source_day_fingerprint (
      source       text        not null,
      system_book  integer     not null,
      bizday       date        not null,
      observed_on  date        not null,
      rows         bigint      not null check (rows >= 0),
      content_hash   text,
      subjects       bigint,
      subjects_hash  text,
      built_at     timestamptz not null default now(),
      primary key (source, system_book, bizday, observed_on)
    );
    -- 老表补列（幂等）：量「内容变没变」与「主体齐不齐」要它们
    alter table data.source_day_fingerprint add column if not exists content_hash  text;
    alter table data.source_day_fingerprint add column if not exists subjects      bigint;
    alter table data.source_day_fingerprint add column if not exists subjects_hash text;
    comment on table data.source_day_fingerprint is
      '可变窗口测量（时序方法论 §4）：同一 (源,账套,营业日) 在不同观测日的行数指纹；'
      'rows 变化 = 这天在首采后仍被重写。至少 2 个观测日才能下结论。';
  `)
}

/** @param {any} pool @param {string} file @returns {Promise<number>} 行数；读不到抛错 */
export async function rowsOf(pool, file) {
  const r = await pool.query(`select * from duckdb.query($$select count(*) n from read_parquet('${file}')$$)`)
  return Number(r.rows[0]?.n ?? -1)
}

/** 内容指纹要排除的「run 变量列」——它们每轮必变，算进去指纹就永远在变。 */
export const CONTENT_EXCLUDE = ['batch_id']

/**
 * 该文件真实有哪些列（按名排序）。
 *
 * ⚠️ 为什么不用 `columns(* exclude (…))`（2026-12-01 实测事故）：它在 pg_duckdb 的
 * `duckdb.query($$ … $$)` 查询字符串边界上**行为不确定**——同一个表达式，3120 三天算出
 * 同一个 hash（其实是 `md5('')`：`count(distinct c) = 1`、`md5(min(c)) = md5('')`），
 * 而 64188 三天算出的却各不相同。**不报错、只给恒定值** ⇒ 判据永远报「没变」。
 * 结论：任何可能静默降级的构造都不进判据路径；列清单显式取。
 *
 * @param {any} pool @param {string} file @returns {Promise<string[]>}
 */
export async function columnsOf(pool, file) {
  const r = await pool.query("select * from duckdb.query($$describe select * from read_parquet('" + file + "')$$)")
  return (r.rows ?? []).map((/** @type {any} */ x) => String(x.column_name ?? '')).filter(Boolean)
}

/**
 * 一次扫描同时拿三样东西（#2984 之后补两样，2026-12-01）：
 *   · rows           —— 行数（老的「可变窗口」判据）
 *   · contentHash    —— **业务列**内容指纹（排除 run 变量列）：行数不变、值变了也能看出来
 *   · subjects/hash  —— 主体集合大小与集合指纹（覆盖度判据：行数稳但门店换人时，只有集合能抓到）
 *
 * 三个设计要点，每条都对应一次真机教训：
 *   ① **显式列名 + 排序**：列序变了（加列/重写）不该被判成内容变化；顺序靠排序抹平。
 *   ② **可交换聚合 `bit_xor(hash(c))`**，不是 `string_agg`：后者要把整表拼成一个巨大字符串，
 *      小表没事、`retail_order_line` 那种百万行级会 OOM。`bit_xor` 恒定内存、与行序无关。
 *   ③ `subjects_hash` 仍用 `string_agg`——主体是**小基数**（门店级），与 ② 的风险不同量级。
 *
 * @param {any} pool @param {string} file @param {string} subject 主体键列（**来自契约声明**，不是这里猜的）
 * @param {string[]} [columns] 该文件的列名（已取过就传进来，省一次 describe）
 * @returns {Promise<{rows:number, contentHash:string, subjects:number, subjectsHash:string}>}
 */
export async function fingerprintOf(pool, file, subject, columns) {
  if (!/^[a-z][a-z0-9_]*$/.test(String(subject ?? ''))) {
    throw new Error(`主体键列名非法：${String(subject)}`)
  }
  const all = columns ?? (await columnsOf(pool, file))
  const keep = all.filter((/** @type {string} */ c) => !CONTENT_EXCLUDE.includes(c)).sort()
  if (keep.length === 0) throw new Error('内容指纹没有可用列（全被排除？）')
  const expr = keep.map((/** @type {string} */ c) => `cast("${c}" as varchar)`).join(", '|', ")
  const sql = `with base as (
      select concat_ws('|', ${expr}) as c,
             cast(${subject} as varchar) as s
        from read_parquet('${file}')
    )
    select count(*) as n,
           md5(cast(count(*) as varchar) || '|' || cast(bit_xor(hash(c)) as varchar)) as content_hash,
           count(distinct s) as subjects,
           md5(string_agg(distinct s, ',' order by s)) as subjects_hash
      from base`
  // ⚠️ 不能用模板字面量写 `$${sql}$$`——JS 会把它解析成「一个 $ + 插值 + 两个 $」，
  // 生成的 SQL 变成 `query($with base …$$)`，pg 直接报 syntax error at or near "$"
  // （2026-12-01 真机踩到：部署后整轮把所有格子打成 SOURCE_FP_BROKEN）。
  const r = await pool.query('select * from duckdb.query($$' + sql + '$$)')
  const row = r.rows[0] ?? {}
  return {
    rows: Number(row.n ?? -1),
    contentHash: String(row.content_hash ?? ''),
    subjects: Number(row.subjects ?? -1),
    subjectsHash: String(row.subjects_hash ?? ''),
  }
}

/**
 * 「这一格本来就不该有」还是「这次读坏了」——两者都走 SKIP，但**后果完全不同**：
 * 前者是正常的（源端还没发布 T-2），后者会在这条测量线上凿一个**永远补不回来的缺口**
 * （观测窗按 observed_on 走，过了那天就没有第二次机会）。2026-11-30 实测正是后者：
 * `bizday=2026-11-28` 报 `Unable to connect`，而文件明明在、4208 行。
 *
 * @param {string} message 错误文本
 * @returns {boolean} true = 文件确实还不存在（正常跳过）
 */
export function isNotPublished(message) {
  const m = String(message ?? '')
  // 只认「目标对象不存在」这几种形态；连不上/超时/权限一律按**故障**处理。
  return /\b404\b|Not Found|No files found|does not exist/i.test(m)
}

/** 瞬态故障的重试次数（1 次首发 + 2 次重试）。 */
export const ROWS_RETRIES = 3

/**
 * 带重试地取行数；用尽仍失败就把最后一次错误抛出去。
 * @param {any} pool @param {string} file @param {number} [attempts]
 * @param {(ms:number)=>Promise<void>} [sleep] 注入便于单测
 * @param {string} [subject] 主体键列（透传给 fingerprintOf）
 * @returns {Promise<{rows:number, contentHash:string, subjects:number, subjectsHash:string}>}
 */
export async function rowsOfWithRetry(pool, file, attempts = ROWS_RETRIES, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), subject = 'branch_num') {
  let last
  for (let i = 1; i <= attempts; i += 1) {
    try {
      // 列清单每次重试都重新取：文件可能是刚被重写的（新增列），缓存反而会错配列名。
      const cols = await columnsOf(pool, file)
      return await fingerprintOf(pool, file, subject, cols)
    } catch (e) {
      last = e
      if (i < attempts) await sleep(1000 * i)
    }
  }
  throw last
}

async function main() {
  const args = process.argv.slice(2)
  const dry = args.includes('--dry-run')
  const i = args.indexOf('--days')
  const days = i > -1 ? Number(args[i + 1]) : 3
  const url = process.env.DATA_WAREHOUSE_URL
  if (!url) { console.error('SOURCE_FP_FAILED: 缺 DATA_WAREHOUSE_URL'); process.exit(2) }

  const { Pool } = (() => {
    for (const base of [import.meta.url, pathToFileURL(join(ROOT, 'apps/server/package.json')).href]) {
      try { return createRequire(base)('pg') } catch { /* next */ }
    }
    throw new Error('找不到 pg 模块')
  })()
  const pool = new Pool({ connectionString: url, statement_timeout: 180_000 })
  const observedOn = shanghaiDaysAgo(0)
  let written = 0
  /** @type {string[]} 读坏了（不是「还没发布」）的格子 */
  const broken = []
  /** @type {Map<string, string[]>} source|book → 本轮各观测日的 content_hash */
  const hashesByKey = new Map()
  try {
    if (!dry) await ensureTable(pool)
    for (const s of SOURCES) {
      for (const book of s.books) {
        for (const day of observeDays(days, s.lagDays)) {
          const file = s.file(book, day)
          let fp
          try {
            fp = await rowsOfWithRetry(pool, file, ROWS_RETRIES, undefined, s.subject)
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e)
            const head = msg.split('\n')[0].slice(0, 120)
            if (isNotPublished(msg)) {
              console.log(`SOURCE_FP_SKIP source=${s.source} book=${book} bizday=${day} reason=未发布 ${head}`)
            } else {
              // 瞬态也不许静默：观测窗过了就补不回来（observed_on 是当天）。
              console.log(`SOURCE_FP_BROKEN source=${s.source} book=${book} bizday=${day} reason=${head}`)
              broken.push(`${s.source}/${book}/${day}`)
            }
            continue
          }
          if (fp.rows < 0) continue
          if (!dry) {
            await pool.query(
              `insert into data.source_day_fingerprint
                 (source, system_book, bizday, observed_on, rows, content_hash, subjects, subjects_hash)
               values ($1,$2,$3::date,$4::date,$5,$6,$7,$8)
               on conflict (source, system_book, bizday, observed_on)
               do update set rows = excluded.rows, content_hash = excluded.content_hash,
                             subjects = excluded.subjects, subjects_hash = excluded.subjects_hash,
                             built_at = now()`,
              [s.source, book, day, observedOn, fp.rows, fp.contentHash, fp.subjects, fp.subjectsHash],
            )
          }
          const k = `${s.source}|${book}`
          const arr = hashesByKey.get(k)
          if (arr) arr.push(fp.contentHash)
          else hashesByKey.set(k, [fp.contentHash])
          written += 1
          console.log(`SOURCE_FP source=${s.source} book=${book} bizday=${day} observed_on=${observedOn} rows=${fp.rows} subjects=${fp.subjects} hash=${fp.contentHash.slice(0, 8)} subj=${fp.subjectsHash.slice(0, 8)}`)
        }
      }
    }
  } finally {
    await pool.end().catch(() => {})
  }
  console.log(`SOURCE_FP_OK observed_on=${observedOn} written=${written} broken=${broken.length}`)

  // ── 计量器具自检（2026-12-01 加，因为刚被同类问题骗过一次）─────────────────────────
  // 正常数据的**多个不同营业日，内容不可能完全相同**。若同一 (源,账套) 下所有观测日的
  // content_hash 全等，只有两种解释：真的没变（极罕见，值得人看一眼），或者**仪器坏了**
  // （`columns(*)` 那次就是这样：三天都是 md5('')，判据永远报「没变」）。
  // 这条不需要知道正确值，只需要知道「不该这么巧」。
  if (!dry) {
    for (const [k, hs] of hashesByKey) {
      if (hs.length < 2) continue
      if (new Set(hs).size !== 1) continue
      console.log(`SOURCE_FP_CONSTANT key=${k} hash=${hs[0].slice(0, 8)} n=${hs.length}`)
      await emitProbe({
        probe: 'source_fp',
        check: 'source_fp_constant',
        verdict: 'ERR',
        detail: `${k} 的 ${hs.length} 个观测日 content_hash 全等（${hs[0].slice(0, 12)}）——要么真没变，要么指纹仪器失效`,
        mode: 'hard',
      })
    }
  }
  if (broken.length && !dry) {
    // 只投事实、不改退出码（probe-emit 红线）；缺 OO 三元组时 emitProbe 自己跳过。
    await emitProbe({
      probe: 'source_fp',
      check: 'source_fp_read',
      verdict: 'ERR',
      detail: `${observedOn} 读坏 ${broken.length} 格（缺口不可补）：${broken.slice(0, 6).join(', ')}${broken.length > 6 ? ' …' : ''}`,
      mode: 'hard',
    })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
