// identity-source.e2e.test.ts — 跨模式惰性守卫（ADR 2026-12-16-platform-identity-self-hosted-design §8.1、§11）。
//
// ADR 的原话：「惰性是结构保证加测试钉死……另有一条端到端守卫测试，要求同一份数据在切换前后
// 每个鉴权相关的 HTTP 响应逐字一致。」本文件就是那条测试。
//
// 做法：真装配（buildApp）+ 真 PG + MockCasdoor。同一份身份数据放两处——
//   A：Casdoor 侧（MockCasdoor 播种）；
//   B：平台库五张表（迁移 026，手写 SQL 灌入；导入工具在 PR4）。
// 起两个 app，**只有身份源不同**（casdoor / platform），对同一批请求逐项比对：
//   ① 一致性：同一份数据 ⇒ 响应逐字一致（会话刷新、个人 Key、渠道 C、密码登录）；
//   ② 各读各的：把一侧改坏，只有读它的那个 app 受影响——这才是「惰性」的硬证据，
//      比起「两边相等」更强：两边相等也可能是两边都没读到东西。
//
// 建模依据（真机形状，别按想象改）：
//   · get-user 回的 roles 是**短名**（Casdoor 的 role name 在 org 内唯一，owner 另存一列）；
//     权限记录与角色成员里的 users / roles 历史上短名、全形并存——所以角色成员给全形、
//     权限记录里的角色给全形，而 users[].roles 给短名。平台库那边全是短名（导入按 ADR §7.2 取短名）。
//   · 密码登录的「一致性」只在平台超管账号上比：ADR §6-1 规定平台源下普通账号没有密码，
//     普通账号的密码登录在两种源下**本来就该不一样**——这里把这条差异显式钉住，而不是绕开。
//
// 不覆盖：企微回调、公众号正式态——它们要假的上游（企微 / 微信），buildApp 不给注入口；
// 在各自的路由测试里按平台源各补了一组（routes/auth-wecom.test.ts、routes/auth-wechat-oa.test.ts）。
// casdoor 源下「经适配器」与「直接拿 CasdoorClient」逐值一致，由 2a 的适配器对拍负责。
//
// 真 PG（无 DATABASE_URL 整体跳过）。两个 app 共用同一个库与同一个 MockCasdoor。
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import {
  SCOPES_TTL_SEC,
  hashPassword,
  signSession,
  verifySession,
  type SessionPayload,
} from '@platform/auth-core'
import { MockCasdoor } from '@platform/auth-core/src/test-util/mock-casdoor'
import { buildApp } from '../app'
import { createPatKey } from '../api-key-store'
import type { AppConfig } from '../config'
import { runMigrations } from '../migrate'
import { seedDemo } from '../seed'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip

type App = Awaited<ReturnType<typeof buildApp>>['app']

const ORG = 'acme'
const HOST = 'acme.test'
const SECRET = 'guard-session-secret-0123456789abcdef!'
const PW = 'guard-pw-1'
const CHANNEL_KEY = 'guard-channel-key'
/** 本文件专用的账号名前缀：清埋与「一行没被动过」的断言都按它圈，不碰别的用例的数据 */
const P = 'guard'
const ROLE_OPS = 'g-ops'
const ROLE_AUDITORS = 'g-auditors'

const SESSION = '/api/platform/auth/session'
const LOGIN = '/api/platform/auth/login'
const PING = '/api/modules/demo/ping'

