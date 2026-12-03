import type { Hono, MiddlewareHandler } from 'hono'
import type { Pool } from 'pg'
import type { ModuleManifest, NotificationEventDecl } from './manifest'

/**
 * 模块接入三原语（Task 9）：模块开发者只经 defineModule / requireScope / Identity 接入宿主。
 * 身份由宿主（platform/server 的装载器）注入到 Hono context 的 'identity' 变量，模块零认证代码。
 */

/** 宿主注入的请求身份。hasScope 即 scopes.includes——权限判定只有这一条规则。 */
export interface Identity {
  userId: string
  orgId: string
  displayName: string
  scopes: string[]
  hasScope(code: string): boolean
  /**
   * 角色短名（Casdoor Role.Users 反查结果）。PAT / 渠道 C 已写入；会话通道 Phase 2 补。
   * 数据范围 scope 的 role-level assignment 用；缺省 = 只走 user-level assignment。
   */
  roles?: string[]
  /**
   * 正式态账户身份（账户统一设计 §3.1）：Casdoor name（会话载荷 `acct` 字段）。
   * 中间态/内部会话不设（undefined）——旧形状会话的 Identity 线上形状不变。
   */
  accountName?: string
  /**
   * 会话键（W6「可辩护答案时长」用）：企微通道由 `x-session-id` 头带入（openclaw 的 sessionKey）。
   * 没有会话概念的通道不设 ⇒ 审计落 NULL，绝不按时间/用户猜。
   */
  sessionId?: string
  /**
   * 绑定集合（账户统一设计 §4.3）：该账户全部 active 绑定的 external_id（openid/企微号）。
   * 模块据此做「我的工单」等多绑收窄（`submitter_openid ∈ 集合`）；随 scopes 刷新机制同步刷新。
   * 中间态/内部会话不设（undefined）。顺序不作承诺——消费方按集合语义用，不按下标。
   *
   * ⚠️ 空集合语义（终审订正，**不是恒非空**）：最后一条 active 绑定被撤销/争议后，正式态
   * session 重签出 `[]`——这是如实状态，不是缺省。消费方**不得**把空数组直接当读谓词
   * （`= ANY('{}')` 恒空 ⇒ 用户看不见自己、还会重复申请），须按「**空 = 回退
   * `identity.userId`（登录 openid）**」消费——参照 `modules/aftersales/routes/context.ts`
   * 的 `guestIdentityIds`（撤销后 ≤5 分钟窗口的自见基准）。
   */
  boundExternalIds?: string[]
}

/** 模块发事件的入参（宿主包装后用 `ctx.notify.emit` 暴露给模块）。 */
export interface NotifyEmitInput {
  eventKey: string
  /** 确定性 event_id：业务转移一次一枚（幂等去重的唯一依据） */
  eventId: string
  /** 实例级作用域；缺省 = '*' */
  scope?: string
  payload: Record<string, unknown>
  /** 一次性延迟：到点才进投递循环；缺省 = 立即可领（W6-P2） */
  availableAt?: Date
}

/** 宿主注入的 emit 端口：校验 + 异步入 outbox；**不阻塞业务**（fail-open）。 */
export interface NotifyPort {
  emit(
    identity: Identity,
    input: NotifyEmitInput,
  ): Promise<{ accepted: boolean; reason?: string }>
}

/** 宿主按 manifest / 快照构建的只读事件目录；模块不直接查 platform schema。 */
export interface EventCatalogReader {
  get(key: string): NotificationEventDecl | undefined
  list(filter?: { moduleId?: string; active?: boolean }): NotificationEventDecl[]
}

/** 渠道地址解析（Casdoor 用户 → 企微 userid 等）；与 worker 共用同一实现。 */
export interface ChannelAddressResolver {
  resolve(input: { org: string; provider: string; casdoorName: string }): Promise<string | null>
  /**
   * 收件人档 → 持有者（Casdoor 用户名），直挂 ∪ 角色展开。
   *
   * ⚠️ `recipientKey` 是**事件的收件人档名**（如 `approvers`），不是权限码——码要从
   * `decl.recipients[recipientKey].scope` 取。实现方与 `deliverability` 必须同源
   * （曾因形参名写成 `permissionCode` 而把 key 当码用，症状是「解析器在、结果恒空」）。
   *
   * 为什么挂在**地址解析**上：两者都是「把人解析成投递所需的目标」，且都需要宿主级能力
   * （Casdoor 客户端），模块层（B1）两样都拿不到。
   *
   * **未注入 ≠ 没人持有**：缺省时调用方必须当作「查不了」处理（预检要报
   * `scope_holders_unavailable`），不得当成空集——那会把「配好了但没授权」与
   * 「宿主没配解析器」混为一谈。
   */
  resolveScopeHolders?(
    org: string,
    recipientKey: string,
    decl: NotificationEventDecl,
  ): Promise<string[]>
  /**
   * 部门 `ext_id` 集合 → 展开后的收件人（spec 2026-10-30-org-as-platform-primitive §3.5）。
   *
   * **子树继承**：返回的 `depts` 是「所选部门 + 全部后代」的并集，`members` 是这批部门的
   * 去重成员数（过滤前）。三数对齐审计口径：
   *   · `excluded`   = 命中但 `isForbidden` 的人（不发）；
   *   · `unresolved` = org 表里有、平台/Casdoor 里没有的人（企微有/平台无 —— **不阻断发送**，
   *     但必须可见，否则「少发了谁」永远查不出来）。
   *
   * **未注入 ≠ 没人**：缺省时调用方按「查不了」处理（预检报 `dept_resolver_unavailable`、
   * 发送时该规则阻塞），不得当成空集静默发 0 人。
   */
  resolveDeptMembers?(org: string, extIds: readonly string[]): Promise<DeptExpansion>
  /**
   * 组织架构**平表**（部门选择器的数据源；只读，不含子树展开）。
   *
   * 为什么也挂在宿主：模块读不到平台 org 表（B1），而「有哪些部门可选」是平台原语的
   * 只读面，不该让每个模块各写一份 SQL。返回顺序按 `path`（深度优先），前端按
   * `parentExtId` 组树即可。
   */
  listOrgNodes?(org: string): Promise<OrgNodeOption[]>
  /**
   * 抽 `limit` 个成员，返回其**渠道原生地址**（spec 2026-10-31 §3.4 Phase 2）。
   *
   * 用途：渠道探针做「个人级可达性」抽样（`user/get` 幂等、不发消息）——只有它能回答
   * 「这批人收得到吗」，而判据（换 token）只回答「应用凭据活着吗」。
   *
   * 数据来源：`org_membership.external_id`（sync 写入的显式地址）。**没同步过的租户返回空**，
   * 抽样据此跳过——不是失败，是「不知道地址」（别把它当 0 可达率去告警）。
   */
  sampleMemberAddresses?(org: string, limit: number): Promise<string[]>
}

