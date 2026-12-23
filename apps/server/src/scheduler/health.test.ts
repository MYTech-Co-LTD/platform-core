import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { runMigrations } from '../migrate'
import { jobHealth } from './health'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip
const dir = fileURLToPath(new URL('../migrations', import.meta.url))

/** 夹具前缀。job_run 对 job_schedule 有外键（无级联）⇒ 清理先删运行行。 */
const PREFIX = 'jobtest-health:'

describePg('jobHealth', () => {
  let pool: Pool

  beforeAll(async () => {
    pool = new Pool({ connectionString: dbUrl })
    await runMigrations(pool, 'platform', dir)
  })

  afterAll(async () => {
    await clearFixtures()
    await pool.end()
  })

  beforeEach(async () => {
    await clearFixtures()
    // 默认把心跳置为新鲜；心跳类用例自己改。
    await pool.query(
      `insert into platform.job_heartbeat(id,beat_at) values ('scheduler',now())
       on conflict (id) do update set beat_at = excluded.beat_at`,
    )
  })

  async function clearFixtures(): Promise<void> {
    await pool.query(
      `delete from platform.job_run where schedule_id in
         (select id from platform.job_schedule where key like $1)`,
      [`${PREFIX}%`],
    )
    await pool.query('delete from platform.job_schedule where key like $1', [`${PREFIX}%`])
  }

  async function insertSchedule(o: {
    key: string
    enabled?: boolean
    source?: 'system' | 'agent'
    intervalSecs?: number
    updatedAt?: Date
    nextRunAt?: Date | null
    /** cron 与 intervalSecs 必须自洽：判据②按 cron 算「第一个该跑的时点」（#2417）。 */
    cron?: string
  }): Promise<number> {
    const { rows } = await pool.query<{ id: string }>(
      `insert into platform.job_schedule
         (key,cron,timezone,source,enabled,next_run_at,timeout_ms,max_attempts,
          expected_interval_secs,updated_at)
       values ($1,$7,'UTC',$2,$3,$4,1000,1,$5,$6) returning id`,
      [o.key, o.source ?? 'system', o.enabled ?? true, o.nextRunAt ?? null,
        o.intervalSecs ?? 60, o.updatedAt ?? new Date(), o.cron ?? '* * * * *'],
    )
    return Number(rows[0].id)
  }

  async function insertRun(scheduleId: number, key: string, status: string, startedAt: Date): Promise<void> {
    await pool.query(
      `insert into platform.job_run
         (schedule_id,key,occurrence,trigger,status,started_at,finished_at)
       values ($1,$2,$3,'schedule',$4,$5,$5)`,
      [scheduleId, key, startedAt, status, startedAt],
    )
  }

  const minutesAgo = (n: number): Date => new Date(Date.now() - n * 60_000)

  /** 只断言本夹具自己的 reason：共享库里别的失败排班不影响本文件的「不红」用例。 */
  const prefixReasons = (h: { reasons: string[] }): string[] =>
    h.reasons.filter((r) => r.includes(PREFIX))

  it('心跳新鲜 + 本前缀无排班 ⇒ 本前缀无 reason', async () => {
    const h = await jobHealth(pool, new Date())
    expect(h.reasons.filter((r) => r.includes('心跳'))).toEqual([])
    expect(prefixReasons(h)).toEqual([])
  })

  it('★ 心跳陈旧 > 2 分钟 ⇒ 红', async () => {
    await pool.query(
      "update platform.job_heartbeat set beat_at = now() - interval '3 minutes' where id='scheduler'",
    )
    const h = await jobHealth(pool, new Date())
    expect(h.ok).toBe(false)
    expect(h.reasons.join()).toContain('心跳')
  })

  it('★ 从未心跳（行不存在）⇒ 红', async () => {
    await pool.query("delete from platform.job_heartbeat where id='scheduler'")
    const h = await jobHealth(pool, new Date())
    expect(h.ok).toBe(false)
    expect(h.reasons.join()).toContain('心跳')
    expect(h.reasons.join()).toContain('从未写入')
  })

  it('★ 从未成功且超期（无运行，updated_at 已过宽限）⇒ 红', async () => {
    await insertSchedule({
      key: `${PREFIX}overdue`, intervalSecs: 60, updatedAt: minutesAgo(60),
    })
    const h = await jobHealth(pool, new Date())
    expect(h.ok).toBe(false)
    expect(prefixReasons(h).join()).toContain(`${PREFIX}overdue`)
    expect(prefixReasons(h).join()).toContain('没有成功运行')
  })

  it('★ 排空期不看判据②（有意不跑 ≠ 该跑没跑；#2574）', async () => {
    await insertSchedule({
      key: `${PREFIX}draining`, intervalSecs: 60, updatedAt: minutesAgo(60),
    })
    // 同一夹具：不排空 ⇒ 红；排空 ⇒ 不红（判据①心跳仍照判）。
    const before = await jobHealth(pool, new Date())
    expect(prefixReasons(before).join()).toContain(`${PREFIX}draining`)
    const during = await jobHealth(pool, new Date(), { draining: true })
    expect(prefixReasons(during)).toEqual([])
  })

  it('★ 刚启用未超期（无运行，updated_at 是现在）⇒ 不红（宽限）', async () => {
    await insertSchedule({ key: `${PREFIX}fresh`, intervalSecs: 60 })
    const h = await jobHealth(pool, new Date())
    expect(prefixReasons(h)).toEqual([])
  })

  it('★ 连续 3 次失败 ⇒ 红', async () => {
    const id = await insertSchedule({ key: `${PREFIX}failing`, intervalSecs: 3600 })
    // 间隔 2h 内、刚跑过几次 ⇒ 判据 ② 不触发，红的唯一来源是 ③。
    await insertRun(id, `${PREFIX}failing`, 'failed', minutesAgo(3))
    await insertRun(id, `${PREFIX}failing`, 'timeout', minutesAgo(2))
    await insertRun(id, `${PREFIX}failing`, 'failed', minutesAgo(1))
    const h = await jobHealth(pool, new Date())
    expect(h.ok).toBe(false)
    expect(prefixReasons(h).join()).toContain(`${PREFIX}failing`)
    expect(prefixReasons(h).join()).toContain('最近 3 次')
  })

  it('★ 最近 3 次里有 ok ⇒ 不红', async () => {
    const id = await insertSchedule({ key: `${PREFIX}flaky`, intervalSecs: 3600 })
    await insertRun(id, `${PREFIX}flaky`, 'failed', minutesAgo(4))
    await insertRun(id, `${PREFIX}flaky`, 'failed', minutesAgo(3))
    await insertRun(id, `${PREFIX}flaky`, 'ok', minutesAgo(2))
    const h = await jobHealth(pool, new Date())
    expect(prefixReasons(h)).toEqual([])
  })

  it('★ 最近 3 次含 running/queued ⇒ 稀释连败、不红（非终态不参与连败）', async () => {
    const id = await insertSchedule({ key: `${PREFIX}diluted`, intervalSecs: 3600 })
    await insertRun(id, `${PREFIX}diluted`, 'failed', minutesAgo(3))
    await insertRun(id, `${PREFIX}diluted`, 'failed', minutesAgo(2))
    await insertRun(id, `${PREFIX}diluted`, 'running', minutesAgo(1))
    const h = await jobHealth(pool, new Date())
    expect(prefixReasons(h)).toEqual([])
  })

  it('★ 曾成功但最后一次 ok 已超窗，最近刚失败过也红（不给「从未成功」宽限）', async () => {
    const id = await insertSchedule({ key: `${PREFIX}stale-ok`, intervalSecs: 60, updatedAt: minutesAgo(120) })
    await insertRun(id, `${PREFIX}stale-ok`, 'ok', minutesAgo(60)) // 2×60s 早已过
    await insertRun(id, `${PREFIX}stale-ok`, 'failed', minutesAgo(1)) // 最近有运行，但不是 ok
    const h = await jobHealth(pool, new Date())
    expect(h.ok).toBe(false)
    expect(prefixReasons(h).join()).toContain(`${PREFIX}stale-ok`)
    expect(prefixReasons(h).join()).toContain('没有成功运行')
  })

  it('★ 未启用的排班不参与判定（即便超期 + 连续失败）', async () => {
    const id = await insertSchedule({
      key: `${PREFIX}disabled`, enabled: false, intervalSecs: 60, updatedAt: minutesAgo(120),
    })
    await insertRun(id, `${PREFIX}disabled`, 'failed', minutesAgo(3))
    await insertRun(id, `${PREFIX}disabled`, 'failed', minutesAgo(2))
    await insertRun(id, `${PREFIX}disabled`, 'failed', minutesAgo(1))
    const h = await jobHealth(pool, new Date())
    expect(prefixReasons(h)).toEqual([])
  })

  it('★ source=agent 的 enabled 排班超期同样判红（判据②覆盖所有 enabled）', async () => {
    await insertSchedule({
      key: `${PREFIX}agent-overdue`, source: 'agent', intervalSecs: 60, updatedAt: minutesAgo(60),
    })
    const h = await jobHealth(pool, new Date())
    expect(h.ok).toBe(false)
    expect(prefixReasons(h).join()).toContain(`${PREFIX}agent-overdue`)
    expect(prefixReasons(h).join()).toContain('没有成功运行')
  })

  it('★ cron 窗口外不算漏跑（夜班 503 的回归，#2417）', async () => {
    // 年度 cron：上次活动之后的下一次触发永远在未来 ⇒ 无论当前墙钟几点都不该判红。
    await insertSchedule({
      key: `${PREFIX}off-window`, cron: '0 0 1 1 *', intervalSecs: 60,
    })
    const h = await jobHealth(pool, new Date())
    expect(prefixReasons(h)).toEqual([])
  })

  it('★ cron 窗口内漏跑仍判红（cron-aware 不放松真漏跑）', async () => {
    const id = await insertSchedule({
      key: `${PREFIX}daily-missed`, cron: '0 0 * * *', intervalSecs: 3600,
    })
    // 30h 前有过 ok；此后第一次该跑（某个 00:00）至少已过 6h > 2×1h。
    await insertRun(id, `${PREFIX}daily-missed`, 'ok', minutesAgo(60 * 30))
    const h = await jobHealth(pool, new Date())
    expect(h.ok).toBe(false)
    expect(prefixReasons(h).join()).toContain(`${PREFIX}daily-missed`)
    expect(prefixReasons(h).join()).toContain('没有成功运行')
  })

  it('★ cron 非法 ⇒ 判红（健康面不可观测，fail-closed）', async () => {
    await insertSchedule({ key: `${PREFIX}bad-cron`, cron: 'nope' })
    const h = await jobHealth(pool, new Date())
    expect(h.ok).toBe(false)
    expect(prefixReasons(h).join()).toContain(`${PREFIX}bad-cron`)
    expect(prefixReasons(h).join()).toContain('cron 算不出下一次触发')
  })

  it('★ 数据面 dbt 排班（data.dbt*）持续失败但仍在调度 ⇒ 判据②不判红（活动起点=最后运行）', async () => {
    const key = 'data.dbt_audit_healthtest'
    try {
      const { rows } = await pool.query<{ id: string }>(
        `insert into platform.job_schedule
           (key,cron,timezone,source,enabled,next_run_at,timeout_ms,max_attempts,
            expected_interval_secs,updated_at)
         values ($1,'*/5 * * * *','UTC','system',true,now(),1000,1,300,now())
         returning id`,
        [key],
      )
      const id = Number(rows[0].id)
      await insertRun(id, key, 'ok', minutesAgo(180))
      await insertRun(id, key, 'failed', minutesAgo(1))
      const h = await jobHealth(pool, new Date())
      expect(h.reasons.filter((r) => r.includes(key))).toEqual([])
    } finally {
      await pool.query(
        'delete from platform.job_run where schedule_id in (select id from platform.job_schedule where key=$1)',
        [key],
      )
      await pool.query('delete from platform.job_schedule where key=$1', [key])
    }
  })

  it('★ 数据面 dbt 排班（data.dbt*）真停了（最后活动也超窗）仍判红：cron-aware 没放松', async () => {
    const key = 'data.dbt_audit_healthtest_stale'
    try {
      const { rows } = await pool.query<{ id: string }>(
        `insert into platform.job_schedule
           (key,cron,timezone,source,enabled,next_run_at,timeout_ms,max_attempts,
            expected_interval_secs,updated_at)
         values ($1,'*/5 * * * *','UTC','system',true,now(),1000,1,300,now())
         returning id`,
        [key],
      )
      const id = Number(rows[0].id)
      await insertRun(id, key, 'ok', minutesAgo(240))
      await insertRun(id, key, 'failed', minutesAgo(60))
      const h = await jobHealth(pool, new Date())
      expect(h.reasons.join()).toContain(key)
      expect(h.reasons.join()).toContain('没有成功运行')
    } finally {
      await pool.query(
        'delete from platform.job_run where schedule_id in (select id from platform.job_schedule where key=$1)',
        [key],
      )
      await pool.query('delete from platform.job_schedule where key=$1', [key])
    }
  })

  it('★ 数据面 dbt 排班（data.dbt*）连续失败不计入健康：exit 1 是数据问题，不是调度故障', async () => {
    // 2026-11-18（#2484）：曾只排除 data.dbt_audit*。hourly 因 worker 崩溃被收成 timeout 后，
    // 连续 3 次把 worker 判 503 ⇒ 容器 unhealthy ⇒ 重启 ⇒ 长任务再被杀 = 死循环。
    // 口径改为整族排除：数据面失败走 jobs.job.failed + run 台账 + data.monitor。
    const key = 'data.dbt_hourly_healthtest'
    try {
      const { rows } = await pool.query<{ id: string }>(
        `insert into platform.job_schedule
           (key,cron,timezone,source,enabled,next_run_at,timeout_ms,max_attempts,
            expected_interval_secs,updated_at)
         values ($1,'30 3 * * *','UTC','system',true,now() + interval '1 day',1000,1,86400,now())
         returning id`,
        [key],
      )
      const id = Number(rows[0].id)
      for (let i = 3; i >= 1; i--) await insertRun(id, key, 'failed', minutesAgo(i))
      const h = await jobHealth(pool, new Date())
      expect(h.reasons.filter((r) => r.includes(key))).toEqual([])
      await pool.query('delete from platform.job_run where schedule_id=$1', [id])
      await pool.query('delete from platform.job_schedule where id=$1', [id])
    } finally {
      await pool.query(
        'delete from platform.job_run where schedule_id in (select id from platform.job_schedule where key=$1)',
        [key],
      )
      await pool.query('delete from platform.job_schedule where key=$1', [key])
    }
  })

  it('★ data.monitor_tick 分钟级排班超窗不参与判据②（槽位饱和排队 ≠ 调度故障，#3336）', async () => {
    // 2 个并发槽被长作业占满时，每分钟的 monitor_tick 必然排队 >2×60s；不能因此把容器判 unhealthy。
    const key = 'data.monitor_tick'
    try {
      const { rows } = await pool.query<{ id: string }>(
        `insert into platform.job_schedule
           (key,cron,timezone,source,enabled,next_run_at,timeout_ms,max_attempts,
            expected_interval_secs,updated_at)
         values ($1,'* * * * *','UTC','system',true,now(),300000,1,60,now())
         returning id`,
        [key],
      )
      const id = Number(rows[0].id)
      await insertRun(id, key, 'ok', minutesAgo(30))
      const h = await jobHealth(pool, new Date())
      expect(h.reasons.filter((r) => r.includes(key))).toEqual([])
    } finally {
      await pool.query(
        'delete from platform.job_run where schedule_id in (select id from platform.job_schedule where key=$1)',
        [key],
      )
      await pool.query('delete from platform.job_schedule where key=$1', [key])
    }
  })

  it('★ data.monitor_tick 仍受判据③约束：连续 3 次失败照红（不是整条免检）', async () => {
    const key = 'data.monitor_tick'
    try {
      const { rows } = await pool.query<{ id: string }>(
        `insert into platform.job_schedule
           (key,cron,timezone,source,enabled,next_run_at,timeout_ms,max_attempts,
            expected_interval_secs,updated_at)
         values ($1,'* * * * *','UTC','system',true,now(),300000,1,60,now())
         returning id`,
        [key],
      )
      const id = Number(rows[0].id)
      for (let i = 3; i >= 1; i--) await insertRun(id, key, 'failed', minutesAgo(i))
      const h = await jobHealth(pool, new Date())
      expect(h.ok).toBe(false)
      expect(h.reasons.filter((r) => r.includes(key)).join()).toContain('最近 3 次')
    } finally {
      await pool.query(
        'delete from platform.job_run where schedule_id in (select id from platform.job_schedule where key=$1)',
        [key],
      )
      await pool.query('delete from platform.job_schedule where key=$1', [key])
    }
  })
})
