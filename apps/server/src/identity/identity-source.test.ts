// identity-source.test.ts — 身份源开关的解析（ADR 2026-12-16-platform-identity-self-hosted-design §8.1）。不需要数据库。
import { describe, expect, it } from 'vitest'
import { resolveIdentitySource } from './identity-source'

describe('resolveIdentitySource', () => {
  it('只有显式写 platform 才是 platform', () => {
    expect(resolveIdentitySource('platform')).toBe('platform')
  })

  it('未设置 → casdoor（漏配走老路，不会悄悄切到新库）', () => {
    expect(resolveIdentitySource(undefined)).toBe('casdoor')
  })

  it('非法值一律按 casdoor：空串、大小写或空白变体、相近的词都不认', () => {
    for (const raw of ['', 'casdoor', 'PLATFORM', 'Platform', ' platform ', 'platform ', 'pg', 'plat form', '数据库']) {
      expect(resolveIdentitySource(raw)).toBe('casdoor')
    }
  })
})
