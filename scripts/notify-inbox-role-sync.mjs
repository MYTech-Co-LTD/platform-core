#!/usr/bin/env node
// scripts/notify-inbox-role-sync.mjs — 把 `notify:inbox` 广授全员的收敛 job（N5 收件箱权限模型）。
//
// 为什么需要它：收件箱是自助面，权限码 `notify:inbox` 不能靠逐个用户手工挂——
// 新员工入租户（控制台建号 / 企微同步 / Casdoor 后台直建 / 登录 JIT）都会漏。
// 本 job 每轮把角色成员对齐到「该 org 全部未禁用用户」，覆盖所有建号路径。
//
// 语义：
//   - 角色 `notify-inbox-readers` 是**派生角色**：成员 = 全部 active 用户；不要手工改它。
//   - 只碰这个角色与 `notify:inbox` 的挂接，不碰任何其他权限。
//   - 权限码不存在（模块未部署/未装载）⇒ 跳过该 org 并报错，不静默创建空壳。
//
// 退出码：0 全部收敛；1 有 org 失败；2 缺凭据 / 查询失败。

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export const ROLE_NAME = 'notify-inbox-readers'
export const PERMISSION_CODE = 'notify:inbox'

/**
 * 用户列表 → 角色成员短名（去 org 前缀、去禁用、去重）。
 * @param {ReadonlyArray<{ name: string, isForbidden?: boolean }>} users
 * @param {string} org
 * @returns {string[]}
 */
export function desiredRoleMembers(users, org) {
  const prefix = `${org}/`
  return [...new Set(users
    .filter((u) => u.isForbidden !== true)
    .map((u) => (u.name.startsWith(prefix) ? u.name.slice(prefix.length) : u.name))
    .filter((n) => n !== ''))].sort()
}

/**
 * 两个成员集合是否一致（顺序无关；短名/全形双认）。
 * @param {ReadonlyArray<string>} a
 * @param {ReadonlyArray<string>} b
 */
export function sameMembers(a, b) {
  if (a.length !== b.length) return false
  const set = new Set(a.map((x) => x.replace(/^[^/]+\//, '')))
  return b.every((x) => set.has(x.replace(/^[^/]+\//, '')))
}

/**
 * 把一个 org 的收件箱读者角色对齐到「全部 active 账号」并挂上 notify:inbox（IdentityStore 版）。
 * @param {any} store IdentityStore
 * @param {string} org
 * @param {'casdoor' | 'platform'} identitySource
 */
export async function syncInboxRole(store, org, identitySource) {
  /** @type {Array<{ code: string }>} */
  const grants = await store.getGrants()
  // platform 源没有权限码目录表（ADR §4.2：全集来自 manifest）；casdoor 源保持「码不存在就报错」
  if (identitySource === 'casdoor' && !grants.some((g) => g.code === PERMISSION_CODE)) {
    throw new Error(`权限码 ${PERMISSION_CODE} 不存在（模块未装载？）`)
  }
  /** @type {Array<{ name: string, displayName?: string, users?: string[] }>} */
  const roles = await store.listRoles()
  const existing = roles.find((r) => r.name === ROLE_NAME)
  // 平台存储的 createRole 对已存在角色抛 ROLE_EXISTS（Casdoor 是幂等的）⇒ 只有不存在才建
  if (existing === undefined) {
    await store.createRole({ name: ROLE_NAME, displayName: '收件箱读者（全员）' })
  }
  const desired = desiredRoleMembers(await store.listUsers(), org)
  const current = existing?.users ?? []
  const changed = !sameMembers(current, desired)
  if (changed) await store.setRoleMembers(ROLE_NAME, desired)
  await store.grantToRole(PERMISSION_CODE, ROLE_NAME)
  return { org, members: desired.length, changed }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('notify-inbox-role-sync: 缺 DATABASE_URL（从 openship 项目 env 取，勿 SSH 读机器状态）')
    process.exit(2)
  }
  const { resolveScriptIdentitySource, scriptIdentityStoreFromEnv } = await import('./identity-store-from-env.mjs')
  const identitySource = await resolveScriptIdentitySource()
  if (identitySource === 'casdoor' && (!process.env.CASDOOR_URL || !process.env.CASDOOR_ADMIN_USER || !process.env.CASDOOR_ADMIN_PWD)) {
    console.error('notify-inbox-role-sync: 缺 CASDOOR_URL / CASDOOR_ADMIN_USER / CASDOOR_ADMIN_PWD')
    process.exit(2)
  }

  const { Pool } = createRequire(import.meta.url)('pg')
  const pool = new Pool({ connectionString: url })
  try {
    const { identityFor } = await scriptIdentityStoreFromEnv({ pool })
    const { rows } = await pool.query('select casdoor_org from platform.tenant order by id')

    let failed = 0
    const out = []
    for (const { casdoor_org: org } of rows) {
      try {
        out.push(await syncInboxRole(identityFor(org), org, identitySource))
      } catch (e) {
        failed++
        out.push({ org, error: e instanceof Error ? e.message : String(e) })
      }
    }
    console.log(JSON.stringify({ tenants: rows.length, failed, out }))
    process.exit(failed > 0 ? 1 : 0)
  } catch (e) {
    console.error('notify-inbox-role-sync 查不成账:', e instanceof Error ? e.message : e)
    process.exit(2)
  } finally {
    await pool.end()
  }
}
