// wecom-channel-auth.test.ts — 通道 C（企微渠道凭证 + X-Wecom-Userid）的鉴权契约。
//
// 与 pat-auth.test.ts 同一套装配/辅助（baseTenant / casdoorFor / withAlice / RequesterEnv）——
// 两个中间件在宿主里共用同一个 Env 求交，测试也用同一份，避免两处各写一份写歪。
import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { CasdoorClient } from '@platform/auth-core'
import { MockCasdoor } from '@platform/auth-core/src/test-util/mock-casdoor'
import { identityOf } from './identity/test-util'
import { REQUESTER_CHANNEL } from '@platform/sdk'
import { patIdentityMiddleware } from './pat-auth'
import { WECOM_USERID_HEADER, wecomChannelIdentityMiddleware } from './wecom-channel-auth'
import type { RequesterEnv } from './pat-auth'
import type { TenantRow } from './tenant'

// 本文件不碰库（通道 C 无 key 表），故**不设 DATABASE_URL 门**：恒跑。
// 曾与 pat-auth.test.ts 同用 describePg（那时那边要真库，靠它保证「整组同生共死」）；
// 那边改走注入端口后不再需要库，这条门也就失去了唯一的理由。
const TENANT = 9003
const ORG = 'acme'
const CHANNEL_KEY = 'channel-secret-for-test'

const baseTenant: TenantRow = {
  id: TENANT, slug: 'acme', casdoor_org: ORG, product_name: 'P', logo: null,
  primary_color: '#1677ff', background: '', login_methods: ['password'],
  wecom_corp_id: null, wecom_agent_id: null, wecom_secret: null, wecom_provider: null,
  wecom_auto_signup: false,
  wechat_oa_app_id: null, wechat_oa_secret: null,
  storage_endpoint: null, storage_region: null, storage_bucket: null,
  storage_access_key: null, storage_secret: null,
  // 审批应用凭据五列（OA P2，022）：本组用例不消费 ⇒ null（未配置）即可
  wecom_approval_corp_id: null, wecom_approval_agent_id: null, wecom_approval_secret: null,
  wecom_approval_token: null, wecom_approval_aes_key: null,
  created_at: new Date(),
}

function casdoorFor(mock: MockCasdoor) {
  return (org: string) =>
    new CasdoorClient({
      origin: mock.origin, clientId: 'test-client', clientSecret: '', org,
      adminUser: 'admin', adminPwd: 'pw',
    })
}

/** 一个「alice 在 acme、有 data:query」的 mock。绝大多数用例要的就是它。 */
const withAlice = () =>
  new MockCasdoor({
    users: [{ name: 'alice', password: 'pw', owner: ORG }],
    perms: [{ owner: ORG, users: ['alice'], resources: ['data:query'] }],
  })

