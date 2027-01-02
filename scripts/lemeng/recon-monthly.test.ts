// scripts/lemeng/recon-monthly.mjs 的端到端机检（#3230）。
//
// 钉的是「一天的慢不许放大成一个月的红」。2026-12-15 首跑：3120/11-08 的 run 被接受后在
// console 里排队 10 分钟，脚本 240s 判超时后立刻触发下一天 ⇒ 撞单飞 409 ⇒ 22 天连环「不可用」。
//
// 手法：起一个**假 console**（同管线单飞 409 + 可配置排队时长），用毫秒级时间旋钮把上一自然月
// 60 天真跑一遍，只看退出码与 stdout 契约（台账按这些字面量检索）。不连库、不出网、不碰真 console。
import { spawn } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const SCRIPT = fileURLToPath(new URL('./recon-monthly.mjs', import.meta.url))
const TOKEN = 't-test'

type Beh = 'ok' | 'busyAlways' | 'http500' | 'skip' | 'diff' | 'noRunId'
interface Run {
  book: string
  readyAt: number
  result: { status: string; error?: string }
}
interface FakeConsole {
  port: number
  triggers: Record<string, number>
  reset(o?: { queuedMs?: Record<string, number>; beh?: Record<string, Beh>; busyFirst?: Record<string, number> }): void
  close(): Promise<void>
}

const body = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let s = ''
    req.setEncoding('utf8')
    req.on('data', (c: string) => { s += c })
    req.on('end', () => resolve(s))
  })

function startFakeConsole(): Promise<FakeConsole> {
  let runs = new Map<string, Run>()
  let queuedMs: Record<string, number> = {}
  let beh: Record<string, Beh> = {}
  let busyLeft: Record<string, number> = {}
  let seq = 0
  const triggers: Record<string, number> = {}

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x')
    const m = /^\/(\d+)\/api\/run\/(async|status)$/.exec(url.pathname)
    if (!m) { res.statusCode = 404; res.end('{}'); return }
    const book = m[1]
    const json = (code: number, payload: unknown) => {
      res.statusCode = code
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(payload))
    }
    // 真机原文（2026-12-15 首跑）：同管线单飞 ⇒ 409
    const busy = () =>
      json(409, {
        error: 'lemeng.recon.preagg.backfill is already running in this workspace, so this run was refused rather than started beside it.',
      })
    const inFlight = () => [...runs.values()].some((r) => r.book === book && Date.now() < r.readyAt)

    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.statusCode = 401; res.end('{}'); return }

    if (m[2] === 'status') {
      const run = runs.get(url.searchParams.get('runId') ?? '')
      if (!run) { json(404, {}); return }
      // 被接受但还没轮到它 ⇒ 一直不是 finished（真机实测排了 10 分钟）
      json(200, Date.now() < run.readyAt ? { state: 'queued' } : { state: 'finished', result: run.result })
      return
    }

    const parsed = JSON.parse((await body(req)) || '{}') as { params?: { BIZDAY?: string } }
    const key = `${book}:${parsed.params?.BIZDAY ?? ''}`
    triggers[key] = (triggers[key] ?? 0) + 1
    if (inFlight() || beh[key] === 'busyAlways' || (busyLeft[key] ?? 0) > 0) {
      if (busyLeft[key]) busyLeft[key] -= 1
      await busy()
      return
    }
    if (beh[key] === 'http500') { json(500, { error: 'boom' }); return }
    if (beh[key] === 'noRunId') { json(200, {}); return }
    const runId = `r-${++seq}`
    runs.set(runId, {
      book,
      readyAt: Date.now() + (queuedMs[key] ?? 0),
      result: beh[key] === 'skip' ? { status: 'error', error: 'lake_unavailable: 天文件未封版' }
        : beh[key] === 'diff' ? { status: 'error', error: 'diff 12.00 > tol' }
        : { status: 'ok' },
    })
    json(200, { runId })
  }

  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => { void handle(req, res).catch(() => { res.statusCode = 500; res.end('{}') }) })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') { server.close(); reject(new Error('no port')); return }
      resolve({
        port: addr.port,
        triggers,
        reset(o = {}) {
          runs = new Map()
          queuedMs = o.queuedMs ?? {}
          beh = o.beh ?? {}
          busyLeft = { ...(o.busyFirst ?? {}) }
          for (const k of Object.keys(triggers)) delete triggers[k]
        },
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

interface Outcome { code: number | null; out: string; err: string }

function runMonthly(env: Record<string, string>): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT], { env: { ...process.env, ...env } })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c: string) => { out += c })
    child.stderr.on('data', (c: string) => { err += c })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, out, err }))
  })
}