/** A：Casdoor 侧。alice 直挂 + 角色两路都有码；bob 被禁用；carol 的码全靠角色；root 只用来比密码登录 */
function seedCasdoor(): MockCasdoor {
  return new MockCasdoor({
    users: [
      { name: `${P}-alice`, password: PW, owner: ORG, roles: [ROLE_OPS], displayName: '守卫·爱丽丝' },
      { name: `${P}-bob`, password: PW, owner: ORG, isForbidden: true },
      { name: `${P}-carol`, password: PW, owner: ORG, roles: [ROLE_AUDITORS] },
      { name: `${P}-root`, password: PW, owner: ORG },
    ],
    perms: [
      { owner: ORG, name: 'p-demo', users: [`${P}-alice`], roles: [ROLE_OPS], resources: ['demo:note', 'demo:view'] },
      { owner: ORG, name: 'p-admin', users: [], roles: [`${ORG}/${ROLE_AUDITORS}`], resources: ['tenant:admin'] },
      { owner: ORG, name: 'p-root', users: [`${P}-root`], resources: ['demo:view'] },
    ],
    roles: [
      { owner: ORG, name: ROLE_OPS, displayName: '运营', users: [`${ORG}/${P}-alice`] },
      { owner: ORG, name: ROLE_AUDITORS, displayName: '审计', users: [`${ORG}/${P}-carol`] },
    ],
  })
}

/**
 * B：把 A 原样灌进平台库五张表。先清本文件上一轮的残留（删账号会级联带走成员关系与账号授权）。
 * 与 A 的唯一不同：root 在平台库里是**平台超管**——平台源下只有超管有密码（ADR D1），
 * 所以密码登录的一致性拿它来比。
 */
async function seedPlatform(pool: Pool, tenantId: number): Promise<void> {
  const names = [`${P}-alice`, `${P}-bob`, `${P}-carol`, `${P}-root`]
  await pool.query('delete from platform.account where tenant_id = $1 and name = any($2::text[])', [tenantId, names])
  // 角色还有授权时删不掉（迁移 026 的 restrict）——先清角色授权，再删角色
  await pool.query('delete from platform.role_grant where tenant_id = $1 and role_name = any($2::text[])', [tenantId, [ROLE_OPS, ROLE_AUDITORS]])
  await pool.query('delete from platform.role where tenant_id = $1 and name = any($2::text[])', [tenantId, [ROLE_OPS, ROLE_AUDITORS]])
  const account = async (name: string, opts: { displayName?: string; forbidden?: boolean; admin?: boolean } = {}) =>
    pool.query(
      `insert into platform.account(tenant_id, name, display_name, is_forbidden, is_platform_admin, password_hash, created_via)
       values ($1, $2, $3, $4, $5, $6, 'migration')
       on conflict (tenant_id, name) do update set
         display_name = excluded.display_name, is_forbidden = excluded.is_forbidden,
         is_platform_admin = excluded.is_platform_admin, password_hash = excluded.password_hash`,
      [
        tenantId,
        name,
        opts.displayName ?? name,
        opts.forbidden === true,
        opts.admin === true,
        opts.admin === true ? await hashPassword(PW) : null,
      ],
    )
  await account(`${P}-alice`, { displayName: '守卫·爱丽丝' })
  await account(`${P}-bob`, { forbidden: true })
  await account(`${P}-carol`)
  await account(`${P}-root`, { admin: true })
  await pool.query(
    `insert into platform.role(tenant_id, name, display_name) values ($1, $2, '运营'), ($1, $3, '审计')
     on conflict (tenant_id, name) do update set display_name = excluded.display_name`,
    [tenantId, ROLE_OPS, ROLE_AUDITORS],
  )
  await pool.query(
    `insert into platform.account_role(tenant_id, role_name, account_name) values ($1, $2, $3), ($1, $4, $5)
     on conflict do nothing`,
    [tenantId, ROLE_OPS, `${P}-alice`, ROLE_AUDITORS, `${P}-carol`],
  )
  await pool.query(
    `insert into platform.account_grant(tenant_id, code, account_name, granted_by)
     values ($1, 'demo:note', $2, 'guard'), ($1, 'demo:view', $2, 'guard'), ($1, 'demo:view', $3, 'guard')
     on conflict do nothing`,
    [tenantId, `${P}-alice`, `${P}-root`],
  )
  await pool.query(
    `insert into platform.role_grant(tenant_id, code, role_name, granted_by)
     values ($1, 'demo:note', $2, 'guard'), ($1, 'demo:view', $2, 'guard'), ($1, 'tenant:admin', $3, 'guard')
     on conflict do nothing`,
    [tenantId, ROLE_OPS, ROLE_AUDITORS],
  )
}