/**
 * 组织**查询面**（宿主注入；模块不直读 `platform.org_*`，B1）。
 *
 * 为什么单开一个 port 而不是复用 `ChannelAddressResolver`：那个端口是**通知投递**取向的
 * （把人解析成渠道地址、把部门展开成收件人），而审批链要问的是**结构性问题**——
 * 「这个部门的负责人是谁」「这个人的主部门是哪个」——两者读者与判据都不同，
 * 混在一起会让 notify 的形状漂移直接打穿审批链。
 *
 * 四条语义（宿主实现 `apps/server/src/org-directory.ts` 为准，改任何一条都要两边同改）：
 *  ① **全部按 org（Casdoor org 名）解析租户**：未知 org ⇒ 空结果，不抛错（不是 403）；
 *  ② `listSubtreeMembers` 展开子树（`v_org_node.path` 前缀），只算 `status=1` 的部门；
 *  ③ `listDeptLeaders` / `listDeptAdmins` **不展开子树**——「所列部门」就是所列部门；
 *  ④ `listRoleMembers` 需要宿主有 Casdoor 客户端；未注入 => 空数组（**不是**「没人」的断言，
 *     调用方要区分「查不了」请自行判空档位，见 `ChannelAddressResolver` 的同款注释）。
 */
export interface OrganizationPort {
  /** 部门子树（含自身）去重成员，过滤 status=1；成员来自 v_org_membership */
  listSubtreeMembers(org: string, deptExtIds: readonly string[]): Promise<string[]>
  /** 部门负责人（按 sort）；只查所列部门，不展开子树 */
  listDeptLeaders(org: string, deptExtIds: readonly string[]): Promise<string[]>
  /** 部门管理员（role=dept_admin） */
  listDeptAdmins(org: string, deptExtIds: readonly string[]): Promise<string[]>
  /** Casdoor 角色成员（短名归一） */
  listRoleMembers(org: string, role: string): Promise<string[]>
  /** 用户主部门 ext_id；无记录 → null */
  primaryDeptOf(org: string, userName: string): Promise<string | null>
}

/**
 * OA 引擎查询面（宿主注入；OA P1 / issue #2363）。
 *
 * 为什么必须由宿主供给：`platform.oa_engine` 是**唯一登记点**（spec §12.1 P11：一租户一引擎），
 * 而模块读不到 platform schema（B1）。env 只能表达单实例，表达不了多租户映射；PAT 的
 * secret 引用也在登记行里（`pat_secret_ref`），只有宿主知道怎么解析成值。
 *
 * 语义（宿主实现 `apps/server/src/oa-engine.ts` 为准，改任何一条都要两边同改）：
 *  ① `get` 只回答**可用**的配置：无行 / `enabled=false` / `base_url` 空 / secret 取不到
 *     ⇒ `null`——**fail-closed，不猜**（调用方据此回 `OA_NOT_ENABLED`，不要从 env 兜底；
 *     那会让「被停用的租户」被环境变量偷偷放行）；
 *  ② `pat` 是**解析后的值**（从 `pat_secret_ref` 指向的 env 取名），不是引用名；
 *     port 边界就是敏感值的边界——模块拿到值只用来发请求，不落库不落日志；
 *  ③ 未知 org ⇒ `null`，**不抛错**（与 OrganizationPort 同口径：未知租户不是异常）。
 */
export interface OaEnginePort {
  get(org: string): Promise<{ baseUrl: string; pat: string; engineVersion: string | null } | null>
}

/**
 * 目标件的跨模块引用校验面（goals 模块专用；D13/F0）。
 *
 * 目标方案要引用 forms 的表单契约与 data 的指标，但 goals 模块不能直读这两个模块的表（B1）。
 * 宿主把「引用是否可用」解析成纯数据注入；模块只做判定，不接触对方 schema。
 *
 * 语义（与 `apps/server/src/goal-refs.ts` 的实现逐条同改）：
 *  ① 表单：只回答**已发布 head**；无 head/未发布/不存在 ⇒ null（不猜 draft）；
 *  ② 指标：按本 org 优先（含覆盖行），否则平台行；不存在 ⇒ null；
 *  ③ `requiredScope` 非空时由调用方用 identity.scopes 判定（端口不持身份）。
 *
 * **未注入 = 旧宿主/单测**（与 `org` / `oaEngine` 同款）：调用点必须显式判空并降级
 * （发布返回 `GOAL_REFS_UNAVAILABLE`），不得把「查不了」当成「引用不存在」。
 */
export interface GoalReferencePort {
  formContract(org: string, assetId: string): Promise<{
    publishedVersion: number
    fields: string[]
    analyticsEnabled: boolean
  } | null>
  metric(org: string, metricId: string): Promise<{
    id: string
    grain: string[]
    requiredScope: string | null
  } | null>
}

/** 部门选择器的一行。 */
export interface OrgNodeOption {
  extId: string
  name: string
  parentExtId: string | null
  /** 直属成员数（不含子树） */
  memberCount: number
}