describe('wecomChannelIdentityMiddleware', () => {
  /** 假 tenant 中间件 + 被测中间件 + 回显 handler（与 pat-auth.test.ts 同形）。 */
  function app(mock: MockCasdoor, channelKey: string | undefined = CHANNEL_KEY) {
    const a = new Hono<RequesterEnv>()
    a.use('*', async (c, next) => {
      c.set('tenant', baseTenant)
      await next()
    })
    a.use('/api/modules/*', wecomChannelIdentityMiddleware({
      identity: identityOf(casdoorFor(mock)), channelKey,
    }))
    a.post('/api/modules/data/query', (c) => c.json({
      userId: c.get('identity')?.userId ?? null,
      scopes: c.get('identity')?.scopes ?? null,
      channel: c.get(REQUESTER_CHANNEL) ?? null,
    }))
    return a
  }

  const call = (a: Hono<RequesterEnv>, headers: Record<string, string>) =>
    a.request('/api/modules/data/query', { method: 'POST', headers })

  it('渠道凭证正确 + X-Wecom-Userid: alice → 注入身份 + channel=wecom', async () => {
    const mock = withAlice(); await mock.start()
    const res = await call(app(mock), {
      'x-channel-key': CHANNEL_KEY, [WECOM_USERID_HEADER]: 'alice',
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ userId: 'alice', channel: 'wecom' })
    expect(body.scopes).toContain('data:query')
    await mock.stop()
  })

  it('渠道凭证错误 → 401 CHANNEL_KEY_INVALID', async () => {
    const mock = withAlice(); await mock.start()
    const res = await call(app(mock), {
      'x-channel-key': 'wrong', [WECOM_USERID_HEADER]: 'alice',
    })
    expect(res.status).toBe(401)
    expect((await res.json()).error).toBe('CHANNEL_KEY_INVALID')
    await mock.stop()
  })

  it('未配 DATA_WECOM_CHANNEL_KEY → 直接放行（该部署没开通道 C，不能把 /api/modules/* 全锁死）', async () => {
    // ⚠️ 本用例**不能**写成 `app(mock, undefined)`：那会命中形参默认值（= CHANNEL_KEY），
    // 测到的其实是"配了 key 但请求没带" ⇒ 401，而用例名说的是"没配 key"。
    // 「未配」这个部署形状由 `config.dataWecomChannelKey`（optional()）给 undefined，
    // 故这里显式手搭一个 channelKey 缺席的实例——部署形状在调用点自明。
    const mock = withAlice(); await mock.start()
    const a = new Hono<RequesterEnv>()
    a.use('*', async (c, next) => {
      c.set('tenant', baseTenant)
      await next()
    })
    a.use('/api/modules/*', wecomChannelIdentityMiddleware({
      identity: identityOf(casdoorFor(mock)),   // channelKey 缺席 = 通道 C 关闭
    }))
    a.post('/api/modules/data/query', (c) => c.json({
      userId: c.get('identity')?.userId ?? null,
      channel: c.get(REQUESTER_CHANNEL) ?? null,
    }))
    const res = await call(a, {})
    expect(res.status).toBe(200)
    expect((await res.json()).userId).toBeNull()
    await mock.stop()
  })

  it('缺 X-Wecom-Userid 头 → 401 WECOM_USERID_REQUIRED', async () => {
    const mock = withAlice(); await mock.start()
    const res = await call(app(mock), { 'x-channel-key': CHANNEL_KEY })
    expect(res.status).toBe(401)
    expect((await res.json()).error).toBe('WECOM_USERID_REQUIRED')
    await mock.stop()
  })

  it('通道 C 开启 + 无企微意图头 → 放行（本闸不管匿名/其他通道的请求）', async () => {
    // 闸缺陷回归（shanhai 2026-10-22）：修前对「没带 x-channel-key 的请求」无条件 401，
    // 把 PAT/端点门卫的错误形态盖成 CHANNEL_KEY_INVALID，首批冒烟被它误导。
    // 放行后的终局拒绝由各自的面负责（PAT 中间件 / 端点门卫 fail-closed），不在本闸。
    const mock = withAlice(); await mock.start()
    const res = await call(app(mock), {})
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.userId).toBeNull()
    expect(body.channel).toBeNull()
    await mock.stop()
  })

  it('带企微意图（仅 X-Wecom-Userid）但没带 key → 仍 401 CHANNEL_KEY_INVALID（fail-closed 不放松）', async () => {
    const mock = withAlice(); await mock.start()
    const res = await call(app(mock), { [WECOM_USERID_HEADER]: 'alice' })
    expect(res.status).toBe(401)
    expect((await res.json()).error).toBe('CHANNEL_KEY_INVALID')
    await mock.stop()
  })

  it('getUser 返 null（未关联）→ 401 WECOM_USER_NOT_LINKED', async () => {
    // 造法：userid 取一个 mock 里**不存在**的人（mock 没有删除方法，只能"从来没播过种"）。
    const mock = withAlice(); await mock.start()
    const res = await call(app(mock), {
      'x-channel-key': CHANNEL_KEY, [WECOM_USERID_HEADER]: 'ghost',
    })
    expect(res.status).toBe(401)
    expect((await res.json()).error).toBe('WECOM_USER_NOT_LINKED')
    await mock.stop()
  })

  it('用户被禁用 → 401 USER_DISABLED（与 PAT 同口径）', async () => {
    const mock = new MockCasdoor({
      users: [{ name: 'alice', password: 'pw', owner: ORG, isForbidden: true }],
      perms: [{ owner: ORG, users: ['alice'], resources: ['data:query'] }],
    })
    await mock.start()
    const res = await call(app(mock), {
      'x-channel-key': CHANNEL_KEY, [WECOM_USERID_HEADER]: 'alice',
    })
    expect(res.status).toBe(401)
    expect((await res.json()).error).toBe('USER_DISABLED')
    await mock.stop()
  })

  it('Casdoor 挂 → 503 CASDOOR_UNAVAILABLE（与 PAT 同口径：fail-closed，无缓存可降级）', async () => {
    const mock = withAlice(); await mock.start()
    await mock.stop()   // 关掉 → 连接失败
    const res = await call(app(mock), {
      'x-channel-key': CHANNEL_KEY, [WECOM_USERID_HEADER]: 'alice',
    })
    expect(res.status).toBe(503)
    expect((await res.json()).error).toBe('CASDOOR_UNAVAILABLE')
  })

  it('已有 identity（会话通道）→ 不覆盖（first-setter-wins）', async () => {
    const mock = withAlice(); await mock.start()
    const a = new Hono<RequesterEnv>()
    a.use('*', async (c, next) => {
      c.set('tenant', baseTenant)
      c.set('identity', { userId: 'sess', orgId: ORG, displayName: 'sess', scopes: [], hasScope: () => false })
      await next()
    })
    a.use('/api/modules/*', wecomChannelIdentityMiddleware({
      identity: identityOf(casdoorFor(mock)), channelKey: CHANNEL_KEY,
    }))
    a.post('/api/modules/data/query', (c) => c.json({
      userId: c.get('identity').userId,
      channel: c.get(REQUESTER_CHANNEL) ?? null,
    }))
    const res = await call(a, { 'x-channel-key': CHANNEL_KEY, [WECOM_USERID_HEADER]: 'alice' })
    const body = await res.json()
    expect(body).toMatchObject({ userId: 'sess', channel: null })
    await mock.stop()
  })

  it('多通道共存：通道 C 开启 + 合法 PAT（无企微意图头）→ pat 中间件放行身份，本闸不挡', async () => {
    // 与 app.ts §⑥.5 同构：pat 先、wecom 闸后。闸修前这条靠 first-setter-wins 也能过
    // （pat 已设 identity），本用例钉的是「闸改窄后 PAT 通路不受影响」的回归护栏。
    const mock = withAlice(); await mock.start()
    const a = new Hono<RequesterEnv>()
    a.use('*', async (c, next) => {
      c.set('tenant', baseTenant)
      await next()
    })
    a.use('/api/modules/*', patIdentityMiddleware({
      identity: identityOf(casdoorFor(mock)),
      resolveKey: async (token) =>
        token === 'dkq_valid-pat-token' ? { keyId: 1, org: ORG, casdoorUser: 'alice' } : null,
    }))
    a.use('/api/modules/*', wecomChannelIdentityMiddleware({
      identity: identityOf(casdoorFor(mock)), channelKey: CHANNEL_KEY,
    }))
    a.post('/api/modules/data/query', (c) => c.json({
      userId: c.get('identity')?.userId ?? null,
      channel: c.get(REQUESTER_CHANNEL) ?? null,
    }))
    const res = await call(a, { authorization: 'Bearer dkq_valid-pat-token' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ userId: 'alice', channel: 'pat' })
    await mock.stop()
  })

  // ── Wave 2（ref #985）：/toolbox 新路由上的多通道共存回归。两条合起来钉：
  // 同一新端点上，PAT 与企微意图互不干扰，通道 C 开启不影响 PAT 通路（#983 修的形态）。
  function toolboxApp(mock: MockCasdoor) {
    const a = new Hono<RequesterEnv>()
    a.use('*', async (c, next) => {
      c.set('tenant', baseTenant)
      await next()
    })
    a.use('/api/modules/*', patIdentityMiddleware({
      identity: identityOf(casdoorFor(mock)),
      resolveKey: async (token) =>
        token === 'dkq_valid-pat-token' ? { keyId: 1, org: ORG, casdoorUser: 'alice' } : null,
    }))
    a.use('/api/modules/*', wecomChannelIdentityMiddleware({
      identity: identityOf(casdoorFor(mock)), channelKey: CHANNEL_KEY,
    }))
    a.post('/api/modules/data/toolbox', (c) => c.json({
      userId: c.get('identity')?.userId ?? null,
      channel: c.get(REQUESTER_CHANNEL) ?? null,
    }))
    return a
  }

  it('多通道共存 ×/toolbox：通道 C 开启 + 合法 PAT（无企微意图头）→ pat 身份放行（Wave 2 新路由同规）', async () => {
    const mock = withAlice(); await mock.start()
    const res = await toolboxApp(mock).request('/api/modules/data/toolbox', {
      method: 'POST', headers: { authorization: 'Bearer dkq_valid-pat-token' },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ userId: 'alice', channel: 'pat' })
    await mock.stop()
  })

  it('多通道共存 ×/toolbox：带企微意图 → wecom 身份（新路由走同一闸，fail-closed 同链）', async () => {
    const mock = withAlice(); await mock.start()
    const res = await toolboxApp(mock).request('/api/modules/data/toolbox', {
      method: 'POST',
      headers: { 'x-channel-key': CHANNEL_KEY, [WECOM_USERID_HEADER]: 'alice' },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ userId: 'alice', channel: 'wecom' })
    await mock.stop()
  })
})
