#!/usr/bin/env node
// scripts/lemeng/recon-monthly.mjs — 月度口径对账（#2728）：上一自然月逐日 × 两账套。
//
// 为什么在这里（平台 scheduler）而不是 openship：业务定时一律进平台（deploy/jobs.md §1）。
// 本脚本**不实现对账口径**：它只调两个 console 的现成管线 `lemeng.recon.preagg.backfill`
// （§1.4 第三层独立通道：湖内口径净额 vs 网关预聚合端点），口径实现只在 dbt 里那一份。
//
// 环境（worker 容器已有）：DUCKLE_TOKEN（三个容器同一份）、console 服务名可达。
// 账套 → console 的映射写死在本文件（两个账套固定一机）。
//
// 退出码：0 全部通过或有可解释的跳过；1 存在「判据破」（有差异）；2 配置/依赖不可用。
// stdout：末行 `RECON_MONTHLY_{OK,FAILED,UNAVAILABLE}` 摘要，供台账检索。
//
// ⚠️ 等待语义（#3230，2026-12-15 首跑教训）：一天的 run **被接受 ≠ 立刻开跑**。
// 真机实测 3120/11-08：run_id 的时间是 04:02:15Z（触发时刻），子管线 04:12:20Z 才 started
// —— 在 console 里排了 10 分 5 秒，真跑只用 2.2s。旧脚本单日只等 240s：
//   ① 把「还在排队」判成超时；② 紧接着触发下一天 ⇒ 撞上「同管线仍在运行」的 409 ⇒
//   ③ 之后 22 天在同一秒内全部 409。一天的慢被放大成 23 天「不可用」。
// console 的单飞拒绝是对的，错在调用方不等它。所以：
//   · 单日等待上限 15 分钟（job 自身的 3600s 超时仍是硬顶）；
//   · 触发遇 409 ⇒ 等待后重试，等满才判 unavailable，并在明细里写明等了几次。

const TOKEN = process.env.DUCKLE_TOKEN ?? ''
/** @type {{ book: string, base: string }[]} */
const CONSOLES = [
  { book: '3120', base: process.env.CONSOLE_3120_URL ?? 'http://lemeng-console-3120:18080' },
  { book: '64188', base: process.env.CONSOLE_64188_URL ?? 'http://lemeng-console-64188:18081' },
]
const PIPELINE = 'pipelines/lemeng.recon.preagg.backfill.json'
// 时间旋钮全部可由 env 覆盖：测试用假 console + 毫秒级取值跑完 60 天；生产一律走默认值。
const POLL_MS = Number(process.env.RECON_MONTHLY_POLL_MS ?? 3000)
const PER_RUN_TIMEOUT_MS = Number(process.env.RECON_MONTHLY_RUN_TIMEOUT_MS ?? 900_000)
const BUSY_WAIT_MS = Number(process.env.RECON_MONTHLY_BUSY_WAIT_MS ?? 5000)
const BUSY_MAX_WAITS = Number(process.env.RECON_MONTHLY_BUSY_MAX_WAITS ?? 60)
/** console 对「同管线仍在运行」的拒绝码（真机原文：is already running in this workspace） */
const BUSY_STATUS = 409

/** @param {number} ms @returns {Promise<void>} */
function sleep(ms) {
  return new Promise((/** @type {() => void} */ (resolve) => {
    setTimeout(resolve, ms)
  }))
}

function shanghaiNow() {
  // 只用来取「当前是哪一年哪一月」，不参与口径计算
  return new Date(Date.now() + 8 * 3600 * 1000)
}

/**
 * 上一个月：{ label: 'YYYY-MM', days: ['YYYY-MM-DD', ...] }
 * @param {Date} [now] 已加过 +8h 的「上海现在」
 * @returns {{ label: string, days: string[] }}
 */
function previousMonth(now = shanghaiNow()) {
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth() // 0-based
  const py = m === 0 ? y - 1 : y
  const pm = m === 0 ? 12 : m
  const daysInMonth = new Date(Date.UTC(py, pm, 0)).getUTCDate()
  const days = Array.from({ length: daysInMonth }, (_, i) => {
    const d = String(i + 1).padStart(2, '0')
    return `${py}-${String(pm).padStart(2, '0')}-${d}`
  })
  return { label: `${py}-${String(pm).padStart(2, '0')}`, days }
}

/** HTTP 非 2xx ⇒ 带 `status` 的 Error。message 与旧版逐字同形（台账检索不受影响）。 */
/** @param {number} status @param {string} body */
function httpError(status, body) {
  return Object.assign(new Error(`HTTP ${status}: ${body.slice(0, 300)}`), { status })
}

/** @param {string} url @param {unknown} body @returns {Promise<any>} */
async function postJson(url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  })
  const text = await r.text()
  if (!r.ok) throw httpError(r.status, text)
  return JSON.parse(text)
}

/** @param {string} url @returns {Promise<any>} */
async function getJson(url) {
  const r = await fetch(url, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    signal: AbortSignal.timeout(30_000),
  })
  const text = await r.text()
  if (!r.ok) throw httpError(r.status, text)
  return JSON.parse(text)
}

/** @param {unknown} e @returns {number} 错误上的 HTTP 状态码；没有则 0 */
function statusOf(e) {
  return typeof e === 'object' && e !== null && 'status' in e && typeof e.status === 'number' ? e.status : 0
}

