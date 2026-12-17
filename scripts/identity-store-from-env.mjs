// @ts-nocheck —— 与 scripts 其他薄壳同款（动态 import TS 源）
// identity-store-from-env.mjs — §5.2 脚本/作业按身份源装配 IdentityStore 的唯一入口。
//
// PLATFORM_IDENTITY_SOURCE 未设/非法 ⇒ casdoor（ADR §8.1）；platform ⇒ PgIdentityStore(pool, org)，
// 不读 CASDOOR_*；casdoor ⇒ CasdoorClient 经 CasdoorIdentityStore 适配器（出站请求与改前一致）。

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<'casdoor' | 'platform'>}
 */
export async function resolveScriptIdentitySource(env = process.env) {
  const { resolveIdentitySource } = await import('../apps/server/src/identity/identity-source.ts')
  return resolveIdentitySource(env.PLATFORM_IDENTITY_SOURCE)
}

/**
 * @param {{ pool: import('pg').Pool, application?: string,
 *           clientIdFallback?: string, clientSecretFallback?: string }} deps
 * @returns {Promise<{ source: 'casdoor' | 'platform', identityFor: (org: string) => any }>}
 */
export async function scriptIdentityStoreFromEnv({ pool, application, clientIdFallback, clientSecretFallback }) {
  const source = await resolveScriptIdentitySource()
  if (source === 'platform') {
    const { PgIdentityStore } = await import('../apps/server/src/identity/pg-identity-store.ts')
    /** @param {string} org */
    const identityFor = (org) => new PgIdentityStore(pool, org)
    return { source, identityFor }
  }
  const missing = ['CASDOOR_URL', 'CASDOOR_ADMIN_USER', 'CASDOOR_ADMIN_PWD'].filter((k) => !process.env[k])
  if (missing.length > 0) throw new Error(`casdoor 身份源缺 ${missing.join(' / ')}`)
  const { CasdoorClient, CasdoorIdentityStore } = await import('../packages/auth-core/src/public.ts')
  /** @param {string} org */
  const casdoorFor = (org) => new CasdoorClient({
    origin: String(process.env.CASDOOR_URL),
    clientId: process.env.CASDOOR_CLIENT_ID ?? clientIdFallback ?? '',
    clientSecret: process.env.CASDOOR_CLIENT_SECRET ?? clientSecretFallback ?? '',
    org,
    ...(application === undefined ? {} : { application }),
    adminUser: String(process.env.CASDOOR_ADMIN_USER),
    adminPwd: String(process.env.CASDOOR_ADMIN_PWD),
  })
  /** @param {string} org */
  const identityFor = (org) => new CasdoorIdentityStore(casdoorFor(org))
  return { source, identityFor }
}
