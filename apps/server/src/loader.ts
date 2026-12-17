// loader.ts — 模块装载器（Task 15）：扫描 modules/*/manifest.yaml → 校验 → 迁移 →
// 权限码 upsert → 动态 import index.ts → createRouter 收集；ModulesRuntime 暴露
// modules / mount / enabledFor。整个底座架构的心脏：模块接入协议（@platform/sdk
// ManifestSchema）唯一的运行时消费方（scripts/check-manifests.mjs 是静态消费方）。
//
// 失败语义：manifest 缺失/不合法、id 重复、index.ts 非 defineModule 产物——全部抛错
// 带绝对路径，宿主（Task 16）启动即死（fail-fast），绝不带病挂半个模块。
//
// 权限码供给的 org 策略（M1）：权限码是平台级能力，但 Casdoor 的权限记录按 org（owner=）
// 存储，而读侧按租户 org 读（session-middleware.ts 的 casdoor(p.org)）——故装载器遍历
// platform.tenant 的每个 casdoor_org 各建一套码（provisionModulePermissions）。
// 权威租户清单来自 DB，**不是 PLATFORM_ORG 环境变量**（后者只服务 single 的租户解析）。
// 只写一个 org 的旧策略会让其余租户 effectiveScopes 恒空 ⇒ 模块 API 全线 403 而宿主全绿。
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { serveStatic } from '@hono/node-server/serve-static'
import { enabledFromSubscriptions, SubscriptionCache } from './subscription-source'
import { parse as parseYaml } from 'yaml'
import { csrfToken, type CasdoorClient, type IdentityStore, type SessionPayload } from '@platform/auth-core'
import {
  DECLARED_GATE_APPROVED,
  ManifestSchema,
  TENANT_SOURCES,
  TENANT_STORAGE,
  declaredScopeGate,
  type ChannelAddressResolver,
  type DeclaredEndpoint,
  type Identity,
  type JobsPort,
  type ModuleContext,
  type ModuleDefinition,
  type ModuleManifest,
  type ModulePorts,
  type SchedulerPortFactory,
  type TenantStorageConfig,
  type McpFaceDecl,
} from '@platform/sdk'
import { Hono } from 'hono'
import type { Env, MiddlewareHandler } from 'hono'
import type { Pool } from 'pg'
import { runMigrations } from './migrate'
import { createIdentityLinks } from './identity-links'
import { listEnabledSources } from './tenant-source'
import { buildCatalog, createCatalogReader, upsertCatalog } from './event-catalog'
import { buildNotifyPort } from './notify-port'
import { createChannelAddressResolver } from './channel-address'
import { createOaEnginePort } from './oa-engine'
import { composeGoalReferencePort } from './goal-refs'
import { createOrganizationPort } from './org-directory'
import { resolveTenantStorage } from './tenant-storage'
import type { TenantRow } from './tenant'
import type { IdentitySource } from './identity/identity-source'

/** 装载完成的模块：manifest（协议）+ router（createRouter 产物） */
export interface LoadedModule {
  manifest: ModuleManifest
  router: Hono
}

/**
 * mount 内两条中间件（启用闸门 `gate` + M3c 存储投影 `project`）**用到的**全部变量。
 * **只用于给它们各自的 body 定类型**（`MiddlewareHandler<MountEnv>`），不是 mount 形参的类型
 * —— 见下面 `mount<E extends Env>`。
 *
 * 闸门读它们是为了判定「这个租户停用了这个模块吗」：`tenant` 定租户、`identity` 判匿名。
 * 两个都**可以缺席**，且闸门对缺席有显式分支（无租户/匿名一律放行给后续层）——这正是
 * 闸门类型写得比宿主 Env 宽的原因，也是 mount 形参能不挑 Env 的原因。
 *
 * `[TENANT_STORAGE]` 是**投影中间件的产出位**（不是它读的）：键可选是因为「不注入」是常态
 * ——模块没声明 `storage`（不挂投影）、或声明了但没有可用配置（env 不全 / 部分填写）⇒ 不 set。
 * 写在 Variables 里是 Hono 的硬要求（`Context.set` 的键必须 ∈ E['Variables']），
 * 键名用**计算属性**引 SDK 常量：写死字符串就是第二份事实源（改名时它不会跟着改，静默失效）。
 */
export interface MountEnv {
  Variables: {
    tenant: TenantRow
    identity: Identity
    [TENANT_STORAGE]?: TenantStorageConfig
    /** 源投影的产出位（可选 = 不注入是常态：模块没声明 `tenantSources` / 无租户上下文）。
     *  空数组与缺席是**两个状态**（`[]` = 声明了但本租户一个源都没接），模块侧别混为一谈。 */
    [TENANT_SOURCES]?: string[]
  }
}

/**
 * 装载结果。mount 前中间件链由宿主负责（租户解析 → 会话中间件 → 模块自加
 * requireScope），mount 只做挂载；enabledFor 按「无行=启用默认」求租户可见集。
 *
 * `enabledFor` 有**两个**消费方，且共用同一份实现（见 loadModules 的 enabledForImpl）：
 * routes/platform.ts 的 /config 清单闸门，以及 mount() 挂的 API 启用闸门（M1 闭债 R4）。
 * 两者必须同源——清单里看不到却仍能调通的模块，正是停用语义只落一半时的样子。
 *
 * **`mount` 的形参为什么是 `<E extends Env>(app: Hono<E>)` 而不是 `(app: Hono)`**（issue #68
 * Step 3 实测订正）：Hono 的 Env 在类型层是**不变**的——`E` 既出现在 `Handler<E>` 的参数位
 * （handler 的 `c: Context<E>`），又经 `Set<E>` / 返回的 `Hono<E, …>` 出现在产出位。实测三种
 * 形参都收不下真实调用点：
 *   · `(app: Hono)`（缺省 = `Hono<BlankEnv>`）⇒ 收不下任何带变量表的 app（TS2345）；
 *   · `(app: Hono<MountEnv>)` ⇒ 连 `MountEnv` 的**真超集** `TenantEnv & SessionEnv` 也收不下
 *     （反方向同样 TS2345，缺 `session` 键）；
 *   · 泛型 `E` ⇒ 两边都收得下（E 由调用点推出，app.ts 推 `TenantEnv & SessionEnv`、
 *     测试推各自的 TestEnv）。
 * app.ts 里那句 `runtime.mount(app as unknown as Hono)` 就是被第一条逼出来的双向断言，
 * 已随本次签名订正删除。**闸门 body 的类型没有因此变松**：`gate` 自己注的是
 * `MiddlewareHandler<MountEnv>`，`c.get('tenant')` / `c.get('identity')` 的**键名仍受检**
 * （实测：body 里写 `c.get('zzzNope')` 报 TS2769「'zzzNope' 不可赋给 'identity' | 'tenant'」）。
 */