/** 两个 app 的配置只差身份源这一项 */
function configWith(identitySource: AppConfig['identitySource'], mockUrl: string): AppConfig {
  return {
    port: 13000,
    databaseUrl: dbUrl!,
    tenantMode: 'multi',
    platformOrg: '',
    sessionSecret: SECRET,
    casdoor: {
      url: mockUrl,
      clientId: 'test-client',
      clientSecret: '',
      application: 'app-built-in',
      adminUser: 'admin',
      adminPwd: 'pw',
    },
    publicOrigin: 'http://127.0.0.1:13000',
    seedDemo: true,
    dataQueryRatePerMin: 60,
    identitySource,
    dataWecomChannelKey: CHANNEL_KEY,
  }
}

/** 手签一枚「scopes 已过期」的会话：sfa 落在过去 ⇒ 中间件这次请求一定走刷新。exp 仍远，不触发续期 */
async function staleCookie(p: Omit<SessionPayload, 'iat' | 'exp' | 'sfa' | 'scopes'>): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  // 回的是**完整的 cookie 键值对**（带名字），不是裸 token——裸 token 放进 Cookie 头不会被认出来
  return `platform_session=${await signSession({ ...p, scopes: ['stale:scope'] }, SECRET, now - SCOPES_TTL_SEC - 60)}`
}

interface Fixtures {
  alice: string
  carol: string
  bob: string
  ghost: string
  /** 平台超管的会话：只发给 platform app——casdoor 源下 root 只是个普通账号，两边本就不该相等 */
  root: string
  /** 公众号正式态会话（wechat-oa 带 acct）：中间件走账户分支，按 acct 刷新 */
  formal: string
  pat: Record<'alice' | 'carol' | 'bob', string>
}

async function makeFixtures(pool: Pool): Promise<Fixtures> {
  const suffix = String(Date.now()).slice(-8)
  const patKey = async (who: 'alice' | 'carol' | 'bob') =>
    (await createPatKey(pool, ORG, `${P}-${who}`, `guard-${who}-${suffix}`)).token
  return {
    alice: await staleCookie({ sub: `${P}-alice`, org: ORG, name: `${P}-alice`, authVia: 'password' }),
    carol: await staleCookie({ sub: `${P}-carol`, org: ORG, name: `${P}-carol`, authVia: 'password' }),
    bob: await staleCookie({ sub: `${P}-bob`, org: ORG, name: `${P}-bob`, authVia: 'password' }),
    ghost: await staleCookie({ sub: `${P}-ghost`, org: ORG, name: `${P}-ghost`, authVia: 'password' }),
    root: await staleCookie({ sub: `${P}-root`, org: ORG, name: `${P}-root`, authVia: 'password' }),
    formal: await staleCookie({
      sub: 'o_guard_alice', org: ORG, name: `${P}-alice`, authVia: 'wechat-oa', acct: `${P}-alice`, ext: ['o_guard_alice'],
    }),
    pat: { alice: await patKey('alice'), carol: await patKey('carol'), bob: await patKey('bob') },
  }
}

interface Probe {
  label: string
  path: string
  init: RequestInit
}

const withCookie = (cookie: string): RequestInit => ({ headers: { cookie } })
const withPat = (token: string): RequestInit => ({ headers: { authorization: `Bearer ${token}` } })
const asWecom = (userid: string, channelKey: string = CHANNEL_KEY): RequestInit =>
  ({ headers: { 'x-channel-key': channelKey, 'x-wecom-userid': userid } })

/** alice 的三个探针：会话接口（触发刷新）、个人 Key 打模块、渠道 C 打模块——③ 的后两条都要用 */
function aliceProbes(f: Fixtures): { session: Probe; patPing: Probe; wecomPing: Probe } {
  return {
    session: { label: 'alice：会话接口', path: SESSION, init: withCookie(f.alice) },
    patPing: { label: 'alice：个人 Key 打模块', path: PING, init: withPat(f.pat.alice) },
    wecomPing: { label: 'alice：渠道 C 打模块', path: PING, init: asWecom(`${P}-alice`) },
  }
}

