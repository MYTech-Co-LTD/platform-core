// casdoor-identity-store.ts — IdentityStore 的 Casdoor 适配器（ADR 2026-12-16-platform-identity-self-hosted-design §4.1、§4.1.1）。
//
// 为什么住在 auth-core 而不是宿主：B2 的机械判据是「import 说明符含 casdoor 的只许出现在本包」
// （scripts/lint-architecture.mjs）——适配器动的是 Casdoor 的账号与授权，正是那条不变量要圈住的代码；
// 它也只依赖 CasdoorClient 的类型，不引数据库，与本包「无仓内依赖」的约束相容。
//
// 包住现有的 CasdoorClient，把它投影成 IdentityStore 的形状。**只在切换期存在**，清理 PR 删除。
//
// 两条铁律，改这个文件前先读：
//  ① 这里只做「形状翻译」，不做任何语义加工：users / roles 数组原样带走（全形 `org/name` 与短名
//     并存是历史数据的现状，短名/全形双认在 effectiveScopes 和管理路由里做），不过滤、不排序、不去重。
//     未切换时（身份源 = casdoor）所有调用点经本适配器拿到的，必须与此前直接拿 CasdoorClient 时逐值一致。
//  ② `isPlatformAdmin` 恒为 false：这个概念在 Casdoor 那边不存在。所以平台超管规则在未切换时
//     是惰性的——这是「未切换行为不变」的结构保证，不靠测试去兜。
//
// 契约（与 CasdoorClient.getUser 同款）：「真的不存在」返回 null；任何故障抛错。
//
// 唯一的调用方是宿主的装配工厂（apps/server/src/identity/identity-store-factory.ts），而那个工厂在本 PR 里
// 没有生产调用方（不接线）。
import type { CasdoorClient } from './casdoor-client'
import type {
  CreateAccountInput,
  IdentityAccount,
  IdentityGrant,
  IdentityRole,
  IdentityStore,
} from './identity-store'

/** 适配器需要的 Casdoor 能力：只声明用到的（真 CasdoorClient 结构上满足；测试好造形状） */
export type CasdoorIdentityClient = Pick<
  CasdoorClient,
  | 'verifyPassword'
  | 'getUser'
  | 'getPermissions'
  | 'ensureUser'
  | 'ensureWecomUser'
  | 'listUsers'
  | 'listRoles'
  | 'setRoleMembers'
  | 'grantPermissionToRole'
  | 'revokePermissionFromRole'
  | 'createRole'
  | 'deleteRole'
  | 'setUserForbidden'
  | 'deleteUser'
  | 'grantPermissionToUser'
  | 'revokePermissionFromUser'
>

export class CasdoorIdentityStore implements IdentityStore {
  readonly #client: CasdoorIdentityClient

  constructor(client: CasdoorIdentityClient) {
    this.#client = client
  }

  async getUser(name: string): Promise<IdentityAccount | null> {
    const u = await this.#client.getUser(name)
    if (u === null) return null
    return {
      name: u.name,
      displayName: u.displayName || u.name, // 与 CasdoorClient.listUsers 同一条兜底规则
      roles: u.roles ?? [],
      isForbidden: u.isForbidden,
      isPlatformAdmin: false,
      wecomUserId: null, // CasdoorClient 不投影企微字段；未切换时「账号名 = 企微 userid」
    }
  }

  /** 今天「账号名等于企微 userid」的行为（ADR §4.1.1） */
  findAccountByWecom(userid: string): Promise<IdentityAccount | null> {
    return this.getUser(userid)
  }

  async listUsers(): Promise<IdentityAccount[]> {
    const listed = await this.#client.listUsers()
    return listed.map((u) => ({
      name: u.name,
      displayName: u.displayName,
      roles: u.roles,
      isForbidden: u.isForbidden,
      isPlatformAdmin: false,
      wecomUserId: null,
    }))
  }

  listRoles(): Promise<IdentityRole[]> {
    return this.#client.listRoles()
  }

  /** 一条 Casdoor 权限记录可带多个码：按码展开成「一行一个码」，顺序随记录 */
  async getGrants(): Promise<IdentityGrant[]> {
    const perms = await this.#client.getPermissions()
    const grants: IdentityGrant[] = []
    for (const p of perms) {
      for (const code of p.resources ?? []) {
        grants.push({ code, users: p.users ?? [], roles: p.roles ?? [] })
      }
    }
    return grants
  }

  verifyPassword(username: string, password: string): Promise<{ name: string } | null> {
    return this.#client.verifyPassword(username, password)
  }

  /**
   * 建号。两条 Casdoor 建号路径按 `via` 分流：
   *  · `wecom-jit`（企微回调的自动建号）→ ensureUser：最小账号，显示名就是账号名。**不论带不带企微 ID**——
   *    企微 ID 在这里是给平台源用的（ADR §4.5：自动建出的号账号名与企微 ID 都是 userid），
   *    未切换时建号载荷必须与没有这个字段之前逐字节相同，所以不往 Casdoor 写；
   *  · 带企微 ID 的其余来源（通讯录同步 `wecom-sync`）→ ensureWecomUser：写企微字段、显示名、禁用态，写后回读；
   *  · 不带企微 ID 的其余来源 → ensureUser。
   * 幂等由调用方保证（先 getUser 判存在）；两条路径自己处理 add 竞态。
   */
  createUser(input: CreateAccountInput): Promise<void> {
    if (input.via !== 'wecom-jit' && input.wecomUserId !== undefined) {
      return this.#client.ensureWecomUser(input.name, {
        wecom: input.wecomUserId,
        displayName: input.displayName,
        forbidden: input.isForbidden,
      })
    }
    return this.#client.ensureUser(input.name)
  }

  setUserForbidden(name: string, forbidden: boolean): Promise<void> {
    return this.#client.setUserForbidden(name, forbidden)
  }

  deleteUser(name: string): Promise<void> {
    return this.#client.deleteUser(name)
  }

  createRole(input: { name: string; displayName?: string }): Promise<void> {
    return this.#client.createRole(input)
  }

  deleteRole(name: string): Promise<void> {
    return this.#client.deleteRole(name)
  }

  setRoleMembers(name: string, users: readonly string[]): Promise<void> {
    return this.#client.setRoleMembers(name, users)
  }

  grantToUser(code: string, user: string): Promise<void> {
    return this.#client.grantPermissionToUser(code, user)
  }

  revokeFromUser(code: string, user: string): Promise<void> {
    return this.#client.revokePermissionFromUser(code, user)
  }

  grantToRole(code: string, role: string): Promise<void> {
    return this.#client.grantPermissionToRole(code, role)
  }

  revokeFromRole(code: string, role: string): Promise<void> {
    return this.#client.revokePermissionFromRole(code, role)
  }
}
