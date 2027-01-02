// health.test.ts — 健康判定（纯函数 + 真库查询）
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { Pool } from 'pg'
import { applyMigrations } from './test-util'
import { DEAD_CONFIG_LIMIT, DEAD_PERMANENT_PATTERN, DEAD_PERMANENT_RECIPIENT_LIMIT, FAILED_LAST_HOUR_LIMIT, checkHealth, healthVerdict, type Health } from './health'

const url = process.env.DATABASE_URL
const describePg = url ? describe : describe.skip
const ORG = 'org-health2'

const clean = (over: Partial<Health> = {}): Health => ({
  dead: 0, deadPermanent: 0, deadPermanentRecipients: 0, deadConfig: 0, stale: 0, workers: 1,
  oldestPendingSeconds: 0, failedLastHour: 0, channelErrors: 0,
  eventsNoRecipients: 0, eventsNoChannel: 0, eventsInvalid: 0, eventsUndeliverable: 0,
  ...over,
})

describe('healthVerdict', () => {
  it('dead / stale / 无心跳 ⇒ 1；全清 ⇒ 0', () => {
    expect(healthVerdict(clean())).toBe(0)
    expect(healthVerdict(clean({ dead: 1 }))).toBe(1)
    expect(healthVerdict(clean({ stale: 1 }))).toBe(1)
    expect(healthVerdict(clean({ workers: 0 }))).toBe(1)
  })

  it('★ 永久性失败（40003 / 43004 / 用户拒收）不判红，按去重收件人成规模才判（#3342）', () => {
    // 单条 40003：收件人 OpenID 失效——数据问题，不该把健康面按红 7 天（实测一天 288 条 job_run 全红）。
    expect(healthVerdict(clean({ dead: 1, deadPermanent: 1, deadPermanentRecipients: 1 }))).toBe(0)
    expect(healthVerdict(clean({ dead: 4, deadPermanent: 4, deadPermanentRecipients: 4 }))).toBe(0)
    // 可重试耗尽那部分照旧判红：dead=4 里只有 1 条是永久 ⇒ 还有 3 条是能力问题。
    expect(healthVerdict(clean({ dead: 4, deadPermanent: 1, deadPermanentRecipients: 1 }))).toBe(1)
    // 同一批 8 个不活跃公众号用户产生 75 条 43004：不是系统性配置问题，不判红。
    expect(healthVerdict(clean({ dead: 75, deadPermanent: 75, deadPermanentRecipients: 8 }))).toBe(0)
    // 去重收件人数成规模（> 上限）⇒ 系统性配置问题，判红；等于上限仍不红。
    expect(healthVerdict(clean({
      dead: DEAD_PERMANENT_RECIPIENT_LIMIT,
      deadPermanent: DEAD_PERMANENT_RECIPIENT_LIMIT,
      deadPermanentRecipients: DEAD_PERMANENT_RECIPIENT_LIMIT,
    }))).toBe(0)
    expect(healthVerdict(clean({
      dead: DEAD_PERMANENT_RECIPIENT_LIMIT + 1,
      deadPermanent: DEAD_PERMANENT_RECIPIENT_LIMIT + 1,
      deadPermanentRecipients: DEAD_PERMANENT_RECIPIENT_LIMIT + 1,
    }))).toBe(1)
    // 微信「用户拒收」是永久失败（重投不会成功），必须进永久识别式。
    expect(new RegExp(DEAD_PERMANENT_PATTERN).test('user refuse to accept the msg rid: abc')).toBe(true)
  })

  it('★ 配置缺口（missing_channel / 地址解析不出 / 模板 ID 未配）不判红，但成规模要判（2026-12-04）', () => {
    // 实测：15 条 11-28 的配置缺口（attempts=0）把健康面按红到 7 天窗口结束——纯告警疲劳。
    expect(healthVerdict(clean({ dead: 15, deadConfig: 15 }))).toBe(0)
    // 可重试耗尽那部分照旧判红：dead=4 里 1 永久 + 2 配置 ⇒ 还有 1 条是能力问题。
    expect(healthVerdict(clean({ dead: 4, deadPermanent: 1, deadConfig: 2 }))).toBe(1)
    // 配置缺口成规模 ⇒ 系统性配置问题，判红。
    expect(healthVerdict(clean({ dead: DEAD_CONFIG_LIMIT, deadConfig: DEAD_CONFIG_LIMIT }))).toBe(0)
    expect(healthVerdict(clean({ dead: DEAD_CONFIG_LIMIT + 1, deadConfig: DEAD_CONFIG_LIMIT + 1 }))).toBe(1)
  })

  it('全通道 skipped（事件级 undeliverable）⇒ 一个也算红（2026-12-04，通道级隔离）', () => {
    // 单通道 skipped 是正常形态（不计健康）；全通道 skipped = 这个人一条都没收到 ⇒ 配置错误。
    expect(healthVerdict(clean({ eventsUndeliverable: 1 }))).toBe(1)
    expect(healthVerdict(clean({ eventsUndeliverable: 0 }))).toBe(0)
  })

  it('近 1 小时失败超阈值 ⇒ 1；等于阈值 ⇒ 0', () => {
    expect(healthVerdict(clean({ failedLastHour: FAILED_LAST_HOUR_LIMIT }))).toBe(0)
    expect(healthVerdict(clean({ failedLastHour: FAILED_LAST_HOUR_LIMIT + 1 }))).toBe(1)
  })

  it('零收件人 / 零通道 ⇒ 直接红（配置错误，不给阈值）', () => {
    expect(healthVerdict(clean({ eventsNoRecipients: 1 }))).toBe(1)
    expect(healthVerdict(clean({ eventsNoChannel: 1 }))).toBe(1)
  })

  it('eventsInvalid 超阈值才红（模板轮换期可能短暂出现）', () => {
    expect(healthVerdict(clean({ eventsInvalid: 5 }))).toBe(0)
    expect(healthVerdict(clean({ eventsInvalid: 6 }))).toBe(1)
  })

  it('channelErrors / oldestPendingSeconds 单独不判红（作为诊断面）', () => {
    expect(healthVerdict(clean({ channelErrors: 3, oldestPendingSeconds: 120 }))).toBe(0)
  })
})