/** 请求矩阵。同一个 Probe 对象原样发给两个 app */
function probesOf(f: Fixtures): Probe[] {
  const notes = '/api/modules/demo/notes'
  return [
    { label: '匿名：会话接口', path: SESSION, init: {} },
    { label: '匿名：模块 API', path: PING, init: {} },
    { label: 'alice：会话接口（触发 scopes 刷新）', path: SESSION, init: withCookie(f.alice) },
    { label: 'alice：模块 ping', path: PING, init: withCookie(f.alice) },
    { label: 'alice：me/apps', path: '/api/platform/me/apps', init: withCookie(f.alice) },
    { label: 'carol：会话接口', path: SESSION, init: withCookie(f.carol) },
    { label: 'carol：模块 ping（没有 demo:view）', path: PING, init: withCookie(f.carol) },
    { label: 'carol：notes（没有 demo:note）', path: notes, init: withCookie(f.carol) },
    { label: '正式态会话（wechat-oa 带 acct）：走账户分支刷新', path: SESSION, init: withCookie(f.formal) },
    { label: 'bob（已禁用）：会话接口', path: SESSION, init: withCookie(f.bob) },
    { label: 'ghost（无此账号）：会话接口', path: SESSION, init: withCookie(f.ghost) },
    { label: '个人 Key·alice：模块 ping', path: PING, init: withPat(f.pat.alice) },
    { label: '个人 Key·carol：模块 ping', path: PING, init: withPat(f.pat.carol) },
    { label: '个人 Key·carol：notes', path: notes, init: withPat(f.pat.carol) },
    { label: '个人 Key·bob（已禁用）：模块 ping', path: PING, init: withPat(f.pat.bob) },
    { label: '个人 Key·无效凭证：模块 ping', path: PING, init: withPat('dkq_not-a-real-token') },
    { label: '渠道 C·alice：模块 ping', path: PING, init: asWecom(`${P}-alice`) },
    { label: '渠道 C·bob（已禁用）：模块 ping', path: PING, init: asWecom(`${P}-bob`) },
    { label: '渠道 C·陌生人（未关联）：模块 ping', path: PING, init: asWecom(`${P}-nobody`) },
    { label: '渠道 C·渠道凭证错：模块 ping', path: PING, init: asWecom(`${P}-alice`, 'wrong-channel-key') },
  ]
}

type StableSession = Omit<SessionPayload, 'iat' | 'exp' | 'sfa'>

/** 会话载荷去掉三个时间字段：两个 app 不在同一秒重签，这三个值本来就会不同 */
function stable(p: SessionPayload): StableSession {
  return {
    sub: p.sub, org: p.org, name: p.name, scopes: p.scopes, authVia: p.authVia,
    acct: p.acct, ext: p.ext, roles: p.roles,
  }
}

/** /session 回包里的 csrfToken = HMAC(sub + '.' + iat)，随重签时刻变——比对前去掉 */
function stripVolatile(body: string): string {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    if (parsed !== null && typeof parsed === 'object' && 'csrfToken' in parsed) {
      delete parsed.csrfToken
      return JSON.stringify(parsed)
    }
  } catch {
    // 不是 JSON：原样比
  }
  return body
}

interface Outcome {
  status: number
  body: string
  /** 响应里新签的会话载荷（去掉时间字段）；没有新签就是 null */
  session: StableSession | null
  /** 是否下发了清会话 cookie */
  cleared: boolean
  /** 会话 cookie 的属性段（值之外的部分） */
  cookieAttrs: string[]
}

