// app.ts — 宿主组装（Task 16）：Task 11-15 全部产物拧成一个可启动进程
//
// 顺序（I-1 硬契约，Task 15 移交）：runtime.mount(app) 之前必须已全局挂
// 「租户解析 → 会话」两道中间件——模块路由的 requireScope 读 c.get('identity')，
// 会话层少一道即模块 API 全线 401（未登录）/漏身份（已登录）。
//   loadConfig → getPool → runMigrations(platform) → seed(可选) → loadModules →
//   Hono：安全头 → /healthz → 租户 → 会话 → /api/platform/* → auth → wecom →
//   runtime.mount(/api/modules/* + userApp) → web 静态 → notFound
//
// overrides 供冒烟/测试注入：config（免 env 装配）与 modules（免磁盘模块的 fixture
// runtime）——注入 modules 时跳过磁盘扫描，但挂载顺序契约不变（I-1 对 fixture 同样成立）。
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { Pool } from 'pg'
import { CasdoorClient } from '@platform/auth-core'
import { loadConfig, type AppConfig } from './config'
import { getPool } from './db'
import { loadModules, type ModulesRuntime } from './loader'
import { makeSchedulerFactory } from './scheduler/factory'
import { buildJobsPort } from './scheduler/jobs-port'
import { runMigrations } from './migrate'
import { REGISTRY_PATH, startIntegrationProbeLoop } from './integration-probe'
import { parseArtifactsSyncConfig, startArtifactsSyncLoop } from './artifacts-sync'
import { resolveKeyWithTouch } from './api-key-store'
import { seedDemo } from './seed'
import { getTenantByHost, resolveTenantMiddleware, type TenantEnv } from './tenant'
import { sessionMiddleware, type CasdoorFactory, type SessionEnv } from './session-middleware'
import { createIdentityStoreFactory } from './identity/identity-store-factory'
import { patIdentityMiddleware } from './pat-auth'
import { internalIdentityMiddleware } from './internal-identity'
import { wecomChannelIdentityMiddleware } from './wecom-channel-auth'
import { platformRoutes, type ModuleInfo } from './routes/platform'
import { wecomApprovalRoutes } from './routes/wecom-approval'
import { apiKeyRoutes } from './routes/api-keys'
import { authRoutes } from './routes/auth'
import { adminRoutes } from './routes/admin'
import { agentMcpRoutes } from './routes/agent-mcp'
import { PLATFORM_BUILTIN_PERMISSIONS } from './loader'
import { platformOnlyCodes, tenantGrantable } from './admin-permissions'
import { resolveSubscriptionSource } from './subscription-source'
import { wecomRoutes } from './routes/auth-wecom'
import { wechatOaRoutes } from './routes/auth-wechat-oa'
import { findActiveLink, listActiveExternalIds } from './identity-links'
import { createLoginLimiter } from './rate-limit'

/** platform schema 迁移（Task 11 产物目录）——按本文件位置解析，与 cwd 无关 */
const platformMigrationsDir = fileURLToPath(new URL('./migrations', import.meta.url))

/**
 * modules/ 目录：按约定 `process.cwd() + ../../modules`（pnpm 脚本 cwd=apps/server →
 * 仓根 modules/）。宿主必须经 pnpm 脚本（pnpm dev / pnpm --filter @platform/server dev /
 * Docker pnpm start）启动——裸 cwd 仓根直跑 tsx 时该相对路径不成立（详见任务报告）。
 */
const modulesDir = path.resolve(process.cwd(), '../../modules')

/**
 * 全仓请求体上限（M1 闭债 R4）。此前只有登录路做了有界读取（routes/auth.ts 的
 * readBodyBounded，上限 8192），其余 `/api/*` 端点无任何上限 —— 未认证请求即可用大 body
 * 撑内存。用 hono 自带的 body-limit（不手搓）。
 *
 * 取值理由：本仓已知的最大正当载荷是便签正文 2000 字符（modules/demo 的 MAX_NOTE_LEN），
 * 1 MiB 留出两个数量级余量；将来若出现上传类端点，应**按路由**单列而非抬这个全局值。
 * 登录路自己的 8192 上限更严，仍然生效（它读 body 时走 readBodyBounded）。
 */
export const MAX_API_BODY_BYTES = 1024 * 1024

