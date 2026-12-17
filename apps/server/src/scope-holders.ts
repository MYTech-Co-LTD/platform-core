// scope-holders.ts — 把「权限码持有者」算成收件人（宿主侧，worker 用）。
// 为什么在 apps/server：它要身份存储（getGrants/listRoles）+ 展开角色，模块层（B1）两样都拿不到。
//
// 复用 @platform/auth-core 的 collectHolders（直挂 ∪ 角色展开）——与审计脚本**同一口径**，
// 别再写第二份（审计脚本曾因「只读 users[] 漏掉角色授予」踩过一次，见 #1121/#1122）。
import type { HolderPermission, IdentityStore } from '@platform/auth-core'
import { collectHolders } from '@platform/auth-core'

export type ScopeHolderResolver = (
  org: string,
  permissionCode: string,
) => Promise<string[]>

/**
 * 造一个「按 (org, 权限码) 列持有者」的解析器。
 *
 * - `identityFor(org)` 是宿主的身份存储工厂（身份自持 ADR §5.1：casdoor 源是适配器，platform 源是平台库）；
 * - 结果按 org 内短名归一（Casdoor 可能存 `org/alice`）；
 * - **失败抛错**：调用方（worker）必须把「解析不出来」与「没有人持有」区分开——
 *   前者不能让通知静默发成 0 收件人。
 */
export function createScopeHolderResolver(
  identityFor: (org: string) => Pick<IdentityStore, 'getGrants' | 'listRoles'>,
  cacheTtlMs = 60_000,
): ScopeHolderResolver {
  const cache = new Map<string, { at: number; names: string[] }>()

  return async (org, permissionCode) => {
    const key = `${org}\u0000${permissionCode}`
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < cacheTtlMs) return hit.names

    const store = identityFor(org)
    const [grants, roles] = await Promise.all([store.getGrants(), store.listRoles()])
    // collectHolders 吃「权限记录」形状（resources 数组）；IdentityGrant 一行一个码 ⇒ 逐行包成单码记录
    const perms: HolderPermission[] = grants.map((g) => ({
      users: g.users,
      roles: g.roles,
      resources: [g.code],
    }))
    const holders = collectHolders(perms, roles, permissionCode)
    const names = [...new Set([
      ...holders.direct,
      ...holders.viaRole.map((x: { user: string }) => x.user),
    ])].sort()

    cache.set(key, { at: Date.now(), names })
    return names
  }
}