/** 上一自然月的标签（与脚本同算法：上海日历日）；只用来拼用例里的日期键 */
function prevLabel(): string {
  const now = new Date(Date.now() + 8 * 3600 * 1000)
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth()
  return m === 0 ? `${y - 1}-12` : `${y}-${String(m).padStart(2, '0')}`
}

describe('recon-monthly · 端到端（假 console，毫秒级时间旋钮）', () => {
  let fake: FakeConsole
  const label = prevLabel()
  const d = (n: number) => `${label}-${String(n).padStart(2, '0')}`
  // 上一自然月的天数（脚本同算法）：测试断言不能写死 60——11 月 30 天、12 月 31 天，
  // 跨年后「上月」变成 12 月就会多出两天（2027-01-02 实测，CI 在此红）。
  const daysInPrevMonth = new Date(Date.UTC(
    Number(label.slice(0, 4)), Number(label.slice(5, 7)), 0,
  )).getUTCDate()
  const total = daysInPrevMonth * 2
  const env = (extra: Record<string, string> = {}) => ({
    DUCKLE_TOKEN: TOKEN,
    CONSOLE_3120_URL: `http://127.0.0.1:${fake.port}/3120`,
    CONSOLE_64188_URL: `http://127.0.0.1:${fake.port}/64188`,
    RECON_MONTHLY_POLL_MS: '10',
    RECON_MONTHLY_BUSY_WAIT_MS: '10',
    ...extra,
  })

  beforeAll(async () => { fake = await startFakeConsole() })
  afterAll(async () => { await fake.close() })

  it(`基线：两账套 × 上月逐日全部 OK ⇒ 退出 0、RECON_MONTHLY_OK、pass=${total}`, async () => {
    fake.reset()
    const r = await runMonthly(env())
    expect(r.code).toBe(0)
    expect(r.out).toContain(`RECON_MONTHLY_OK month=${label} pass=${total} skip=none`)
    expect(r.out).toMatch(new RegExp(`"checked":${total},"pass":${total},"skip":0,"fail":0,"unavailable":0`))
    expect(Object.values(fake.triggers).reduce((a, b) => a + b, 0)).toBe(total)
    // pass 行平时不带明细（台账行形不变）
    expect(r.out.startsWith(`OK   3120 ${d(1)}\n`)).toBe(true)
  })

  it('★ 被接受但排队很久的 run ⇒ 等到它完成（pass），不判超时', async () => {
    fake.reset({ queuedMs: { [`3120:${d(8)}`]: 150 } })
    const r = await runMonthly(env({ RECON_MONTHLY_RUN_TIMEOUT_MS: '900' }))
    expect(r.code).toBe(0)
    expect(r.out).toContain(`"pass":${total},"skip":0,"fail":0,"unavailable":0`)
    expect(r.out).not.toContain('超时')
  })

  it('★ 真机事故形状：一天排队超时 ⇒ **只红这一天**；下一天撞 409 时等锁，不再 22 天连环不可用', async () => {
    fake.reset({ queuedMs: { [`3120:${d(8)}`]: 500 } })
    const r = await runMonthly(env({ RECON_MONTHLY_RUN_TIMEOUT_MS: '150' }))
    // 旧脚本在同一份假 console 上的形状：unavailable=23（11-08 超时 + 11-09..11-30 全是 HTTP 409）
    expect(r.code).toBe(2)
    expect(r.out).toContain(`"pass":${total - 1},"skip":0,"fail":0,"unavailable":1`)
    expect(r.out).toContain(`N/A  3120 ${d(8)} 超时（150ms）run=`)
    expect(r.out).toMatch(new RegExp(`^OK   3120 ${d(9)} run=r-\\d+ 等锁[1-9]\\d*次$`, 'm'))
    expect(r.out).not.toContain('HTTP 409') // 等到了锁 ⇒ 没有一天以 409 收场
    expect(r.out).toContain(`RECON_MONTHLY_UNAVAILABLE month=${label} list=3120:${d(8)}`)
  })

  it('409 一直不放（别的 run 占着管线）⇒ 等满次数才判 unavailable，明细写明等了几次', async () => {
    fake.reset({ beh: { [`3120:${d(5)}`]: 'busyAlways' } })
    const r = await runMonthly(env({ RECON_MONTHLY_BUSY_MAX_WAITS: '4' }))
    expect(r.code).toBe(2)
    expect(r.out).toContain(`N/A  3120 ${d(5)} trigger 失败（已等锁 4 次）：Error: HTTP 409:`)
    expect(fake.triggers[`3120:${d(5)}`]).toBe(5) // 首发 + 4 次重试
    expect(r.out).toContain(`"pass":${total - 1},"skip":0,"fail":0,"unavailable":1`)
  })

  it('触发先撞两次 409 再被接受 ⇒ 这一天照样 pass，行里留下「等锁2次」', async () => {
    fake.reset({ busyFirst: { [`64188:${d(3)}`]: 2 } })
    const r = await runMonthly(env())
    expect(r.code).toBe(0)
    expect(r.out).toMatch(new RegExp(`^OK   64188 ${d(3)} run=r-\\d+ 等锁2次$`, 'm'))
    expect(fake.triggers[`64188:${d(3)}`]).toBe(3)
  })

  it('非 409 的触发失败（500）不重试：立刻 unavailable', async () => {
    fake.reset({ beh: { [`3120:${d(5)}`]: 'http500' } })
    const r = await runMonthly(env())
    expect(r.code).toBe(2)
    expect(fake.triggers[`3120:${d(5)}`]).toBe(1)
    expect(r.out).toContain(`N/A  3120 ${d(5)} trigger 失败：Error: HTTP 500: {"error":"boom"}`)
  })

  it('依赖不可用（lake_unavailable）= 合法空窗 ⇒ skip、不判红', async () => {
    fake.reset({ beh: { [`3120:${d(5)}`]: 'skip' } })
    const r = await runMonthly(env())
    expect(r.code).toBe(0)
    expect(r.out).toContain(`SKIP 3120 ${d(5)} lake_unavailable`)
    expect(r.out).toContain(`RECON_MONTHLY_OK month=${label} pass=${total - 1} skip=3120:${d(5)}`)
  })

  it('有差异 ⇒ 退出 1，RECON_MONTHLY_FAILED 点名账套与日期', async () => {
    fake.reset({ beh: { [`64188:${d(5)}`]: 'diff' } })
    const r = await runMonthly(env())
    expect(r.code).toBe(1)
    expect(r.out).toContain(`FAIL 64188 ${d(5)} diff 12.00 > tol`)
    expect(r.out).toContain(`RECON_MONTHLY_FAILED month=${label} diff=64188:${d(5)}`)
  })

  it('DUCKLE_TOKEN 未注入 ⇒ 退出 2，不起任何触发', async () => {
    fake.reset()
    const r = await runMonthly(env({ DUCKLE_TOKEN: '' }))
    expect(r.code).toBe(2)
    expect(r.err).toContain('RECON_MONTHLY_FAILED: DUCKLE_TOKEN 未注入')
    expect(Object.keys(fake.triggers)).toHaveLength(0)
  })

  it('每条请求都带 Bearer 令牌（令牌不对时假 console 回 401 ⇒ 会全月 unavailable）', async () => {
    fake.reset()
    const r = await runMonthly(env())
    expect(r.code).toBe(0)
  })
})
