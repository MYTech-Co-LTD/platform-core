// @ts-nocheck —— CLI 薄壳（pg 经 createRequire 锚到 apps/server；纯解析/真库用例见同名 .test.ts）
// platform-admin.mjs — 平台超管的操作命令面（身份自持 ADR §9）。
//
// 都跑在实例容器里：pnpm exec tsx scripts/platform-admin.mjs <command> …
//   provision-tenant <slug> […]            建租户行/域名/登录方式/启用模块/第一个平台超管
//   admin create|promote|set-password|demote <org> <name>
//   grant-code|revoke-code <org> <code> <user | role:<name>>
//   enable-module|disable-module <org> <moduleId>
//   set-jit <org> on|off
//   service-account create <org> <name>
//   who-has <org> <code>                   只读
//   what-can <org> <user>                  只读
//
// 写操作落 platform.audit（actor = cli:platform-admin）；密码只在 stdout 打印一次，不进审计/日志。
import { readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  parseLoginMethods,
  parseSources,
  parseWechatOaArgs,
  parseWecomArgs,
  tenantRowUpsert,
  tenantSourceUpsert,
} from './provision-tenant.mjs'

const ACTOR = 'cli:platform-admin'
const USAGE = `用法: platform-admin.mjs <command> …
  provision-tenant <slug> [--org <org>] [--module <id>]… [--product-name <n>] [--login-methods <csv>] [--domain <h>] [--source <s>]… [--admin <name>]
  admin create|promote|set-password|demote <org> <name>
  grant-code|revoke-code <org> <code> <user | role:<name>>
  enable-module|disable-module <org> <moduleId>
  set-jit <org> on|off
  service-account create <org> <name>
  who-has <org> <code>
  what-can <org> <user>`

function parseProvisionArgs(rest) {
  let slug
  const repeat = { module: [], source: [] }
  const single = new Map()
  const singleFlags = new Set([
    '--org', '--product-name', '--login-methods', '--domain', '--admin',
    '--wechat-oa-app-id', '--wechat-oa-secret',
    '--wecom-corp-id', '--wecom-agent-id', '--wecom-secret',
  ])
  const takeValue = (i, name) => {
    const v = rest[i + 1]
    if (v === undefined || v.startsWith('--')) throw new Error(`${name} 缺值`)
    return v
  }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--module' || a === '--source') {
      repeat[a.slice(2)].push(takeValue(i, a))
      i += 1
      continue
    }
    if (singleFlags.has(a)) {
      if (single.has(a)) throw new Error(`重复参数 ${a}`)
      single.set(a, takeValue(i, a))
      i += 1
      continue
    }
    if (a.startsWith('--')) throw new Error(`未知参数 ${a}`)
    if (slug !== undefined) throw new Error(`多余位置参数：${a}`)
    slug = a
  }
  if (!slug) throw new Error('provision-tenant 需要 <slug>')
  return {
    cmd: 'provision-tenant',
    slug,
    org: single.get('--org') ?? `${slug}-org`,
    modules: repeat.module,
    productName: single.get('--product-name'),
    loginMethods: parseLoginMethods(single.get('--login-methods')),
    domain: single.get('--domain'),
    sources: parseSources(rest),
    wechatOa: parseWechatOaArgs(single.get('--wechat-oa-app-id'), single.get('--wechat-oa-secret')),
    wecom: parseWecomArgs(single.get('--wecom-corp-id'), single.get('--wecom-agent-id'), single.get('--wecom-secret')),
    adminName: single.get('--admin') ?? 'admin',
  }
}

/** 纯解析：argv → 结构化命令。非法即抛（含用法提示）。 */
export function parseCommand(argv) {
  if (!Array.isArray(argv) || argv.length === 0) throw new Error(USAGE)
  const [cmd, ...rest] = argv
  if (cmd === 'provision-tenant') return parseProvisionArgs(rest)
  if (cmd === 'admin') {
    const [sub, org, name] = rest
    if (!['create', 'promote', 'set-password', 'demote'].includes(sub) || !org || !name || rest.length > 3) {
      throw new Error('用法: admin create|promote|set-password|demote <org> <name>')
    }
    return { cmd: `admin.${sub}`, org, name }
  }
  if (cmd === 'grant-code' || cmd === 'revoke-code') {
    const [org, code, rawTarget] = rest
    if (!org || !code || !rawTarget || rest.length > 3) {
      throw new Error(`用法: ${cmd} <org> <code> <user | role:<name>>`)
    }
    const isRole = rawTarget.startsWith('role:')
    const target = isRole ? rawTarget.slice('role:'.length) : rawTarget
    if (!target) throw new Error(`${cmd}: 目标不能为空`)
    return { cmd, org, code, targetKind: isRole ? 'role' : 'user', target }
  }
  if (cmd === 'enable-module' || cmd === 'disable-module') {
    const [org, moduleId] = rest
    if (!org || !moduleId || rest.length > 2) throw new Error(`用法: ${cmd} <org> <moduleId>`)
    return { cmd, org, moduleId, enabled: cmd === 'enable-module' }
  }
  if (cmd === 'set-jit') {
    const [org, value] = rest
    if (!org || (value !== 'on' && value !== 'off') || rest.length > 2) {
      throw new Error('用法: set-jit <org> on|off')
    }
    return { cmd, org, enabled: value === 'on' }
  }
  if (cmd === 'service-account') {
    const [sub, org, name] = rest
    if (sub !== 'create' || !org || !name || rest.length > 3) {
      throw new Error('用法: service-account create <org> <name>')
    }
    return { cmd: 'service-account.create', org, name }
  }
  if (cmd === 'who-has') {
    const [org, code] = rest
    if (!org || !code || rest.length > 2) throw new Error('用法: who-has <org> <code>')
    return { cmd, org, code }
  }
  if (cmd === 'what-can') {
    const [org, user] = rest
    if (!org || !user || rest.length > 2) throw new Error('用法: what-can <org> <user>')
    return { cmd, org, user }
  }
  throw new Error(`未知子命令：${cmd}\n${USAGE}`)
}