/** 部门展开结果（`resolveDeptMembers` 的返回；也是审计三数的载体）。 */
export interface DeptExpansion {
  /** 展开后的收件人（Casdoor name），已排除禁用与未解析 */
  names: string[]
  /** 命中的部门节点（含子树后代）的 ext_id 并集 */
  depts: string[]
  /** 这批部门的去重成员总数（过滤之前） */
  members: number
  /** 排除：命中但被禁用的人数 */
  excluded: number
  /** 未解析：org 表里有、平台/Casdoor 里查不到实体的人数 */
  unresolved: number
}

/** 模块端口：notify 模块供给、宿主装载期取用的入队实现。 */
export interface EnqueueEventInput {
  org: string
  eventId: string
  eventKey: string
  scope: string
  payload: Record<string, unknown>
  producer: string
  /** 一次性延迟：到点才可被 claimEvents 领取；缺省 = 立即可领（W6-P2） */
  availableAt?: Date
}

/** 宿主递给 createRouter 的运行时上下文：绑定资源在此，模块不自己建连接。 */
/**
 * 用户活跃态（#1333 资产所有者清理面）：宿主注入的只读查询，**不暴露 Casdoor 客户端本身**。
 *
 * - `active`   = Casdoor 里存在且未停用
 * - `inactive` = 查无此人（离职/删除）或 `isForbidden=true`（停用）
 * - `unknown`  = 宿主未注入 / Casdoor 不可达 / 查询失败——**不可当成 inactive**（fail-open 到「不知道」）
 */
export type UserStatus = 'active' | 'inactive' | 'unknown'
export type UserStatusResolver = (org: string, name: string) => Promise<UserStatus>

/**
 * 调度器端口（宿主 `apps/server/src/scheduler/port.ts` 的 `SchedulerPort`）的**结构化投影**。
 *
 * 为什么是结构化类型而不是 `import type { SchedulerPort } from 'apps/server'`：SDK 是模块与
 * 宿主共同的契约层，反向依赖宿主会让「模块可独立装载」不成立。宿主实现由 TypeScript 的
 * 结构兼容性在**编译期**核对（`apps/server` 里把 SchedulerPort 赋给本类型），所以这里少写
 * 一个方法/改错一个签名都会红，不需要运行时的二次校验。
 *
 * 三条语义（与宿主端口逐字一致，改任何一条都要两边同改）：
 *  ① **归属只来自端口构造时的 actor**：`owner_org` / `owner_namespace` / `created_by` 不由
 *     排班入参给；`params` 里的同名键是保留字（宿主会剥掉）。模块经 `SchedulerPortFactory`
 *     用**请求身份**造端口，端口已绑定好归属。
 *  ② **跨归属一律 `NOT_FOUND`**（不是 403）——「不存在」与「不属于你」不可区分。
 *  ③ 错误以 `code` 属性表达（`QUOTA_EXCEEDED` / `NOT_FOUND` / `INVALID_CRON` /
 *     `JOB_LOCK_TIMEOUT` …）。**这里刻意用 `unknown` 抛出、不把错误形状编死**：错误面还会
 *     增长，把码表复制进 SDK 就是第二份事实源。调用方按 `(e as { code?: string }).code` 读。
 */
export interface SchedulerActorLike {
  /** 调用者身份（`created_by` 留痕；**不是**授权结论）。 */
  userId: string
  /** 归属租户（`owner_org`）。 */
  org: string
  /** 归属命名空间（`owner_namespace`）；缺省由宿主工厂补成 `org`（v1 一个 org 一个 namespace）。 */
  namespace?: string
}

export interface SchedulerPortLike {
  createSchedule(input: {
    key: string
    cron: string
    timezone: string
    params: Record<string, unknown>
    /**
     * 期望间隔（秒）：健康判据「该跑没跑」= `2×` 本值。**可省略**——宿主端口会从 cron
     * 推导一个扫描周期内的**最大**相邻间隔（最小 60s；取 max 防工作日 cron 周末假红）；
     * 显式传入仍优先并校验 >0。
     */
    expectedIntervalSecs?: number
    timeoutMs?: number
    maxAttempts?: number
  }): Promise<{ id: string; nextRunAt: string }>
  /** 本 actor 的 namespace 配额使用情况（与 createSchedule 的判据同源）。 */
  quotaOf(): Promise<{
    schedules: { used: number; limit: number }
    dailyFirings: { used: number; limit: number }
    minIntervalSecs: number
  }>
  /** `filter.ownerOrg` 被宿主忽略（恒用 actor.org）；`ownerNamespace` 只能收窄到 actor.namespace。 */
  listSchedules(filter: { ownerOrg: string; ownerNamespace?: string }): Promise<Array<{
    id: string
    key: string
    cron: string
    enabled: boolean
    nextRunAt: string | null
    deletedAt: string | null
  }>>
  setScheduleEnabled(id: string, enabled: boolean): Promise<void>
  /** 软删（运行台账保留）。 */
  deleteSchedule(id: string): Promise<void>
  listRuns(scheduleId: string, limit: number): Promise<Array<{
    id: string
    status: string
    startedAt: string
    finishedAt: string | null
    exitCode: number | null
    outputTail: string | null
  }>>
  /** 只入队（`trigger='manual'`、`status='queued'`），不 spawn。 */
  runNow(id: string): Promise<{ runId: string }>
}

/**
 * 调度器端口**工厂**：`ModuleContext` 在装载期只构造一次、没有请求期会话，所以宿主注入的
 * 不是「某个 actor 的端口」，而是「按调用者 actor 造端口」的能力。归属由调用方从**请求身份**
 * 取（`{userId, org, namespace?}`），工具层负责传——宿主不在装载期替任何租户做绑定。
 * 端口本身是薄对象（闭包 + pool 引用），每次调用新建的成本可忽略。
 */
export type SchedulerPortFactory = (actor: SchedulerActorLike) => SchedulerPortLike

/**
 * 系统任务（`source='system'`）排班的只读视图。
 *
 * `lastStatus` / `lastRunAt` 取自**最近一次运行**（`started_at desc`，同刻按 id 降序）；
 * 从未跑过 ⇒ 两者都 `null`（不是空串、不是 0 值——调用方据此区分「没跑过」）。
 */
