import { afterEach, describe, expect, it, vi } from 'vitest'
import { restoreCryptoRandomUuid, UUID_V4_RE, withoutCryptoRandomUuid } from '@/test-utils/old-webview'
import { randomUuid } from './random-uuid'

afterEach(() => {
  restoreCryptoRandomUuid()
  vi.restoreAllMocks()
})

describe('randomUuid（移动端生成 UUID 的唯一入口，#3319）', () => {
  it('有原生 crypto.randomUUID ⇒ 直接用它', () => {
    const NATIVE = '00000000-0000-4000-8000-000000000000'
    const native = vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue(NATIVE)
    expect(randomUuid()).toBe(NATIVE)
    expect(native).toHaveBeenCalledTimes(1)
  })

  it('没有 crypto.randomUUID（iOS < 15.4 的微信）⇒ 用 getRandomValues 拼 v4', () => {
    withoutCryptoRandomUuid()
    const random = vi.spyOn(globalThis.crypto, 'getRandomValues')
    expect(randomUuid()).toMatch(UUID_V4_RE)
    expect(random).toHaveBeenCalledTimes(1)
  })

  it('兜底出来的键不会撞：连取 1000 个互不相同，且 30 个不受版本/变体约束的十六进制位每一位都取遍 0–f', () => {
    withoutCryptoRandomUuid()
    const ids = Array.from({ length: 1000 }, () => randomUuid())
    expect(new Set(ids).size).toBe(1000)

    // 去掉连字符后第 12 位是版本位、第 16 位的高半字节是变体位（都固定），其余每一位都应
    // 独立均匀取值——哪一位取不全，说明拼接时切错了段（同一段字节被重复使用）。
    const hexes = ids.map((id) => id.replaceAll('-', ''))
    for (let i = 0; i < 32; i++) {
      if (i === 12 || i === 16) continue
      const seen = new Set(hexes.map((h) => h[i]))
      expect(seen.size, `第 ${i} 位只出现过 ${[...seen].join('')}`).toBe(16)
    }
  })

  it('连 getRandomValues 都没有 ⇒ 明说原因并抛（不静默降级成可猜的键）', () => {
    withoutCryptoRandomUuid()
    const c = globalThis.crypto as Crypto & { getRandomValues?: unknown }
    Object.defineProperty(c, 'getRandomValues', { value: undefined, configurable: true, writable: true })
    try {
      expect(() => randomUuid()).toThrow('UUID_UNAVAILABLE')
    } finally {
      delete c.getRandomValues
    }
  })
})
