// password.ts — 平台超管密码的哈希、校验与生成（ADR 2026-12-16-platform-identity-self-hosted-design §4.3）。
//
// 为什么是 scrypt：node 内置（auth-core 不引第三方依赖）、抗 GPU，参数写进哈希串里，以后可以直接加固。
// 为什么没有兼容负担：Casdoor 的 bcrypt 哈希**不迁移**（ADR §13），切换时由命令给平台超管生成新密码。
//
// 哈希串格式（`$` 分隔，六段）：scrypt$N$r$p$<盐 base64url>$<哈希 base64url>
//   · 盐 32 字节，输出 64 字节；
//   · `maxmem` 必须显式给：node 默认 32MB，而 N=2^15、r=8 恰好顶到这个上限，不给会报
//     ERR_CRYPTO_INVALID_SCRYPT_PARAMS（memory limit exceeded）。
//
// 「只有平台超管有密码」由库里的检查约束保证（account_password_needs_admin），本文件只管算法。
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import type { ScryptOptions } from 'node:crypto'

export const PASSWORD_HASH_PREFIX = 'scrypt'
/** 命令生成密码的缺省长度（ADR §4.3：不少于 24 位） */
export const PASSWORD_MIN_LENGTH = 24
/** 密码字符表（56 个）：去掉易混的 0/O/o、1/l/I */
export const PASSWORD_ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'

const SCRYPT_N = 2 ** 15
const SCRYPT_R = 8
const SCRYPT_P = 1
const SALT_BYTES = 32
const KEY_BYTES = 64
const SCRYPT_MAXMEM = 64 * 1024 * 1024
/** 校验时接受的参数上界：哈希串若被篡改成天文数字，在这里被挡下，而不是把进程拖死 */
const N_MAX = 2 ** 20
const R_MAX = 16
const P_MAX = 16

function scryptAsync(plain: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(plain, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key)))
  })
}

/** 哈希口令。空口令直接抛——「有没有密码」是账号行的语义，不该由一个空串的哈希来表达 */
export async function hashPassword(plain: string): Promise<string> {
  if (plain.length === 0) throw new Error('hashPassword: 口令不能为空')
  const salt = randomBytes(SALT_BYTES)
  const key = await scryptAsync(plain, salt, KEY_BYTES, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  })
  return [
    PASSWORD_HASH_PREFIX, SCRYPT_N, SCRYPT_R, SCRYPT_P,
    salt.toString('base64url'), key.toString('base64url'),
  ].join('$')
}

/** 校验口令。任何形状问题都返回 false，不抛：调用方只关心「对不对」 */
export async function verifyPasswordHash(plain: string, stored: string): Promise<boolean> {
  const parts = stored.split('$')
  if (parts.length !== 6 || parts[0] !== PASSWORD_HASH_PREFIX) return false
  const n = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false
  // N 必须是 2 的幂（scrypt 的要求），且三个参数都落在保守的上界内
  if (n < 2 || n > N_MAX || (n & (n - 1)) !== 0 || r < 1 || r > R_MAX || p < 1 || p > P_MAX) return false
  const salt = Buffer.from(parts[4], 'base64url')
  const expected = Buffer.from(parts[5], 'base64url')
  if (salt.length === 0 || expected.length === 0 || expected.length > 512) return false
  try {
    const actual = await scryptAsync(plain, salt, expected.length, { N: n, r, p, maxmem: SCRYPT_MAXMEM })
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

/**
 * 生成随机密码。拒绝采样：只接受小于 `256 - 256 % 字符表长度` 的字节再取模，避免取模偏差
 * （字符表 56 个，256 不是它的整数倍，直接 `% 56` 会让前 32 个字符略更常见）。
 */
export function generatePassword(length: number = PASSWORD_MIN_LENGTH): string {
  if (!Number.isInteger(length) || length < PASSWORD_MIN_LENGTH) {
    throw new Error(`generatePassword: 长度至少 ${PASSWORD_MIN_LENGTH} 位`)
  }
  const limit = 256 - (256 % PASSWORD_ALPHABET.length)
  let out = ''
  while (out.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte >= limit) continue
      out += PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length]
      if (out.length === length) break
    }
  }
  return out
}