export interface SystemJobScheduleView {
  id: string
  key: string
  enabled: boolean
  cron: string
  timezone: string
  nextRunAt: string | null
  lastStatus: string | null
  lastRunAt: string | null
}

/** 系统任务的一次运行（台账行）。时间一律 RFC3339 UTC 字符串，`null` = 尚未发生。 */
export interface JobRunView {
  id: string
  key: string
  status: string
  trigger: string
  attempt: number
  startedAt: string
  finishedAt: string | null
  exitCode: number | null
  durationMs: number | null
  outputTail: string | null
}

/**
 * 手动触发的**审计归属**（可选）。`runNow` 只入队，审计行由宿主端口写（模块不得碰
 * `platform.audit`，B1）；不传时审计的 `tenant_id` / `actor` 落 `null`——**不是**伪造
 * 一个系统身份。模块路由有请求身份时应传入。
 */
export interface JobRunActor {
  tenantId?: number
  userId?: string
}

/**
 * 定时任务端口（宿主 `apps/server/src/scheduler/jobs-port.ts` 的 `JobsPort`）
 * 的**结构化投影**——与 `SchedulerPortLike` 同一套理由：SDK 不反向依赖宿主，宿主实现
 * 由 TypeScript 结构兼容性在编译期核对。
 *
 * 语义（与宿主实现逐字一致）：
 *  - **只暴露系统任务**（`source='system'` 且未软删）。agent 排班的读写在 `ctx.scheduler`，
 *    两者不混面。
 *  - `runNow` **只入队**（`status='queued'`、`trigger='manual'`），执行发生在 worker 进程；
 *    返回值只代表「已排队」，不代表已执行。
 *  - 错误以 `code` 属性表达（`JOB_NOT_FOUND` / `JOB_ALREADY_PENDING` / `JOB_LOCK_TIMEOUT`）。
 *    与 `SchedulerPortLike` 同款：这里刻意用 `unknown` 抛出，不把错误形状编死
 *    （调用方按 `(e as { code?: string }).code` 读）。
 */
export interface JobsPort {
  /** 系统排班清单（`source='system' and deleted_at is null`），按 key 升序。 */
  listSchedules(): Promise<SystemJobScheduleView[]>
  /** 某系统任务的运行台账，`started_at desc`；`limit` 上限 100（超出按 100 截断）。 */
  listRuns(key: string, limit: number): Promise<JobRunView[]>
  /**
   * 手动触发：只入队，不 spawn。未知/已软删的 key ⇒ `JOB_NOT_FOUND`；
   * 已有 `queued|running` ⇒ `JOB_ALREADY_PENDING`；排班行锁等待超过 2s ⇒ `JOB_LOCK_TIMEOUT`。
   * **`enabled=false` 不参与判定**：启停只约束自动排班，手动触发是运维显式动作。
   */
  runNow(key: string, actor?: JobRunActor): Promise<{ runId: string }>
}

export interface ModuleContext {
  pool: Pool
  /**
   * 绑定服务（账户统一设计 §2，loader 装载期构造一次注入；Task 7）。
   * 未注入 = 旧宿主/单测环境——模块必须容忍 undefined（用到它的调用点显式判空跳过），
   * 这是「缺省不炸」的向后兼容契约，不是可选风格。
   */
  identityLinks?: IdentityLinks
  /** 只读事件目录（宿主按 manifest / platform.event_catalog 快照构建；仅 notify/管理面使用）。 */
  events?: EventCatalogReader
  /** 任意模块可用：发事件（异步入 outbox，fail-open）。未注入 = notify 模块未装载。 */
  notify?: NotifyPort
  /**
   * 调度器端口**工厂**（宿主装载期注入；W6-P3）。模块只能经它建/查/停/删自己的排班，
   * **不得**直连 `platform.job_*`（端口是配额与归属的唯一收口）。
   *
   * 为什么是工厂而不是现成端口：`ModuleContext` 装载期只构造一次，没有请求期会话；
   * 固定 actor 会把所有租户的排班混进同一归属桶。**调用方必须用请求身份**调工厂
   * （`{userId, org, namespace?}`）；`namespace` 缺省由宿主补成 `org`（v1 一个 org 一个
   * namespace）。
   *
   * **未注入 = 旧宿主/单测环境**（与 `notify` 同款向后兼容契约）：模块必须**显式判空**并
   * 降级（notify 工具面返回 `SCHEDULER_UNAVAILABLE`）——不要当「没有排班」，更不能静默成功。
   */
  scheduler?: SchedulerPortFactory
  /**
   * 定时任务端口（宿主装载期注入；W6-P4a）。系统 job 的**只读面 + 手动入队**：
   * 排班清单 / 运行台账 / `runNow`。模块**不得**直连 `platform.job_*`（B1），一切数据经此。
   *
   * **未注入 = 旧宿主/单测环境**（与 `notify` / `scheduler` 同款向后兼容契约）：模块必须
   * 显式判空并降级（jobs 路由返回 `JOBS_UNAVAILABLE`），不要当「没有任务」。
   */
  jobs?: JobsPort
  /**
   * 宿主注入的 **CSRF 校验**（写操作用；模块子树默认**没有** CSRF——宿主的 CSRF 中间件只挂在
   * 宿主自己的路由上）。签名是「会话 + `x-csrf-token` 头 → 是否通过」：
   *   · 实现由宿主提供（`apps/server/src/loader.ts` 用 `csrfToken(session, sessionSecret)`），
   *     模块拿不到 `sessionSecret`，也不该知道算法；
   *   · `session` 是宿主 session 中间件注入的会话载荷（模块原样透传，不解释形状）；
   *   · **未注入 = 旧宿主/单测环境 ⇒ 写操作必须 fail-closed（403 `CSRF`）**，不得当成「无需校验」。
   * 只给**模块自己注册的写路由**用；宿主路由仍用各自的 CSRF 中间件。
   */
  csrfVerify?: (session: unknown, header: string | undefined) => boolean
  /** 渠道地址解析（Casdoor 用户 → 通道地址）；仅 notify 模块使用。 */
  addresses?: ChannelAddressResolver
  /**
   * 组织查询面（B1：模块不直读 `platform.org_*`）。
   *
   * **未注入 = 旧宿主/单测**（与 `notify` / `scheduler` / `jobs` 同款向后兼容契约）：
   * 调用点必须**显式判空**并降级（如审批计划编译返回「组织面不可用」），
   * 不得当成「没人/没部门」——那会把「查不了」静默成「解析为空」。
   */
  org?: OrganizationPort
  /**
   * OA 引擎查询面（OA P1）：`platform.oa_engine` 是唯一登记点（spec §12.1 P11），模块
   * 读不到 platform schema（B1）⇒ 由宿主解析成 `{baseUrl, pat, engineVersion}` 注入。
   *
   * **未注入 = 旧宿主/单测**（与 `org` / `notify` 同款向后兼容契约）：调用点必须显式判空，
   * 并降级为「OA 未开通（409）」或**显式的**本地 env 兜底——不得把「查不了」当成
   * 「没人用 OA」以外的第三种解释，也不得用 env 兜底覆盖 port 明确返回的 null。
   */
  oaEngine?: OaEnginePort
  /**
   * 目标件跨模块引用校验面（goals 模块；D13/F0）。未注入 = 旧宿主/单测 ⇒ 发布必须降级
   * （`GOAL_REFS_UNAVAILABLE`），不得当成引用不存在。
   */
  goalRefs?: GoalReferencePort
  /** 用户活跃态查询（Casdoor 状态）；仅管理/清理面使用。未注入 = 无法判定（unknown）。 */
  userStatus?: UserStatusResolver
}

