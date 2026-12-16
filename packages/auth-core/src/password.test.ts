import { describe, expect, it } from 'vitest'
import {
  PASSWORD_ALPHABET,
  PASSWORD_HASH_PREFIX,
  PASSWORD_MIN_LENGTH,
  generatePassword,
  hashPassword,
  verifyPasswordHash,
} from './password'

const SECRET = 'correct horse battery staple'

describe('hashPassword / verifyPasswordHash', () => {
  it('格式是 scrypt$N$r$p$盐$哈希 六段，N=32768、r=8、p=1；盐 32 字节、哈希 64 字节', async () => {
    const h = await hashPassword(SECRET)
    const parts = h.split('$')
    expect(parts).toHaveLength(6)
    expect(parts.slice(0, 4)).toEqual([PASSWORD_HASH_PREFIX, '32768', '8', '1'])
    expect(Buffer.from(parts[4], 'base64url')).toHaveLength(32)
    expect(Buffer.from(parts[5], 'base64url')).toHaveLength(64)
    expect(h).not.toContain(SECRET)
  })

  it('同一口令两次哈希的盐不同，但都能校验通过', async () => {
    const [a, b] = await Promise.all([hashPassword(SECRET), hashPassword(SECRET)])
    expect(a.split('$')[4]).not.toBe(b.split('$')[4])
    expect(await verifyPasswordHash(SECRET, a)).toBe(true)
    expect(await verifyPasswordHash(SECRET, b)).toBe(true)
  })

  it('口令不对 ⇒ false', async () => {
    expect(await verifyPasswordHash('wrong password', await hashPassword(SECRET))).toBe(false)
  })

  it('串的形状不对 ⇒ false 且不抛', async () => {
    expect(await verifyPasswordHash(SECRET, '')).toBe(false)
    expect(await verifyPasswordHash(SECRET, 'plaintext-ish')).toBe(false)
    expect(await verifyPasswordHash(SECRET, 'bcrypt$10$8$1$a$b')).toBe(false)
    expect(await verifyPasswordHash(SECRET, 'scrypt$32768$8$1$')).toBe(false)
    expect(await verifyPasswordHash(SECRET, 'scrypt$x$8$1$a$b')).toBe(false)
    expect(await verifyPasswordHash(SECRET, 'scrypt$32768$8$1$!!!$***')).toBe(false)
  })

  it('参数超出上界 ⇒ false：哈希串被篡改成天文数字时不会被拖死', async () => {
    expect(await verifyPasswordHash(SECRET, 'scrypt$2097152$8$1$WAAAAA$WAAAAA')).toBe(false)
  })

  it('空口令不能哈希', async () => {
    await expect(hashPassword('')).rejects.toThrow(/不能为空/)
  })
})

describe('generatePassword', () => {
  it('缺省长度 24，全部落在字符表内', () => {
    const p = generatePassword()
    expect(p).toHaveLength(PASSWORD_MIN_LENGTH)
    for (const ch of p) expect(PASSWORD_ALPHABET).toContain(ch)
  })

  it('两次生成不相同', () => {
    expect(generatePassword()).not.toBe(generatePassword())
  })

  it('可以指定更长的长度；短于下限 ⇒ 抛', () => {
    expect(generatePassword(32)).toHaveLength(32)
    expect(() => generatePassword(23)).toThrow(/至少/)
  })
})