/**
 * 静态响应的两个缓存档（M1 闭债 R5）。此前全仓 `Cache-Control` 零命中：vite 产物与 SPA 兜底
 * 一视同仁，浏览器只能吃启发式缓存——**带内容哈希的产物每次白重验**，而 index.html 又可能被
 * 缓存住 ⇒ 发版后用户拿到旧壳去请求已删除的旧 assets，页面白屏。
 * 全仓统一选 `no-cache`，不用 `max-age=0, must-revalidate`——两者语义等价，但 `no-cache`
 * 是各家代理/CDN 都认的写法。
 *
 * `no-cache` 的**代价要说准**（R5 三路评审必须改 2，原文此处误写成"每次带 ETag/Last-Modified
 * 重验，命中则 304"）：本栈的静态托管（`@hono/node-server@2.1.1` 的 `serveStatic`）
 * **不发 ETag，也不处理条件请求**——其实现只有 Range 分支，不看 `If-None-Match` /
 * `If-Modified-Since`（全仓 `grep -rni etag` **只命中注释**，无任何实现/依赖在用）。**实测**：首响应
 * `etag=null`；拿同一 `Last-Modified` 回发 `If-Modified-Since` 仍得 `200` + 全量 body。
 * 所以 `no-cache` 在这里的真实含义是**每次 200 全量重传**，而不是"命中则 304"——后来者别
 * 据此判断"重验很便宜"。实测代价可接受（index.html 约 461B），这也是选 `no-cache` 而非
 * `max-age=0, must-revalidate` 的**唯一书面依据**。
 * 真要有 304 需先加条件请求支持（`hono/etag`）——超出本任务范围，见任务报告的【遗留】。
 */
const CACHE_ASSET = 'public, max-age=31536000, immutable'
const CACHE_REVALIDATE = 'no-cache'

/** apps/web/dist（Task 17 构建产物）：按本文件位置解析（src/ → ../../web/dist），与 cwd 无关 */
const webDistDir = fileURLToPath(new URL('../../web/dist', import.meta.url))

export interface BuildAppOverrides {
  /** 显式注入配置（冒烟/测试免 process.env 装配）；缺省 loadConfig() fail-fast */
  config?: AppConfig
  /** 注入 fixture ModulesRuntime（跳过磁盘 loadModules；I-1 挂载顺序契约不变） */
  modules?: ModulesRuntime
  /**
   * 注入 fixture web dist（M1 闭债 R5）：静态托管的行为测试**不能依赖真机构建产物**——
   * CI 的 `unit` job 只跑 `pnpm test`、从不构建 web（见 .github/workflows/ci.yml 的分工：
   * dist 相关工作归 `smoke` job，它自己先 build），真按 apps/web/dist 断言只会红在 CI 上。
   * 缺省 = apps/web/dist，生产与冒烟路径一字未变。
   */
  webDistDir?: string
  /**
   * 注入 fixture modules/ 目录（issue #564）：模块 userApp 静态面（loader 挂的 serveStatic）
   * 的缓存头行为**必须经真 `loadModules` + 真 `runtime.mount` 端到端验**——用一个手写的
   * 假 runtime.mount 替身验「宿主缓存策略覆盖 mount 挂的静态面」，替身形状一旦比 loader 宽松，
   * 缺陷就结构性不可见（#50/#51 教训）。故给的是**目录注入**（装载链一字不改），
   * 不是 runtime 替身。缺省 = 仓根 modules/，生产一字未变。
   */
  modulesDir?: string
}