export interface ModulesRuntime {
  modules: LoadedModule[]
  mount<E extends Env>(app: Hono<E>): void
  enabledFor(tenantId: number): Promise<Set<string>>
  /**
   * 取某模块声明的**端口**（能力，正典 `docs/module-protocol.md`「模块端口：`createPorts`」）。
   *
   * 宿主必须在 `runtime.mount` **之前**拿到某些能力（最典型：PAT 凭证解析——`patIdentityMiddleware`
   * 要在模块路由之前把 `Bearer dkq_…` 解析成主体），而这些能力的数据在模块自己的 schema 里。
   * 宿主直接查 = B1 违规，故由模块经 `createPorts` 供给，宿主在这里**运行时取用**（不是 import，
   * 模块缺席时宿主只是拿到 `undefined`，没有编译期依赖）。
   *
   * 未装载该模块 / 模块没声明 `createPorts` / 没声明这个成员 ⇒ `undefined`，**不抛错**：
   * 缺席是**正常状态**（该部署没装那个模块），由调用方按通道语义处置（如 PAT 端口缺失 ⇒ 503
   * fail-closed，**不是**放行）。
   */
  port<K extends keyof ModulePorts>(moduleId: string, name: K): NonNullable<ModulePorts[K]> | undefined
  /** 该租户已启用模块声明的访客码（manifest guest.scope，售后 spec §1.3：wechat-oa 签访客 session 用） */
  enabledGuestScopes(tenantId: number): Promise<string[]>
  /**
   * agent MCP face 声明（manifest.mcpFaces，2026-11-16 能力网关 spec §5）：网关（后续 Task）
   * 据此发现各模块暴露的 MCP 面，并按 `mountPath` 拼出真实端点。
   *
   * `mountPath` 与 mount()/门卫共用 `moduleApiBasePath`（防漂移）。未声明 `mcpFaces` 的模块
   * **不出现**（缺省 = 不暴露面，不是空面）；声明合法性（path ∈ api.internal 且 method/scope
   * 一致）由 ManifestSchema 在装载期保证，这里只做投影不做二次校验。
   *
   * 返回的是**只读投影**：`face` 是 manifest 里的原对象，调用方**不得修改**（改它会污染
   * 装载期 manifest，且对其他消费方可见）；需要变体请自行拷贝。顺序**不作承诺**（入口目
   * 录经 `readdir` 读取，未排序），网关选面按 `precedence` 判定，不依赖数组次序。
   */
  mcpFaces(): Array<{ moduleId: string; face: McpFaceDecl; mountPath: string }>
}

export interface LoadModulesDeps {
  pool: Pool
  /** 订阅源（spec D5/D6）：platform=旧表（默认）| casdoor=Active 订阅；非法值按 platform */
  subscriptionSource?: 'platform' | 'casdoor'
  /** casdoor 源的订阅缓存 TTL（ms，默认 60000） */
  subscriptionCacheTtlMs?: number
  /**
   * 按 org 返回 CasdoorClient 的工厂（宿主传 casdoorFactory，内部按 org 缓存实例）。
   *
   * 可选**只服务 loader 测试与注入式用法**：宿主 `app.ts` 无条件传工厂，生产上不存在缺省
   * 路径（`config.ts` 已把 admin 凭据设为必填）。缺省时按 warn 跳过供给。
   *
   * 注意别把这里的可选读成「存在一种不配凭据也能用的部署形态」——**没有那种形态**：
   * 登录签发前必调 getUser + getPermissions，两者都走 admin 会话，缺凭据时无人能拿到会话。
   */
  casdoorFor?: (org: string) => CasdoorClient
  /**
   * 按 org 取身份存储的工厂（身份自持 ADR §5.1）：绑定服务 / 渠道地址 / 用户活跃态 / 组织查询面
   * 的唯一身份来源（casdoor 源是适配器，platform 源是平台库）。`casdoorFor` 只剩权限码供给与
   * casdoor 订阅源两处（PR3 改掉）。
   *
   * 可选只服务 loader 测试与注入式用法：宿主 `app.ts` 无条件传工厂，生产不存在缺省路径。
   */
  identityFor?: (org: string) => IdentityStore
  /**
   * 身份源（身份自持 ADR §4.6、§8.1）：platform 时订阅语义 = 平台库显式 enabled=true（没有行=未启用），
   * 且不向 Casdoor 供给权限码/读订阅；casdoor（缺省）时原有行为不变。
   */
  identitySource?: IdentitySource
  /**
   * 渠道地址解析（测试注入用）。缺省 = `createChannelAddressResolver({ pool })`。
   * 生产不存在缺省以外的形态；注入口只服务单测。
   */
  channelAddressResolver?: ChannelAddressResolver
  /**
   * 权限供给重试的等待实现（测试注入用，缺省真 setTimeout）。只服务 #579 的重试路径单测：
   * 让「后台退避」在测试里即时推进，不留悬挂定时器。生产不存在缺省以外的形态。
   */
  provisionRetryWait?: (ms: number) => Promise<void>
  /**
   * 调度器端口**工厂**（宿主 `app.ts` 构造，W6-P3）：装载期原样注入每个模块的
   * `ctx.scheduler`。**loader 不做任何 actor 绑定**——归属由调用方从请求身份取。
   *
   * 可选**只服务测试与注入式用法**：未提供（loader 测试 / 旧宿主）⇒ 不注入，模块侧按契约
   * 显式判空降级（notify 工具面返回 `SCHEDULER_UNAVAILABLE`）。生产 `app.ts` 无条件传
   * （只要有 pool 就有工厂）。
   */
  scheduler?: SchedulerPortFactory
  /**
   * 系统任务端口（宿主 `app.ts` 用 `buildJobsPort({ pool })` 构造，W6-P4a）：装载期原样
   * 注入每个模块的 `ctx.jobs`。与 `scheduler` 同款——loader 不做任何绑定/包装。
   *
   * 可选**只服务测试与注入式用法**：未提供（loader 测试 / 旧宿主）⇒ 不注入，模块侧按契约
   * 显式判空降级（jobs 路由返回 `JOBS_UNAVAILABLE`）。生产 `app.ts` 无条件传。
   */
  jobs?: JobsPort
  /**
   * 会话签名密钥（宿主 `config.sessionSecret`，W6-P4a）：装载期用它构造
   * `ModuleContext.csrfVerify`，把「会话 + x-csrf-token 头」的校验能力**以函数形式**注入模块
   * （模块子树默认没有 CSRF，且拿不到 secret）。未提供（loader 测试 / 旧宿主）⇒ 不注入
   * ⇒ 模块写操作 fail-closed（403 `CSRF`）。生产 `app.ts` 无条件传。
   */
  sessionSecret?: string
}