async function send(app: App, probe: Probe): Promise<Outcome> {
  const res = await app.request(probe.path, {
    ...probe.init,
    headers: { host: HOST, ...(probe.init.headers as Record<string, string> | undefined) },
  })
  const body = await res.text()
  const sessionCookies = res.headers.getSetCookie().filter((c) => c.startsWith('platform_session='))
  const token = sessionCookies
    .map((c) => c.slice('platform_session='.length).split(';')[0])
    .find((v) => v !== '')
  const payload = token === undefined ? null : await verifySession(token, SECRET)
  return {
    status: res.status,
    body: stripVolatile(body),
    session: payload === null ? null : stable(payload),
    cleared: sessionCookies.some((c) => /^platform_session=;/.test(c)),
    cookieAttrs: sessionCookies.map((c) => c.replace(/^platform_session=[^;]*/, '')),
  }
}

const loginProbe = (username: string, password: string): Probe => ({
  label: `密码登录 ${username}`,
  path: LOGIN,
  init: {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  },
})

describePg('跨模式惰性守卫（真装配：buildApp + PG + MockCasdoor）', () => {
  const mock = seedCasdoor()
  // 自己建池：不用 getPool 的缓存池——那个按连接串全局缓存，这里 end 掉会让后面的文件拿到死池
  const pool = new Pool({ connectionString: dbUrl })
  let casdoorApp: App
  let platformApp: App
  let tenantId: number
  let fixtures: Fixtures
  let alice: ReturnType<typeof aliceProbes>

  beforeAll(async () => {
    // 订阅语义现在跟随身份源（身份自持 P3a / ADR §4.6）：platform 模式只认显式 enabled=true 的行，
    // casdoor 模式（PLATFORM_SUBSCRIPTION_SOURCE=platform 旧回滚档）无行=启用。为了让两种模式对
    // 同一份数据的订阅结果一致，把已装载模块都写成 enabled=true 的行。
    process.env.PLATFORM_SUBSCRIPTION_SOURCE = 'platform'
    await mock.start()
    await runMigrations(pool, 'platform', fileURLToPath(new URL('../migrations', import.meta.url)))
    await seedDemo(pool)
    const { rows } = await pool.query<{ id: number }>('select id from platform.tenant where casdoor_org = $1', [ORG])
    tenantId = rows[0]!.id
    const moduleIds = (await readdir(fileURLToPath(new URL('../../../../modules', import.meta.url)), { withFileTypes: true }))
      .filter((e) => e.isDirectory()).map((e) => e.name)
    for (const id of moduleIds) {
      await pool.query(
        `insert into platform.tenant_module(tenant_id, module_id, enabled) values ($1, $2, true)
         on conflict (tenant_id, module_id) do update set enabled = true`,
        [tenantId, id],
      )
    }
    await seedPlatform(pool, tenantId)
    fixtures = await makeFixtures(pool)
    alice = aliceProbes(fixtures)
    casdoorApp = (await buildApp({ config: configWith('casdoor', mock.origin) })).app
    platformApp = (await buildApp({ config: configWith('platform', mock.origin) })).app
  }, 90_000)

  afterAll(async () => {
    delete process.env.PLATFORM_SUBSCRIPTION_SOURCE
    await pool.query("delete from platform.tenant_module where tenant_id = $1 and module_id <> 'demo'", [tenantId]).catch(() => {})
    await mock.stop()
    await pool.end().catch(() => {})
  })

  it('① 同一份数据 ⇒ 鉴权相关的 HTTP 响应逐字一致（状态码、回包、重签的会话载荷、cookie 属性）', async () => {
    for (const probe of probesOf(fixtures)) {
      const a = await send(casdoorApp, probe)
      const b = await send(platformApp, probe)
      expect(b, probe.label).toEqual(a)
    }
  })

  it('① 顺手钉住具体值，免得上面的等式两边一起错', async () => {
    const alice = await send(platformApp, { label: '', path: SESSION, init: withCookie(fixtures.alice) })
    expect(alice.status).toBe(200)
    expect(alice.session?.scopes).toEqual(['demo:note', 'demo:view']) // 直挂 ∪ 角色关联，不再是 stale:scope
    expect(alice.session?.roles).toEqual([ROLE_OPS])
    expect(JSON.parse(alice.body)).toMatchObject({
      user: { id: `${P}-alice`, name: `${P}-alice` }, org: ORG, scopes: ['demo:note', 'demo:view'],
    })
    const carol = await send(platformApp, { label: '', path: SESSION, init: withCookie(fixtures.carol) })
    expect(carol.session?.scopes).toEqual(['tenant:admin']) // 全靠角色
    const formal = await send(platformApp, { label: '', path: SESSION, init: withCookie(fixtures.formal) })
    expect(formal.session).toMatchObject({ acct: `${P}-alice`, scopes: ['demo:note', 'demo:view'], ext: [] })
    // 平台超管：刷新后持全集（含平台专属码与别的模块的码）。这条是给 permissionUniverse 的传递兜底的——
    // app.ts 哪一处漏传了它，超管刷新出来的权限就是空的
    const root = await send(platformApp, { label: '', path: SESSION, init: withCookie(fixtures.root) })
    expect(root.status).toBe(200)
    expect(root.session?.scopes).toEqual(expect.arrayContaining(['demo:note', 'demo:view', 'tenant:admin']))
    expect(root.session?.scopes?.length ?? 0).toBeGreaterThan(5)

    const ping = await send(platformApp, { label: '', path: PING, init: withCookie(fixtures.alice) })
    expect(ping.status).toBe(200)
    expect(JSON.parse(ping.body)).toEqual({ pong: true, identity: { userId: `${P}-alice`, orgId: ORG } })
    // 该拒的确实拒了（不是「两边都放行」的假一致）
    const denied = await send(platformApp, { label: '', path: '/api/modules/demo/notes', init: withCookie(fixtures.carol) })
    expect(denied.status).toBe(403)
    const bob = await send(platformApp, { label: '', path: SESSION, init: withCookie(fixtures.bob) })
    expect(bob.status).toBe(401)
    expect(bob.cleared).toBe(true)
    const patAlice = await send(platformApp, { label: '', path: PING, init: withPat(fixtures.pat.alice) })
    expect(JSON.parse(patAlice.body).identity.userId).toBe(`${P}-alice`)
    const wecomAlice = await send(platformApp, { label: '', path: PING, init: asWecom(`${P}-alice`) })
    expect(JSON.parse(wecomAlice.body).identity.userId).toBe(`${P}-alice`)
  })

  it('② 密码登录：平台超管两边一致；普通账号在平台源下没有密码——这是 ADR §6-1 的既定差异，显式钉住', async () => {
    const rootA = await send(casdoorApp, loginProbe(`${P}-root`, PW))
    const rootP = await send(platformApp, loginProbe(`${P}-root`, PW))
    expect({ status: rootA.status, body: rootA.body }).toEqual({ status: 200, body: '{"ok":true}' })
    expect({ status: rootP.status, body: rootP.body, cookieAttrs: rootP.cookieAttrs })
      .toEqual({ status: rootA.status, body: rootA.body, cookieAttrs: rootA.cookieAttrs })
    expect(rootA.session?.scopes).toEqual(['demo:view']) // casdoor 源下 root 只是个普通账号
    expect(rootP.session?.scopes?.length ?? 0).toBeGreaterThan(3) // 平台源下它是超管：持全集

    // 普通账号：casdoor 源能登；平台源下没有密码 ⇒ 与「密码错」同一个回包
    const aliceA = await send(casdoorApp, loginProbe(`${P}-alice`, PW))
    const aliceP = await send(platformApp, loginProbe(`${P}-alice`, PW))
    expect({ status: aliceA.status, body: aliceA.body }).toEqual({ status: 200, body: '{"ok":true}' })
    expect(aliceA.session?.scopes).toEqual(['demo:note', 'demo:view'])
    expect({ status: aliceP.status, body: aliceP.body }).toEqual({ status: 401, body: '{"error":"BAD_CREDENTIALS"}' })

    // 两边都拒的：已禁用账号、密码错
    for (const [username, password] of [[`${P}-bob`, PW], [`${P}-alice`, 'wrong-password'], [`${P}-root`, 'wrong-password']]) {
      const a = await send(casdoorApp, loginProbe(username, password))
      const b = await send(platformApp, loginProbe(username, password))
      expect({ status: a.status, body: a.body }, `${username} / ${password}`)
        .toEqual({ status: 401, body: '{"error":"BAD_CREDENTIALS"}' })
      expect({ status: b.status, body: b.body }, `${username} / ${password}`).toEqual({ status: a.status, body: a.body })
    }
  })

  it('③ 各读各的之一：casdoor 源跑完一整轮鉴权，平台身份表一行没被动过', async () => {
    const fingerprint = async (): Promise<unknown> => (await pool.query(
      `select (select count(*)::int from platform.account where tenant_id = $1 and name like $2)
            + (select count(*)::int from platform.account_grant where tenant_id = $1 and account_name like $2)
            + (select count(*)::int from platform.account_role where tenant_id = $1 and account_name like $2) as n,
             (select max(updated_at) from platform.account where tenant_id = $1 and name like $2) as touched`,
      [tenantId, `${P}-%`],
    )).rows[0]
    const before = await fingerprint()
    for (const probe of probesOf(fixtures)) await send(casdoorApp, probe)
    await send(casdoorApp, loginProbe(`${P}-alice`, PW))
    expect(await fingerprint()).toEqual(before)
  })

  it('③ 各读各的之二：casdoor 源不读平台库——把平台库里的 alice 禁用，只有 platform app 受影响', async () => {
    const probes = probesOf(fixtures)
    const baseline = new Map<string, Outcome>()
    for (const probe of probes) baseline.set(probe.label, await send(casdoorApp, probe))
    await pool.query('update platform.account set is_forbidden = true where tenant_id = $1 and name = $2', [tenantId, `${P}-alice`])
    try {
      // casdoor app：一整轮逐项不变
      for (const probe of probes) expect(await send(casdoorApp, probe), probe.label).toEqual(baseline.get(probe.label))
      // platform app：alice 这下被拒
      const session = await send(platformApp, alice.session)
      expect({ status: session.status, cleared: session.cleared }).toEqual({ status: 401, cleared: true })
      for (const probe of [alice.patPing, alice.wecomPing]) {
        const r = await send(platformApp, probe)
        expect({ status: r.status, body: r.body }, probe.label).toEqual({ status: 401, body: '{"error":"USER_DISABLED"}' })
      }
    } finally {
      await pool.query('update platform.account set is_forbidden = false where tenant_id = $1 and name = $2', [tenantId, `${P}-alice`])
    }
  })

  it('③ 各读各的之三：platform 源不读 Casdoor 身份——Casdoor 的 get-user 报错，只有 casdoor app 受影响', async () => {
    // casdoor 源会打降级 warn（那是它该有的信号），这里只为不刷屏
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mock.setGetUserFault('error')
    try {
      // platform app：一切照旧
      const session = await send(platformApp, alice.session)
      expect({ status: session.status, scopes: session.session?.scopes }).toEqual({ status: 200, scopes: ['demo:note', 'demo:view'] })
      expect((await send(platformApp, alice.patPing)).status).toBe(200)
      expect((await send(platformApp, alice.wecomPing)).status).toBe(200)

      // casdoor app：会话降级（沿用旧 scopes、不重签）；个人 Key 与渠道 C 没有旧权限可降级 ⇒ 503
      const degraded = await send(casdoorApp, alice.session)
      expect(degraded.status).toBe(200)
      expect(JSON.parse(degraded.body).scopes).toEqual(['stale:scope'])
      expect(degraded.session).toBeNull()
      for (const probe of [alice.patPing, alice.wecomPing]) {
        const r = await send(casdoorApp, probe)
        expect({ status: r.status, body: r.body }, probe.label).toEqual({ status: 503, body: '{"error":"CASDOOR_UNAVAILABLE"}' })
      }
    } finally {
      mock.setGetUserFault('off')
      warn.mockRestore()
    }
    // Casdoor 恢复后，两边又一致
    expect(await send(platformApp, alice.patPing)).toEqual(await send(casdoorApp, alice.patPing))
  })
})
