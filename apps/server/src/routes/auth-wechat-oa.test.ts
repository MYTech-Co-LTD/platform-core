// auth-wechat-oa.test.ts — 公众号访客登录路（售后 spec §1.3）（TDD）
//
// 真 PG（本地 docker platform-pg，同 auth.test.ts 约定）+ 注入 fetchFn 的假微信 snsapi_base
// 端点 + enabledGuestScopes stub（真 loader 的收集逻辑归 loader.test.ts 管，这里钉路由契约）。
// 未提供 DATABASE_URL 时整体跳过。覆盖简报六件：
//  ① 未配公众号的租户 /silent 404 WECHAT_OA_NOT_CONFIGURED
//  ② MicroMessenger UA → 302 open.weixin.qq.com（snsapi_base）+ state cookie
//     （HttpOnly/Max-Age=300/SameSite=Lax/host-only）；非微信 UA → 302 /login
//  ③ callback state 与 cookie 不一致 → 302 /login?error=BAD_STATE，且该路流量自计数
//     ⇒ 第 N+1 次 TOO_MANY_REQUESTS（302 呈现 + Retry-After，非 JSON 429）
//  ④ code 被拒（假微信 200+errcode）→ 302 /login?error=BAD_CODE + audit login.fail
//     （via=wechat-oa, reason=no-openid）
//  ⑤ 成功：假微信回 openid → 302 / + platform_session；JWT sub/name=openid、org=租户 org、
//     authVia='wechat-oa'、scopes=enabledGuestScopes 的返回（按回调租户取，非全局并集）
//  ⑥ 传输层（假微信 5xx）→ 302 /login?error=WECHAT_UNAVAILABLE（不吞成 BAD_CODE，
//     不写 login.fail——非用户过错）
//  ⑦ 账户统一 Task 4 两态分流：active link + Casdoor 有户 ⇒ 正式态（acct/ext、scopes=Casdoor
//     有效码）；悬空（getUser=null）/Casdoor 抛错 ⇒ 降级中间态（audit degraded=dangling|
//     casdoor-down）；无 link ⇒ 与现状完全同形；findActiveLink DB 故障 ⇒ 500 裸露未发 cookie
//  ⑧ 会话短路（issue #560，入口即授权）：有有效会话 + next ⇒ 302 next、不种 state；无 next ⇒
//     回 "/"；与 UA 无关；短路路同样过 safeNextPath；会话过期 ⇒ 不算有会话，回落授权路。
//
// 租户 fixture：**复用 seedDemo 的 acme**（beforeAll 幂等补上 wechat_oa_* 两列——branding
// 输出不含 OA 字段、auth-wecom 断言不碰这两列，互不干扰），beta 天然就是①的未配置租户。
// 刻意**不**另插新租户/域名：tenant.test.ts 钉死了租户清单 ['acme','beta'] 与域名收敛集，
// 持久化的第三租户会把它打红。audit 断言一律加 actor 过滤——vitest 并行文件同写 acme 的
// audit 行（auth-wecom 的 stranger/wo_* 等），只按 tenant+action 取最新行会抖。
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import { Hono } from 'hono'
import { testClient } from 'hono/testing'
import { fileURLToPath } from 'node:url'
import {
  SCOPES_TTL_SEC,
  SESSION_TTL_SEC,
  signSession,
  verifySession,
  type CasdoorClient,
} from '@platform/auth-core'
import { runMigrations } from '../migrate'
import { seedDemo } from '../seed'
import { resolveTenantMiddleware, type TenantEnv } from '../tenant'
import { sessionMiddleware, type CasdoorFactory, type SessionEnv } from '../session-middleware'
import { identityOf } from '../identity/test-util'
import type { IdentityStoreFactory } from '../identity/identity-store-factory'
import { PgIdentityStore } from '../identity/pg-identity-store'
import { wechatOaRoutes, OA_ANON_ACTOR, safeNextPath } from './auth-wechat-oa'
import {
  findActiveLink as findActiveLinkStore,
  listActiveExternalIds as listActiveExternalIdsStore,
  upsertLink,
} from '../identity-links'
import { TENANT_FAIL_LIMIT, createLoginLimiter, type LoginLimiter } from '../rate-limit'

const dbUrl = process.env.DATABASE_URL
const SECRET = 'test-session-secret-0123456789abcdef' // ≥32 字符，测试专用
const PUBLIC_ORIGIN = 'https://portal.test'
const CALLBACK = `${PUBLIC_ORIGIN}/api/platform/auth/wechat-oa/callback`
/** stub 的「已启用 fixture 模块 guest 码」（enabledGuestScopes 契约的返回形状） */
const GUEST_SCOPES = ['guestmod:guest']

// 消费者微信 H5 UA（只认 MicroMessenger；带 wxwork 的是企微路，不混用）
const WECHAT_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.42(0x18002a30) NetType/WIFI Language/zh_CN'
const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/128.0 Safari/605.1.15'

// 恒抛工厂（双用途绊线）：① sessionMiddleware 只在带有效 platform_session 的请求里才会调
// 工厂（scopes 刷新分支），本文件访客/老化用例全走 guestScopes 路 ⇒ 恒不应触达；② 路由
// 两态分流的 casdoor 成员缺省也用它——无 link（中间态）的用例根本不该构造 Casdoor client，
// 真触达即用例写错（⑦ 正式态/降级用例显式注入假工厂）
const neverCasdoor: CasdoorFactory = () => {
  throw new Error('wechat-oa 路不应触达 Casdoor')
}

// 假微信 snsapi_base 端点（api.weixin.qq.com/sns/oauth2/access_token）三态：
// 200+openid=成功；200+errcode≠0=code 被拒（wechatOaOpenidForCode 返 null）；5xx=传输层（throw）
function wechatJson(body: unknown, status = 200): typeof globalThis.fetch {
  return (() => Promise.resolve(Response.json(body, { status }))) as typeof globalThis.fetch
}
const okWechat = wechatJson({ errcode: 0, openid: 'o_visitor_1' })
const rejectedWechat = wechatJson({ errcode: 40029, errmsg: 'invalid code' })
const downWechat = wechatJson('bad gateway', 502)

type AppClient = ReturnType<typeof testClient<ReturnType<typeof makeApp>>>

interface MakeAppOpts {
  limiter?: LoginLimiter
  enabledGuestScopes?: (tenantId: number) => Promise<string[]>
  wechatFetch?: typeof globalThis.fetch
  /** 会话中间件的 Casdoor 工厂（生命周期用例注入「getUser 恒 null」的计数桩）；缺省不应触达 */
  sessionCasdoor?: CasdoorFactory
  /** 会话中间件的访客码解析器（app.ts 从 loader runtime.enabledGuestScopes 注入的同位物） */
  guestScopes?: (tenantId: number) => Promise<string[]>
  /** 路由两态分流的 Casdoor 工厂（⑦ 正式态/降级用例注入假 Casdoor）；缺省恒抛绊线（见 neverCasdoor） */
  routeCasdoor?: CasdoorFactory
  /** 路由两态分流的身份存储工厂（平台源用例直接塞 PgIdentityStore）；给了就不看 routeCasdoor */
  routeIdentity?: IdentityStoreFactory
  /** 路由的 active 绑定查询（缺省绑真 store，identity-links 同源）；⑦ DB 故障用例注入恒抛桩 */
  findActiveLink?: (org: string, externalId: string) => Promise<{ casdoorName: string } | null>
  /** 路由的绑定集合查询（缺省绑真 store） */
  listActiveExternalIds?: (org: string, casdoorName: string) => Promise<string[]>
}

