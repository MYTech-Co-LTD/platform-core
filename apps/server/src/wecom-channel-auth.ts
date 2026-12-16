// wecom-channel-auth.ts — 通道 C（企微 × OpenClaw）的鉴权中间件。
//
// 身份模型采 data-analysis 生产方案：**企微 userid 即身份**，不建绑定码子系统
//   （内部人员身份的真相源就是企微；绑定码是多余且会漂移的第二份身份状态）。
// 「绑定」= 一次企微扫码登录：登录那一刻 Casdoor 落企微↔账号关联
//   （userid 即 Casdoor name，见 apps/server/src/routes/auth-wecom.ts 的注释）。
// 因此这里**只需**按企微 userid 找账号一步（resolveIdentityByWecom），无需任何绑定表。
//
// 未配 DATA_WECOM_CHANNEL_KEY 的部署 = 没开通道 C ⇒ 直接放行，不锁死 /api/modules/*。
import { createHash, timingSafeEqual } from 'node:crypto'
import { createMiddleware } from 'hono/factory'
import type { MiddlewareHandler } from 'hono'
import type { IdentityStoreFactory } from './identity/identity-store-factory'
import { resolveIdentityByWecom } from './identity/resolve-identity'
import { REQUESTER_CHANNEL } from '@platform/sdk'
import type { Identity } from '@platform/sdk'
// Env 求交只写一处：从 pat-auth 引（它是类型，不会把两个中间件绑成运行时依赖）。
import type { RequesterEnv } from './pat-auth'

export const WECOM_USERID_HEADER = 'x-wecom-userid'

export interface WecomChannelAuthDeps {
  /** 身份存储工厂：按租户 org 取（宿主按身份源装配，ADR §4.1、§8.1）；本中间件每请求实时取账号与权限 */
  identity: IdentityStoreFactory
  /** 权限码全集。只有平台超管账号用得上（持全集）；未注入按空集处理 */
  permissionUniverse?: readonly string[]
  /** 渠道服务凭证（openship env isSecret）。未配 ⇒ 通道 C 关闭。 */
  channelKey?: string
}

/** 定长比较：两侧先 sha256 归一到同长度，再 timingSafeEqual。 */
function keyMatches(provided: string, expected: string): boolean {
  const a = createHash('sha256').update(provided).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

export function wecomChannelIdentityMiddleware(deps: WecomChannelAuthDeps): MiddlewareHandler<RequesterEnv> {
  return createMiddleware<RequesterEnv>(async (c, next) => {
    if (deps.channelKey === undefined || deps.channelKey === '') return next()  // 通道 C 未启用
    if (c.get('identity')) return next()                                        // first-setter-wins

    // 只拦「带企微意图」的请求（x-channel-key / X-Wecom-Userid 至少其一在场）——本闸在 pat
    // 之后，对其他请求抢答会把它们的错误形态（PAT 的 INVALID_KEY、端点门卫的 403）盖成
    // CHANNEL_KEY_INVALID（shanhai 2026-10-22 首批冒烟被它误导）。放行后的终局拒绝仍 fail-closed：
    // 由 pat 中间件 / 宿主声明门卫 / 模块自身的 requester-null 路径各自关上。
    const provided = c.req.header('x-channel-key')
    const useridHeader = c.req.header(WECOM_USERID_HEADER)
    if (provided === undefined && useridHeader === undefined) return next()
    if (!provided || !keyMatches(provided, deps.channelKey)) {
      return c.json({ error: 'CHANNEL_KEY_INVALID' }, 401)
    }

    // userid 走**头部**不走 body：body 是问数参数，让身份的来源与参数混在一个面上会诱发
    // 「参数里塞身份」这类越权（同 spec §5 约束 2 的立意）。
    const userid = useridHeader?.trim()
    if (!userid) return c.json({ error: 'WECOM_USERID_REQUIRED' }, 401)

    const tenant = c.get('tenant')
    let scopes: string[]
    let roles: string[] = []
    try {
      // 企微身份找账号：casdoor 源 = 账号名即 userid（既有语义）；平台源 = 先按企微 ID、再按账号名（ADR §4.5）
      const resolved = await resolveIdentityByWecom(deps.identity(tenant.casdoor_org), userid, deps.permissionUniverse ?? [])
      // 未关联 = 身份存储里没有这个企微账号 ⇒ fail-closed + 客户端回一句扫码登录指引
      if (resolved === null) return c.json({ error: 'WECOM_USER_NOT_LINKED' }, 401)
      // 停用账户：PAT / 会话同一口径，即时 401
      if (resolved.account.isForbidden) return c.json({ error: 'USER_DISABLED' }, 401)
      roles = resolved.roles
      scopes = resolved.scopes
    } catch {
      return c.json({ error: 'CASDOOR_UNAVAILABLE' }, 503)
    }

    const identity: Identity = {
      userId: userid,                 // 企微 userid 即 Casdoor name（本仓既有语义）
      orgId: tenant.casdoor_org,
      displayName: userid,
      ...(c.req.header('x-session-id') ? { sessionId: c.req.header('x-session-id')!.slice(0, 200) } : {}),
      scopes,
      hasScope: (code: string) => scopes.includes(code),
      roles,
    }
    c.set('identity', identity)
    c.set(REQUESTER_CHANNEL, 'wecom')
    await next()
  })
}
