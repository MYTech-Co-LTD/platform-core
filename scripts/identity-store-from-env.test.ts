// identity-store-from-env.test.ts — 脚本身份存储装配助手的纯单测（不连库、不发请求）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveScriptIdentitySource, scriptIdentityStoreFromEnv } from './identity-store-from-env.mjs'

const ENV_KEYS = ['CASDOOR_URL', 'CASDOOR_CLIENT_ID', 'CASDOOR_CLIENT_SECRET', 'CASDOOR_ADMIN_USER', 'CASDOOR_ADMIN_PWD', 'PLATFORM_IDENTITY_SOURCE'] as const
let saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

beforeEach(() => {
  saved = {}
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe('resolveScriptIdentitySource', () => {
  it('未设 / 非法 ⇒ casdoor；platform ⇒ platform', async () => {
    expect(await resolveScriptIdentitySource({})).toBe('casdoor')
    expect(await resolveScriptIdentitySource({ PLATFORM_IDENTITY_SOURCE: 'bogus' })).toBe('casdoor')
    expect(await resolveScriptIdentitySource({ PLATFORM_IDENTITY_SOURCE: 'platform' })).toBe('platform')
  })
})

describe('scriptIdentityStoreFromEnv', () => {
  it('platform 源：不读 CASDOOR_*，返回 PgIdentityStore', async () => {
    process.env.PLATFORM_IDENTITY_SOURCE = 'platform'
    const fakePool = {} as never
    const { source, identityFor } = await scriptIdentityStoreFromEnv({ pool: fakePool })
    expect(source).toBe('platform')
    const store = identityFor('acme')
    expect(typeof store.getUser).toBe('function')
    expect(typeof store.createUser).toBe('function')
    expect(typeof store.getGrants).toBe('function')
  })

  it('casdoor 源缺 CASDOOR_* ⇒ 抛错并点名缺失键', async () => {
    await expect(scriptIdentityStoreFromEnv({ pool: {} as never })).rejects.toThrow(/CASDOOR_URL/)
  })

  it('casdoor 源 env 齐全 ⇒ 返回适配器（构造不发起网络）', async () => {
    process.env.CASDOOR_URL = 'http://127.0.0.1:1'
    process.env.CASDOOR_ADMIN_USER = 'admin'
    process.env.CASDOOR_ADMIN_PWD = 'pw'
    const { source, identityFor } = await scriptIdentityStoreFromEnv({ pool: {} as never })
    expect(source).toBe('casdoor')
    const store = identityFor('acme')
    expect(typeof store.listUsers).toBe('function')
    expect(typeof store.createUser).toBe('function')
  })
})