/**
 * 宿主按【本次请求所属租户】投影出的存储配置（正典「租户级配置注入」）。
 * kind 由 manifest 的 `storage.kind` 选定；五元组是 S3 兼容的通用形状（ZOS 只是实现之一）。
 *
 * ⚠️ 模块拿到的是**投影后的窄值**，不是 `TenantRow` —— 后者坐着 wecom/公众号密钥与 casdoor_org。
 * 这条是 B1 的延伸约束，不是风格问题（见 docs/architecture.md §4.3 的不变量表）。
 */
export interface TenantStorageConfig {
  kind: 's3'
  /** 已规范化（含协议、无尾斜杠）——`normalizeEndpoint` 的产物 */
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
}

/**
 * 存储配置的 Hono context 变量键。带 `platform.` 前缀避撞（照 DECLARED_GATE_APPROVED 的既有做法）。
 * 键名是**宿主 set / 模块 get 的约定**，编译器不连线 ⇒ 改名是破坏性变更。
 */
export const TENANT_STORAGE = 'platform.tenantStorage'

/**
 * 「本租户已接入的源」的 Hono context 变量键（计划 5）。
 * 同 TENANT_STORAGE：**宿主 set / 模块 get 的约定**，编译器不连线 ⇒ 改名是破坏性变更。
 * 值与 `platform.tenant_source` 里 `enabled = true` 的集合一致（宿主按**本次请求所属租户**投影）。
 *
 * ⚠️ 与存储路径不是一回事：那在 manifest 的 `storage`/dbt 声明里（源与「源的数据落在哪」是两
 * 个维度）。本键名因此**不叫 `sources`**——`sources` 已被「存储路径」占用（Constraint 1）。
 *
 * 三态（模块**必须**分辨，别把后两者混成一种）：
 *   · `undefined` —— 本模块没声明 `tenantSources`（宿主不投影，与「未声明路径 = 不可达」同构）；
 *   · `[]` —— 声明了，但本租户一个源都没接（声明了就有值）；
 *   · `['lemeng', …]` —— 本租户 enabled 的源集合。
 */
export const TENANT_SOURCES = 'platform.tenantSources'

/**
 * 「源标识」的形状：小写蛇形、首字符是字母。**声明侧与登记侧共用这一个字面量。**
 *
 * 为什么它是共享常量而不是各自写一份：本功能的整条链全靠「`platform.tenant_source.source` 的
 * **登记值**」与「L1 声明的 `source`」**逐字相等**——裁剪（`visibleMetrics` 的 `adoptedSources.has(...)`）、
 * 写入闸（`resolveL1Base` 后的 403）、对账（`reconcile-tenant-sources.mjs`）三处都按 `===` 比。
 * 两头只要有一头松，`Lemeng` / `lemeng-erp` 这种写法就会让该源的全部 L1 指标对**所有**租户
 * **静默不可见**：没有报错、门禁不红、对账（只比「登记 ↔ console 声明」）还报 clean。
 *
 * 三个消费点（**任何一侧都别复制这个字面量**，复制出来的两份迟早漂开）：
 *   · 声明侧：`scripts/check-data-models.mjs` 规则 ⑤（校验 `l1_metrics.yml` 的 `source`）；
 *   · 登记侧：`apps/server/src/routes/admin.ts` 的 `SourcesBody`（`PUT /sources`）；
 *   · 开通侧：`scripts/provision-tenant.mjs` 的 `parseSources`（`--source`，不合法则在任何 IO 之前抛）。
 *
 * 无 `g`/`y` 标志 ⇒ `.test()` 是**无状态**的，可安全共享（带 `g` 的正则跨调用记 `lastIndex`，
 * 共享会给相邻调用塞进假阴性——那是复用正则的经典坑）。
 */
export const METRIC_SOURCE_RE = /^[a-z][a-z0-9_]*$/

/**
 * 模块端口（正典 `docs/module-protocol.md`「模块端口：`createPorts`」，2026-09-21 拍板）：
 * 有些能力宿主**必须在 `runtime.mount` 之前**就拿到（最典型的是 PAT 凭证解析——中间件要在模块
 * 路由之前把 `Bearer dkq_…` 解析成主体才能注入 `identity`），而这份能力的**数据**在模块自己的
 * schema 里 —— 宿主直接查就是 B1 违规（`scripts/lint-architecture.mjs`，无豁免机制）。
 * 解法是依赖倒置：**宿主声明它需要什么能力，模块供给实现**。宿主侧零 SQL、零模块 schema 引用。
 */