export async function buildApp(overrides: BuildAppOverrides = {}): Promise<{
  app: Hono<TenantEnv & SessionEnv>
  config: AppConfig
  modules: ModulesRuntime
}> {
  const config = overrides.config ?? loadConfig()
  const pool = getPool(config)

  // ① platform schema 先行（tenant/tenant_domain/tenant_module/audit 四表）
  // onMissingDir:'error'——platform 迁移目录是**镜像内容物**，缺失只可能是打包/路径错，
  // 静默零迁移 = 带空 schema 启动（issue #203 的 fail-fast 边界，见 RunMigrationsOptions 注释）。
  await runMigrations(pool, 'platform', platformMigrationsDir, { onMissingDir: 'error' })

  // CasdoorClient 工厂：按 org 缓存实例。构造本身轻量，但 admin 会话缓存在实例内——
  // 同 org 复用即免重复登 admin；multi 模式各租户 org 各自实例（Task 13 移交项）
  const casdoorByOrg = new Map<string, CasdoorClient>()
  const casdoorFactory: CasdoorFactory = (org: string): CasdoorClient => {
    let client = casdoorByOrg.get(org)
    if (!client) {
      client = new CasdoorClient({
        origin: config.casdoor.url,
        clientId: config.casdoor.clientId,
        clientSecret: config.casdoor.clientSecret,
        org,
        application: config.casdoor.application,
        adminApplication: config.casdoor.adminApplication,
        adminUser: config.casdoor.adminUser,
        adminPwd: config.casdoor.adminPwd,
      })
      casdoorByOrg.set(org, client)
    }
    return client
  }

  // 身份存储工厂（身份自持 ADR §4.1、§8.1）：按身份源装配——casdoor 源包住上面的 casdoorFactory，
  // platform 源造 PgIdentityStore。鉴权链路（会话刷新、三路登录、个人 Key、渠道 C）只认它。
  // 开关未设或非法一律 casdoor（config.ts），所以漏配时走的就是今天这条路。
  const identityStoreFor = createIdentityStoreFactory({
    source: config.identitySource,
    casdoorFor: casdoorFactory,
    pool,
  })
  // 启动日志打印当前身份源（ADR §8.1）——部署后在容器日志里看这一行，就知道这个实例走的是哪条路。
  // 切到 platform 是需要人确认的大事（导入与比对要先做完），所以用 warn。
  if (config.identitySource === 'platform') {
    console.warn('[boot] 身份源=platform（PLATFORM_IDENTITY_SOURCE）：鉴权链路改读平台库——确认已按 ADR §8.3 完成导入与比对')
  } else {
    console.info('[boot] 身份源=casdoor（PLATFORM_IDENTITY_SOURCE 未设置或取 casdoor）：鉴权链路经适配器走现有 Casdoor')
  }

  // ② demo 种子（SEED_DEMO=1；幂等收敛，重跑安全）。**必须先于装载**：装载器的权限码
  //    供给按 platform.tenant 取租户 org，全新库上租户还不存在时会一个码都建不出来
  //    （本设计引入的次序约束，见 docs/superpowers/specs/2026-09-11-*）
  if (config.seedDemo) await seedDemo(pool)

  // ③ 模块装载（overrides.modules 注入时跳过）。权限码供给交给工厂：装载器自己按
  //    platform.tenant 的各租户 org 逐个 upsert —— multi 下每个租户各有一套码，
  //    写侧与读侧（session-middleware 的 casdoor(p.org)）因此同源。
  //    这里无条件传工厂：admin 凭据在 config 层已是必填，装载器拿不到工厂的情形
  //    在生产上不存在（该可选参数只服务测试与注入式用法）
  let runtime: ModulesRuntime
  if (overrides.modules) {
    runtime = overrides.modules
  } else {
    // spec D6 灰度开关 + 2026-10-27 fail-closed 默认：只有显式 platform 才读旧表；
    // 未设 / 非法值一律 casdoor。旧表语义是「无行 = 启用」，漏配时默认走它是 fail-open。
    const rawSubscriptionSource = process.env.PLATFORM_SUBSCRIPTION_SOURCE
    const subscriptionSource = resolveSubscriptionSource(rawSubscriptionSource)
    if (config.identitySource === 'platform') {
      // ADR §4.6：一个开关管两件事——platform 身份源下订阅语义固定为平台库显式启用
      console.info('[modules] 身份源=platform：订阅语义=平台库显式启用（忽略 PLATFORM_SUBSCRIPTION_SOURCE）')
    } else if (rawSubscriptionSource === undefined) {
      console.info('[modules] PLATFORM_SUBSCRIPTION_SOURCE 未设置，默认 casdoor（fail-closed）')
    } else if (rawSubscriptionSource === 'platform') {
      console.warn('[modules] PLATFORM_SUBSCRIPTION_SOURCE=platform：旧表是回滚档，不是生产口径')
    } else if (rawSubscriptionSource !== 'casdoor') {
      console.warn(`[modules] PLATFORM_SUBSCRIPTION_SOURCE=${JSON.stringify(rawSubscriptionSource)} 未知，按 casdoor 处理`)
    }
    // 调度器端口工厂（W6-P3）：注入模块 `ctx.scheduler`，notify 工具面只经它操作排班。
    // 装配逻辑在 `scheduler/factory.ts`（可导出纯函数）——测试直接调它，避免「app.ts 内联
    // lambda 在测试中不可达 ⇒ 改回固定 actor 仍全绿」的结构性盲区（审阅 I1）。
    // 只要有 pool 就有工厂，不存在 PLATFORM_ORG/multi 的注入分支。
    const scheduler = makeSchedulerFactory(pool)
    // 系统任务端口（W6-P4a）：注入模块 `ctx.jobs`——jobs 模块的排班清单/台账/手动触发只经它，
    // 不读 `platform.job_*`（B1）。只要有 pool 就有端口，不存在租户分支。
    const jobs = buildJobsPort({ pool })
    runtime = await loadModules(overrides.modulesDir ?? modulesDir, {
      pool,
      casdoorFor: casdoorFactory,
      identityFor: identityStoreFor,
      identitySource: config.identitySource,
      subscriptionSource,
      subscriptionCacheTtlMs: Number(process.env.PLATFORM_SUBSCRIPTION_CACHE_TTL_MS) || 60_000,
      scheduler,
      jobs,
      // 模块子树默认没有 CSRF：把宿主的会话校验能力注入 ctx.csrfVerify（模块拿不到 secret）
      sessionSecret: config.sessionSecret,
    })
  }

  // 权限码全集（身份自持 ADR §4.1.2）：平台内置码 + 已装载模块码（含平台专属码）。
  // 鉴权链路把它交给 resolveIdentity——只有平台超管账号按它持全集，普通账号的权限来自授权行。
  // 管理路由（⑧b）拿同一份对象做「可授权的码」宇宙。
  const adminPermissionUniverse = [
    ...PLATFORM_BUILTIN_PERMISSIONS,
    ...runtime.modules.flatMap((m) => m.manifest.permissions),
  ]
  const permissionUniverse: readonly string[] = adminPermissionUniverse.map((p) => p.code)

  const app = new Hono<TenantEnv & SessionEnv>()

  // ④ 安全头基线（全局，含 /healthz 与静态）。next 前后各设一次：前=覆盖经 Context
  // 构造的响应（c.json/body/redirect/preparedHeaders 路径），后=覆盖 handler 直接
  // return 的裸 Response / 兜底 notFound；重复赋同值幂等无副作用
  app.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    await next()
    c.res.headers.set('X-Content-Type-Options', 'nosniff')
    c.res.headers.set('Referrer-Policy', 'no-referrer')
  })

  // ④.5 请求体上限（M1 闭债 R4）：早于租户解析（拒绝超大载荷不应先做 DB 查询）。
  // 挂在 /api/* 子树——用 hono 自带的 body-limit（不手搓）；超限返 413 + 同一 JSON 形状。
  // 顺序约束（Hono 实测）：中间件只对**其后注册**的路由生效，故必须挂在这里（所有
  // /api/* 路由都在下面 ⑦⑧⑨ 注册）；挂到路由之后再 use 会永不执行。
  //
  // **登录路同样先落在这里（R4 评审 S2，有意为之）**：>1 MiB 的登录体被这道全局上限拒掉
  // ⇒ 它**到不了** routes/auth.ts 的三层登录限速器，而那里的注释说"超限计数照记"——两句
  // 说的是**两件事**，别当成矛盾：auth.ts 那句管的是**它自己** 8192 那道有界读取
  // （readBodyBounded 越界 ⇒ 计数照记）；1 MiB 以上的体在本层就被拒，**不读体、不写 audit、
  // 不调 Casdoor**。这是刻意取舍：1 MiB 这个量级已经明确是滥用流量，为它保留一条"解析出
  // username 再按用户维度计数"的路径，等于让滥用者用最大成本换最精确的计数。代价说清楚：
  // 本层挂在租户解析（⑥）**之前**，而限速器在 authRoutes（⑧）里 ⇒ 被这里拒掉的登录请求
  // **三层限速器一层都不计**（连租户桶都不记）。这是有意的，若要改这条口径，上面两处注释
  // 必须一起改。
  app.use('/api/*', bodyLimit({
    maxSize: MAX_API_BODY_BYTES,
    onError: async (c) => {
      // **必须先把请求体流 cancel 掉再回 413**（M1 闭债 R4 评审 must-fix 2）。
      // 不 cancel 时 @hono/node-server 会直接销毁 socket，客户端还在写 body 就拿到
      // ECONNRESET/EPIPE 而**不是这个 413**——真 socket 探针实测 25–35% 的超限请求如此
      // （进程内 app.request() 无 socket，看不见这条；回归面在 app.test.ts 的
      //  「真 HTTP（真 @hono/node-server + 真 socket）」describe）。
      // 触发条件**两个条件缺一不可**（R4 复审 S-a 四格实测，每格 40 次）：
      //   ① **提前返回发生在中间件里**（onError 直接回 413、不 next），**且**
      //   ② 返回前**访问过请求体流又弃之不用**。
      //   裸 handler 里碰 body ⇒ 40/40 干净；中间件里提前返回但不碰 body ⇒ 40/40 干净；
      //   **中间件提前返回 + 碰过 body ⇒ 27/40 回归**（本任务修的正是这一格）；同格再加下面
      //   那句 cancel ⇒ 40/40 回到对照基线。缺任一条件都不复现——只写"碰了 body"会把结论推宽。
      // 机制：hono/body-limit 首行 `if (!c.req.raw.body) return next()` 一旦读了 body 就不再
      // 有"没碰过它"这条退路。
      // 适用面（标定过，别把结论推得更广）：这是 **keep-alive 客户端**的回归——不 cancel
      // 26/40 干净，cancel 后 40/40 回到"从不碰 body"的对照基线（评审探针同结论 120/120）。
      // 声明 `Connection: close` 的客户端在 cancel 后仍会重置——但那**不是本次改动引入的**：
      // 同样条件下"从不碰 body"的对照本身就只有 ~70% 干净，属 @hono/node-server 的固有行为。
      // catch 吞掉：流已被对端掐断时 cancel 会抛，那不该盖过 413 本身——这个 413 才是
      // 客户端该看到的东西。返回 Promise 是刻意的：bodyLimit 的 onError 允许 async，
      // 不 await 就返回会让 cancel 与响应写出赛跑，把刚修好的竞态又放回来。
      await c.req.raw.body?.cancel().catch(() => {})
      return c.json({ error: 'PAYLOAD_TOO_LARGE' }, 413)
    },
  }))

  // ⑤ /healthz —— 在租户中间件之前：探活不带业务 Host（LB/容器探针无租户域）
  app.get('/healthz', (c) => c.json({ ok: true }))

  // ⑥ 租户 → 会话（I-1：全局、先于一切业务路由与 runtime.mount）
  app.use('*', resolveTenantMiddleware({
    pool,
    mode: config.tenantMode,
    platformOrg: config.platformOrg,
  }))
  // guestScopes（审查 I1）：访客 session（wechat-oa）的 scopes 刷新不查 Casdoor（openid 在
  // Casdoor 无账户——查了必 userGone 清会话，7 天 TTL 实际活不过 5 分钟），改由 loader 的
  // enabledGuestScopes 按当前租户已启用模块重算（停用模块即掉码）；runtime 已在 ③ 产出
  app.use('*', sessionMiddleware({
    identity: identityStoreFor,
    permissionUniverse,
    sessionSecret: config.sessionSecret,
    guestScopes: runtime.enabledGuestScopes,
    // 正式态（wechat-oa 带 acct）的 ext 绑定集合重算（账户统一 Task 5）：与 wechat-oa 路由
    // 同源 identity-links；解析器抛错只降 ext（scopes 照刷、ext 沿用旧值），见中间件实现处
    boundExternalIds: (org, casdoorName) => listActiveExternalIds(pool, org, casdoorName),
  }))

  // ⑥.5 PAT / 企微 / 内部身份三通道的鉴权（**必须在 sessionMiddleware 之后、runtime.mount 之前**）：
  //   · 内部身份：/api/agent/mcp 网关解析一次后签发的 x-internal-identity（HMAC）
  //   · PAT（通道 B）：Bearer dkq_… → 用户 → 实时 scopes
  //   · 企微（通道 C）：渠道凭证 + X-Wecom-Userid → 按企微 userid 反查账号（经身份存储）
  // 三条通道里：内部身份只作用于 /api/modules/*（模块路由）；PAT / 企微两条同时服务
  // /api/modules/* 与 /api/agent/*（网关）。三条都遵守 first-setter-wins：
  // session 已注入 identity 时它们直接放行——**系统内通道不经这里**。
  // Hono 的中间件只影响**其后注册**的路由，故位置不能挪到 runtime.mount 之后。
  //
  // 凭证解析走**宿主自己的** key-store（issue #894，正典 §1.5）：PAT 密钥表已从 modules/data
  // 上移到 `platform.api_key`。上移前这里经 `runtime.port('data','resolvePatKey')` 取（宿主绕 B1
  // 去模块 schema 取凭据）——**那条间接层已退役**，宿主直接查自己的表，通道 B 不再有
  // 「模块缺席 / 未声明端口 ⇒ 503」这条分支（表是宿主自己的，不存在装配缺失）。
  // 内部身份必须排在最前——验签通过后 PAT / 企微两条中间件因 first-setter-wins 直接放行。
  app.use('/api/modules/*', internalIdentityMiddleware())
  // 实例只建一份：/api/modules/* 与 /api/agent/* 共用同一份配置与同一份 PAT 限速窗口。
  const patAuth = patIdentityMiddleware({
    resolveKey: resolveKeyWithTouch(pool),
    identity: identityStoreFor,
    permissionUniverse,
    ratePerMin: config.dataQueryRatePerMin,
  })
  const wecomChannelAuth = wecomChannelIdentityMiddleware({
    identity: identityStoreFor,
    permissionUniverse,
    channelKey: config.dataWecomChannelKey,
  })
  app.use('/api/modules/*', patAuth)
  app.use('/api/modules/*', wecomChannelAuth)

  // ⑥.6 agent MCP 网关（spec 2026-11-16 §7）：POST /api/agent/mcp。
  // 身份适配器复用 PAT/企微两条中间件（会话已在 ⑥ 注入，first-setter-wins）。
  // **刻意不挂 internalIdentityMiddleware**：/api/agent/* 只服务外部调用方（PAT/会话/企微），
  // 不接受内部签名身份；网关向下游转发时自己现签内部头。
  // 网关只做 face 选择 + 命名空间 + 转发，权限执法在模块 face（网关不自行放行）。
  // 关闭开关时**在鉴权之前短路**：合法 PAT 也不该为已关闭的网关花 Casdoor 查询 / 限速额度。
  // handler 内保留同判（直连测试 / 中间件顺序变动时仍 fail-closed）。
  app.use('/api/agent/*', async (c, next) => {
    if (process.env.AGENT_MCP_ENABLED === '0') return c.json({ error: 'NOT_FOUND' }, 404)
    await next()
  })
  app.use('/api/agent/*', patAuth)
  app.use('/api/agent/*', wecomChannelAuth)
  app.route('/api/agent', agentMcpRoutes({
    faces: () => runtime.mcpFaces(),
    // 回环调用宿主自身：转发带原 host（租户解析）+ 内部签名身份（模块侧免二次 Casdoor）。
    fetchModule: async (path, init) => app.request(path, init),
  }))

  // ⑦ 平台路由：branding/config（modules 注入 = runtime 的 console 数据 + enabledFor 闸门）
  app.route('/api/platform', platformRoutes({
    pool,
    modules: () => toModuleInfos(runtime),
    enabledFor: runtime.enabledFor,
    identitySource: config.identitySource,
  }))
  // ⑦.5 个人 Key（PAT）管理面（issue #894）：个人档免 scope、管理档 tenant:admin；
  // 与 platformRoutes 同前缀不同路径（/keys*），注册序不影响。
  app.route('/api/platform/keys', apiKeyRoutes({ pool, sessionSecret: config.sessionSecret }))
  // ⑦.6 企微标准审批回调（OA P2，issue #2385）：**免 session/PAT**——验签即身份。
  // 与登录用的企微应用完全分开（凭据在 platform.tenant.wecom_approval_*）。写镜像只经
  // runtime.port('forms','upsertExternalApproval')（B1：宿主不碰 forms schema）；端口缺席 ⇒ 503。
  // 中间件顺序：本路由注册在 §⑥ 全局租户/会话中间件之后，但两者对本路由都不加门——
  // 租户由外层 AgentID 反查，身份由 msg_signature 证明（企微回调没有会话可言）。
  app.route('/api/platform/wecom', wecomApprovalRoutes({
    pool,
    getUpsertPort: () => runtime.port('forms', 'upsertExternalApproval'),
  }))
  // （⑧d 已退役，W6-P4a）：业务调度手动触发原挂宿主 /api/platform/jobs/:key/run（Wave 6 P1），
  // 已迁入 jobs 模块端点 POST /api/modules/jobs/:key/run（jobs:manage + CSRF；只入队语义与
  // 审计由 ctx.jobs 端口承载，见 scheduler/jobs-port.ts）。旧路径不再存在——app.test.ts 有
  // 「旧路径 404」用例锁住，别把挂载加回来。
  // ⑧ 登录三路：账密 + 企微 qr/silent（platformRoutes 同前缀，注册序不影响——路径不重叠）
  // 登录限速器（M1 闭债 R2）：**一个实例传两处**（账密 + 企微）——分实例会与分桶一样把额度
  // 按份数放大，却额外放大第 1 层（user 桶），无任何收益（预算口径见 rate-limit.ts 的 Door）
  const limiter = createLoginLimiter()
  app.route('/api/platform/auth', authRoutes({
    identity: identityStoreFor,
    permissionUniverse,
    sessionSecret: config.sessionSecret,
    pool,
    limiter,
  }))
  app.route('/api/platform/auth/wecom', wecomRoutes({
    identity: identityStoreFor,
    permissionUniverse,
    sessionSecret: config.sessionSecret,
    pool,
    limiter,
    casdoorUrl: config.casdoor.url,
    casdoorClientId: config.casdoor.clientId,
    casdoorClientSecret: config.casdoor.clientSecret,
    publicOrigin: config.publicOrigin,
  }))
  // ⑧c 公众号访客登录路（售后 spec §1.3）：外部客户 openid 即身份——无绑定为访客中间态，
  // active 绑定 + Casdoor 有户为正式态（账户统一 Task 4）。租户行公众号配置存在即启用。
  // 依赖 runtime.enabledGuestScopes——runtime 在 ③（装载段）产出、先于整条 Hono 装配链，
  // 故此处可直接引用（顺序约束：若日后重构使装载晚于路由挂载，本块必须随之下移到
  // runtime 产出之后——Hono 路径不重叠时注册序不影响分发）。同一 limiter 实例第三处传入，
  // 门键 'wechat-oa' 在路由内部独立分桶。
  app.route('/api/platform/auth/wechat-oa', wechatOaRoutes({
    sessionSecret: config.sessionSecret,
    pool,
    limiter,
    publicOrigin: config.publicOrigin,
    enabledGuestScopes: runtime.enabledGuestScopes,
    identity: identityStoreFor,
    permissionUniverse,
    findActiveLink: (org, externalId) => findActiveLink(pool, org, externalId),
    listActiveExternalIds: (org, casdoorName) => listActiveExternalIds(pool, org, casdoorName),
  }))

  // ⑧b 租户管理域（spec D4/D9，M3，issue #46）：/api/platform/admin/*——
  // org 锁本租户 + requireScope('tenant:admin') 门禁 + 写操作 CSRF，全在路由内部结构锁死。
  // 权限码宇宙 = 平台内置码（tenant:admin）+ 已装载模块码——**但 platformOnly 码要过滤掉**：
  // 那是平台专属码（如 forms:global-manage），装载器仍供给到各 org 让平台运营在 Casdoor 授予，
  // 租户管理员看不到、授不了。过滤与显式拒绝的单一实现在 admin-permissions.ts。
  app.route('/api/platform/admin', adminRoutes({
    casdoor: casdoorFactory,
    identity: identityStoreFor,
    identitySource: config.identitySource,
    sessionSecret: config.sessionSecret,
    pool,
    permissions: () => tenantGrantable(adminPermissionUniverse),
    platformOnlyPermissions: () => platformOnlyCodes(adminPermissionUniverse),
    modules: () => runtime.modules.map((m) => ({ id: m.manifest.id, name: m.manifest.name })),
  }))

  // ⑧.5 静态产物的缓存档（M1 闭债 R5；issue #564 把覆盖面从 console 扩到模块 userApp 面）。
  // **单中间件**，覆盖本进程吐出的**全部静态产物**：宿主 console（§⑩ 的 apps/web/dist）与
  // 各模块 userApp 的 dist（§⑨ runtime.mount 里挂的 serveStatic 与 SPA 兜底）。
  //
  // **注册点为何在 §⑨ 之前**（#564 主缺口）：@hono/node-server 的 serveStatic 一旦命中就
  // `return result`、**不再 next()**，而 Hono 的中间件只对**其后注册**的路由生效。userApp 的
  // serveStatic 由 loader 挂在 `runtime.mount` 内（§⑨）——宿主这条若留在 §⑩（web 静态块里，
  // #564 之前的写法），对 userApp 产物**永不执行**：1.2 MiB 的 H5 整包每次白重下载（浏览器
  // 只能吃启发式缓存）。提到 §⑨ 之前，console 与 userApp 两个静态面同吃这一档。
  //
  // **为什么把 /api/modules/ 挡在外面**：注册点一上移，§⑨ 里的**模块 API**（/api/modules/<id>/*）
  // 也落进了这条链——那不归本中间件管。API 响应的缓存语义由各自路由与 HTTP 语义决定，本中间件
  // **只签静态产物**：将来某认证类端点自设 `no-store`，绝不能被这里改写成 `no-cache`（那正是
  // app.test.ts「/healthz 与 /api/* 不被打上 Cache-Control」用例钉的契约，覆盖面随本次上移从
  // 宿主 API 扩到了模块 API）。宿主自己的 /healthz（§⑤）与 /api/platform/*（§⑦⑧）本就在链外
  // （注册更早），无需在此挡。前缀取**模块 API 基**（loader 的 moduleApiBasePath），不写宽成
  // `/api/`：链内确有一条挂 `/api/*`、却要静态档的工具性路由（app.test.ts 的 304 探测路由，
  // 它挂 /api/* 是为穿过 §⑩ 的 SPA 兜底），宽挡会把它一并误伤。
  //
  // 判定只看**实际吐出的产物类型**，不看"路径里有没有点"那类会随 vite 配置漂移的启发式：
  //   · text/html（index.html）——无论来自 `/`、`/console` 深链、模块 userApp 的入口，还是
  //     **/assets/ 下未命中而落 SPA 兜底**的那份——一律可重验；
  //   · 其余只认「路径中**含 `/assets/` 段**」（= vite 带内容哈希的产物）为 immutable，别的一律
  //     可重验。取**路径段**而非 `/assets/` 前缀（#564 次要缺口）：console 深链产物在
  //     `/console/assets/<hash>.*`、模块 userApp 产物在 `/app/aftersales/assets/<hash>.*`，都
  //     **不以** `/assets/` 开头——前缀写法会把同一份哈希产物误退成 no-cache（每次白重传）。
  //
  // **已知边界（R5 三路评审建议 1，有意不改行为）**：分档键取的是**请求路径**而非**实际命中的
  // 产物**，真实影响 ≈ 0（都是"少优化"或"dev 专属"），只记不修：
  //   ① `/ASSETS/<hash>.js`：**大小写不敏感的 FS（macOS 开发机）**上命中该产物，而匹配区分
  //      大小写 ⇒ 拿 `no-cache`。生产是 Linux（FS 区分大小写），该路径不命中产物、落 SPA
  //      兜底 ⇒ 本就该 no-cache，无障碍。
  //   ② `**/assets/` 下**无内容哈希**的文件（若将来往 dist/assets/ 放静态资源）会被按段钉成
  //      一年 immutable，发版不失效——往 assets/ 放东西时要记得这点。
  app.use('*', async (c, next) => {
    await next()
    const res = c.res
    // `res.status >= 400` 而非 `!res?.ok`（R5 三路评审建议 4）：`Response.ok` 是 **2xx 才为真**，
    // 304 会被挡在门外 ⇒ 将来补上 ETag/条件请求（或升级 serveStatic）后，304 反而漏设
    // Cache-Control（RFC 9111 §4.3.4 要求 304 携带与 200 一致的 Cache-Control）。今天无 304
    // 故非缺陷，但这条耦合太隐蔽，顺手按"只跳过错误响应"写。
    if (!res || res.status >= 400) return
    // 模块 API 不签（见上）；宿主 API 已在注册序上落在链外
    if (c.req.path.startsWith('/api/modules/')) return
    const isHtml = (res.headers.get('content-type') ?? '').includes('text/html')
    res.headers.set(
      'Cache-Control',
      !isHtml && /(?:^|\/)assets\//.test(c.req.path) ? CACHE_ASSET : CACHE_REVALIDATE,
    )
  })

  // ⑨ 模块 API（/api/modules/<id>/*）+ 模块 userApp 静态（mount 内部处理）。
  // 无需 cast：mount 收 `Hono<MountEnv>`，只声明闸门真正读的 `tenant` / `identity`
  // 两个变量——本 app 的 `TenantEnv & SessionEnv` 结构上覆盖它。旧文在此处写过
  // 「mount 收 Hono（BlankEnv），Hono 泛型协变不接受」⇒ `as unknown as Hono`；
  // 那句是**签名过窄**的补丁，已随 MountEnv 收口（原因见 loader.ts 的 MountEnv 注释）。
  runtime.mount(app)

  // ⑩ web 静态（Task 17 dist 产物）：/console/* 文件命中直出、未命中回退 SPA index；
  // 其余非 /api GET（/、/login 等 SPA 路由）回退 index.html。dist 不存在 → warn 跳过
  // （distDir 默认 apps/web/dist；测试可注入 fixture，见 BuildAppOverrides.webDistDir）
  const distDir = overrides.webDistDir ?? webDistDir
  if (existsSync(distDir)) {
    const stripConsole = (p: string) => p.slice('/console'.length) || '/'

    // 缓存档由 §⑧.5 那条**单中间件**统一施加（它注册在本节之前 ⇒ 对这里的 serveStatic 直出
    // 同样生效）——本节不再自带缓存逻辑。
    const spaIndex = serveStatic({ root: distDir, path: 'index.html' })
    // dist 根路径静态文件（/assets/*.js|css、/favicon.svg）：vite 构建的 index.html 以
    // 站点绝对路径引用这些产物，缺这道中间件时它们会落进 SPA 兜底拿到 index.html，
    // 浏览器永远白屏（Task 19 浏览器验证暴露）。未命中 next() 放行给 SPA 兜底
    app.use('*', serveStatic({ root: distDir }))
    app.use('/console', serveStatic({ root: distDir, rewriteRequestPath: stripConsole }))
    app.use('/console/*', serveStatic({ root: distDir, rewriteRequestPath: stripConsole }))
    // serveStatic 未命中会 next() 放行 → GET 落到这里回退 SPA（/console 深链）
    app.get('/console', spaIndex)
    app.get('/console/*', spaIndex)
    // 非 /api 的 GET 全兜底：/、/login（Task 17 SPA 路由）；/api/* 未命中落 notFound JSON
    app.get('*', async (c, next) => {
      if (c.req.path.startsWith('/api/')) return next()
      return spaIndex(c, next)
    })
  } else {
    console.warn(
      `[web] ${distDir} 不存在，跳过静态托管（登录页/控制台不可用——先 pnpm --filter @platform/web build）`,
    )
  }

  // ⑪ 兜底：API 未命中/静态未挂时的统一 JSON
  app.notFound((c) => c.json({ error: 'NOT_FOUND' }, 404))

  // single 模式 boot 探测（Task 12 M1 决策）：查不到只 warn 不死——seed 顺序问题可自愈
  // （请求期由租户中间件 500 暴露，seed 跑齐后下一请求即恢复）
  if (config.tenantMode === 'single') {
    const probe = await getTenantByHost(pool, undefined, 'single', config.platformOrg)
    if (!probe) {
      console.warn(
        `[boot] TENANT_MODE=single 但租户不存在：casdoor_org=${JSON.stringify(config.platformOrg)}`
          + '（检查 PLATFORM_ORG 配置或先跑 seed）',
      )
    }
  }

  // ⑩ 集成健康探针（spec 2026-10-31-integration-health-design.md §2.3）
  // 放 server 进程、**不与 notify-worker 同容器**：worker 本身是被监控对象，探针跟它同生共死
  // 就发不出「worker 死了」这条。默认 60s 一跳，每轮按各自 SLA 派生间隔决定谁真去探；
  // **缺省 0 = 关**（fail-closed：测试/本地不该因为建了个 app 就开始打外部系统）；
  // 生产由 `deploy/docker-compose.yml` 的 server 服务显式给 60000。
  startIntegrationProbeLoop({
    pool,
    intervalMs: Number(process.env.INTEGRATION_PROBE_INTERVAL_MS ?? 0),
    // ⚠️ 用 `integration-probe.ts` 的 REGISTRY_PATH 常量，别在这里再写相对 URL——
    //    #1205 第一版修复就栽在这：常量改对了，这里内联的旧两层路径没被替换（python
    //    str.replace 不匹配时静默跳过），部署后探针仍在空转。守卫测试钉住「本文件只引常量」。
    registryPath: REGISTRY_PATH,
    casdoorGetUser: async (org, name) => casdoorFactory(org).getUser(name),
    onError: (e) => console.warn('[integration-probe] 本轮失败：', e instanceof Error ? e.message : e),
  })

  // 数据面产物同步（#2518）：数据单元的 runs 回执 / dbt manifest 远端只读 HTTP → 本地文件。
  // **未配 `ARTIFACTS_BASE_URL` ⇒ 不同步**（fail-closed：本地/测试不该去打内网）。
  // 拉不到只是「文件不更新」⇒ data 模块自己的 unknown/陈旧判据生效，不会假绿。
  const artifactsSync = parseArtifactsSyncConfig(process.env)
  if (artifactsSync !== null) {
    startArtifactsSyncLoop(artifactsSync)
  }

  return { app, config, modules: runtime }
}

/** LoadedModule[] → platformRoutes 的 ModuleInfo[]（console 条目只留运行时四字段，entry 不外泄） */
function toModuleInfos(runtime: ModulesRuntime): ModuleInfo[] {
  return runtime.modules.map((m) => ({
    id: m.manifest.id,
    name: m.manifest.name,
    console: (m.manifest.frontend?.console ?? []).map(
      ({ path: p, title, icon, scope }) => ({ path: p, title, icon, scope }),
    ),
    userApp: m.manifest.frontend?.userApp === undefined
      ? undefined
      : {
          mount: m.manifest.frontend.userApp.mount,
          title: m.manifest.frontend.userApp.title,
          icon: m.manifest.frontend.userApp.icon,
          scope: m.manifest.frontend.userApp.scope,
        },
  }))
}