/** 已声明权限码（平台内置 + modules/<id>/manifest.yaml）——`what-can` 的平台超管全集。 */
async function declaredPermissionCodes() {
  const { PLATFORM_BUILTIN_PERMISSIONS } = await import('../apps/server/src/loader.ts')
  const codes = new Set(PLATFORM_BUILTIN_PERMISSIONS.map((p) => p.code))
  const modulesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'modules')
  for (const d of await readdir(modulesDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue
    try {
      const m = parseYaml(await readFile(path.join(modulesDir, d.name, 'manifest.yaml'), 'utf8'))
      for (const p of m?.permissions ?? []) if (typeof p?.code === 'string' && p.code) codes.add(p.code)
    } catch { /* 无 manifest 的目录跳过 */ }
  }
  return [...codes].sort()
}

/**
 * 执行一条命令（可注入 pool/out，测试用）。
 * @param {{ argv: string[], pool: any, out?: (line: string) => void }} deps
 */
export async function runPlatformAdmin({ argv, pool, out = console.log }) {
  const parsed = parseCommand(argv)
  const { PgIdentityStore } = await import('../apps/server/src/identity/pg-identity-store.ts')
  const { collectHolders, effectiveScopes } = await import('../packages/auth-core/src/public.ts')

  const tenantOf = async (org) => {
    const { rows } = await pool.query('select id from platform.tenant where casdoor_org = $1', [org])
    if (rows[0]?.id === undefined) throw new Error(`未知租户 org：${org}`)
    return rows[0].id
  }
  const audit = async (tenantId, action, detail) => {
    await pool.query(
      'insert into platform.audit(tenant_id, actor, action, detail) values ($1, $2, $3, $4)',
      [tenantId, ACTOR, action, detail],
    )
  }
  const storeOf = (org) => new PgIdentityStore(pool, org)

  if (parsed.cmd === 'provision-tenant') {
    const upsert = tenantRowUpsert({
      slug: parsed.slug, org: parsed.org, productName: parsed.productName,
      loginMethods: parsed.loginMethods, wechatOa: parsed.wechatOa, wecom: parsed.wecom,
    })
    const { rows } = await pool.query(upsert.text, upsert.values)
    const tenantId = rows[0].id
    if (parsed.domain) {
      await pool.query(
        'insert into platform.tenant_domain(tenant_id, domain) values ($1, $2) on conflict (domain) do nothing',
        [tenantId, parsed.domain],
      )
      const { rows: occ } = await pool.query('select tenant_id from platform.tenant_domain where domain = $1', [parsed.domain])
      if (occ[0]?.tenant_id !== tenantId) {
        throw new Error(`域名已被租户 #${occ[0].tenant_id} 占用：${parsed.domain}`)
      }
    }
    if (parsed.sources.length > 0) {
      const srcUpsert = tenantSourceUpsert(tenantId, parsed.sources)
      await pool.query(srcUpsert.text, srcUpsert.values)
    }
    for (const moduleId of parsed.modules) {
      await pool.query(
        `insert into platform.tenant_module(tenant_id, module_id, enabled) values ($1, $2, true)
         on conflict (tenant_id, module_id) do update set enabled = true`,
        [tenantId, moduleId],
      )
    }
    const { password } = await storeOf(parsed.org).createPlatformAdmin({ name: parsed.adminName })
    await audit(tenantId, 'identity.provision-tenant', {
      slug: parsed.slug, org: parsed.org, modules: parsed.modules, admin: parsed.adminName,
    })
    out(`tenant.id=${tenantId} org=${parsed.org}`)
    out(`ok: provision-tenant ${parsed.slug} admin=${parsed.adminName}`)
    out(`password: ${password}`)
    return
  }

  if (parsed.cmd.startsWith('admin.')) {
    const sub = parsed.cmd.slice('admin.'.length)
    const tenantId = await tenantOf(parsed.org)
    const store = storeOf(parsed.org)
    let password
    if (sub === 'create') ({ password } = await store.createPlatformAdmin({ name: parsed.name }))
    else if (sub === 'promote') ({ password } = await store.promotePlatformAdmin(parsed.name))
    else if (sub === 'set-password') ({ password } = await store.setPlatformAdminPassword(parsed.name))
    else await store.demotePlatformAdmin(parsed.name)
    await audit(tenantId, `identity.admin.${sub}`, { org: parsed.org, name: parsed.name })
    out(`ok: admin ${sub} ${parsed.org}/${parsed.name}`)
    if (password !== undefined) out(`password: ${password}`)
    return
  }

  if (parsed.cmd === 'grant-code' || parsed.cmd === 'revoke-code') {
    const tenantId = await tenantOf(parsed.org)
    const store = storeOf(parsed.org)
    const grant = parsed.cmd === 'grant-code'
    if (parsed.targetKind === 'role') {
      if (grant) await store.grantToRole(parsed.code, parsed.target)
      else await store.revokeFromRole(parsed.code, parsed.target)
    } else {
      if (grant) await store.grantToUser(parsed.code, parsed.target)
      else await store.revokeFromUser(parsed.code, parsed.target)
    }
    await audit(tenantId, `identity.${parsed.cmd}`, {
      org: parsed.org, code: parsed.code, target: `${parsed.targetKind}:${parsed.target}`,
    })
    out(`ok: ${parsed.cmd} ${parsed.org} ${parsed.code} ${parsed.targetKind}:${parsed.target}`)
    return
  }

  if (parsed.cmd === 'enable-module' || parsed.cmd === 'disable-module') {
    const tenantId = await tenantOf(parsed.org)
    await pool.query(
      `insert into platform.tenant_module(tenant_id, module_id, enabled) values ($1, $2, $3)
       on conflict (tenant_id, module_id) do update set enabled = excluded.enabled`,
      [tenantId, parsed.moduleId, parsed.enabled],
    )
    await audit(tenantId, `identity.module.${parsed.enabled ? 'enable' : 'disable'}`, {
      org: parsed.org, moduleId: parsed.moduleId,
    })
    out(`ok: ${parsed.cmd} ${parsed.org} ${parsed.moduleId}`)
    return
  }

  if (parsed.cmd === 'set-jit') {
    const { rows } = await pool.query(
      'update platform.tenant set wecom_auto_signup = $2 where casdoor_org = $1 returning id',
      [parsed.org, parsed.enabled],
    )
    if (rows[0]?.id === undefined) throw new Error(`未知租户 org：${parsed.org}`)
    await audit(rows[0].id, 'identity.set-jit', { org: parsed.org, enabled: parsed.enabled })
    out(`ok: set-jit ${parsed.org} ${parsed.enabled ? 'on' : 'off'}`)
    return
  }

  if (parsed.cmd === 'service-account.create') {
    const tenantId = await tenantOf(parsed.org)
    await storeOf(parsed.org).createUser({ name: parsed.name, via: 'cli' })
    await audit(tenantId, 'identity.service-account.create', { org: parsed.org, name: parsed.name })
    out(`ok: service-account create ${parsed.org}/${parsed.name}`)
    return
  }

  if (parsed.cmd === 'who-has') {
    const store = storeOf(parsed.org)
    const [grants, roles] = await Promise.all([store.getGrants(), store.listRoles()])
    const perms = grants.map((g) => ({ users: g.users, roles: g.roles, resources: [g.code] }))
    const holders = collectHolders(perms, roles, parsed.code)
    out(JSON.stringify({ org: parsed.org, code: parsed.code, ...holders }))
    return
  }

  if (parsed.cmd === 'what-can') {
    const store = storeOf(parsed.org)
    const account = await store.getUser(parsed.user)
    if (account === null) throw new Error(`账号不存在：${parsed.org}/${parsed.user}`)
    const roles = [...account.roles].sort()
    let scopes
    if (account.isPlatformAdmin) {
      scopes = await declaredPermissionCodes()
    } else {
      const grants = await store.getGrants()
      const records = grants.map((g) => ({ users: g.users, roles: g.roles, resources: [g.code] }))
      scopes = effectiveScopes(account.name, account.roles, records).slice().sort()
    }
    out(JSON.stringify({
      org: parsed.org, name: account.name, roles,
      isPlatformAdmin: account.isPlatformAdmin, scopes,
    }))
    return
  }
  throw new Error(`未实现的命令：${parsed.cmd}`)
}

async function main() {
  const argv = process.argv.slice(2)
  // 先跑纯解析：缺参/非法值不碰 DB 就报错
  parseCommand(argv)
  const dbUrl = process.env.DATABASE_URL
  if (!dbUrl) {
    console.error('platform-admin: 缺 DATABASE_URL')
    process.exitCode = 2
    return
  }
  const { Pool } = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg')
  const pool = new Pool({ connectionString: dbUrl })
  try {
    await runPlatformAdmin({ argv, pool, out: (line) => console.log(line) })
  } finally {
    await pool.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error('platform-admin 失败:', e instanceof Error ? e.message : e)
    process.exitCode = 1
  })
}
