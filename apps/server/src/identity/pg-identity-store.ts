// pg-identity-store.ts — IdentityStore 的平台库实现（ADR 2026-12-16-platform-identity-self-hosted-design §4.1、§4.2）。
//
// 只碰 platform.*（B1）。一个实例服务一个租户 org：tenant_id 首次用到时解析并缓存。
// 契约（与 CasdoorClient.getUser 同款）：「真的不存在」返回 null；任何故障抛错。
// 可判别的失败（账号已存在、角色非空……）抛 IdentityStoreError，调用点按 code 分支。
//
// 平台超管的写保护**不在这里**：通用方法对超管账号一视同仁，命令（改密、降级）要靠它们；
// 「租户管理员不能改超管」是管理路由那一层的职责（ADR §4.4），随调用点改接的 PR 落地。
//
// 本文件在本 PR 里没有任何生产调用方（不接线）。
import { DatabaseError, type Pool } from 'pg'
import {
  generatePassword,
  hashPassword,
  verifyPasswordHash,
  type CreateAccountInput,
  type IdentityAccount,
  type IdentityGrant,
  type IdentityRole,
  type IdentityStore,
} from '@platform/auth-core'
import { resolveTenantIdByOrg } from '../tenant-source'
import { IdentityStoreError } from './identity-errors'

/**
 * 不满足密码登录条件时也跑一次 scrypt 用的固定哈希。
 * 不这么做的话，「账号不是超管 / 不存在」比「密码不对」快一百多毫秒，耗时本身就泄露了账号类别。
 * 它是固定口令加固定盐的 scrypt 串（N=32768、r=8、p=1），不是任何真实账号的密码。
 */
const DUMMY_HASH = 'scrypt$32768$8$1$WlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlo$N5OIK7rEi4HNktmRPZbH3H3df-fkoed4GAof3JLwqJpxTBL1ZJ0AwFDV9szLktstkLLVxMM6HHIznqjAIH7CN8g'

/** 账号行 + 角色短名数组（子查询一次取齐，调用方不必再查一轮） */
interface AccountRow {
  name: string
  display_name: string
  wecom_userid: string | null
  is_forbidden: boolean
  is_platform_admin: boolean
  roles: string[]
}

/**
 * 账号名、企微 ID、角色成员名的共同约束：1–64 个非空白字符，且不含 `/`
 *（旧数据用 org/name 全形，名字里带 `/` 会被当成两段）。
 * 存储层只守这几条硬边界，不替入口收紧字符集：ADR §4.2 说的「字母数字」是命令与控制台入口的校验，
 * 而通讯录同步建出来的账号名就是企微 userid。
 */
const NAME_RE = /^[^\s/]{1,64}$/

/** 旧订阅锚用户名：保留禁用（ADR §4.2） */
export const RESERVED_ACCOUNT_NAMES: ReadonlySet<string> = new Set(['tenantsub'])

function assertName(raw: string): string {
  if (!NAME_RE.test(raw)) {
    throw new IdentityStoreError('INVALID_INPUT', `名称不合法（1–64 个非空白字符，且不含 /）：${JSON.stringify(raw)}`)
  }
  if (RESERVED_ACCOUNT_NAMES.has(raw)) throw new IdentityStoreError('RESERVED_NAME', `保留名不可用：${raw}`)
  return raw
}

