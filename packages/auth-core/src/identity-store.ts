// identity-store.ts — 身份存储的契约类型（ADR 2026-12-16-platform-identity-self-hosted-design §4.1.1）。
//
// 纯类型文件，没有任何运行时代码：契约与纯函数留在 auth-core（不引数据库依赖），
// SQL 实现在宿主（apps/server/src/identity/）。
//
// 方法名与参数刻意和 CasdoorClient 的公开方法**同形**——调用点的改接是机械替换，不改语义。
// 契约（与 CasdoorClient.getUser 同款）：「真的不存在」返回 null；任何故障抛错。
//
// 桶文件（public.ts）只能以 `export type` 转出这里的东西（桶文件纪律：值导出清单里绝不混入类型）。

/** 账号。`name` 就是各处既有的 Casdoor 用户名（身份绑定、个人 Key、审计都用它）——不改名 */
export interface IdentityAccount {
  name: string
  displayName: string
  /** 角色短名（不带 org 前缀） */
  roles: string[]
  isForbidden: boolean
  /** 平台超管标记：持本租户全部权限码，对租户管理员只读（ADR §4.4） */
  isPlatformAdmin: boolean
  /** 企微 userid；null = 没有绑定企微身份 */
  wecomUserId: string | null
}

export interface IdentityRole {
  name: string
  displayName: string
  /** 成员账号名（短名） */
  users: string[]
}

/** 一行授权：一个权限码，以及直挂它的账号和持有它的角色（都是短名） */
export interface IdentityGrant {
  code: string
  users: string[]
  roles: string[]
}

/** 账号来源（迁移报告与排障时用来回答「这个号是怎么来的」） */
export type AccountSource = 'migration' | 'wecom-sync' | 'wecom-jit' | 'cli'

export interface CreateAccountInput {
  name: string
  /** 缺省用账号名 */
  displayName?: string
  wecomUserId?: string
  /** 缺省 false */
  isForbidden?: boolean
  via: AccountSource
}

export interface IdentityStore {
  // ── 读 ──
  /** 只有「真的不存在」返回 null；存储故障抛错 */
  getUser(name: string): Promise<IdentityAccount | null>
  /** 企微登录找账号：先按企微 ID，找不到再按「账号名等于 userid」 */
  findAccountByWecom(userid: string): Promise<IdentityAccount | null>
  listUsers(): Promise<IdentityAccount[]>
  listRoles(): Promise<IdentityRole[]>
  getGrants(): Promise<IdentityGrant[]>
  /**
   * 密码登录。只有带平台超管标记、未禁用、设了密码的账号才可能通过；
   * 其余一律返回 null——与「密码不对」不可区分，不暴露账号是否存在。
   */
  verifyPassword(username: string, password: string): Promise<{ name: string } | null>
  // ── 写 ──
  createUser(input: CreateAccountInput): Promise<void>
  setUserForbidden(name: string, forbidden: boolean): Promise<void>
  deleteUser(name: string): Promise<void>
  createRole(input: { name: string; displayName?: string }): Promise<void>
  deleteRole(name: string): Promise<void>
  setRoleMembers(name: string, users: readonly string[]): Promise<void>
  grantToUser(code: string, user: string): Promise<void>
  revokeFromUser(code: string, user: string): Promise<void>
  grantToRole(code: string, role: string): Promise<void>
  revokeFromRole(code: string, role: string): Promise<void>
}