/** 待供给的权限码（manifest.permissions 的元素形状） */
export interface ProvisionPermission {
  code: string
  name: string
}

/**
 * 平台内置权限码（spec D9）：不来自任何模块 manifest，随装载器按租户 org 扇出供给。
 * `tenant:admin` = 租户管理员识别——console「管理」菜单组与 /api/platform/admin/* 的门禁。
 * 授权动作在 Casdoor 完成（给用户挂码）；授予/回收的 UI 在 M3 授权页。
 */
export const PLATFORM_BUILTIN_PERMISSIONS: ReadonlyArray<ProvisionPermission> = [
  { code: 'tenant:admin', name: '租户管理员' },
]

/**
 * 把模块权限码供给到【每个租户各自的 Casdoor org】。
 *
 * 为什么必须遍历租户：权限码是平台级能力，但 Casdoor 的权限记录按 org（owner=）存储，
 * 读侧又按租户 org 读（session-middleware.ts 的 casdoor(p.org)）。只写一个 org ⇒
 * 其余租户 effectiveScopes 恒空 ⇒ 模块 API 全线 403 而宿主全绿（issue #3 第一节）。
 *
 * 权威租户清单来自 platform.tenant，**不是 env**：PLATFORM_ORG 只服务 single 的租户解析。
 * 返回实际供给到的 org 列表——调用方据此区分「没有租户可供给」与「没有权限码可供给」。
 */
export async function provisionModulePermissions(
  pool: Pool,
  casdoorFor: (org: string) => CasdoorClient,
  permissions: ReadonlyArray<ProvisionPermission>,
): Promise<string[]> {
  if (permissions.length === 0) return []
  const { rows } = await pool.query<{ casdoor_org: string }>(
    'select distinct casdoor_org from platform.tenant order by casdoor_org',
  )
  for (const { casdoor_org: org } of rows) {
    // 批量接口：每 org 只拉一次 get-permissions（单码版是每码一次，租户扩张下是乘法开销）
    await casdoorFor(org).upsertPermissions(permissions)
  }
  return rows.map((r) => r.casdoor_org)
}

/**
 * 带退避重试的权限码供给（issue #579：admin 被锁 ⇒ 启动致命路径全挂）。
 *
 * 事件回放（2026-10-12，约 11 分钟不可用）：第三方在共用 Casdoor 登录页试错把 **admin 账号**
 * 锁定（账号级、约 8 分钟窗口）⇒ 共用该 Casdoor 的**所有实例**启动期 `upsertPermissions`
 * 抛错 ⇒ `Exit 1` ⇒ 容器崩溃循环。锁定解除后自愈——全程无凭据错误。
 *
 * 判定：**权限供给不配当致命错误**。它失败的真实语义是「Casdoor 暂时不可用/被锁」，此时：
 *   · 平台本体（登录、console、已装配的路由）照常监听；
 *   · 降级表现 = 模块 API 对缺码用户 403（声明即授权的门卫仍在，不会敞开）；
 *   · **可见性不新造**：admin 会话死了 ⇒ 集成判据 `casdoor-admin-session`（casdoor:get-user）
 *     同源失败 ⇒ 控制台集成页变红——本来就有这张告警面（spec 2026-10-31-integration-health）。
 *
 * 退避：60s 起、×2、封顶 600s，无限次。**不重试风暴**：锁定窗口约 8 分钟，60s→120s→240s→480s
 * 共 4 次尝试即跨过窗口，且失败的是「登录被锁」不是「密码错」，不计入新的失败计数。
 *
 * 返回 `retryDone` 供测试等待后台收敛；生产调用方忽略它（进程活着，循环自会走完）。
 */
export interface ProvisionRetryHandle {
  provisionedAtStartup: boolean
  orgs: string[]
  /** 启动失败后转后台重试的收敛 promise；启动即成功时为 null */
  retryDone: Promise<void> | null
}

export async function provisionModulePermissionsResilient(
  pool: Pool,
  casdoorFor: (org: string) => CasdoorClient,
  permissions: ReadonlyArray<ProvisionPermission>,
  opts: {
    /** 测试注入的等待实现；缺省真 setTimeout */
    wait?: (ms: number) => Promise<void>
    initialDelayMs?: number
    maxBackoffMs?: number
  } = {},
): Promise<ProvisionRetryHandle> {
  const wait = opts.wait ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms) }))
  let delay = opts.initialDelayMs ?? 60_000
  const max = opts.maxBackoffMs ?? 600_000

  const attempt = () => provisionModulePermissions(pool, casdoorFor, permissions)

  try {
    return { provisionedAtStartup: true, orgs: await attempt(), retryDone: null }
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    console.error(
      '[modules] 权限码供给失败，进程照常运行（降级：模块 API 对缺码用户 403；'
      + `集成页 casdoor-admin-session 应同时变红）：${reason}`,
    )
    const retryDone = (async (): Promise<void> => {
      for (;;) {
        await wait(delay)
        try {
          const orgs = await attempt()
          console.log(`[modules] 权限码供给重试成功（org: ${orgs.join(', ') || '(无租户)'}）`)
          return
        } catch (e2) {
          const r2 = e2 instanceof Error ? e2.message : String(e2)
          // 先算再报：日志说的是「下次要等多久」，不是刚等过的（读日志的人关心的是下一次）
          delay = Math.min(delay * 2, max)
          console.error(`[modules] 权限码供给重试失败，${Math.round(delay / 1000)}s 后再试：${r2}`)
        }
      }
    })()
    return { provisionedAtStartup: false, orgs: [], retryDone }
  }
}

/** 模块 API 在宿主上的挂载前缀。mount() 与门卫声明共用此处，**不许各写一份**（防漂移） */
export function moduleApiBasePath(id: string): string {
  return '/api/modules/' + id
}

