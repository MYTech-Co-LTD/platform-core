// migrations.test.ts — 迁移幂等 + 租户列纪律（计划 Task 2 Step 3）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { Pool } from 'pg'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyMigrations } from './test-util'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip
const ORG = 'org-mig005'

describePg('notify 迁移', () => {
  let pool: Pool
  // 超时显式放大：本 hook 与下面「幂等」用例都会**在全局迁移锁上排队**——`pnpm -r test`
  // 让最多 4 个 workspace 包并发打同一台 PG，锁键全库唯一（见 apps/server/src/migrate.ts
  // 文件头 / #310），另一包正在跑真迁移时这里就是真实等待。vitest 的 5s/10s 默认值小于
  // 一次正常的锁等待，会把「排队」误报成「超时」（2026-11-19 CI 实测 5006ms）。
  beforeAll(async () => {
    pool = new Pool({ connectionString: dbUrl })
    await applyMigrations(pool)
  }, 30_000)
  afterAll(async () => {
    await pool.end()
  })

  it('重复执行不报错，记账不重复（幂等）', async () => {
    const q = "select count(*)::int as n from platform.schema_migrations where module = 'notify'"
    const before = (await pool.query(q)).rows[0].n as number
    expect(before).toBeGreaterThan(0)
    await applyMigrations(pool) // 第二遍：同批重跑
    const after = (await pool.query(q)).rows[0].n as number
    expect(after).toBe(before)
  }, 20_000) // 本用例连跑两遍迁移 ⇒ 可能两次排队（理由同上）

  it('event.status 接受新增的可送达性终态，非法值仍被拒', async () => {
    await pool.query('delete from notify.event where org=$1', [ORG])
    for (const st of ['no_recipients', 'no_channel', 'undeliverable']) {
      await pool.query(
        `insert into notify.event(org,event_id,event_key,scope,payload,producer,status)
         values ($1,$2,'m.a.b','*','{}','t',$3)
         on conflict (org,event_id) do update set status = excluded.status`,
        [ORG, `st-${st}`, st])
    }
    const { rows } = await pool.query(
      "select status from notify.event where org=$1 and event_id like 'st-%' order by event_id", [ORG])
    expect(rows.map((r) => r.status)).toEqual(['no_channel', 'no_recipients', 'undeliverable'])
    await pool.query('delete from notify.event where org=$1', [ORG])

    await expect(pool.query(
      `insert into notify.event(org,event_id,event_key,scope,payload,producer,status)
       values ($1,'st-bad','m.a.b','*','{}','t','bogus')`, [ORG])).rejects.toThrow()
  })

  it('N2：template/rule 的 owner_namespace 列存在，且 FK 拒绝未知 namespace', async () => {
    const cols = await pool.query(
      `select table_name from information_schema.columns
        where table_schema='notify' and column_name='owner_namespace'
          and table_name in ('template','rule') order by table_name`)
    expect(cols.rows.map((r) => r.table_name)).toEqual(['rule', 'template'])

    await expect(pool.query(
      `insert into notify.template
         (org,key,name,event_key,status,origin,published_revision,created_by,owner_namespace)
       values ($1,'fk-t','T','m.a.b','draft','tenant',null,'u','nope')`, [ORG],
    )).rejects.toThrow(/owner_namespace/)
  })

  it('v2 表齐全且 org 列 NOT NULL', async () => {
    const r = await pool.query(
      `select table_name, is_nullable from information_schema.columns
        where table_schema = 'notify' and column_name = 'org' order by table_name`,
    )
    const names = r.rows.map((x) => x.table_name as string).sort()
    expect(names).toEqual([
      'agent_namespace', 'approval', 'audit', 'channel', 'channel_credential', 'channel_probe',
      'delivery', 'delivery_attempt', 'event', 'event_decl', 'inbox', 'rule', 'template',
      'template_revision',
    ])
    expect(r.rows.every((x) => x.is_nullable === 'NO')).toBe(true)

    // worker_heartbeat 是平台级（无 org），单独断言存在
    const hb = await pool.query("select to_regclass('notify.worker_heartbeat') as t")
    expect(hb.rows[0].t).not.toBeNull()
  })

  it('021：dead 处置三列存在；历史 dead 用**固定截止时刻**一次性收口（重跑不误收新行）', async () => {
    const cols = await pool.query(
      `select column_name from information_schema.columns
        where table_schema='notify' and table_name='delivery'
          and column_name in ('acknowledged_at','acknowledged_by','resolution')`)
    expect(cols.rows.map((r) => r.column_name).sort())
      .toEqual(['acknowledged_at', 'acknowledged_by', 'resolution'])

    // ⚠️ 迁移正文里的历史收口是**跨租户的全局 UPDATE**。测试库是同包所有文件共享的：
    // 直接在池上执行会改到并行用例的夹具（2026-12-04 实测：把 storage 用例里一条「未处置」
    // 的 dead 标成了历史）。⇒ 在**单连接事务**里跑并回滚：既验证了正文（含幂等），对外零影响。
    const sql = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'migrations', '021_notify_delivery_ack.sql'), 'utf8')
    const c = await pool.connect()
    try {
      await c.query('begin')
      await c.query('delete from notify.delivery where org=$1', [ORG])
      const ins = (eventId: string, createdAt: string) => c.query(
        `insert into notify.delivery
           (org,event_id,event_key,rule_id,recipient,channel,address,template_key,revision,rendered,status,created_at)
         values ($1,$2,'m.a.b','r1','u1','wecom_default','u1','t1',1,'{}','dead',$3::timestamptz)`,
        [ORG, eventId, createdAt])
      // 截止时刻之前的 = 特性上线前的历史 dead；之后的 = 新产生的，必须保持未处置。
      await ins('mig-legacy', '2026-11-28T00:00:00Z')
      await ins('mig-fresh', new Date().toISOString())
      const q = `select event_id, acknowledged_by from notify.delivery
                  where org=$1 order by event_id`
      await c.query(sql)
      let rows = (await c.query(q, [ORG])).rows
      expect(rows.find((r) => r.event_id === 'mig-legacy').acknowledged_by).toBe('system')
      expect(rows.find((r) => r.event_id === 'mig-fresh').acknowledged_by).toBeNull()
      // 再跑一遍迁移正文：幂等（历史行不重复改写，新行不被误收）
      await c.query(sql)
      rows = (await c.query(q, [ORG])).rows
      expect(rows.find((r) => r.event_id === 'mig-legacy').acknowledged_by).toBe('system')
      expect(rows.find((r) => r.event_id === 'mig-fresh').acknowledged_by).toBeNull()
    } finally {
      await c.query('rollback').catch(() => {})
      c.release()
    }
  })
})
