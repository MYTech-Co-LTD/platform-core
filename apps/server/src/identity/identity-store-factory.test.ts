// identity-store-factory.test.ts — 按身份源装配 IdentityStore 的工厂（ADR 2026-12-16-platform-identity-self-hosted-design §4.1、§8.1）。
// 不需要数据库：platform 源下只验证「造出来的是 PgIdentityStore 且不碰 Casdoor」，不真去查库。
import { describe, expect, it, vi } from 'vitest'
import { CasdoorIdentityStore, type CasdoorClient } from '@platform/auth-core'
import type { Pool } from 'pg'
import { createIdentityStoreFactory } from './identity-store-factory'
import { PgIdentityStore } from './pg-identity-store'

/** 一碰就抛的 pool：casdoor 源下访问它的任何属性都算违规 */
function forbiddenPool(label: string): Pool {
  return new Proxy({}, {
    get(_target, prop) {
      throw new Error(`${label}不该碰 pool（访问了 ${String(prop)}）`)
    },
  }) as unknown as Pool
}

describe('createIdentityStoreFactory', () => {
  it('casdoor 源：包的是 CasdoorIdentityStore；同一个 org 复用同一个实例（连带复用 admin 会话）；不碰 pool', () => {
    const casdoorFor = vi.fn((org: string): CasdoorClient => ({ org } as unknown as CasdoorClient))
    const factory = createIdentityStoreFactory({ source: 'casdoor', casdoorFor, pool: forbiddenPool('casdoor 源') })

    const acme1 = factory('acme')
    const acme2 = factory('acme')
    const beta = factory('beta')

    expect(acme1).toBeInstanceOf(CasdoorIdentityStore)
    expect(acme1).toBe(acme2)
    expect(beta).not.toBe(acme1)
    expect(casdoorFor).toHaveBeenCalledTimes(2)
    expect(casdoorFor).toHaveBeenNthCalledWith(1, 'acme')
    expect(casdoorFor).toHaveBeenNthCalledWith(2, 'beta')
  })

  it('platform 源：包的是 PgIdentityStore、按 org 缓存；绝不向 Casdoor 要客户端', () => {
    const casdoorFor = vi.fn((): CasdoorClient => {
      throw new Error('platform 源不该向 Casdoor 要客户端')
    })
    const factory = createIdentityStoreFactory({
      source: 'platform', casdoorFor, pool: forbiddenPool('platform 源的构造阶段'),
    })

    const acme1 = factory('acme')
    const acme2 = factory('acme')

    expect(acme1).toBeInstanceOf(PgIdentityStore)
    expect(acme1).toBe(acme2)
    expect(casdoorFor).not.toHaveBeenCalled()
  })
})