/**
 * 按 manifest 声明给模块 router 施加门卫，并核对声明与代码一致（M1 闭债 R2）。
 *
 * **为什么用包裹层而不是对 router 补 use()**：Hono 里 handler 先注册、use 后注册时门卫
 * 【永不执行】（已实证）——那样会造出一个"代码里有门卫、运行时永不生效"的静默洞。
 * 正解是新建 Hono → 先挂门卫 → 再 route('/', router)（已实证：路径合成正确、门卫先跑）。
 *
 * 双向核对：注册的路由集合必须与声明集合完全一致，任一方向的差集都让装载失败（fail-fast，
 * 与"装载器必填"同风格）。这让"声明与代码漂移"不可能悄悄存在。
 *
 * **`method === 'ALL'` ≠ 一定是中间件**（Task 24 评审 R1）：Hono 里 `app.all()` 与 `app.use()`
 * 同走 `#addRoute('ALL', ...)`（hono-base.js），故 ALL 里混着两种东西，必须分开处置：
 *   · **无通配的 ALL**（`app.all('/secret', h)`、`app.use('/backdoor', 终结 handler)`）在 Hono 里
 *     只匹配【它自己那一条】请求路径（实测：`use('/prefix')` 不匹配 `/prefix/notes`）——它就是
 *     一个"多方法端点"，正是本轮要消灭的"改了代码忘了改 manifest"错误类型。旧实现把它当成
 *     "模块自己的 use() 中间件"整条滤掉，于是它既不参与双向核对、又拿不到声明路径上的门卫 ⇒
 *     **匿名 200**。现在：路径不是任何声明路径的 ALL 端点一律**装载失败**（与"未声明但已注册"
 *     同一处置）；路径是声明路径的（`app.all('/x', h)` + 逐 method 声明）视为合法写法——它落在
 *     该声明的门卫下，门卫按 method 逐条判定（未声明的 method 照旧 403）。
 *   · **含 '*' 的 ALL**（`use('*')` / `use('/prefix/*')` / `mount()`）才是真中间件形态。它们
 *     匹配的请求路径集合**大于**任何一条声明路径，逐条声明的门卫盖不住，故另挂**兜底门卫**
 *     （见下方 allWildcard 段）。
 */
export function applyDeclaredApiGate(
  router: Hono,
  manifest: ModuleManifest,
  mountPath: string = moduleApiBasePath(manifest.id),
): Hono {
  const declared: DeclaredEndpoint[] = manifest.api?.internal ?? []
  const declaredPaths = new Set(declared.map((d) => d.path))

  // 三类注册路由：非 ALL（双向核对用）/ 无通配 ALL（多方法端点）/ 含通配 ALL（中间件形态）
  const registered: string[] = []
  const allExact = new Set<string>()
  const allWildcard = new Set<string>()
  for (const r of router.routes) {
    if (r.method !== 'ALL') {
      registered.push(`${r.method} ${r.path}`)
    } else if (r.path.includes('*')) {
      allWildcard.add(r.path)
    } else {
      allExact.add(r.path)
    }
  }

  const declaredKeys = declared.map((d) => `${d.method} ${d.path}`)
  const declaredSet = new Set(declaredKeys)
  const registeredSet = new Set(registered)
  const undeclared = registered.filter((k) => !declaredSet.has(k))
  // 幽灵声明：既没有同名 method 的注册，也没有一条 ALL 端点坐落在同一路径上。
  // 后半句是"app.all('/x') + 逐 method 声明"这条合法写法的出口：ALL 路由在 routes 里只有一条
  // 'ALL' 记录，若不认它，逐 method 声明会全部被误报成幽灵。
  const phantom = declared
    .filter((d) => !registeredSet.has(`${d.method} ${d.path}`) && !allExact.has(d.path))
    .map((d) => `${d.method} ${d.path}`)
  // 未声明的 ALL 端点：无通配 ALL 只匹配它自己那条路径，路径不在声明里 = 未声明的端点
  const undeclaredAll = [...allExact].filter((p) => !declaredPaths.has(p))

  if (undeclared.length > 0 || phantom.length > 0 || undeclaredAll.length > 0) {
    throw new Error(
      `模块 "${manifest.id}" 的 api.internal 声明与代码不一致：`
      + `未声明但已注册 [${undeclared.join(', ') || '-'}]；`
      + `已声明但未注册 [${phantom.join(', ') || '-'}]；`
      + `未声明的多方法端点（app.all()/use(路径, 终结 handler)）[`
      + `${undeclaredAll.map((p) => `ALL ${p}`).join(', ') || '-'}]`
      + `（未声明 = 不可达；声明与代码必须逐条对齐）`,
    )
  }

  // 门卫的比对表用【宿主绝对路径】，而 use() 的注册路径保持【模块相对】——两者不是一回事：
  // wrapper 被宿主 mount 到 mountPath 后，c.req.routePath 回来的是【绝对】路径（实测：
  // route('/api/modules/mod', wrapper) 下 c.req.routePath === '/api/modules/mod/ping'），
  // 拿模块相对的 '/ping' 去比永远 miss ⇒ 门卫恒 403（"代码里有门卫、运行时全拒"的另一种病）。
  // 注册路径则必须相对：wrapper 自己就挂在 mountPath 上，写成绝对会叠成两段前缀。
  const gate = declaredScopeGate(declared.map((d) => ({ ...d, path: mountPath + d.path })))
  const guarded = new Hono()

  // ① 逐条声明路径挂门卫（先于兜底门卫注册 ⇒ 放行标记在兜底门卫看到它之前就已置位）。
  //    注册序**静态路径在前、param 路径在后**（#145）：Hono 按注册序执行匹配到的中间件，
  //    而同深度 param 声明（/metrics/:id）的 use 也会匹配静态兄弟路径（GET /metrics/all）——
  //    param 那道先跑时以 ':id' 模式查表必 miss ⇒ 403 先出，静态那道（真正该判定的）
  //    轮不到跑，SDK 门卫的放行标记短路来不及生效（实测：data 模块 GET /metrics/all 对
  //    所有授权用户恒 403）。静态在前 + 短路 ⇒ 重复匹配无害。sort 稳定，组内保持声明序。
  const gatePaths = [...new Set(declaredPaths)]
    .sort((a, b) => Number(a.includes(':')) - Number(b.includes(':')))
  for (const p of gatePaths) guarded.use(p, gate)

  // ② 兜底门卫：只在模块注册了通配 ALL 时才挂（没用 use()/mount() 的模块行为**零变化**）。
  //    它拒掉一切"没被声明门卫放行"的请求——这正是 wildcard 覆盖面大于声明面时的那条缝
  //    （如 use('/prefix/*', mw) 下请求 /prefix/other 会直达模块自己的中间件）。
  //    为什么不能直接在这条通配路径上挂 declaredScopeGate：门卫判定的基准是 c.req.routePath，
  //    而在通配路径上它恒为通配模式本身（已实证：use('*') 下恒为 '/*'），拿去比对必然 miss
  //    ⇒ 恒 403，会把合法的 use('*')/use('/prefix/*') 中间件形态打坏。故用放行标记判定。
  if (allWildcard.size > 0) {
    const fallback: MiddlewareHandler = async (c, next) => {
      if (c.get(DECLARED_GATE_APPROVED)) return next()
      if (!c.get('identity')) return c.json({ error: 'UNAUTHENTICATED' }, 401)
      return c.json({ error: 'FORBIDDEN' }, 403)
    }
    for (const p of allWildcard) guarded.use(p, fallback)
  }

  guarded.route('/', router)
  return guarded
}