export interface ResolvedPatKey {
  keyId: number
  /** 隔离键：值 = 租户的 Casdoor org（宿主据此判跨租户，与 `TenantRow.casdoor_org` 同基准）。 */
  org: string
  /** 凭证绑定的人（Casdoor name）。**不是**授权结论——权限仍由宿主实时向 Casdoor 取。 */
  casdoorUser: string
}

/**
 * 标准审批镜像写入（OA P2 / issue #2385；forms 模块供给）。
 *
 * 为什么宿主必须经端口写：企微回调路由在宿主（`apps/server`），而镜像表在 `forms` schema——
 * 宿主直接查/写就是 B1 违规（`scripts/lint-architecture.mjs`）。**绑定解析也在模块侧**：
 * 回调只带 `TemplateId`，模板 → `processCode` 的换算要读 `forms.asset_version`，宿主读不到。
 * 故端口吃 `processCode`（= 企微 TemplateId，与绑定 body 同值）并返回「有没有绑定」的结论，
 * 未知模板由宿主落 attention（**不静默丢弃**）。
 */
export interface ExternalApprovalUpsertInput {
  /** 租户隔离键（Casdoor org，与 forms 各表同基准） */
  org: string
  /** 审批源模板编号（企微 TemplateId；与 `approval_def` 绑定 body 的 processCode 同值） */
  processCode: string
  /** 审批源侧单号（企微 SpNo）——`(org, provider, provider_ref)` 是幂等键 */
  providerRef: string
  title?: string | null
  requester?: string | null
  /** 镜像状态（pending/approved/rejected/canceled）；模块侧白名单是第二道守卫 */
  status: string
  startedAt?: Date | null
  finishedAt?: Date | null
  /** 审批源可得的摘要；回调只带状态时留空（不假装有） */
  detail?: unknown
}

/** 写入结论：宿主据 `reason` 决定是否落 attention（`ok:false` 时**不写库**）。 */
export type ExternalApprovalUpsertResult =
  | { ok: true }
  | {
    ok: false
    /** unknown_template = 本租户没有该 processCode 的已发布 wecom_native 绑定；status_invalid = 状态不在白名单 */
    reason: 'unknown_template' | 'status_invalid'
  }

/**
 * 端口集合。**只暴露宿主确实需要的能力**——端口不是「把模块业务开个后门给宿主」的地方。
 * 加新成员前先回答：宿主为什么**必须**在 `mount` 之前拿到它？
 *
 * ⚠️ 端口**只解析凭证、不施加权限**：`resolvePatKey` 回答「这个 token 是谁」，
 * 不回答「他能不能查」。授权由宿主（Casdoor 实时 scopes）与模块的授权核心各自完成。
 */
export interface ModulePorts {
  /**
   * 把 PAT 明文 token 解析成凭证主体；未命中/已吊销 ⇒ `null`。
   * **哈希与查询都在模块侧**（模块自己的 schema 里合法）；宿主侧没有第二份实现。
   * 明文 token 不得进日志/审计（正典「模块端口」安全性质第 4 条）。
   */
  resolvePatKey?(token: string): Promise<ResolvedPatKey | null>
  /**
   * 通知入队（notify 模块供给）：宿主包装成 `ctx.notify.emit` 并按事件目录校验。
   * 幂等：同 `(org, event_id)` 重复调用返回 `{accepted:false, reason:'duplicate'}`。
   */
  enqueueEvent?(input: EnqueueEventInput): Promise<{ accepted: boolean; reason?: string }>
  /**
   * 租户/agent 事件声明解析（notify 模块供给；N1 双平面）。
   * 宿主 `ctx.notify.emit` 在 manifest 目录未命中时用它兜底 `ext.*`；平台事件仍走内存目录。
   */
  resolveEventDecl?(org: string, key: string): Promise<NotificationEventDecl | null>
  /**
   * 标准审批镜像幂等写入（forms 模块供给；OA P2 企微回调/对账用）。
   * 未装配 forms（或该部署没开 OA）⇒ 宿主拿到 `undefined`，回调按 fail-closed 503 处理
   * （**不是**静默成功）。详见 `ExternalApprovalUpsertInput`。
   */
  upsertExternalApproval?(input: ExternalApprovalUpsertInput): Promise<ExternalApprovalUpsertResult>
  /**
   * 已发布表单契约（forms 模块供给；目标件发布校验用）。
   * 只回答**已发布 head**；无 head/未发布 ⇒ null。宿主把 forms/data 两个端口拼成 `ctx.goalRefs`，
   * 模块不直读对方 schema（B1）。
   */
  getFormContract?(input: { org: string; assetId: string }): Promise<{
    publishedVersion: number
    fields: string[]
    analyticsEnabled: boolean
  } | null>
  /**
   * 指标引用事实（data 模块供给；目标件发布校验用）。按本 org 优先（含覆盖），
   * 否则平台行；不存在 ⇒ null。`grain` 取指标的 `group_by` 拆分。
   */
  getMetricRef?(input: { org: string; metricId: string }): Promise<{
    id: string
    grain: string[]
    requiredScope: string | null
  } | null>
}

