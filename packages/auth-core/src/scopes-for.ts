// scopes-for.ts — 「这个账号能做什么」的唯一计算入口（ADR 2026-12-16-platform-identity-self-hosted-design §4.1.2）。
//
// 两条规则，只在这里生效：
//   · 普通账号：直挂 ∪ 角色关联——委托给 effectiveScopes，语义与迁移前逐字一致；
//   · 平台超管：权限码全集（含平台专属码）。
// 全集来自 manifest（PLATFORM_BUILTIN_PERMISSIONS + 各模块声明），由调用方传入，库里不存。
// 「全持有」只是 scopes 这一维：部门门、报表资产授权等数据门在模块里照常判，不归本函数。
import { effectiveScopes } from './effective-scopes'
import { normalizeScopes } from './normalize-scopes'

export function scopesFor(
  account: { name: string; isPlatformAdmin: boolean },
  roles: readonly string[],
  grants: ReadonlyArray<{ code: string; users: string[]; roles: string[] }>,
  universe: readonly string[],
): string[] {
  if (account.isPlatformAdmin) return normalizeScopes({ scopes: [...universe] })
  // 授权是一行一个码；effectiveScopes 吃的是「一条记录带一组 resources」的形状，逐行包一层
  return effectiveScopes(
    account.name,
    [...roles],
    grants.map((g) => ({ users: g.users, roles: g.roles, resources: [g.code] })),
  )
}
