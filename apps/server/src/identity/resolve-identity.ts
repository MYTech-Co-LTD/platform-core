// resolve-identity.ts — 「取账号、取授权、算 scopes」的唯一入口（ADR 2026-12-16-platform-identity-self-hosted-design §4.1.2）。
//
// 改接之前这段逻辑在六个调用点各写了一遍（账密登录、企微登录、公众号正式态、会话刷新、个人 Key 与渠道 C）；
// 调用点全部换成这里的两个入口：
//  · resolveIdentity        —— 按账号名找：账密登录、公众号正式态、会话刷新、个人 Key；
//  · resolveIdentityByWecom —— 按企微身份找：企微回调、渠道 C。
//
// 返回 null = 账号真的不存在（调用方据此走「没有账户」分支）；存储故障原样抛错，调用方按既有口径降级或回 503。
// **禁用态不在这里处理**：调用方对 isForbidden 各有各的呈现（密码路 401、企微路 NO_ACCOUNT、会话刷新清 cookie），
// 这里把账号原样带回。
import { scopesFor, type IdentityAccount, type IdentityStore } from '@platform/auth-core'

export interface ResolvedIdentity {
  account: IdentityAccount
  /** 角色短名，会话载荷的 roles 字段用它 */
  roles: string[]
  scopes: string[]
}

/** 取授权、算 scopes。两个找账号的入口共用：调用方已经拿到非 null 的账号 */
async function resolveScopes(
  store: IdentityStore,
  account: IdentityAccount,
  universe: readonly string[],
): Promise<ResolvedIdentity> {
  const grants = await store.getGrants()
  return { account, roles: account.roles, scopes: scopesFor(account, account.roles, grants, universe) }
}

export async function resolveIdentity(
  store: IdentityStore,
  name: string,
  universe: readonly string[],
): Promise<ResolvedIdentity | null> {
  const account = await store.getUser(name)
  return account === null ? null : resolveScopes(store, account, universe)
}

/**
 * 怎么找由存储决定（ADR §4.5）：Casdoor 适配器 = 账号名就是企微 userid；平台库 = 先按企微 ID、找不到再按账号名。
 * 权限始终按**账号名**算，不按传进来的企微 userid——平台库里这两个串可以不一样。
 */
export async function resolveIdentityByWecom(
  store: IdentityStore,
  userid: string,
  universe: readonly string[],
): Promise<ResolvedIdentity | null> {
  const account = await store.findAccountByWecom(userid)
  return account === null ? null : resolveScopes(store, account, universe)
}