/**
 * 模块定义：manifest（接入协议）+ createRouter（拿到 ctx 组路由）。
 *
 * 返回类型为什么是 `Hono<any, any, any>`（Task 19 评审 I-1 修复）：
 * Hono 的 Env/Schema/Path 泛型是**不变**的（`Set`/`Handler` 的参数位逆变），任何具体化的
 * 返回类型都会反过来拒绝模块自己声明的合法 router——实测（tsc strict 逐条验证）：
 * - `Hono`（BlankEnv）拒绝 `new Hono<{ Variables: { identity: Identity } }>()`——正是本协议
 *   要模块写的形状（模块因此被迫 cast，见下）；
 * - `Hono<{ Variables: { identity: Identity } }>` 拒绝模块自有变量（`identity` + 自己的键）
 *   与宿主装载器（apps/server/src/loader.ts 的 `router: Hono`）；
 * - `Hono<Env, any, any>`（hono 自带 Env 在比较中退化成 `{}`）、
 *   `Hono<{ Variables: Record<string, unknown> }, any, any>` 同样拒绝上述全部形状；
 * - 泛型化 `ModuleDefinition<E>` 能通过，但把 Hono 的不变性问题传染给 ModuleDefinition
 *   本身：`const def: ModuleDefinition = defineModule({...})` 会因 `ModuleDefinition<M>` 不可
 *   赋给 `ModuleDefinition<Env>` 而报错——摩擦扩散，不是收敛。
 * 宿主对模块 router 只做「按路径前缀 route/use」，从不读写其变量表/Schema，故三个槽位
 * 用 `any` 表达「宿主不关心」是准确的，并未丢失真实检查：非 Hono 返回值仍被拒，
 * 模块内 `c.get('identity')` 的类型检查来自模块自己那句 `new Hono<...>()`（见 modules/demo）。
 * 宿主装配处对同一摩擦也是这么绕的：apps/server/src/app.ts 的 `mount(app as unknown as Hono)`。
 */
export interface ModuleDefinition {
  manifest: ModuleManifest
  createRouter(ctx: ModuleContext): Hono<any, any, any>
  /**
   * 可选：宿主在 `mount` 前索取的能力（端口）。与 `createRouter` 同形——吃同一个
   * `ModuleContext`。**不声明 = 宿主取不到**（`runtime.port(id, name)` 恒 `undefined`，
   * 宿主据此对该通道 fail-closed）；现有模块不改仍装载通过。
   */
  createPorts?(ctx: ModuleContext): ModulePorts
}

/** 原样返回 def——只是给模块一个类型收窄的挂点，宿主按 ModuleDefinition 消费。 */
export function defineModule(def: ModuleDefinition): ModuleDefinition {
  return def
}

/**
 * scope 门卫中间件：
 * - c.get('identity') 缺失 → 401 {"error":"UNAUTHENTICATED"}
 * - 有 identity 但 hasScope(code) 为 false → 403 {"error":"FORBIDDEN","need":code}
 * 错误体形状固定 { error: string; need?: string }。
 */
export function requireScope(code: string): MiddlewareHandler {
  return async (c, next) => {
    const identity = c.get('identity') as Identity | undefined
    if (!identity) {
      return c.json({ error: 'UNAUTHENTICATED' }, 401)
    }
    if (!identity.hasScope(code)) {
      return c.json({ error: 'FORBIDDEN', need: code }, 403)
    }
    await next()
  }
}

/** 一个被声明的端点（与 manifest.api.internal[] 同形；宿主 loader 传进来） */
export interface DeclaredEndpoint {
  method: string
  path: string
  scope: string
}

/**
 * 门卫放行标记（Hono context 变量键）。`declaredScopeGate` 判定通过后置位，**两个消费者**
 * （#145 起）：
 *   ① 包裹层（`loader.applyDeclaredApiGate`）给通配 ALL 路由挂的兜底门卫（Task 24 评审 R1）；
 *   ② `declaredScopeGate` 自己的重复匹配短路——同深度 param 声明的 use 也会匹配静态兄弟
 *     路径（`/metrics/:id` 的门卫也命中 `GET /metrics/all`），那一次调用里 routePath 是
 *     ':id' **模式**、按 GET 查表必 miss；已放行 ⇒ 不再重复判定（见 declaredScopeGate）。
 *
 * 为什么需要它：通配 ALL 路由（`use('*')` / `use('/prefix/*')` / `mount()`）匹配的请求路径
 * 集合**大于**任何一条声明路径。逐条声明的门卫只覆盖声明过的那几条，其余（如 `/files/*`
 * 下的 `/files/b`）会直达模块自己的中间件/handler——**匿名可达**。兜底门卫要拒掉这些，
 * 但它自己无法用 `c.req.routePath` 判定（在通配路径上它恒为通配模式本身，见下），只能问
 * 这枚标记："本次请求是不是已经被某条声明的门卫放行了？"
 *
 * 伪造面（#145 评审问过）：标记是 Hono **context 变量**——请求参数/头写不进 context，
 * 全仓也只有本门卫的成功路径 `c.set` 它；短路跳过的永远是**已通过完整声明判定**的请求，
 * 不会放过任何未判定的授权。
 *
 * 键名带 `platform.` 前缀，避免与模块自有 context 变量撞车。
 */
export const DECLARED_GATE_APPROVED = 'platform.declaredGateApproved'

/**
 * 模块 API 门卫：**按声明授权**。
 *
 * 为什么不是模块手写 requireScope（M1 闭债 R2）：漏写一次就是**匿名可读**，且不报错、不告警、
 * CI 不红——一种纯靠人记得的契约。改由 host 按 manifest 施加后，"忘挂"这件事在结构上不可能
 * 发生（没有可挂的东西）。
 *
 * 挂载方式决定了它能不能生效（已实证，勿踩）：
 *   - 必须 `app.use(声明路径, gate)` **先于** handler 注册，否则门卫永不执行；
 *   - `use('*', gate)` 里 c.req.routePath 恒为 '/*'，**拿不到**下游 handler 的路径。
 * 故宿主用"包裹层"：新建 Hono → 先挂门卫 → 再 route('/', 模块 router)（loader.applyDeclaredApiGate）。
 *
 * 比对基准是 `c.req.routePath`，而**包裹层一旦被宿主 mount 到前缀下，routePath 就是绝对路径**
 * （实测：`route('/api/modules/mod', wrapper)` 下为 '/api/modules/mod/ping'）。故传进来的
 * `declared[].path` 必须与 routePath **同基准**：宿主装载器因此传宿主绝对路径，本文件自己的
 * 用例（未挂载）传模块相对路径。两处混用 ⇒ 门卫恒 403。
 *
 * **重复匹配短路（#145）**：包裹层给每条声明路径各挂一道 use；同深度的 param 声明
 * （`/metrics/:id`）的 use 也会匹配静态兄弟路径（`GET /metrics/all`），且那一次调用里
 * routePath 是 ':id' 模式而非实际路径——查表必 miss ⇒ **授权用户被误 403**（实测症状：
 * data 模块 `GET /metrics/all` 对所有持 data:manage 的人恒 403，console 指标页不可用）。
 * 已置放行标记 ⇒ 直接 next()，不再查表。配套约束（loader.applyDeclaredApiGate）：门卫
 * 注册必须**静态路径在前**——param 在前时错误那道先跑、403 先出，短路来不及生效（实测）。
 *
 * 错误体与 requireScope 逐字一致（模块与前端无需感知差异）。
 */
