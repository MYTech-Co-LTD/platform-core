// identity-store-factory.ts — 按身份源装配 IdentityStore（ADR 2026-12-16-platform-identity-self-hosted-design §4.1、§8.1）。
//
// 调用点只认 `IdentityStoreFactory`（按租户 org 取存储），不认具体后端：
//  · casdoor 源：包住宿主现有的 CasdoorClient 工厂，得到 CasdoorIdentityStore（适配器本身在 auth-core，见 B2）；
//  · platform 源：按 org 造 PgIdentityStore（平台库）。
// 两个源互不触碰对方的依赖——这是结构保证，不是运行时判断：casdoor 源下 `pool` 不会被碰，
// platform 源下 `casdoorFor` 不会被调用。所以把开关拨到 platform，Casdoor 就从这条路上消失了。
//
// 按 org 缓存实例：casdoor 侧连带复用了 CasdoorClient 里的 admin 会话；platform 侧连带复用
// PgIdentityStore 里已解析的 tenant_id。
//
// 本文件在本 PR 里没有任何生产调用方（不接线）。
import { CasdoorIdentityStore, type CasdoorClient, type IdentityStore } from '@platform/auth-core'
import type { Pool } from 'pg'
import type { IdentitySource } from './identity-source'
import { PgIdentityStore } from './pg-identity-store'

/** 按租户 org 取身份存储（与宿主既有的 CasdoorFactory 同形状：org 随租户变） */
export type IdentityStoreFactory = (org: string) => IdentityStore

export interface IdentityStoreFactoryDeps {
  /** 身份源（开关解析后的结果，见 identity-source.ts） */
  source: IdentitySource
  /** casdoor 源才用：按 org 取 Casdoor 客户端（宿主现有的 casdoorFactory）。platform 源下不会被调用 */
  casdoorFor: (org: string) => CasdoorClient
  /** platform 源才用：平台库连接池。casdoor 源下不会被碰 */
  pool: Pool
}

export function createIdentityStoreFactory(deps: IdentityStoreFactoryDeps): IdentityStoreFactory {
  const byOrg = new Map<string, IdentityStore>()
  return (org) => {
    let store = byOrg.get(org)
    if (store === undefined) {
      store = deps.source === 'platform'
        ? new PgIdentityStore(deps.pool, org)
        : new CasdoorIdentityStore(deps.casdoorFor(org))
      byOrg.set(org, store)
    }
    return store
  }
}