/** 角色名约束：与管理路由既有的 `RoleNameSchema` 同源（不含 / ? : # & % = + ; ，1–64 个字符） */
const ROLE_NAME_RE = /^[^/?:#&%=+;]{1,64}$/

/** 权限码只校验形状（1–128 个非空白字符）；码是否在 manifest 里由调用方判 */
const CODE_RE = /^\S{1,128}$/

function assertCode(code: string): string {
  if (!CODE_RE.test(code)) {
    throw new IdentityStoreError('INVALID_INPUT', `权限码不合法：${JSON.stringify(code)}`)
  }
  return code
}

const ACCOUNT_SELECT = `select a.name, a.display_name, a.wecom_userid, a.is_forbidden, a.is_platform_admin,
       coalesce((select array_agg(r.role_name order by r.role_name) from platform.account_role r
                  where r.tenant_id = a.tenant_id and r.account_name = a.name), '{}') as roles
  from platform.account a`

function toAccount(r: AccountRow): IdentityAccount {
  return {
    name: r.name,
    displayName: r.display_name,
    roles: r.roles,
    isForbidden: r.is_forbidden,
    isPlatformAdmin: r.is_platform_admin,
    wecomUserId: r.wecom_userid,
  }
}

/** 是不是 pg 的某个错误码（23505 = 唯一约束，23503 = 外键；检查约束是 23514，本文件不拦它） */
function isPgError(err: unknown, code: string): boolean {
  return err instanceof DatabaseError && err.code === code
}

/** pg 错误命中的约束名（没有则空串） */
function pgConstraint(err: unknown): string {
  return err instanceof DatabaseError ? (err.constraint ?? '') : ''
}

export class PgIdentityStore implements IdentityStore {
  readonly org: string
  readonly #pool: Pool
  #tenantId: Promise<number> | null = null

  constructor(pool: Pool, org: string) {
    this.#pool = pool
    this.org = org
  }

  /** org → tenant_id。解析成功后缓存；org 不存在 ⇒ UNKNOWN_ORG；失败不缓存，下次重新解析 */
  async #tenant(): Promise<number> {
    if (this.#tenantId !== null) return this.#tenantId
    const resolved = resolveTenantIdByOrg(this.#pool, this.org).then((id) => {
      if (id === null) throw new IdentityStoreError('UNKNOWN_ORG', `org 不存在：${this.org}`)
      return id
    })
    this.#tenantId = resolved
    resolved.catch(() => {
      this.#tenantId = null
    })
    return resolved
  }

  async getUser(name: string): Promise<IdentityAccount | null> {
    const { rows } = await this.#pool.query<AccountRow>(
      `${ACCOUNT_SELECT} where a.tenant_id = $1 and a.name = $2`,
      [await this.#tenant(), name],
    )
    return rows[0] ? toAccount(rows[0]) : null
  }

  async findAccountByWecom(userid: string): Promise<IdentityAccount | null> {
    // 先按企微 ID，找不到再按「账号名等于 userid」（存量账号没有企微 ID 字段，一直靠账号名登录）。
    // 两边都命中时企微 ID 那条排前面。排序键必须写 `is not distinct from` 而不是 `=`：
    // 没有企微 ID 的账号上 `wecom_userid = $2` 是 NULL，而 DESC 的缺省排序是 NULLS FIRST——
    // 用 `=` 时「按账号名回退」的那条反而排到了前面（演练实测踩到）。
    const { rows } = await this.#pool.query<AccountRow>(
      `${ACCOUNT_SELECT}
        where a.tenant_id = $1 and (a.wecom_userid = $2 or a.name = $2)
        order by (a.wecom_userid is not distinct from $2) desc, a.name
        limit 1`,
      [await this.#tenant(), userid],
    )
    return rows[0] ? toAccount(rows[0]) : null
  }

  async listUsers(): Promise<IdentityAccount[]> {
    const { rows } = await this.#pool.query<AccountRow>(
      `${ACCOUNT_SELECT} where a.tenant_id = $1 order by a.name`,
      [await this.#tenant()],
    )
    return rows.map(toAccount)
  }

  async listRoles(): Promise<IdentityRole[]> {
    const { rows } = await this.#pool.query<{ name: string; display_name: string; users: string[] }>(
      `select r.name, r.display_name,
              coalesce((select array_agg(m.account_name order by m.account_name) from platform.account_role m
                         where m.tenant_id = r.tenant_id and m.role_name = r.name), '{}') as users
         from platform.role r
        where r.tenant_id = $1
        order by r.name`,
      [await this.#tenant()],
    )
    // 列名是蛇形、契约是驼峰：在这里换名，别把库的形状漏给调用方
    return rows.map((r) => ({ name: r.name, displayName: r.display_name, users: r.users }))
  }

  async getGrants(): Promise<IdentityGrant[]> {
    const tenantId = await this.#tenant()
    const byCode = new Map<string, IdentityGrant>()
    const rowOf = (code: string): IdentityGrant => {
      let g = byCode.get(code)
      if (g === undefined) {
        g = { code, users: [], roles: [] }
        byCode.set(code, g)
      }
      return g
    }
    const userRows = await this.#pool.query<{ code: string; account_name: string }>(
      'select code, account_name from platform.account_grant where tenant_id = $1 order by code, account_name',
      [tenantId],
    )
    for (const r of userRows.rows) rowOf(r.code).users.push(r.account_name)
    const roleRows = await this.#pool.query<{ code: string; role_name: string }>(
      'select code, role_name from platform.role_grant where tenant_id = $1 order by code, role_name',
      [tenantId],
    )
    for (const r of roleRows.rows) rowOf(r.code).roles.push(r.role_name)
    return [...byCode.keys()].sort().map((code) => byCode.get(code) as IdentityGrant)
  }

  async verifyPassword(username: string, password: string): Promise<{ name: string } | null> {
    const { rows } = await this.#pool.query<{
      name: string
      password_hash: string | null
      is_forbidden: boolean
      is_platform_admin: boolean
    }>(
      `select name, password_hash, is_forbidden, is_platform_admin
         from platform.account where tenant_id = $1 and name = $2`,
      [await this.#tenant(), username],
    )
    const row = rows[0]
    if (row === undefined || !row.is_platform_admin || row.is_forbidden || row.password_hash === null) {
      // 照样跑一次 scrypt：不满足条件与「密码不对」耗时一致
      await verifyPasswordHash(password, DUMMY_HASH)
      return null
    }
    return (await verifyPasswordHash(password, row.password_hash)) ? { name: row.name } : null
  }

  async createUser(input: CreateAccountInput): Promise<void> {
    const name = assertName(input.name)
    const wecomUserId = input.wecomUserId === undefined ? null : input.wecomUserId
    if (wecomUserId !== null && !NAME_RE.test(wecomUserId)) {
      throw new IdentityStoreError('INVALID_INPUT', `企微 ID 不合法：${JSON.stringify(wecomUserId)}`)
    }
    try {
      await this.#pool.query(
        `insert into platform.account(tenant_id, name, display_name, wecom_userid, is_forbidden, created_via)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          await this.#tenant(),
          name,
          (input.displayName ?? '').trim() || name,
          wecomUserId,
          input.isForbidden === true,
          input.via,
        ],
      )
    } catch (err) {
      if (isPgError(err, '23505')) {
        if (pgConstraint(err) === 'account_wecom_uq') {
          throw new IdentityStoreError('WECOM_ID_CONFLICT', `企微 ID 已被占用：${String(wecomUserId)}`)
        }
        throw new IdentityStoreError('ACCOUNT_EXISTS', `账号已存在：${name}`)
      }
      throw err
    }
  }

  async setUserForbidden(name: string, forbidden: boolean): Promise<void> {
    const { rowCount } = await this.#pool.query(
      'update platform.account set is_forbidden = $3, updated_at = now() where tenant_id = $1 and name = $2',
      [await this.#tenant(), name, forbidden],
    )
    if (rowCount === 0) throw new IdentityStoreError('ACCOUNT_NOT_FOUND', `账号不存在：${name}`)
  }

  async deleteUser(name: string): Promise<void> {
    // 成员关系与账号授权由外键级联清理
    const { rowCount } = await this.#pool.query(
      'delete from platform.account where tenant_id = $1 and name = $2',
      [await this.#tenant(), name],
    )
    if (rowCount === 0) throw new IdentityStoreError('ACCOUNT_NOT_FOUND', `账号不存在：${name}`)
  }

  async createRole(input: { name: string; displayName?: string }): Promise<void> {
    if (!ROLE_NAME_RE.test(input.name)) {
      throw new IdentityStoreError('INVALID_INPUT', `角色名不合法：${JSON.stringify(input.name)}`)
    }
    try {
      await this.#pool.query(
        'insert into platform.role(tenant_id, name, display_name) values ($1, $2, $3)',
        [await this.#tenant(), input.name, (input.displayName ?? '').trim() || input.name],
      )
    } catch (err) {
      if (isPgError(err, '23505')) throw new IdentityStoreError('ROLE_EXISTS', `角色已存在：${input.name}`)
      throw err
    }
  }

  async deleteRole(name: string): Promise<void> {
    try {
      const { rowCount } = await this.#pool.query(
        'delete from platform.role where tenant_id = $1 and name = $2',
        [await this.#tenant(), name],
      )
      if (rowCount === 0) throw new IdentityStoreError('ROLE_NOT_FOUND', `角色不存在：${name}`)
    } catch (err) {
      // 外键 restrict：角色还有成员或授权。先放行上面自己抛的 ROLE_NOT_FOUND
      if (err instanceof IdentityStoreError) throw err
      if (isPgError(err, '23503')) {
        throw new IdentityStoreError('ROLE_NOT_EMPTY', `角色还有成员或授权，先摘干净再删：${name}`)
      }
      throw err
    }
  }

  async setRoleMembers(name: string, users: readonly string[]): Promise<void> {
    const tenantId = await this.#tenant()
    const members = [...new Set(users)]
    for (const m of members) {
      if (!NAME_RE.test(m)) {
        throw new IdentityStoreError('INVALID_INPUT', `成员名不合法：${JSON.stringify(m)}`)
      }
    }
    // 整组替换在同一事务里：成员里有不存在的账号时整组回滚，原成员保持不变
    const client = await this.#pool.connect()
    try {
      await client.query('begin')
      const role = await client.query(
        'select 1 from platform.role where tenant_id = $1 and name = $2',
        [tenantId, name],
      )
      if (role.rowCount === 0) throw new IdentityStoreError('ROLE_NOT_FOUND', `角色不存在：${name}`)
      await client.query('delete from platform.account_role where tenant_id = $1 and role_name = $2', [tenantId, name])
      if (members.length > 0) {
        await client.query(
          `insert into platform.account_role(tenant_id, role_name, account_name)
           select $1, $2, unnest($3::text[]) on conflict do nothing`,
          [tenantId, name, members],
        )
      }
      await client.query('commit')
    } catch (err) {
      await client.query('rollback').catch(() => {})
      if (err instanceof IdentityStoreError) throw err
      if (isPgError(err, '23503')) {
        throw new IdentityStoreError('ACCOUNT_NOT_FOUND', `成员里有不存在的账号（角色 ${name}）`)
      }
      throw err
    } finally {
      client.release()
    }
  }

  async grantToUser(code: string, user: string): Promise<void> {
    assertCode(code)
    try {
      await this.#pool.query(
        'insert into platform.account_grant(tenant_id, code, account_name) values ($1, $2, $3) on conflict do nothing',
        [await this.#tenant(), code, user],
      )
    } catch (err) {
      if (isPgError(err, '23503')) throw new IdentityStoreError('ACCOUNT_NOT_FOUND', `账号不存在：${user}`)
      throw err
    }
  }

  async revokeFromUser(code: string, user: string): Promise<void> {
    assertCode(code)
    await this.#pool.query(
      'delete from platform.account_grant where tenant_id = $1 and code = $2 and account_name = $3',
      [await this.#tenant(), code, user],
    )
  }

  async grantToRole(code: string, role: string): Promise<void> {
    assertCode(code)
    try {
      await this.#pool.query(
        'insert into platform.role_grant(tenant_id, code, role_name) values ($1, $2, $3) on conflict do nothing',
        [await this.#tenant(), code, role],
      )
    } catch (err) {
      if (isPgError(err, '23503')) throw new IdentityStoreError('ROLE_NOT_FOUND', `角色不存在：${role}`)
      throw err
    }
  }

  async revokeFromRole(code: string, role: string): Promise<void> {
    assertCode(code)
    await this.#pool.query(
      'delete from platform.role_grant where tenant_id = $1 and code = $2 and role_name = $3',
      [await this.#tenant(), code, role],
    )
  }

  // ── 平台超管专用（不在 IdentityStore 接口里：只有命令调用，ADR §4.4）──

  /** 新建一个平台超管账号。密码只在返回值里出现一次——调用方负责交给运维，不落日志、不进审计 */
  async createPlatformAdmin(input: { name: string; displayName?: string }): Promise<{ name: string; password: string }> {
    const name = assertName(input.name)
    const password = generatePassword()
    try {
      await this.#pool.query(
        `insert into platform.account(tenant_id, name, display_name, is_platform_admin, password_hash, created_via)
         values ($1, $2, $3, true, $4, 'cli')`,
        [await this.#tenant(), name, (input.displayName ?? '').trim() || name, await hashPassword(password)],
      )
    } catch (err) {
      if (isPgError(err, '23505')) throw new IdentityStoreError('ACCOUNT_EXISTS', `账号已存在：${name}`)
      throw err
    }
    return { name, password }
  }

  /** 把一个**现有**账号标为平台超管并生成密码（比如运维自己那个走企微登录的账号） */
  async promotePlatformAdmin(name: string): Promise<{ name: string; password: string }> {
    const password = generatePassword()
    const { rowCount } = await this.#pool.query(
      `update platform.account
          set is_platform_admin = true, password_hash = $3, updated_at = now()
        where tenant_id = $1 and name = $2`,
      [await this.#tenant(), name, await hashPassword(password)],
    )
    if (rowCount === 0) throw new IdentityStoreError('ACCOUNT_NOT_FOUND', `账号不存在：${name}`)
    return { name, password }
  }

  async setPlatformAdminPassword(name: string): Promise<{ name: string; password: string }> {
    const password = generatePassword()
    const { rowCount } = await this.#pool.query(
      `update platform.account
          set password_hash = $3, updated_at = now()
        where tenant_id = $1 and name = $2 and is_platform_admin`,
      [await this.#tenant(), name, await hashPassword(password)],
    )
    if (rowCount === 0) await this.#notAdminOrMissing(name)
    return { name, password }
  }

  /** 撤销超管标记，同时清掉密码（库里要求「有密码必须是超管」） */
  async demotePlatformAdmin(name: string): Promise<void> {
    const { rowCount } = await this.#pool.query(
      `update platform.account
          set is_platform_admin = false, password_hash = null, updated_at = now()
        where tenant_id = $1 and name = $2 and is_platform_admin`,
      [await this.#tenant(), name],
    )
    if (rowCount === 0) await this.#notAdminOrMissing(name)
  }

  /** 「按超管过滤后没更新到任何行」的原因：账号不存在，还是它不是超管 */
  async #notAdminOrMissing(name: string): Promise<never> {
    if ((await this.getUser(name)) === null) {
      throw new IdentityStoreError('ACCOUNT_NOT_FOUND', `账号不存在：${name}`)
    }
    throw new IdentityStoreError('NOT_PLATFORM_ADMIN', `只有平台超管能做这个操作：${name}`)
  }
}