export function declaredScopeGate(
  declared: ReadonlyArray<DeclaredEndpoint>,
): MiddlewareHandler {
  return async (c, next) => {
    // 重复匹配短路（#145）：本次请求已被（精确路径命中的）声明门卫放行 ⇒ 不再重复判定。
    // 没有这一行，param 声明的 use 会把静态兄弟路径误 403——见上方「重复匹配短路」注记。
    if (c.get(DECLARED_GATE_APPROVED)) return next()
    const identity = c.get('identity') as Identity | undefined
    if (!identity) {
      return c.json({ error: 'UNAUTHENTICATED' }, 401)
    }
    // Hono 把 HEAD 按 GET 派发，但 `c.req.method` 仍是 'HEAD'。声明表里只会有 GET（没人声明 HEAD），
    // 不归一就会命中 !hit ⇒ 已声明的 GET 端点在 HEAD 下**恒 403**（issue #7：资源存在却说没有）。
    // 只归一 HEAD→GET，且仍要求该路径上存在**已声明的 GET**——未声明的路径照样 fail-closed，
    // 所以这不是“放行一切 HEAD”。
    const method = c.req.method === 'HEAD' ? 'GET' : c.req.method
    const hit = declared.find((d) => d.path === c.req.routePath && d.method === method)
    if (!hit) {
      // 未声明即不可达（fail-closed）。装载期双向核对已保证每个注册路由都被声明过，
      // 所以这条只会在"声明路径下的未声明 method"（如声明 GET 而请求 POST）时命中。
      return c.json({ error: 'FORBIDDEN' }, 403)
    }
    if (!identity.hasScope(hit.scope)) {
      return c.json({ error: 'FORBIDDEN', need: hit.scope }, 403)
    }
    // 放行即置标记：包裹层的兜底门卫与本门卫自己的重复匹配短路都据此判定
    // （见 DECLARED_GATE_APPROVED 的说明）。置标记不是授权本身，授权是上面那两行判定。
    c.set(DECLARED_GATE_APPROVED, true)
    await next()
  }
}

/**
 * 外部身份渠道（账户统一设计 §1.2）。与宿主 `platform.identity_link.provider` 的 CHECK
 * 约束同字面量——两边各写一份，改任何一边都要同时改 CHECK。
 */
export type LinkProvider = 'wechat-oa' | 'wecom'

/**
 * 绑定关系的模块侧视图（宿主 `platform.identity_link` 行的投影）。
 * **只出掩码手机号**（前 3 后 2 中间 `****`）——完整手机号不出宿主边界（敏感值规矩）。
 */
export interface IdentityLinkView {
  id: number
  provider: LinkProvider
  externalId: string
  casdoorName: string
  status: 'pending' | 'active' | 'revoked' | 'disputed'
  phoneMasked: string | null
  boundVia: 'auto' | 'manual' | null
  createdAt: string
}

/**
 * IdentityLinks 各方法的**契约错误**（账户统一 Task 6/8）。与 IdentityLinks 接口同居 SDK：
 * 抛错方（宿主服务实现）与接错方（模块管理面 handler 按码映射 HTTP）隔着包边界，错误类型
 * 只有放在契约层两边才见得到——各自在本地再写一份就是两份事实源，码一改必漂。
 * handler 的映射口径：LINK_TARGET_MISSING ⇒ 400（客户端给的目标账户不存在，可改可重试）、
 * LINK_NOT_FOUND ⇒ 404（本 org 无此 id；跨 org 同路，不泄露存在性）。
 */
export class LinkError extends Error {
  constructor(readonly code: 'LINK_TARGET_MISSING' | 'LINK_NOT_FOUND') {
    super(code)
  }
}

/** 宿主注入模块的绑定能力（ctx.identityLinks；未注入 = 旧宿主，模块须容忍 undefined） */
export interface IdentityLinks {
  /** 申请提交时的自动匹配（设计稿 §2）：返回终态供模块透出 */
  matchOnApplication(input: { org: string; provider: LinkProvider; externalId: string; phone: string; approvalId: number | null }):
    Promise<{ state: 'active' | 'multi' | 'draft'; candidates?: string[] }>
  describeOwn(org: string, externalId: string): Promise<IdentityLinkView | null>
  listForOrg(org: string, status?: IdentityLinkView['status']): Promise<IdentityLinkView[]>
  /**
   * 人工确认（管理面 Task 8）：pending/disputed ⇒ active。`casdoorName` 缺省 = 确认行上建议。
   * `opts.actor` 是 audit 执行人（管理面会话的 identity.userId；缺省 = 无执行人，落 null）——
   * audit 行由**服务实现**与状态变更同事务落（Task 6 既有纪律），调用方**不得**另写 audit。
   */
  confirm(org: string, id: number, casdoorName?: string, opts?: { actor?: string }): Promise<void>
  /** 人工改绑（管理面 Task 8）：换目标账户并生效 active；`opts.actor` 语义同 confirm */
  rebind(org: string, id: number, casdoorName: string, opts?: { actor?: string }): Promise<void>
  revoke(org: string, id: number, by: string): Promise<void>
  dispute(org: string, externalId: string): Promise<boolean>
}