/** 宿主形态缩样（app.ts 装配链的对应段）：租户 → 会话 → wechat-oa 路由 */
function makeApp(pool: Pool, opts: MakeAppOpts = {}) {
  return new Hono<TenantEnv & SessionEnv>()
    .use('*', resolveTenantMiddleware({ pool, mode: 'multi', platformOrg: '' }))
    .use('*', sessionMiddleware({
      // 身份自持 P2b：调用点只认 IdentityStore 工厂；测试仍给 Casdoor 形状的桩，经适配器包一层（绊线照旧是绊线）
      identity: identityOf(opts.sessionCasdoor ?? neverCasdoor),
      sessionSecret: SECRET,
      guestScopes: opts.guestScopes,
    }))
    .route(
      '/api/platform/auth/wechat-oa',
      wechatOaRoutes({
        sessionSecret: SECRET,
        pool,
        limiter: opts.limiter ?? createLoginLimiter(),
        publicOrigin: PUBLIC_ORIGIN,
        enabledGuestScopes: opts.enabledGuestScopes ?? (async () => GUEST_SCOPES),
        wechatFetch: opts.wechatFetch,
        identity: opts.routeIdentity ?? identityOf(opts.routeCasdoor ?? neverCasdoor),
        findActiveLink:
          opts.findActiveLink ?? ((org, externalId) => findActiveLinkStore(pool, org, externalId)),
        listActiveExternalIds:
          opts.listActiveExternalIds
          ?? ((org, casdoorName) => listActiveExternalIdsStore(pool, org, casdoorName)),
      }),
    )
}

function setCookies(res: Response): string[] {
  return typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie') ?? ''].filter(Boolean)
}

function sessionToken(res: Response): string {
  const m = /platform_session=([^;]+)/.exec(setCookies(res).join('\n'))
  if (!m) throw new Error('response has no platform_session Set-Cookie')
  return m[1]!
}

function stateToken(res: Response): string {
  const m = /wechat_oa_state=([^;]+)/.exec(setCookies(res).join('\n'))
  if (!m) throw new Error('response has no wechat_oa_state Set-Cookie')
  return m[1]!
}