/**
 * 触发一天的管线并等它跑完。
 * verdict：pass / skip（依赖不可用 = 合法空窗）/ fail（判据破）/ unavailable（配置或依赖不可用）。
 * @param {string} consoleBase
 * @param {string} day
 * @returns {Promise<{ verdict: 'pass' | 'skip' | 'fail' | 'unavailable', detail: string }>}
 */
async function runOneDay(consoleBase, day) {
  /** @type {any} */
  let j = {}
  /** @type {string|undefined} */
  let runId
  let busyWaits = 0
  for (;;) {
    try {
      j = await postJson(`${consoleBase}/api/run/async`, { file: PIPELINE, params: { BIZDAY: day } })
      runId = j.runId
      break
    } catch (e) {
      // 409 = 这条管线在该 workspace 里还在跑（上一日的 run 没收尾 / 别的 job 正在触发）：等它，不是失败。
      // 非 409 不重试（凭据错、管线不存在……重试也一样）。
      if (statusOf(e) === BUSY_STATUS && busyWaits < BUSY_MAX_WAITS) {
        busyWaits += 1
        await sleep(BUSY_WAIT_MS)
        continue
      }
      return {
        verdict: 'unavailable',
        detail: `trigger 失败${busyWaits > 0 ? `（已等锁 ${busyWaits} 次）` : ''}：${String(e).slice(0, 200)}`,
      }
    }
  }
  const waited = busyWaits > 0 ? ` 等锁${busyWaits}次` : ''
  if (!runId) return { verdict: 'fail', detail: `trigger 未返回 runId：${JSON.stringify(j).slice(0, 200)}` }

  // 等待上限从「run 被接受」起算，等锁的时间不占它（两段各有各的上限）
  const started = Date.now()
  /** @type {any} */
  let st = {}
  while (Date.now() - started < PER_RUN_TIMEOUT_MS) {
    await sleep(POLL_MS)
    try {
      st = await getJson(`${consoleBase}/api/run/status?runId=${encodeURIComponent(runId)}`)
    } catch (e) {
      return { verdict: 'unavailable', detail: `轮询失败：${String(e).slice(0, 200)}` }
    }
    if (st.state === 'finished') break
  }
  // 等满上限仍未收尾：**只判这一天**。下一天的触发若撞 409，由上面的等锁重试接住，不再连环判红。
  if (st.state !== 'finished') {
    return { verdict: 'unavailable', detail: `超时（${PER_RUN_TIMEOUT_MS}ms）run=${runId}${waited}` }
  }

  const res = st.result ?? {}
  if (res.status === 'ok') return { verdict: 'pass', detail: `run=${runId}${waited}` }

  const err = String(res.error ?? '')
  // 依赖不可用 = 合法空窗（该日零销 / 天文件尚未封版）：记 skip，不判红（与 /opt 脚本退出码 3 同义）
  if (/lake_unavailable|query returned 0 records|依赖不可用/i.test(err)) {
    return { verdict: 'skip', detail: err.slice(0, 160) }
  }
  return { verdict: 'fail', detail: err.slice(0, 300) }
}

async function main() {
  if (!TOKEN) {
    console.error('RECON_MONTHLY_FAILED: DUCKLE_TOKEN 未注入')
    process.exit(2)
  }
  const { label, days } = previousMonth()
  const startedAt = Date.now()
  /** @type {{pass: any[], skip: any[], fail: any[], unavailable: any[]}} */
  const results = { pass: [], skip: [], fail: [], unavailable: [] }
  /** @type {Record<string, any[]>} */
  const buckets = results

  for (const { book, base } of CONSOLES) {
    for (const day of days) {
      const { verdict, detail } = await runOneDay(base, day)
      buckets[verdict].push({ book, day, detail })
      const tag = { pass: 'OK  ', skip: 'SKIP', fail: 'FAIL', unavailable: 'N/A ' }[verdict]
      // pass 行平时不带明细；等过锁的带上（那一天确实慢了，留痕给人看）
      const shown = verdict === 'pass' ? (detail.includes(' 等锁') ? ` ${detail}` : '') : ` ${detail}`
      console.log(`${tag} ${book} ${day}${shown}`)
    }
  }

  const secs = Math.round((Date.now() - startedAt) / 1000)
  console.log(
    JSON.stringify({
      month: label,
      days: days.length,
      books: CONSOLES.length,
      checked: results.pass.length + results.skip.length + results.fail.length + results.unavailable.length,
      pass: results.pass.length,
      skip: results.skip.length,
      fail: results.fail.length,
      unavailable: results.unavailable.length,
      secs,
    }),
  )

  if (results.fail.length > 0) {
    const list = results.fail.map((x) => `${x.book}:${x.day}`).join(' ')
    console.log(`RECON_MONTHLY_FAILED month=${label} diff=${list}`)
    process.exit(1)
  }
  if (results.unavailable.length > 0) {
    const list = results.unavailable.map((x) => `${x.book}:${x.day}`).join(' ')
    console.log(`RECON_MONTHLY_UNAVAILABLE month=${label} list=${list}`)
    process.exit(2)
  }
  const skipList = results.skip.map((x) => `${x.book}:${x.day}`).join(' ') || 'none'
  console.log(`RECON_MONTHLY_OK month=${label} pass=${results.pass.length} skip=${skipList}`)
}

main().catch((e) => {
  console.error(`RECON_MONTHLY_FAILED: 未预期异常 ${String(e).slice(0, 300)}`)
  process.exit(2)
})