describePg('checkHealth', () => {
  let pool: Pool
  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await applyMigrations(pool)
  })
  afterAll(async () => {
    await pool.query('delete from notify.delivery where org=$1', [ORG])
    await pool.query('delete from notify.channel where org=$1', [ORG])
    await pool.query("delete from notify.worker_heartbeat where id='test-health'")
    await pool.end()
  })

  it('统计 dead / stale / 心跳 / 新指标', async () => {
    await pool.query(
      `insert into notify.delivery
         (org,event_id,event_key,rule_id,recipient,channel,address,template_key,revision,rendered,status,created_at)
       values ($1,'h-dead','m.a.b','r1','u1','wecom_default','u1','t1',1,'{}','dead',now()-interval '20 minutes'),
              ($1,'h-stale','m.a.b','r1','u2','wecom_default','u2','t1',1,'{}','pending',now()-interval '20 minutes'),
              ($1,'h-fail','m.a.b','r1','u3','wecom_default','u3','t1',1,'{}','failed',now())`,
      [ORG])
    await pool.query(
      `insert into notify.channel(org,id,provider,enabled,config,secret_refs,health,created_by)
       values ($1,'bad_ch','in_app',true,'{}','{}','error:HTTP 500','u')`, [ORG])
    await pool.query(
      `insert into notify.worker_heartbeat(id,beat_at) values ('test-health',now())
       on conflict (id) do update set beat_at=now()`)

    // dead 只看**未处置（ack）**的（#3105，2026-12-04）：不再靠 7 天时间窗口「熬过去」。
    // 未处置的 dead 无论多老都算——健康面回答的是「还有没有没人认领的死信」；
    // 处置（ack）之后立即不计。旧行为（窗口）的教训：15 条配置缺口红到窗口结束，问题本身没人修。
    const before = (await checkHealth(pool)).dead
    await pool.query(
      `insert into notify.delivery
         (org,event_id,event_key,rule_id,recipient,channel,address,template_key,revision,rendered,status,created_at)
       values ($1,'h-unacked-old','m.a.b','r1','u9','wecom_default','u9','t1',1,'{}','dead',now()-interval '400 days')`,
      [ORG])
    expect((await checkHealth(pool)).dead).toBe(before + 1)   // 未 ack：400 天前照样算
    await pool.query(
      `update notify.delivery
          set acknowledged_at=now(), acknowledged_by='ops', resolution='fixed'
        where org=$1 and event_id='h-unacked-old'`, [ORG])
    expect((await checkHealth(pool)).dead).toBe(before)        // ack 后 ⇒ 不计
    await pool.query(
      `insert into notify.delivery
         (org,event_id,event_key,rule_id,recipient,channel,address,template_key,revision,rendered,status,created_at)
       values ($1,'h-unacked-new','m.a.b','r1','u9','wecom_default','u9','t1',1,'{}','dead',now()-interval '1 day')`,
      [ORG])
    expect((await checkHealth(pool)).dead).toBe(before + 1)   // 新的未处置 dead ⇒ +1

    const r = await checkHealth(pool)
    expect(r.dead).toBeGreaterThanOrEqual(1)
    expect(r.stale).toBeGreaterThanOrEqual(1)
    expect(r.workers).toBeGreaterThanOrEqual(1)
    expect(r.oldestPendingSeconds).toBeGreaterThanOrEqual(1200)
    expect(r.failedLastHour).toBeGreaterThanOrEqual(1)
    expect(r.channelErrors).toBeGreaterThanOrEqual(1)

    // D2：可送达性计数（插一条 no_recipients 事件）
    await pool.query(
      `insert into notify.event(org,event_id,event_key,scope,payload,producer,status)
       values ($1,'h-norecip','m.a.b','*','{}','t','no_recipients')
       on conflict (org,event_id) do update set status='no_recipients'`, [ORG])
    const r2 = await checkHealth(pool)
    expect(r2.eventsNoRecipients).toBeGreaterThanOrEqual(1)
    expect(healthVerdict(r2)).toBe(1)
    await pool.query('delete from notify.event where org=$1', [ORG])
  })
})