describe.skipIf(!dbUrl)('公众号访客登录路由（wechat-oa）', () => {
  let pool: Pool
  let acmeId: number

  beforeAll(async () => {
    pool = new Pool({ connectionString: dbUrl })
    await runMigrations(pool, 'platform', fileURLToPath(new URL('../migrations', import.meta.url)))
    await seedDemo(pool)
    // acme 幂等补上公众号配置（配置存在即启用——非 login_methods）；beta 保持两列 NULL
    await pool.query(
      "update platform.tenant set wechat_oa_app_id = 'wx_oa_demo', wechat_oa_secret = 'oa-secret'"
        + " where slug = 'acme'",
    )
    const { rows } = await pool.query<{ id: number }>(
      "select id from platform.tenant where slug = 'acme'",
    )
    acmeId = rows[0]!.id
  })

  afterAll(async () => {
    // 本组（⑦ 两态分流）link 行走前清扫：upsert 幂等、重跑不炸，但共享库不该攒下本组
    // 专属前缀的行——后续会话若对 acme 的 identity_link 有假设，别让本组的残留背锅
    await pool.query(
      'delete from platform.identity_link where org = $1'
        + ' and (external_id = any($2::text[]) or casdoor_name = any($3::text[]))',
      [
        'acme',
        ['o_t4_linked', 'o_t4_dangling', 'o_t4_down', 'o_t4_plain', 'o_t4_dbfail'],
        ['t4_acct', 't4_gone'],
      ],
    )
    await pool.end()
  })

  /** 在 acme 租户上走 /silent 拿一枚有效 state（微信 UA） */
  async function silentState(client: AppClient): Promise<string> {
    const res = await client.api.platform.auth['wechat-oa'].silent.$get(undefined, {
      headers: { host: 'acme.test', 'user-agent': WECHAT_UA },
    })
    expect(res.status).toBe(302)
    return stateToken(res)
  }

  // ① 未配置公众号（seedDemo 的 beta 两列皆 NULL）⇒ 404 JSON（配置存在即启用的反面）
  it('/silent：未配公众号的租户 → 404 {"error":"WECHAT_OA_NOT_CONFIGURED"}', async () => {
    const client = testClient(makeApp(pool))
    const res = await client.api.platform.auth['wechat-oa'].silent.$get(undefined, {
      headers: { host: 'beta.test', 'user-agent': WECHAT_UA },
    })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'WECHAT_OA_NOT_CONFIGURED' })
  })

  // ② 微信内 UA：302 微信授权页 + state cookie 绑定；非微信 UA 降级回登录页
  it('/silent：MicroMessenger UA → 302 微信 snsapi_base 授权 URL + cookie HttpOnly/Max-Age=300/SameSite=Lax；非微信 UA → 302 /login', async () => {
    const client = testClient(makeApp(pool))
    const res = await client.api.platform.auth['wechat-oa'].silent.$get(undefined, {
      headers: { host: 'acme.test', 'user-agent': WECHAT_UA },
    })
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc.startsWith('https://open.weixin.qq.com/connect/oauth2/authorize?')).toBe(true)
    const q = new URL(loc).searchParams
    expect(q.get('appid')).toBe('wx_oa_demo')
    expect(q.get('scope')).toBe('snsapi_base')
    expect(q.get('response_type')).toBe('code')
    // redirect_uri 是我们自己的回调（不带 via——本路只有一种 code，无需分路标记）
    expect(q.get('redirect_uri')).toBe(CALLBACK)
    expect(loc.endsWith('#wechat_redirect')).toBe(true)
    const state = stateToken(res)
    expect(q.get('state')).toBe(state) // url 里的 state 与 cookie 里的是同一枚
    const sc = setCookies(res).join('\n')
    expect(sc).toContain('wechat_oa_state=')
    expect(sc).toContain('HttpOnly')
    expect(sc).toContain('Max-Age=300')
    expect(sc).toContain('SameSite=Lax')
    expect(sc).not.toContain('Domain=') // host-only，与 platform_session 同纪律

    // 桌面浏览器（非 MicroMessenger）误触：降级 302 /login，不种 state、不跳微信
    const desktop = await client.api.platform.auth['wechat-oa'].silent.$get(undefined, {
      headers: { host: 'acme.test', 'user-agent': DESKTOP_UA },
    })
    expect(desktop.status).toBe(302)
    expect(desktop.headers.get('location')).toBe('/login')
    expect(setCookies(desktop)).toEqual([])
  })

  // ②b 会话短路（入口即授权，issue #560）：`/silent` 的语义是「**确保有会话**」而非「跳微信」。
  // 入口（公众号菜单）因此可直指 `/silent?next=<页面>` ⇒ SPA 只载一次（此前要白载一遍去撞 401）。
  it('★ #560：有有效会话 + next ⇒ 302 到 next，不种 state、不构造微信 URL（省一次微信往返）', async () => {
    const client = testClient(makeApp(pool))
    const res = await client.api.platform.auth['wechat-oa'].silent.$get(
      { query: { next: '/app/aftersales/' } },
      {
        headers: {
          host: 'acme.test',
          'user-agent': WECHAT_UA,
          cookie: `platform_session=${await freshGuestSession()}`,
        },
      },
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/app/aftersales/')
    // 短路路不去微信 ⇒ 不种 state cookie（种了就是「拿回来没人用」的死 cookie）
    expect(setCookies(res).join('\n')).not.toContain('wechat_oa_state=')
  })

  it('★ #560：有有效会话但无 next ⇒ 302 "/"（与 callback 缺 next 的回落同形）', async () => {
    const client = testClient(makeApp(pool))
    const res = await client.api.platform.auth['wechat-oa'].silent.$get(undefined, {
      headers: {
        host: 'acme.test',
        'user-agent': WECHAT_UA,
        cookie: `platform_session=${await freshGuestSession()}`,
      },
    })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')
  })

  it('★ #560：短路与 UA 无关——桌面上带着会话进来也放行（UA/配置只挡「需要去微信」的情形）', async () => {
    const client = testClient(makeApp(pool))
    const res = await client.api.platform.auth['wechat-oa'].silent.$get(
      { query: { next: '/app/aftersales/' } },
      {
        headers: {
          host: 'acme.test',
          'user-agent': DESKTOP_UA,
          cookie: `platform_session=${await freshGuestSession()}`,
        },
      },
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/app/aftersales/')
  })

  it('★ #560：短路路也过 safeNextPath——有会话 + 外部 next ⇒ 回 "/"，不开开放重定向', async () => {
    const client = testClient(makeApp(pool))
    const res = await client.api.platform.auth['wechat-oa'].silent.$get(
      { query: { next: '//evil.test' } },
      {
        headers: {
          host: 'acme.test',
          'user-agent': WECHAT_UA,
          cookie: `platform_session=${await freshGuestSession()}`,
        },
      },
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')
  })

  it('★ #560：会话已过期 ⇒ 不算「有会话」，回落正常授权路（302 微信 + state cookie）', async () => {
    const client = testClient(makeApp(pool))
    const res = await client.api.platform.auth['wechat-oa'].silent.$get(
      { query: { next: '/app/aftersales/' } },
      {
        headers: {
          host: 'acme.test',
          'user-agent': WECHAT_UA,
          cookie: `platform_session=${await expiredGuestSession()}`,
        },
      },
    )
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc.startsWith('https://open.weixin.qq.com/connect/oauth2/authorize?')).toBe(true)
    expect(setCookies(res).join('\n')).toContain('wechat_oa_state=') // 过期 ⇒ 走授权路，照常种 state
  })

  // ③ 错 state（cookie 与 query 不一致）→ 302 /login?error=BAD_STATE；该路自计数 ⇒ 推满后拦
  it('callback：state 与 cookie 不一致 → 302 /login?error=BAD_STATE 且 limiter 计数 ⇒ 第 N+1 次 TOO_MANY_REQUESTS', async () => {
    const limiter = createLoginLimiter()
    const client = testClient(makeApp(pool, { limiter }))
    const call = () =>
      client.api.platform.auth['wechat-oa'].callback.$get(
        { query: { code: 'any-code', state: 'aaa' } },
        { headers: { host: 'acme.test', cookie: 'wechat_oa_state=bbb' } },
      )
    const first = await call()
    expect(first.status).toBe(302)
    expect(first.headers.get('location')).toBe('/login?error=BAD_STATE')
    expect(setCookies(first)).toEqual([])
    // 反证「且 limiter 计数」：BAD_STATE 流量自己把 wechat-oa 门推满（若该分支不 record，
    // 恒 BAD_STATE 永不 429——连 /silent 都不需要即可循环打）
    for (let i = 1; i < TENANT_FAIL_LIMIT; i++) {
      const res = await call()
      expect(res.status).toBe(302)
      expect(res.headers.get('location')).toBe('/login?error=BAD_STATE')
    }
    const blocked = await call()
    expect(blocked.status).toBe(302) // 状态码断言（同 auth-wecom.test.ts S3 口径）：不是 JSON 429
    expect(blocked.headers.get('location')).toBe('/login?error=TOO_MANY_REQUESTS')
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
  })

  // ④ code 被拒（HTTP 200 + errcode≠0——微信 API 的特殊错误形状）→ BAD_CODE + audit 留痕
  it('callback：code 被拒（假微信 200+errcode）→ 302 /login?error=BAD_CODE + audit login.fail(via=wechat-oa, reason=no-openid)', async () => {
    const client = testClient(makeApp(pool, { wechatFetch: rejectedWechat }))
    const state = await silentState(client)
    const res = await client.api.platform.auth['wechat-oa'].callback.$get(
      { query: { code: 'rejected-code', state } },
      { headers: { host: 'acme.test', cookie: `wechat_oa_state=${state}` } },
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login?error=BAD_CODE')
    expect(setCookies(res)).toEqual([])
    // audit：拿不到 openid 的内容物失败——actor 过滤钉死本用例（并行文件同写 acme 的
    // login.fail，如 auth-wecom 的 no-account 行；OA_ANON_ACTOR 只有本路由会写）
    const { rows } = await pool.query<{
      action: string
      actor: string
      detail: { via?: string; reason?: string }
    }>(
      'select action, actor, detail from platform.audit'
        + ' where tenant_id = $1 and actor = $2 order by id desc limit 1',
      [acmeId, OA_ANON_ACTOR],
    )
    expect(rows[0]).toMatchObject({
      action: 'login.fail',
      actor: OA_ANON_ACTOR,
      detail: { via: 'wechat-oa', reason: 'no-openid' },
    })
  })

  // ⑤ 成功全链：微信回 openid → 访客 session（sub/name=openid、org=租户 org、scopes=guest 码）
  it('callback：成功 → 302 / + platform_session（sub=openid、authVia=wechat-oa、scopes=enabledGuestScopes 按回调租户取）+ audit login.ok', async () => {
    const seenTenantIds: number[] = []
    const client = testClient(
      makeApp(pool, {
        wechatFetch: okWechat,
        enabledGuestScopes: async (tenantId) => {
          seenTenantIds.push(tenantId)
          return GUEST_SCOPES
        },
      }),
    )
    const state = await silentState(client)
    const res = await client.api.platform.auth['wechat-oa'].callback.$get(
      { query: { code: 'good-code', state } },
      { headers: { host: 'acme.test', cookie: `wechat_oa_state=${state}` } },
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')
    const p = await verifySession(sessionToken(res), SECRET)
    expect(p?.sub).toBe('o_visitor_1') // openid 即身份——不落 Casdoor，sub 不是 Casdoor UUID
    expect(p?.name).toBe('o_visitor_1')
    expect(p?.org).toBe('acme')
    expect(p?.authVia).toBe('wechat-oa')
    expect(p?.scopes).toEqual(GUEST_SCOPES) // 已启用模块的 guest 码，不是全量权限码
    expect(seenTenantIds).toEqual([acmeId]) // scopes 按【回调租户】取，非全局并集
    const { rows } = await pool.query<{ action: string; actor: string; detail: { via?: string } }>(
      'select action, actor, detail from platform.audit'
        + " where tenant_id = $1 and actor = 'o_visitor_1' and action = 'login.ok' order by id desc limit 1",
      [acmeId],
    )
    expect(rows[0]).toMatchObject({
      action: 'login.ok',
      actor: 'o_visitor_1',
      detail: { via: 'wechat-oa' },
    })
  })

  // ⑥ 传输层故障（5xx）≠ 坏 code：WECHAT_UNAVAILABLE 如实呈现，不写 login.fail
  it('callback：假微信 5xx → 302 /login?error=WECHAT_UNAVAILABLE（不吞成 BAD_CODE），且不新增 login.fail', async () => {
    const client = testClient(makeApp(pool, { wechatFetch: downWechat }))
    const failCount = async (): Promise<number> => {
      const { rows } = await pool.query<{ n: string }>(
        'select count(*) as n from platform.audit where tenant_id = $1 and actor = $2',
        [acmeId, OA_ANON_ACTOR],
      )
      return Number(rows[0]!.n)
    }
    const before = await failCount()
    const state = await silentState(client)
    const res = await client.api.platform.auth['wechat-oa'].callback.$get(
      { query: { code: 'any-code', state } },
      { headers: { host: 'acme.test', cookie: `wechat_oa_state=${state}` } },
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login?error=WECHAT_UNAVAILABLE')
    expect(res.headers.get('location')).not.toContain('BAD_CODE')
    expect(setCookies(res)).toEqual([])
    // 传输故障非用户过错（与 ④ 的 no-openid 行对照）：一行本路的 login.fail 都不多
    expect(await failCount()).toBe(before)
  })

  // ---------------------------------------------------------------------------------------
  // I1 修复轮（审查裁定）：访客 session 的生命周期。签发时 sfa=iat，5 分钟（SCOPES_TTL_SEC）
  // 后首个请求命中 scopes 刷新——通用分支拿 openid（=p.name）去 Casdoor getUser，openid 在
  // Casdoor 没有账户 ⇒ 必返 null ⇒ userGone 清会话：7 天 TTL 的访客 session 实际活不过
  // 5 分钟。修复（方案 a）：wechat-oa 分支不查 Casdoor，用注入的 guestScopes（= runtime
  // enabledGuestScopes，app.ts 同位注入）按**当前租户**重算后重签。
  // ---------------------------------------------------------------------------------------

  /** 假 Casdoor：getUser 对任何名字都答「不存在」（真机对 openid 的必然回答）并计数——
   *  证明访客路的刷新**一次都不该碰它**（修复前这里被调且直接导致清会话） */
  function casdoorUserGone(): { factory: CasdoorFactory; getUserCalls: () => number } {
    let calls = 0
    const client = {
      getUser: async () => {
        calls += 1
        return null
      },
      getPermissions: async () => [],
    } as unknown as CasdoorClient
    return { factory: () => client, getUserCalls: () => calls }
  }

  /** 老化访客 token：sfa 距今 > SCOPES_TTL_SEC（触发刷新）、exp 剩 > 6 天（不触发续期）——
   *  与 auth.test.ts ⑥ 的 stale 造法同款。
   *  **连同旧 sfa 一起返回**：让「已刷新」可以**精确**断言（新 sfa > 旧 sfa），不依赖
   *  `Date.now()` 的秒边界 —— 那正是 #459 的假红根因（刷新落在第 N 秒、断言取到第 N+1 秒）。 */
  async function agedGuestSession(scopes: string[]): Promise<{ cookie: string; oldSfa: number }> {
    const oldSfa = Math.floor(Date.now() / 1000) - SCOPES_TTL_SEC - 60
    const cookie = await signSession(
      { sub: 'o_visitor_1', org: 'acme', name: 'o_visitor_1', scopes, authVia: 'wechat-oa' },
      SECRET,
      oldSfa,
    )
    return { cookie, oldSfa }
  }

  /** 有效访客 cookie（issue #560 会话短路用例）：iat/sfa=now，exp 剩满 7 天——既不触发 scopes
   *  刷新也不触发续期 ⇒ 中间件不重签、不碰 Casdoor（neverCasdoor 绊线保持沉默） */
  async function freshGuestSession(): Promise<string> {
    return signSession(
      { sub: 'o_visitor_1', org: 'acme', name: 'o_visitor_1', scopes: GUEST_SCOPES, authVia: 'wechat-oa' },
      SECRET,
    )
  }

  /** 过期访客 cookie：exp 已过 ⇒ 中间件不注 identity ⇒ 短路不生效（回到正常授权路） */
  async function expiredGuestSession(): Promise<string> {
    return signSession(
      { sub: 'o_visitor_1', org: 'acme', name: 'o_visitor_1', scopes: GUEST_SCOPES, authVia: 'wechat-oa' },
      SECRET,
      Math.floor(Date.now() / 1000) - SESSION_TTL_SEC - 60,
    )
  }

  it('★ I1：老 sfa 的访客 session 过刷新点 → 存活并按 guestScopes 重算重签，全程不碰 Casdoor', async () => {
    const gone = casdoorUserGone()
    const seenTenantIds: number[] = []
    const client = testClient(makeApp(pool, {
      sessionCasdoor: gone.factory,
      guestScopes: async (tenantId) => {
        seenTenantIds.push(tenantId)
        return GUEST_SCOPES
      },
    }))
    const { cookie: stale, oldSfa } = await agedGuestSession(['stale:guest'])
    // 任意过中间件链的请求即可（/silent 桌面 UA → 302 /login；刷新发生在中间件层，与路由无关）
    const before = Math.floor(Date.now() / 1000) // 刷新必然发生在此刻之后 ⇒ 下界恒成立、不引入 flake
    const res = await client.api.platform.auth['wechat-oa'].silent.$get(undefined, {
      headers: { host: 'acme.test', 'user-agent': DESKTOP_UA, cookie: `platform_session=${stale}` },
    })
    expect(res.status).toBe(302)
    expect(setCookies(res).join('\n')).not.toContain('Max-Age=0') // 未被清（修复前：userGone 清会话）
    const p = await verifySession(sessionToken(res), SECRET) // 重签后的新 cookie
    expect(p?.sub).toBe('o_visitor_1')
    expect(p?.authVia).toBe('wechat-oa')
    expect(p?.scopes).toEqual(GUEST_SCOPES) // stale 被替换为解析器真值
    // sfa 已刷新：精确判据 = **严格大于旧值**（#459：原先拿 Date.now() 比，跨秒即假红）；
    // 下界 `before` 再兜一次「确实变新了」，两条都不含秒边界。
    expect(p!.sfa).toBeGreaterThan(oldSfa)
    expect(p!.sfa).toBeGreaterThanOrEqual(before)
    expect(gone.getUserCalls()).toBe(0) // 访客路的刷新不碰 Casdoor（openid 在那没有账户）
    expect(seenTenantIds).toEqual([acmeId]) // 按当前租户重算，非全局并集
  })

  it('★ I1：停用模块后（guestScopes 返回 []）→ 刷新把访客 scopes 收缩为空——「停用即掉码」在 session 层延续', async () => {
    const gone = casdoorUserGone()
    const client = testClient(makeApp(pool, {
      sessionCasdoor: gone.factory,
      guestScopes: async () => [], // 模块被停用后 enabledGuestScopes 的真值
    }))
    const { cookie: stale } = await agedGuestSession(['guestmod:guest', 'othermod:guest'])
    const res = await client.api.platform.auth['wechat-oa'].silent.$get(undefined, {
      headers: { host: 'acme.test', 'user-agent': DESKTOP_UA, cookie: `platform_session=${stale}` },
    })
    expect(res.status).toBe(302)
    const p = await verifySession(sessionToken(res), SECRET)
    expect(p?.scopes).toEqual([]) // 旧码不沿用：停用后访客在下个刷新点掉码（而非拖满 7 天）
    expect(gone.getUserCalls()).toBe(0)
  })

  it('★ I1：guestScopes 抛错（DB 故障）→ 降级沿用旧 scopes、不重签不清会话，warn 带访客解析器来源', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const gone = casdoorUserGone()
      const client = testClient(makeApp(pool, {
        sessionCasdoor: gone.factory,
        guestScopes: async () => {
          throw new Error('guest scopes db down')
        },
      }))
      const { cookie: stale } = await agedGuestSession(['guestmod:guest'])
      const res = await client.api.platform.auth['wechat-oa'].silent.$get(undefined, {
        headers: { host: 'acme.test', 'user-agent': DESKTOP_UA, cookie: `platform_session=${stale}` },
      })
      expect(res.status).toBe(302) // 降级放行（可用性优先，同 Casdoor 降级口径）
      // 未重签（重签会把 sfa 抹成 now 遮蔽故障）、未清会话：本响应不带任何 platform_session Set-Cookie
      expect(setCookies(res).join('\n')).not.toContain('platform_session=')
      expect(gone.getUserCalls()).toBe(0)
      const lines = warn.mock.calls.map((a) => String(a[0] ?? ''))
      expect(lines).toHaveLength(1) // 信号不丢：降级留 warn（带 org 与来源）
      expect(lines[0]).toContain('acme')
      expect(lines[0]).toContain('访客码解析器')
    } finally {
      warn.mockRestore()
    }
  })

  // ---------------------------------------------------------------------------------------
  // M3b-2（spec §3.2 未登录节）：/silent?next= 回跳。`next` 完全由 URL 控制 ⇒ 不校验就是
  // 开放重定向（攻击者把刚完成微信授权的用户从**我们自己的可信域名**送去任意站点）。
  // 以下四条钉死「成功出口按校验过的 next 走」，且**旧契约一字不改**（无 next ⇒ 302 /）。
  // ---------------------------------------------------------------------------------------

  /** 走 /silent（可选带 next）拿 state cookie 载荷与其 state 段（首个 '.' 之前）——
   *  载荷形状 `<state>` 或 `<state>.<base64url(next)>`（同文件 stateCookie 契约，不新开 cookie） */
  async function silentNext(
    client: AppClient,
    next?: string,
  ): Promise<{ cookie: string; state: string }> {
    const res = await client.api.platform.auth['wechat-oa'].silent.$get(
      next === undefined ? undefined : { query: { next } },
      { headers: { host: 'acme.test', 'user-agent': WECHAT_UA } },
    )
    expect(res.status).toBe(302)
    const cookie = stateToken(res)
    return { cookie, state: cookie.split('.')[0]! }
  }

  const callbackWith = (client: AppClient, code: string, state: string, cookie: string) =>
    client.api.platform.auth['wechat-oa'].callback.$get(
      { query: { code, state } },
      { headers: { host: 'acme.test', cookie: `wechat_oa_state=${cookie}` } },
    )

  it('★ M3b-2：next 存在 → callback 成功 302 到 next（不是恒回 "/"）', async () => {
    const client = testClient(makeApp(pool, { wechatFetch: okWechat }))
    const { cookie, state } = await silentNext(client, '/app/aftersales/register')
    expect(cookie).toMatch(/^[0-9a-f-]{36}\./) // 载荷 = <uuid state>.<base64url(next)>
    const cb = await callbackWith(client, 'good-code', state, cookie)
    expect(cb.status).toBe(302)
    expect(cb.headers.get('location')).toBe('/app/aftersales/register')
  })

  it('★ M3b-2：next 是外部 URL → cookie 照发，但 callback 成功仍回 "/"（不成开放重定向）', async () => {
    const client = testClient(makeApp(pool, { wechatFetch: okWechat }))
    const { cookie, state } = await silentNext(client, 'https://evil.test')
    const cb = await callbackWith(client, 'good-code', state, cookie)
    expect(cb.status).toBe(302)
    expect(cb.headers.get('location')).toBe('/')
  })

  it('★ M3b-2：无 next → 行为与改动前一致（302 "/"），既有契约不回归', async () => {
    const client = testClient(makeApp(pool, { wechatFetch: okWechat }))
    const { cookie, state } = await silentNext(client)
    expect(cookie).not.toContain('.') // 无 next ⇒ 载荷只有 state（cookie 形状与改动前一致）
    const cb = await callbackWith(client, 'good-code', state, cookie)
    expect(cb.headers.get('location')).toBe('/')
  })

  it('★ M3b-2：BAD_STATE 判据没被 next 段破坏（cookie 里带 next 也要比 state）', async () => {
    const client = testClient(makeApp(pool, { wechatFetch: okWechat }))
    const { cookie } = await silentNext(client, '/app/aftersales')
    // 用**别的** state 打，cookie 原封带上 ⇒ 必须仍是 BAD_STATE
    const cb = await callbackWith(client, 'good-code', '00000000-0000-0000-0000-000000000000', cookie)
    expect(cb.headers.get('location')).toBe('/login?error=BAD_STATE')
  })

  // ---------------------------------------------------------------------------------------
  // 账户统一 Task 4：callback 两态分流。openid 查 platform.identity_link 的 active 绑定——
  //  · 正式态（active link 且 Casdoor 有户）：签正式 session（sub 仍=openid、name=acct、
  //    scopes=Casdoor effectiveScopes、带 acct/ext）；audit login.ok detail 带 acct（actor 仍
  //    openid，审计键连续）；
  //  · 降级（link 悬空 getUser=null / Casdoor 抛错）：照常发中间态会话，audit 带 degraded 标记
  //    ——登录路不因上游读故障阻塞（设计稿 §3.3：写操作才 fail-loudly）；
  //  · 无 link ⇒ 与现状完全同形（既有 ⑤ 即回归，这里再钉一条显式口径 + 绊线桩）。
  // link 行用 Task 2 的 upsertLink 直塞（store 契约归 identity-links.test.ts 管，这里钉路由侧
  // 消费语义）。external_id 一律 'o_t4_*' 专属前缀——**绝不碰既有用例的 'o_visitor_1'**（否则
  // 插入的 active 行会在共享库的下一次运行里把 ⑤ 打红：残留数据是共享库测试的头号坑）；
  // afterAll 走前清扫本组行。
  // ---------------------------------------------------------------------------------------

  /** 假微信按指定 openid 应答（既有 okWechat 钉死 o_visitor_1；本组用专属 openid 隔离残留数据） */
  const wechatOpenid = (openid: string) => wechatJson({ errcode: 0, openid })

  /** 假 Casdoor 工厂（形状照 casdoor-client 真机实测：getUser 返 {name,roles}|null 或抛——
   *  「明确说没这个人」=null、不可达=throw 的两分与 CasdoorClient.getUser 契约同源；
   *  getPermissions 返 [{users,roles,resources}] 记录数组）。记录 getUser 收到的名字供断言。 */
  function fakeCasdoor(
    user: { name: string; roles?: string[]; isForbidden?: boolean } | null | 'throw',
    perms: Array<{ users?: string[]; roles?: string[]; resources?: string[] }> = [],
  ): { factory: CasdoorFactory; getUserNames: () => string[] } {
    const names: string[] = []
    const client = {
      getUser: async (name: string) => {
        names.push(name)
        if (user === 'throw') throw new Error('casdoor unreachable')
        return user === null ? null : { ...user, isForbidden: user.isForbidden ?? false }
      },
      getPermissions: async () => perms,
    } as unknown as CasdoorClient
    return { factory: () => client, getUserNames: () => names }
  }

  /** 给 acme 插一条 active 绑定（Task 2 upsertLink 直塞，幂等可重跑） */
  const seedLink = (provider: 'wechat-oa' | 'wecom', externalId: string, casdoorName: string) =>
    upsertLink(pool, {
      org: 'acme',
      provider,
      externalId,
      casdoorName,
      phone: null,
      boundVia: 'manual',
      status: 'active',
      sourceApprovalId: null,
    })

  /** 本租户某 actor 最近一条 login.ok 的 audit detail（audit 断言一律 actor 过滤——同文件头注） */
  const latestLoginOkDetail = async (actor: string): Promise<Record<string, unknown> | undefined> => {
    const { rows } = await pool.query<{ detail: Record<string, unknown> }>(
      'select detail from platform.audit'
        + " where tenant_id = $1 and actor = $2 and action = 'login.ok' order by id desc limit 1",
      [acmeId, actor],
    )
    return rows[0]?.detail
  }

  it('⑦ 正式态：active link + Casdoor 有户 ⇒ token 带 acct/ext，scopes=Casdoor 有效码（非 guest 码）', async () => {
    await seedLink('wechat-oa', 'o_t4_linked', 't4_acct')
    // users 直挂 + 角色关联两路各给一路码（effectiveScopes 的两条匹配路都吃到）
    const fake = fakeCasdoor(
      { name: 't4_acct', roles: ['t4_role'] },
      [
        { users: ['acme/t4_acct'], roles: [], resources: ['moda:view', 'modb:edit'] },
        { users: [], roles: ['acme/t4_role'], resources: ['modc:admin'] },
      ],
    )
    const client = testClient(
      makeApp(pool, { wechatFetch: wechatOpenid('o_t4_linked'), routeCasdoor: fake.factory }),
    )
    const state = await silentState(client)
    const res = await client.api.platform.auth['wechat-oa'].callback.$get(
      { query: { code: 'good-code', state } },
      { headers: { host: 'acme.test', cookie: `wechat_oa_state=${state}` } },
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')
    const p = await verifySession(sessionToken(res), SECRET)
    // sub 仍 = openid（设计稿 §3.1 修订：sub 不迁移），但 name/acct 已升为 Casdoor 账户
    expect(p?.sub).toBe('o_t4_linked')
    expect(p?.name).toBe('t4_acct')
    expect(p?.acct).toBe('t4_acct')
    expect(p?.org).toBe('acme')
    expect(p?.authVia).toBe('wechat-oa')
    // scopes = Casdoor 有效码（users 直挂 ∪ 角色关联，normalizeScopes 去重排序）——不是 guest 码
    expect(p?.scopes).toEqual(['moda:view', 'modb:edit', 'modc:admin'])
    // 绑定集合含本 openid（其余渠道绑定归下一条用例）
    expect(p?.ext).toContain('o_t4_linked')
    // 查询打在 acct 上而不是 openid（openid 在 Casdoor 没有账户，查它必 null）
    expect(fake.getUserNames()).toEqual(['t4_acct'])
    // audit：actor 仍 openid（审计键连续），detail 带 acct
    expect(await latestLoginOkDetail('o_t4_linked')).toEqual({ via: 'wechat-oa', acct: 't4_acct' })
  })

  it('⑦ 正式态：Casdoor 用户被禁用 ⇒ 302 /login?error=NO_ACCOUNT，不降级访客', async () => {
    await seedLink('wechat-oa', 'o_t4_forbidden', 't4_forbidden_acct')
    const fake = fakeCasdoor(
      { name: 't4_forbidden_acct', roles: [], isForbidden: true },
      [{ users: ['acme/t4_forbidden_acct'], resources: ['moda:view'] }],
    )
    const client = testClient(
      makeApp(pool, { wechatFetch: wechatOpenid('o_t4_forbidden'), routeCasdoor: fake.factory }),
    )
    const state = await silentState(client)
    const res = await client.api.platform.auth['wechat-oa'].callback.$get(
      { query: { code: 'good-code', state } },
      { headers: { host: 'acme.test', cookie: `wechat_oa_state=${state}` } },
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login?error=NO_ACCOUNT')
    expect(res.headers.getSetCookie().join('\n')).not.toContain('platform_session=')
  })

  it('⑦ 正式态：绑定集合含本 openid 之外的其他渠道绑定（wecom 行）', async () => {
    await seedLink('wechat-oa', 'o_t4_linked', 't4_acct')
    await seedLink('wecom', 'wecom_t4_x', 't4_acct')
    const fake = fakeCasdoor(
      { name: 't4_acct', roles: [] },
      [{ users: ['acme/t4_acct'], resources: ['moda:view'] }],
    )
    const client = testClient(
      makeApp(pool, { wechatFetch: wechatOpenid('o_t4_linked'), routeCasdoor: fake.factory }),
    )
    const state = await silentState(client)
    const res = await client.api.platform.auth['wechat-oa'].callback.$get(
      { query: { code: 'good-code', state } },
      { headers: { host: 'acme.test', cookie: `wechat_oa_state=${state}` } },
    )
    const p = await verifySession(sessionToken(res), SECRET)
    // ext = 本 openid + 其他 active 渠道绑定；store 无 order by（Task 2 已登记项）⇒
    // 集合断言，不赌 DB 返回序
    expect([...new Set(p?.ext ?? [])].sort()).toEqual(['o_t4_linked', 'wecom_t4_x'])
    // 本 openid 恰好出现一次（它也在 link 表里，拼接时必须去重）
    expect(p?.ext?.filter((x) => x === 'o_t4_linked')).toHaveLength(1)
  })

  it('⑦ 降级：link 悬空（getUser=null）⇒ 中间态 token（无 acct/ext）+ audit degraded=dangling', async () => {
    await seedLink('wechat-oa', 'o_t4_dangling', 't4_gone')
    const fake = fakeCasdoor(null) // Casdoor 明确说没这个人（真机 200+ok+data:null 形状）
    const client = testClient(
      makeApp(pool, { wechatFetch: wechatOpenid('o_t4_dangling'), routeCasdoor: fake.factory }),
    )
    const state = await silentState(client)
    const res = await client.api.platform.auth['wechat-oa'].callback.$get(
      { query: { code: 'good-code', state } },
      { headers: { host: 'acme.test', cookie: `wechat_oa_state=${state}` } },
    )
    // 登录路不因悬空阻塞：照常 302 + 中间态会话（与 ⑤ 同形）
    expect(res.status).toBe(302)
    const p = await verifySession(sessionToken(res), SECRET)
    expect(p?.sub).toBe('o_t4_dangling')
    expect(p?.name).toBe('o_t4_dangling')
    expect(p?.scopes).toEqual(GUEST_SCOPES)
    expect(p?.acct).toBeUndefined()
    expect(p?.ext).toBeUndefined()
    // audit 留降级标记：数据漂移（link 指向已删账户）从此有观测点
    expect(await latestLoginOkDetail('o_t4_dangling'))
      .toEqual({ via: 'wechat-oa', degraded: 'dangling', acct: 't4_gone' })
  })

  it('⑦ 降级：Casdoor 抛错 ⇒ 中间态 token + audit degraded=casdoor-down（登录不被上游故障阻塞）', async () => {
    await seedLink('wechat-oa', 'o_t4_down', 't4_acct')
    const fake = fakeCasdoor('throw')
    const client = testClient(
      makeApp(pool, { wechatFetch: wechatOpenid('o_t4_down'), routeCasdoor: fake.factory }),
    )
    const state = await silentState(client)
    const res = await client.api.platform.auth['wechat-oa'].callback.$get(
      { query: { code: 'good-code', state } },
      { headers: { host: 'acme.test', cookie: `wechat_oa_state=${state}` } },
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')
    const p = await verifySession(sessionToken(res), SECRET)
    expect(p?.sub).toBe('o_t4_down')
    expect(p?.acct).toBeUndefined()
    expect(p?.scopes).toEqual(GUEST_SCOPES)
    expect(await latestLoginOkDetail('o_t4_down'))
      .toEqual({ via: 'wechat-oa', degraded: 'casdoor-down', acct: 't4_acct' })
  })

  it('⑦ 中间态：无 link ⇒ 与现状完全同形（路由 Casdoor 工厂恒抛桩全程不被触达）', async () => {
    // 'o_t4_plain' 从未插过 link 行；routeCasdoor 走 makeApp 缺省恒抛桩——分流若错误地拿
    // openid 去 Casdoor，这里会 500 裸露而不是发会话（绊线即断言）
    const client = testClient(makeApp(pool, { wechatFetch: wechatOpenid('o_t4_plain') }))
    const state = await silentState(client)
    const res = await client.api.platform.auth['wechat-oa'].callback.$get(
      { query: { code: 'good-code', state } },
      { headers: { host: 'acme.test', cookie: `wechat_oa_state=${state}` } },
    )
    expect(res.status).toBe(302)
    const p = await verifySession(sessionToken(res), SECRET)
    expect(p?.sub).toBe('o_t4_plain')
    expect(p?.name).toBe('o_t4_plain')
    expect(p?.scopes).toEqual(GUEST_SCOPES)
    expect(p?.acct).toBeUndefined()
    expect(p?.ext).toBeUndefined()
    // audit 与改动前逐键一致（toEqual 全等：不得混入 degraded 等新键）
    expect(await latestLoginOkDetail('o_t4_plain')).toEqual({ via: 'wechat-oa' })
  })

  it('⑦ findActiveLink DB 故障 ⇒ 500 裸露、未发任何 cookie（与 scopes 取数同姿态，fail-loudly）', async () => {
    const client = testClient(makeApp(pool, {
      wechatFetch: wechatOpenid('o_t4_dbfail'),
      findActiveLink: async () => {
        throw new Error('identity_link db down')
      },
    }))
    const state = await silentState(client)
    const res = await client.api.platform.auth['wechat-oa'].callback.$get(
      { query: { code: 'good-code', state } },
      { headers: { host: 'acme.test', cookie: `wechat_oa_state=${state}` } },
    )
    expect(res.status).toBe(500)
    expect(setCookies(res)).toEqual([]) // 未发会话——绝不静默降级成访客会话
  })
})

// -----------------------------------------------------------------------------------------
// M3b-2（spec §3.2 未登录节）：回跳目标白名单化。导出供测试**同源**断言（形状照 OA_ANON_ACTOR
// 的先例），而不是在测试里重写一份规则——两份规则 = 第二个事实源，将来只改一边。
// 纯函数、不需要 DB ⇒ 刻意放在 describe.skipIf 之外（无 DATABASE_URL 时这几条仍跑）。
// -----------------------------------------------------------------------------------------
describe('safeNextPath：只放行同源相对路径（开放重定向防护）', () => {
  it('合法相对路径原样返回', () => {
    expect(safeNextPath('/app/aftersales')).toBe('/app/aftersales')
    expect(safeNextPath('/app/aftersales/register?x=1')).toBe('/app/aftersales/register?x=1')
  })
  it('缺失 / 空 ⇒ 回落 "/"', () => {
    expect(safeNextPath(undefined)).toBe('/')
    expect(safeNextPath('')).toBe('/')
  })
  it('外部 URL ⇒ 回落 "/"（协议相对 // 是跨源，必须挡）', () => {
    for (const bad of ['https://evil.test', 'http://evil.test', '//evil.test', '/\\evil.test', 'evil.test', 'javascript:alert(1)']) {
      expect(safeNextPath(bad), bad).toBe('/')
    }
  })
  it('控制字符 ⇒ 回落 "/"（Location 头不能带 CR/LF）', () => {
    expect(safeNextPath('/a\r\nSet-Cookie: x=1')).toBe('/')
  })
})

// ── 平台源（身份自持 P2b-守卫）：公众号正式态在平台身份库上的行为 ───────────────────────────
// 上面 ⑦ 那组走的是 casdoor 源（对象桩经适配器）。身份源拨到 platform 后本路由一行不改，
// 换的只是工厂——这组把工厂换成真的 PgIdentityStore，验平台库那条路的四个分支：
//   正式态（scopes 来自平台库的授权行）/ 悬空降级 / 已禁用 / 存储故障降级。
describe.skipIf(!dbUrl)('公众号正式态 × 平台身份库（身份源 = platform）', () => {
  /** 本组专用的 openid / 账号名 / 角色名：afterAll 自己清，不碰别的用例 */
  const PG = 'pg_'
  const OPENIDS = [`o_${PG}linked`, `o_${PG}dangling`, `o_${PG}forbidden`, `o_${PG}down`]
  const ACCOUNTS = [`${PG}acct`, `${PG}forbidden_acct`]
  const ROLE = `${PG}role`
  let pool: Pool
  let acmeId: number

  beforeAll(async () => {
    pool = new Pool({ connectionString: dbUrl })
    await runMigrations(pool, 'platform', fileURLToPath(new URL('../migrations', import.meta.url)))
    await seedDemo(pool)
    // 公众号配置存在即启用（与上面那组同款；seedDemo 不带这两列）
    await pool.query(
      "update platform.tenant set wechat_oa_app_id = 'wx_oa_demo', wechat_oa_secret = 'oa-secret' where slug = 'acme'",
    )
    const { rows } = await pool.query<{ id: number }>("select id from platform.tenant where slug = 'acme'")
    acmeId = rows[0]!.id
  })

  afterAll(async () => {
    await pool.query('delete from platform.identity_link where org = $1 and external_id = any($2::text[])', ['acme', OPENIDS]).catch(() => {})
    await pool.query('delete from platform.account where tenant_id = $1 and name = any($2::text[])', [acmeId, ACCOUNTS]).catch(() => {})
    // 角色还有授权时删不掉（迁移 026 的 restrict）：先清授权再删角色
    await pool.query('delete from platform.role_grant where tenant_id = $1 and role_name = $2', [acmeId, ROLE]).catch(() => {})
    await pool.query('delete from platform.role where tenant_id = $1 and name = $2', [acmeId, ROLE]).catch(() => {})
    await pool.end()
  })

  /** 平台源的身份存储工厂：与 app.ts 在 platform 源下造的是同一种东西 */
  const platformIdentity: IdentityStoreFactory = (org) => new PgIdentityStore(pool, org)

  /** 平台库里造账号；给 roles 就连角色带角色授权一起造（角色授 tenant:admin），给 codes 就直挂 */
  async function seedAccount(
    name: string,
    opts: { forbidden?: boolean; roles?: string[]; codes?: string[] } = {},
  ): Promise<void> {
    await pool.query(
      `insert into platform.account(tenant_id, name, display_name, is_forbidden, created_via)
       values ($1, $2, $2, $3, 'migration')
       on conflict (tenant_id, name) do update set is_forbidden = excluded.is_forbidden`,
      [acmeId, name, opts.forbidden === true],
    )
    for (const role of opts.roles ?? []) {
      await pool.query(
        `insert into platform.role(tenant_id, name, display_name) values ($1, $2, $2)
         on conflict (tenant_id, name) do update set display_name = excluded.display_name`,
        [acmeId, role],
      )
      await pool.query(
        'insert into platform.account_role(tenant_id, role_name, account_name) values ($1, $2, $3) on conflict do nothing',
        [acmeId, role, name],
      )
      await pool.query(
        `insert into platform.role_grant(tenant_id, code, role_name, granted_by) values ($1, 'tenant:admin', $2, 'pg_guard')
         on conflict do nothing`,
        [acmeId, role],
      )
    }
    for (const code of opts.codes ?? []) {
      await pool.query(
        'insert into platform.account_grant(tenant_id, code, account_name, granted_by) values ($1, $2, $3, $3) on conflict do nothing',
        [acmeId, code, name],
      )
    }
  }

  const seedLink = (externalId: string, casdoorName: string) =>
    upsertLink(pool, {
      org: 'acme', provider: 'wechat-oa', externalId, casdoorName,
      phone: null, boundVia: 'manual', status: 'active', sourceApprovalId: null,
    })

  /** 在 acme 租户上走 /silent 拿一枚有效 state（微信 UA） */
  async function silentState(client: AppClient): Promise<string> {
    const res = await client.api.platform.auth['wechat-oa'].silent.$get(undefined, {
      headers: { host: 'acme.test', 'user-agent': WECHAT_UA },
    })
    expect(res.status).toBe(302)
    return stateToken(res)
  }

  /** 正式态回调走一遭：假微信把 code 换成指定 openid */
  async function formalCallback(openid: string, identity: IdentityStoreFactory = platformIdentity): Promise<Response> {
    const client = testClient(makeApp(pool, { wechatFetch: wechatJson({ errcode: 0, openid }), routeIdentity: identity }))
    const state = await silentState(client)
    return client.api.platform.auth['wechat-oa'].callback.$get(
      { query: { code: 'good-code', state } },
      { headers: { host: 'acme.test', cookie: `wechat_oa_state=${state}` } },
    )
  }

  /** 该 openid 最近一条 login 审计的 action 与 detail */
  const latestLoginAudit = async (openid: string): Promise<{ action: string; detail: Record<string, unknown> } | undefined> =>
    (await pool.query<{ action: string; detail: Record<string, unknown> }>(
      'select action, detail from platform.audit where tenant_id = $1 and actor = $2 and action like $3 order by id desc limit 1',
      [acmeId, openid, 'login.%'],
    )).rows[0]

  it('正式态：active 绑定 + 平台库有账号 ⇒ token 带 acct/ext，scopes = 平台库的直挂 ∪ 角色', async () => {
    await seedLink(`o_${PG}linked`, `${PG}acct`)
    await seedAccount(`${PG}acct`, { roles: [ROLE], codes: ['ticket:edit'] })
    const res = await formalCallback(`o_${PG}linked`)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')
    const p = await verifySession(sessionToken(res), SECRET)
    // sub 仍 = openid；name/acct 升为平台库账号
    expect(p).toMatchObject({
      sub: `o_${PG}linked`, name: `${PG}acct`, acct: `${PG}acct`, org: 'acme', authVia: 'wechat-oa',
      scopes: ['tenant:admin', 'ticket:edit'], roles: [ROLE],
    })
    expect(p?.ext).toContain(`o_${PG}linked`)
    expect(await latestLoginAudit(`o_${PG}linked`)).toEqual({ action: 'login.ok', detail: { via: 'wechat-oa', acct: `${PG}acct` } })
  })

  it('悬空：active 绑定指向的账号在平台库里不存在 ⇒ 降级成中间态会话，audit 标 dangling', async () => {
    await seedLink(`o_${PG}dangling`, `${PG}gone_acct`) // 故意不建这个账号
    const res = await formalCallback(`o_${PG}dangling`)
    expect(res.status).toBe(302)
    const p = await verifySession(sessionToken(res), SECRET)
    expect(p).toMatchObject({ sub: `o_${PG}dangling`, name: `o_${PG}dangling`, authVia: 'wechat-oa', scopes: GUEST_SCOPES })
    expect(p?.acct).toBeUndefined()
    expect(await latestLoginAudit(`o_${PG}dangling`)).toEqual({
      action: 'login.ok', detail: { via: 'wechat-oa', degraded: 'dangling', acct: `${PG}gone_acct` },
    })
  })

  it('已禁用的账号 ⇒ 302 /login?error=NO_ACCOUNT，不降级成访客、不发会话', async () => {
    await seedLink(`o_${PG}forbidden`, `${PG}forbidden_acct`)
    await seedAccount(`${PG}forbidden_acct`, { forbidden: true, codes: ['ticket:edit'] })
    const res = await formalCallback(`o_${PG}forbidden`)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login?error=NO_ACCOUNT')
    expect(res.headers.getSetCookie().join('\n')).not.toContain('platform_session=')
    expect(await latestLoginAudit(`o_${PG}forbidden`)).toEqual({
      action: 'login.fail', detail: { via: 'wechat-oa', reason: 'forbidden', acct: `${PG}forbidden_acct` },
    })
  })

  it('存储故障（身份存储一查就抛）⇒ 登录不阻塞：降级成中间态会话，audit 标 casdoor-down', async () => {
    await seedLink(`o_${PG}down`, `${PG}acct`)
    // 平台库里没有这个 org ⇒ 存储第一次被用到就抛 UNKNOWN_ORG
    const lostOrg: IdentityStoreFactory = () => new PgIdentityStore(pool, 'no-such-org-for-guard')
    const res = await formalCallback(`o_${PG}down`, lostOrg)
    expect(res.status).toBe(302)
    const p = await verifySession(sessionToken(res), SECRET)
    expect(p).toMatchObject({ sub: `o_${PG}down`, name: `o_${PG}down`, authVia: 'wechat-oa', scopes: GUEST_SCOPES })
    expect(await latestLoginAudit(`o_${PG}down`)).toEqual({
      action: 'login.ok', detail: { via: 'wechat-oa', degraded: 'casdoor-down', acct: `${PG}acct` },
    })
  })
})