/** 内部形态：LoadedModule + 模块目录（userApp dist 相对它解析，不外露） */
interface ModuleEntry extends LoadedModule {
  dir: string
}

export async function loadModules(
  modulesDir: string,
  deps: LoadModulesDeps,
): Promise<ModulesRuntime> {
  // readdir 失败（如 modules/ 目录不存在）自然抛错——宿主启动 fail-fast
  const entries = await readdir(modulesDir, { withFileTypes: true })
  const platformIdentity = deps.identitySource === 'platform'

  const loaded: ModuleEntry[] = []
  const seen = new Map<string, string>() // id → 首见模块目录（重复 id 报错带两个路径）
  /** id → 该模块声明的端口（`createPorts` 产物）。没声明的模块不入表 ⇒ `port()` 返 undefined */
  const portsByModule = new Map<string, ModulePorts>()
  /** 待装配模块：先收 manifest/def，等事件目录建好后再调 createPorts/createRouter（三阶段） */
  const pending: { dir: string; manifest: ModuleManifest; def: ModuleDefinition }[] = []

  // 绑定服务（账户统一 Task 7）：装载期构造**一次**，注入各模块 ctx.identityLinks。
  // 身份存储工厂由宿主按身份源装配（身份自持 ADR §5.1）——装载器不认 Casdoor。未提供
  // （loader 测试/注入式用法）⇒ 不注入，模块侧按契约容忍 undefined；生产 app.ts 无条件传。
  const identityLinks = deps.identityFor ? createIdentityLinks(deps.pool, deps.identityFor) : undefined

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = path.resolve(modulesDir, entry.name)
    const manifestPath = path.join(dir, 'manifest.yaml')

    // ① 读 + YAML 解析 + ManifestSchema 校验（失败抛错带绝对路径）
    let manifest: ModuleManifest
    try {
      let parsed: unknown
      try {
        parsed = parseYaml(await readFile(manifestPath, 'utf8'))
      } catch (err) {
        // readFile ENOENT（消息自带绝对路径）原样抛；YAML 语法错包一层带绝对路径
        // （Task 15 评审 M-1：yaml.parse 原始错误只有行号列号，无文件定位）
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw err
        throw new Error(`${manifestPath}: ${(err as Error).message}`, { cause: err })
      }
      manifest = ManifestSchema.parse(parsed)
    } catch (err) {
      // err?.name 而非 instanceof：manifest 可能来自不同 zod 实例（跨包解析），
      // instanceof 判定会静默退化为"原样抛"（Task 15 评审 M-2）；ZodError.name 是稳定标识
      if ((err as { name?: string } | null)?.name === 'ZodError') {
        throw new Error(`manifest 校验失败 ${manifestPath}: ${(err as Error).message}`, { cause: err })
      }
      throw err
    }

    // ② id 去重：模块 id 是权限/路由命名空间，撞车即协议事故
    const firstDir = seen.get(manifest.id)
    if (firstDir) {
      throw new Error(`模块 id 重复 "${manifest.id}"：${firstDir} 与 ${dir}`)
    }
    seen.set(manifest.id, dir)

    // ③ 模块迁移（#203 口径）：manifest **显式声明** migrations.dir ⇒ 目录缺失是错（fail-fast）；
    //    未声明 ⇒ 走约定路径，目录不存在是合法形态（无迁移模块），保持静默跳过。
    await runMigrations(
      deps.pool,
      manifest.id,
      path.join(dir, manifest.migrations?.dir ?? 'migrations'),
      manifest.migrations?.dir !== undefined ? { onMissingDir: 'error' } : {},
    )

    // ④ 动态 import index.ts（tsx / vitest 运行时都按 TS 转译）→ defineModule 产物校验
    const entryPath = path.join(dir, 'index.ts')
    const mod = (await import(pathToFileURL(entryPath).href)) as { default?: unknown }
    const def = mod.default as Partial<ModuleDefinition> | undefined
    if (
      !def
      || typeof def !== 'object'
      || !def.manifest
      || typeof def.createRouter !== 'function'
    ) {
      throw new Error(
        `${entryPath} 的 default 导出不是 defineModule 产物（缺 manifest/createRouter）`,
      )
    }

    // ④.5 先收集，**不**在此调 createPorts/createRouter（三阶段装配：见循环后的目录构建）。
    pending.push({ dir, manifest, def: def as ModuleDefinition })
  }

  // ── 阶段 2：事件目录 + 端口 ──────────────────────────────────────────────────
  // 事件目录必须先于 createPorts/createRouter：notify 的 enqueueEvent 与其它模块的
  // ctx.notify 都依赖它。未加载模块/外部生产者不动（只对本批 module_id 标 inactive）。
  const catalogEntries = buildCatalog(pending.map((p) => p.manifest))
  await upsertCatalog(deps.pool, catalogEntries, pending.map((p) => p.manifest.id))
  const events = createCatalogReader(catalogEntries)
  // `identityFor` 必须传：部门展开要判 `isForbidden`（不传 = 禁用的人照样发，安全侧硬伤）。
  // 测试注入的整块解析器优先（`channelAddressResolver`），生产走这里。
  const addresses = deps.channelAddressResolver
    ?? createChannelAddressResolver({ pool: deps.pool, identityFor: deps.identityFor })

  // 用户活跃态（#1333）：给管理/清理面判「owner 是否还在职」。不暴露身份存储；
  // 查询失败一律 `unknown`（fail-open 到「不知道」，绝不冒充 inactive —— 误标会误导清理）。
  const userStatus: ModuleContext['userStatus'] = deps.identityFor === undefined
    ? undefined
    : async (org, name) => {
      try {
        const u = await deps.identityFor!(org).getUser(name)
        if (u === null) return 'inactive'
        return u.isForbidden ? 'inactive' : 'active'
      } catch {
        return 'unknown'
      }
    }

  // CSRF 校验（W6-P4a）：模块子树默认没有 CSRF（宿主中间件只挂宿主路由），把宿主拥有的
  // `csrfToken(session, sessionSecret)` 收成一个**纯判定函数**注入——模块拿到能力，拿不到
  // secret。未传 secret ⇒ 不注入（模块写操作 fail-closed 403 CSRF，不是「放行」）。
  const csrfVerify: ModuleContext['csrfVerify'] = deps.sessionSecret === undefined
    ? undefined
    : (session, header) => {
      if (session === undefined || session === null || header === undefined) return false
      try {
        return header === csrfToken(session as SessionPayload, deps.sessionSecret!)
      } catch {
        // 会话载荷形状不对（旧版本/伪造）⇒ 不通过，不抛给调用方
        return false
      }
    }

  // 组织查询面（计划 T2）：与 identityLinks / addresses 同款——宿主构造一次、原样注入。
  // 放在 baseCtx 是因为 `createPorts` 也拿这份 ctx（模块端口可能同样需要组织结构）。
  const org = createOrganizationPort({ pool: deps.pool, identityFor: deps.identityFor })
  // OA 引擎查询面（OA P1）：`platform.oa_engine` 是唯一登记点，模块读不到（B1）⇒ 宿主解析后注入。
  // 与 org 同款：装载期构造一次、原样注入；判据（无行/disabled/secret 缺失 ⇒ null）在实现里。
  const oaEngine = createOaEnginePort({ pool: deps.pool })
  // 目标件跨模块引用（D13/F0）：两个模块各自供给只读端口，宿主只做适配；goals 不直读对方 schema。
  const goalRefs = composeGoalReferencePort({
    forms: portsByModule.get('forms'),
    data: portsByModule.get('data'),
  })
  const baseCtx: ModuleContext = {
    pool: deps.pool, identityLinks, events, addresses, userStatus, csrfVerify, org,
    oaEngine, goalRefs,
  }
  for (const p of pending) {
    if (typeof p.def.createPorts === 'function') {
      portsByModule.set(p.manifest.id, p.def.createPorts(baseCtx))
    }
  }

  // 基础设施模块 id 固定为 notify（与三同纪律同性质：改名 = 破坏性变更）
  const notify = buildNotifyPort({
    catalog: events,
    enqueue: portsByModule.get('notify')?.enqueueEvent,
    resolveEventDecl: portsByModule.get('notify')?.resolveEventDecl,
  })

  // ── 阶段 3：createRouter（带完整 ctx）────────────────────────────────────────
  // scheduler 与 notify 同一处注入（都依赖阶段 1–2 的产物/宿主构造，且都不是 createPorts
  // 的输入）。注入的是**工厂**，loader 原样转发、不做 actor 绑定（装载期没有请求会话；
  // 任何固定 actor 都会抹平租户归属）。未传 ⇒ `scheduler: undefined` 原样落进 ctx——
  // 「未注入」是模块必须能看见的一个真实状态（旧宿主/单测），不是可以省略的细节。
  // `jobs`（W6-P4a）同款：宿主构造好的 `JobsPort` 原样转发，未传 ⇒ undefined。
  const ctx: ModuleContext = {
    ...baseCtx, notify, scheduler: deps.scheduler, jobs: deps.jobs,
  }
  for (const p of pending) {
    loaded.push({
      manifest: p.manifest,
      router: applyDeclaredApiGate(p.def.createRouter(ctx), p.manifest),
      dir: p.dir,
    })
  }

  // ⑤ 权限码供给：平台内置码（D9）+ 全部模块码，一次性供给到每个租户各自的 org。
  //    内置码在前：即使 modules/ 空（零模块）tenant:admin 也要供给——管理员门禁不依赖业务模块。
  //    放在循环之后而非之内：租户清单只需查一次，且 manifest 全部校验通过后才产生副作用
  const allPermissions: ReadonlyArray<ProvisionPermission> = [
    ...PLATFORM_BUILTIN_PERMISSIONS,
    ...loaded.flatMap((m) => m.manifest.permissions),
  ]
  if (!platformIdentity && deps.casdoorFor) {
    // #579：供给失败（Casdoor admin 被锁/不可达）不再杀进程——降级运行 + 后台退避重试
    const r = await provisionModulePermissionsResilient(
      deps.pool, deps.casdoorFor, allPermissions,
      deps.provisionRetryWait === undefined ? {} : { wait: deps.provisionRetryWait },
    )
    if (r.provisionedAtStartup && r.orgs.length === 0 && allPermissions.length > 0) {
      console.warn('[modules] platform.tenant 无租户，权限码未供给任何 org（先跑租户 seed）')
    }
  } else if (!platformIdentity && allPermissions.length > 0) {
    // warn 说清后果，但**不替调用方断言 HTTP 状态**：这些租户的用户拿不到任何模块权限是
    // 确定的；至于它表现为 403 还是"根本登录不了"，取决于宿主有没有配 admin 凭据（登录
    // 本身就要管理端点）——装载器无从知道，写死 403 就是在许一个自己证明不了的承诺
    const { rows } = await deps.pool.query<{ casdoor_org: string }>(
      'select distinct casdoor_org from platform.tenant order by casdoor_org',
    )
    console.warn(
      '[modules] 未提供 CasdoorClient 工厂，跳过权限码供给：'
        + `${allPermissions.map((p) => p.code).join(', ')} → 租户 org `
        + `[${rows.map((r) => r.casdoor_org).join(', ') || '(无租户)'}]（这些租户的用户将拿不到任何模块权限）`,
    )
  }

  // ⑦ 租户已启用模块集（Task 12 /config 的闸门 + M1 闭债 R4 的 API 启用闸门）。
  //    简报基线 SQL 是 `where tenant_id=$1 and enabled`（只回显式启用行）——「无行=启用默认」
  //    要求把无行模块也并入集合（消费方 routes/platform.ts 直接 .filter(has) 消费），
  //    故取该租户全行后在内存按默认值判定：显式 enabled=true 落集合、false 剔除、
  //    无行视为启用；只回已装载模块的 id（磁盘上已删的模块不在任何租户可见集里）。
  //    提成局部函数是因为 mount 里的启用闸门要用同一份语义——写两遍必然漂移。
  const subCache = new SubscriptionCache({ ttlMs: deps.subscriptionCacheTtlMs ?? 60_000 })
  const enabledForImpl = async (tenantId: number): Promise<Set<string>> => {
    if (!platformIdentity && deps.subscriptionSource === 'casdoor') {
      const casdoorFor = deps.casdoorFor
      if (!casdoorFor) throw new Error('subscriptionSource=casdoor 需要 casdoorFor（宿主必须注入）')
      const { rows } = await deps.pool.query<{ casdoor_org: string }>(
        'select casdoor_org from platform.tenant where id = $1', [tenantId],
      )
      const org = rows[0]?.casdoor_org
      if (!org) return new Set()
      return subCache.get(org, async () =>
        enabledFromSubscriptions(
          await casdoorFor(org).listSubscriptions(org),
          loaded.map((m) => m.manifest.id),
          Date.now(),
        ))
    }
    const { rows } = await deps.pool.query<{ module_id: string; enabled: boolean }>(
      'select module_id, enabled from platform.tenant_module where tenant_id = $1',
      [tenantId],
    )
    const explicit = new Map(rows.map((r) => [r.module_id, r.enabled]))
    const enabled = new Set<string>()
    for (const m of loaded) {
      const on = explicit.get(m.manifest.id)
      // platform 身份源（ADR §4.6）：显式 enabled=true 才算启用，无行即未启用；
      // casdoor 模式的旧 platform 回滚档保留「无行=启用」（惰性）。
      if (platformIdentity ? on === true : (on ?? true)) enabled.add(m.manifest.id)
    }
    return enabled
  }

  return {
    modules: loaded,

    // ⑥ API 挂 /api/modules/<id>；userApp 静态目录存在才挂（dist 绝对路径，mount 路径来自 manifest）
    mount<E extends Env>(app: Hono<E>): void {
      for (const m of loaded) {
        const base = moduleApiBasePath(m.manifest.id)

        // ⑥.5 启用闸门（M1 闭债 R4）：停用 = **该租户看不到这个模块的 API** ⇒ 404，不是 403
        //      （404 与「这个模块不存在」同形 ⇒ **在模块 API 面内**停用状态不可枚举；403 才泄露
        //      "存在但被停用"）。
        //      ⚠️ 作用域只到**模块 API 面**，不要推成系统级结论（R4 复审 must-fix 2）：宿主
        //      `GET /api/platform/config` 是**有意的披露面**、**只吃租户不吃 identity**（见
        //      routes/platform.ts 的 /config），匿名带 Host 即取到该租户已启用模块清单、停用模块
        //      直接缺席 ⇒ **系统层面可区分停用/不存在**。属存量行为。详见 docs/module-protocol.md
        //      「停用语义」。
        //      **必须 use 在 app.route 之前**：Hono 里 handler 先注册、use 后注册时该中间件
        //      **永不执行**（已实证，见 docs/module-protocol.md「实现注意」第 2 条）——顺序错了
        //      就是一个"代码里有闸门、运行时永不生效"的静默洞。
        //      **只挂 `/*` 一条**（R4 评审 S4）：实测 `use(base + '/*')` 同时命中 `/base`、
        //      `/base/`、`/base/ping`（`/*` 吞空段）——即子树那条**已经覆盖裸 base**。旧写法
        //      另挂一条精确 `use(base)`，看着像"多一层保险"，实际只让裸 base 的请求**跑两次
        //      enabledFor（两次 DB 往返）**，还把冗余钉进了测试（loader.test.ts 曾断言闸门必须
        //      2 条）。精确那条已删。
        //      实测反例：把这条 `use` 挪到 `app.route` 之后 ⇒ 闸门**根本不执行**，请求 200
        //      直达模块（正是「代码里有闸门、运行时永不生效」的静默洞）。
        //      代价：每请求一次 enabledFor 查询（+1 次 DB 往返）。**刻意不做缓存**——「停用后
        //      多久生效」不该有一个隐式窗口；将来若测出瓶颈要加 TTL，必须同时把窗口语义写进
        //      本注释与 docs/module-protocol.md。
        // 闸门的 Env 注 `MountEnv`（本闸门**读到的**变量全集），不注宿主真实装配的
        // `TenantEnv & SessionEnv`：闸门只认这两个键，多注一个 `session` 就是多一处跟着
        // 宿主漂的耦合。注了之后 `c.get(...)` 的键名受检（见 MountEnv 的注释）。
        const gate: MiddlewareHandler<MountEnv> = async (c, next) => {
          const tenant = c.get('tenant') as TenantRow | undefined
          // 无租户上下文（未过租户中间件）不在本闸门职责内，放行给后续层。真实链路上这道
          // 中间件先于一切业务路由，未命中 Host 早已 404/抛错 ⇒ 闸门见到的请求必带租户。
          if (!tenant) return next()
          // **无 identity（匿名）同样直接放行**（R4 评审 S5，协调者裁定）。两个理由：
          //   ① 闸门挂在模块**自身门卫**之前，匿名请求反正会被门卫挡下（401），到这里查库
          //      纯属白费——改动前匿名命中模块 API 是 **0 次 DB**，加了闸门变成每请求 1 次，
          //      而模块 API **没有独立限流** ⇒ 匿名流量可被用来放大 DB 压力。
          //   ② 在**模块 API 面内**不削弱不可枚举性：匿名打**停用**模块与打**启用**模块，落点
          //      都是模块门卫的 401 UNAUTHENTICATED（实测两条响应**逐字相同**），停用与否无从
          //      区分；而已登录用户拿到的仍是 404，语义不变。loader.test.ts 里有这条的用例。
          //      （旧措辞写"**反而更**不可枚举"——那是把面内结论推成了系统级，已订正。宿主
          //        /api/platform/config 匿名可达、且会回该租户已启用清单，见 ⑥.5 与
          //        docs/module-protocol.md「停用语义」。）
          if (!c.get('identity')) return next()
          const enabled = await enabledForImpl(tenant.id)
          if (!enabled.has(m.manifest.id)) {
            // 形状与宿主 /api 未命中兜底一致（app.ts 的 app.notFound）
            return c.json({ error: 'NOT_FOUND' }, 404)
          }
          await next()
        }
        app.use(base + '/*', gate)

        // 存储投影（M3c，正典「租户级配置注入」）：**只对声明了 storage 的模块**挂。
        //   · 位置是硬约束：必须在启用闸门之后（停用模块该拿 404 就先拿 404，不必先花代价解配置）、
        //     在 app.route **之前**（Hono 里 handler 先注册、use 后注册 ⇒ 中间件**永不执行**——
        //     顺序错了的表现是模块 c.get(TENANT_STORAGE) 恒 undefined，代码里看不出问题）。
        //   · 它不是门卫：不做鉴权、不返回 403，只做投影。「宿主施加门禁」与「宿主注入材料」是两件事。
        //   · 无租户上下文 ⇒ 不 set（放行给后续层）。真实链路上租户中间件先于一切业务路由，
        //     这里见到无租户只可能是测试壳或未过租户中间件的装配。
        //   · 不声明就不挂 ⇒ 模块拿到的恒 undefined（与「未声明路径 = 不可达」同构）。
        if (m.manifest.storage) {
          const project: MiddlewareHandler<MountEnv> = async (c, next) => {
            const cfg = resolveTenantStorage(c.get('tenant') as TenantRow | undefined)
            // 不 set 时不「清理旧值」：Hono 的 context 是**每请求**新建的，不存在跨请求残留。
            if (cfg) c.set(TENANT_STORAGE, cfg)
            await next()
          }
          app.use(base + '/*', project)
        }

        // 源投影（计划 5，spec §3⑧）：**只对声明了 `tenantSources` 的模块**挂——把本租户
        // 「已接入的源」（`platform.tenant_source` 里 `enabled = true` 的集合）投给模块的
        // context。模块据它做「这个租户的数据里有哪些源」的判断；宿主不替它选，只给事实。
        //   · 位置同 storage（硬约束，别挪）：启用闸门之后（停用模块该拿 404 就先拿 404）、
        //     `app.route` **之前**（Hono 里 handler 先注册、use 后注册 ⇒ 中间件**永不执行**——
        //     挪到后面的表现是模块 `c.get(TENANT_SOURCES)` 恒 undefined，代码里看不出问题）。
        //   · 判据是 `=== true`（不是「键存在」）：manifest 的值是 boolean，显式 `false` = 关掉。
        //   · 无租户上下文 ⇒ 不 set（放行给后续层，与 storage 投影同一分支）。
        //   · **无 identity（匿名）⇒ 不查库**（与紧邻那条启用闸门同款 guard，理由同 ⑥.5 的 S5）：
        //     匿名请求最终必被模块门卫 401 挡下 ⇒ 投影结果无人消费，查表纯属白费；而模块 API
        //     **没有独立限流** ⇒ 不 guard 就等于给匿名流量开了一条放大 DB 的口子（一次索引查表
        //     也算放大）。**合法请求不会因此饿死**：session / PAT / 企微三条通道都在
        //     `runtime.mount` 之前注入 identity ⇒ 投影执行时 identity 必已可用（实测守卫见
        //     loader.test.ts 的匿名用例：匿名 0 次查表、已登录恒 1 次）。
        //   · 无登记行 ⇒ set **空数组**（不是不 set）：声明了就有值，「本租户一个源都没接」与
        //     「本模块不声明源」是两个状态，模块侧得分辨得出。
        //  ⚠️ 与 `TENANT_STORAGE` 的一个**刻意不同**：storage 的投影是**零 IO**（读的是租户行上
        //     已有的列）；本投影**每请求一查**（源是集合，落在表里，租户行上放不下）。
        //     量级小（本机同库、`primary key(tenant_id, source)` 命中索引）⇒ **先不做缓存**
        //     （「无案例不立标准」）；要压测有了数再加 TTL，**别提前加**（隐式窗口语义是另一回事）。
        if (m.manifest.tenantSources === true) {
          const projectSources: MiddlewareHandler<MountEnv> = async (c, next) => {
            if (!c.get('identity')) return next() // 匿名：不查库（见上方·无 identity 那条）
            const t = c.get('tenant') as TenantRow | undefined
            // 读 SQL 在 tenant-source.ts（那张表的单一事实源，与写入方共用一处）
            if (t) c.set(TENANT_SOURCES, await listEnabledSources(deps.pool, t.id))
            await next()
          }
          app.use(base + '/*', projectSources)
        }

        app.route(base, m.router)

        // 已收口：静态挂同一 gate（售后 M1）——上面那道启用闸门曾只盖模块 API 子树（R4 复审
        // S-d 记的存量缺口，当时仓内无 userApp 模块、无可观测面故休眠）。现在 userApp 静态在
        // serveStatic 之前挂**同一闭包 gate** ⇒ 停用 = 静态与 API 同形 404，「停用 = 看不到这个
        // 模块」在两面都成立。匿名照旧放行（gate 内既有分支）：SPA 壳登录前必须可载，壳里没有
        // 业务数据，数据面自有门卫把守。
        const userApp = m.manifest.frontend?.userApp
        if (!userApp) continue
        const dist = path.resolve(m.dir, userApp.dist)
        if (!existsSync(dist)) continue // 目录不存在静默跳过（模块未构建前端）
        const mountPath = userApp.mount.replace(/\/+$/, '')
        // 售后 M1（module-protocol「停用语义」休眠缺口收口）：userApp 静态吃同一道启用闸门——
        // 匿名放行（SPA 壳登录前可载，业务 API 自会 401/404），已登录+停用 ⇒ 404 与 API 面同形。
        app.use(mountPath + '/*', gate)
        // serveStatic 以 root+完整请求路径拼文件名，须剥掉挂载前缀还原 dist 内相对路径
        app.use(
          mountPath + '/*',
          serveStatic({
            root: dist,
            rewriteRequestPath: (p) => p.slice(mountPath.length) || '/',
          }),
        )
        // userApp 的 **SPA 兜底**（M3b-2 I1）。必须在这里补，**不能**指望 app.ts 的全局
        // `app.get('*')`：那条兜的是 **web（console）的** index.html ⇒ 深链/刷新
        // `/app/aftersales/<route>` 会拿到 React 控制台壳（同一套 assets 前缀下尤其难查）。
        // 注册点在 §⑨（模块挂载），早于 app.ts §⑩ 的全局兜底 ⇒ Hono 按注册序天然优先。
        // 只挂 `get`：`serveStatic` 未命中的**非 GET** 仍该落 notFound（兜底不是「什么都接」）。
        const userAppIndex = serveStatic({ root: dist, path: 'index.html' })
        app.get(mountPath, userAppIndex)
        app.get(mountPath + '/*', userAppIndex)
      }
    },

    enabledFor: enabledForImpl,

    // 端口取用面（正典「模块端口」）。**不抛错**：缺席由调用方按通道语义处置（见接口注释）。
    // typeof 判定是防御模块把非函数塞进端口槽（类型上该槽位只有可选方法，运行时无保证）。
    port<K extends keyof ModulePorts>(moduleId: string, name: K): NonNullable<ModulePorts[K]> | undefined {
      const candidate = portsByModule.get(moduleId)?.[name]
      return typeof candidate === 'function' ? (candidate as NonNullable<ModulePorts[K]>) : undefined
    },

    /** 该租户已启用模块声明的访客码（manifest guest.scope，售后 spec §1.3：wechat-oa 签访客 session 用） */
    enabledGuestScopes: async (tenantId: number): Promise<string[]> => {
      const enabled = await enabledForImpl(tenantId)
      return loaded
        .filter((m) => enabled.has(m.manifest.id) && m.manifest.guest)
        .map((m) => m.manifest.guest!.scope)
    },

    /** agent MCP face 投影（manifest.mcpFaces）：顺序不作承诺（readdir 未排序），网关按
     *  precedence 选面；未声明的模块不出现。只读投影，见接口注释。 */
    mcpFaces: () => loaded.flatMap((m) =>
      (m.manifest.mcpFaces ?? []).map((face) => ({
        moduleId: m.manifest.id, face, mountPath: moduleApiBasePath(m.manifest.id),
      })),
    ),
  }
}
