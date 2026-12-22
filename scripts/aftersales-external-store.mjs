#!/usr/bin/env node
// aftersales-external-store.mjs — 把 3120 的批发客户登记为售后的提报主体（外部客户门店）。
//
// 设计：docs/superpowers/specs/2026-12-18-aftersales-external-customer-store-design.md（#3313）
//
// 为什么需要它：山海有两家客户是**独立账套**的使用者——不是 3120/64188 的分支机构，只是
// 3120 的批发客户。售后的「门店」只认门店维 ⇒ 它们搜不到门店、批发出库单也因「客户挂不到
// 门店」不进取价面。数据都在湖里（不需要新采集管线），缺的只是「这家客户算一个提报主体」的身份。
//
// 做的事（幂等，可重跑）：往 `data.client_store_override` 写一行——store_code 不在门店维、
// 带 store_name 的行 = 一个外部客户门店；发布脚本本来就先查这张表 ⇒ 下一轮 publish_dims
// 它的批发出库单就进面。售后读的是 `data.v_aftersales_store`（门店维 ∪ 这些行）。
//
// 用法（平台 server 容器里跑，DATABASE_URL 在手）：
//   node scripts/aftersales-external-store.mjs list <org>
//   node scripts/aftersales-external-store.mjs upsert <org> --client-fid <客户号> --name <登记名> [--code <编码>]
//     · 编码缺省 = X + 客户号（稳定、唯一、不会和门店维编码相撞）
//     · 写 platform.audit（actor = cli:aftersales-external-store）；重跑无变化 ⇒ 不写审计
//   登记 ≠ 生效：取价面要等下一轮 data.publish_dims（或手动跑一轮）。list 的 face_rows 就是
//   「进面了没有」——0 表示还没发布。
//
// 为什么是 CLI 不是迁移种子里写死：仓内没有把租户字面量写进迁移的先例；租户级运维数据
// 一律走 CLI + 审计（scripts/platform-admin.mjs 同形）。没有管理界面（YAGNI，目前只有两家）。
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export const SCRIPT_NAME = 'aftersales-external-store'
const ACTOR = `cli:${SCRIPT_NAME}`
/** 外部客户编码前缀。门店维编码没有以 X + 15 位客户号开头的，不会相撞。 */
export const DEFAULT_CODE_PREFIX = 'X'
/** 与各处门店编码校验同形（字母/数字/_/-，1–64 位；中文编码也合法） */
const STORE_CODE_RE = /^[\p{L}\p{N}_-]{1,64}$/u

const USAGE = `用法: ${SCRIPT_NAME}.mjs <command> …
  list <org>
      列出已登记的外部客户（含取价面行数 / 最近业务日：0 行 = 还没发布）
  upsert <org> --client-fid <客户号> --name <登记名> [--code <编码>]
      登记为外部客户门店（幂等）。编码缺省 = ${DEFAULT_CODE_PREFIX} + 客户号；
      登记后需跑一轮 data.publish_dims，它的批发出库单才进取价面`

/**
 * 缺省编码：X + 客户号（如 X003120990000250）。
 * @param {string} clientFid
 * @returns {string}
 */
export function defaultCode(clientFid) {
  return `${DEFAULT_CODE_PREFIX}${clientFid}`
}

/** 本脚本只用到的 pg.Pool 面（不 import pg 的类型：它不是根依赖，scripts 的 tsconfig 解析不到）
 * @typedef {{ query: (sql: string, params?: any[]) => Promise<any>, connect: () => Promise<any> }} DbPool */
/** @typedef {{ command: 'help' }} HelpArgs */
/** @typedef {{ command: 'error', message: string }} ErrorArgs */
/** @typedef {{ command: 'list', org: string }} ListArgs */
/** @typedef {{ command: 'upsert', org: string, clientFid: string, name: string, code: string }} UpsertArgs */

/**
 * 解析命令行。返回 `{ command: 'help' | 'error' | 'list' | 'upsert', … }`；
 * `error` 时带 `message`（一句能照着改的话）。不抛——CLI 的参数错误是正常路径。
 * `code` 没给时是空串，缺省值在 main 里用 `defaultCode` 补（纯函数不替调用方做决定）。
 * @param {string[]} argv
 * @returns {HelpArgs | ErrorArgs | ListArgs | UpsertArgs}
 */
export function parseArgs(argv) {
  const [cmd, ...rest] = argv
  if (cmd === undefined || cmd === '-h' || cmd === '--help' || cmd === 'help') return { command: 'help' }
  if (cmd === 'list') {
    if (rest.length !== 1 || rest[0].startsWith('-')) {
      return { command: 'error', message: '用法: list <org>（只收一个参数：租户 org）' }
    }
    return { command: 'list', org: rest[0] }
  }
  if (cmd === 'upsert') {
    const org = rest[0] !== undefined && !rest[0].startsWith('-') ? rest[0] : ''
    const flags = rest.slice(org === '' ? 0 : 1)
    const known = ['--client-fid', '--name', '--code']
    for (let i = 0; i < flags.length; i += 2) {
      if (!known.includes(flags[i])) {
        return { command: 'error', message: `认不出的参数 ${flags[i] ?? ''}（只收 --client-fid / --name / --code）` }
      }
    }
    /** @param {string} name */
    const get = (name) => {
      const i = flags.indexOf(`--${name}`)
      return i >= 0 ? (flags[i + 1] ?? '') : ''
    }
    if (org === '') return { command: 'error', message: '用法: upsert <org> --client-fid … --name …（缺租户 org）' }
    const clientFid = get('client-fid')
    const name = get('name')
    const missing = [clientFid === '' ? '--client-fid' : '', name === '' ? '--name' : ''].filter(Boolean)
    if (missing.length > 0) {
      return {
        command: 'error',
        message: `缺 ${missing.join(' / ')}；用法: upsert <org> --client-fid <客户号> --name <登记名> [--code <编码>]`,
      }
    }
    return { command: 'upsert', org, clientFid, name, code: get('code') }
  }
  return { command: 'error', message: `认不出的命令「${cmd}」（只收 list / upsert）` }
}

/**
 * 登记前的纯校验（不查库）。返回错误文案数组，空数组 = 通过。
 * @param {{ org: string, clientFid: string, name: string, code: string }} reg
 * @returns {string[]}
 */
export function validateRegistration(reg) {
  const errors = []
  if (reg.org.trim() === '') errors.push('缺租户 org')
  if (reg.clientFid.trim() === '') errors.push('--client-fid 不能为空（3120 客户档案里的客户号）')
  if (reg.name.trim() === '') errors.push('--name 不能为空（它是门店搜索里显示的名字）')
  if (!STORE_CODE_RE.test(reg.code)) {
    errors.push(`编码「${reg.code}」不合法：只允许字母/数字/_/-，1–64 位`)
  }
  return errors
}

/**
 * 登记一家外部客户（幂等）。同一事务里：校验编码不撞门店维 / 不撞别的客户 → upsert → 写审计。
 *
 * 撞门店维要拒绝：那是「普通对照」的语义（客户挂到一家已有门店），行不该带名字；
 * 放过去会让同一个编码在 `data.v_aftersales_store` 里既是门店又是外部客户（视图已去重，
 * 但登记名会被静默丢掉——不如在这里说清楚）。
 *
 * @param {DbPool} pool
 * @param {{ org: string, clientFid: string, name: string, code: string }} reg
 * @returns {Promise<{ action: 'inserted' | 'unchanged' | 'renamed' | 'recoded' | 'reenabled', code: string }>}
 */
export async function upsertExternalStore(pool, reg) {
  const errors = validateRegistration(reg)
  if (errors.length > 0) throw new Error(errors.join('；'))
  const name = reg.name.trim()
  const client = await pool.connect()
  try {
    await client.query('begin')
    const cur = await client.query(
      `select store_code, store_name, enable from data.client_store_override
        where org = $1 and client_fid = $2 for update`, [reg.org, reg.clientFid])
    // 编码撞门店维（canonical key 或源侧裸编码，后者 #3321）：已有分支门店不能被登记成外部客户
    const branch = await client.query(
      'select 1 from data.dim_branch where org = $1 and (code = $2 or branch_code = $2)', [reg.org, reg.code])
    if (branch.rowCount > 0) {
      throw new Error(
        `编码 ${reg.code} 是门店维里已有的编码——这家客户应该登记成「普通对照」（挂到那家门店），不能当外部客户`)
    }
    // 一个编码只能是一家：别的客户（普通对照或外部客户）占着也不行
    const taken = await client.query(
      `select client_fid from data.client_store_override
        where org = $1 and store_code = $2 and client_fid <> $3`, [reg.org, reg.code, reg.clientFid])
    if (taken.rows[0]) {
      throw new Error(`编码 ${reg.code} 已被客户 ${taken.rows[0].client_fid} 占用（一个编码只能是一家）`)
    }

    const before = cur.rows[0]
      ? { code: cur.rows[0].store_code, name: cur.rows[0].store_name, enable: cur.rows[0].enable }
      : null
    /** @type {'inserted' | 'renamed' | 'recoded' | 'reenabled' | 'unchanged'} */
    let action = 'inserted'
    if (before) {
      if (before.code !== reg.code) action = 'recoded'
      else if (before.name !== name) action = 'renamed'
      else if (before.enable !== true) action = 'reenabled'
      else action = 'unchanged'
    }
    if (action !== 'unchanged') {
      await client.query(
        `insert into data.client_store_override(org, client_fid, store_code, store_name, enable)
         values ($1, $2, $3, $4, true)
         on conflict (org, client_fid) do update
            set store_code = excluded.store_code, store_name = excluded.store_name, enable = true`,
        [reg.org, reg.clientFid, reg.code, name])
      await client.query(
        `insert into platform.audit(tenant_id, actor, action, detail) values (null, $1, $2, $3::jsonb)`,
        [ACTOR, 'aftersales.external_store.upsert',
          JSON.stringify({ org: reg.org, clientFid: reg.clientFid, code: reg.code, name, before, action })])
    }
    await client.query('commit')
    return { action, code: reg.code }
  } catch (err) {
    await client.query('rollback').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/**
 * 已登记的外部客户 + 它在取价面里的批发出库行数 / 最近业务日。
 * `faceRows = 0` = 还没发布（登记 ≠ 生效）。按编码走索引，不做全表聚合。
 * @param {DbPool} pool
 * @param {string} org
 * @returns {Promise<Array<{ clientFid: string, code: string, name: string, enable: boolean, faceRows: number, faceLastBizday: string | null }>>}
 */
export async function listExternalStores(pool, org) {
  const res = await pool.query(
    `select o.client_fid, o.store_code, o.store_name, o.enable,
            f.n as face_rows, f.last_day as face_last_bizday
       from data.client_store_override o
       left join lateral (
         select count(*)::int as n, max(order_bizday)::text as last_day
           from data.dim_settlement_order_line
          where org = o.org and store_code = o.store_code and source = 'wholesale'
       ) f on true
      where o.org = $1 and o.store_name <> ''
      order by o.store_name, o.client_fid`, [org])
  const rows = /** @type {any[]} */ (res.rows)
  return rows.map((r) => ({
    clientFid: r.client_fid, code: r.store_code, name: r.store_name, enable: r.enable,
    faceRows: r.face_rows, faceLastBizday: r.face_last_bizday,
  }))
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.command === 'help') {
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  if (args.command === 'error') {
    console.error(`${args.message}\n\n${USAGE}`)
    process.exitCode = 2
    return
  }
  if (!process.env.DATABASE_URL) {
    console.error('缺 DATABASE_URL（在平台 server 容器里跑：DATABASE_URL=… pnpm exec tsx scripts/aftersales-external-store.mjs …）')
    process.exitCode = 2
    return
  }
  // pg 不是根依赖：从 data 模块解析（与 backfill-ticket-brand.mjs 同一个绕法）。
  const require = createRequire(new URL('../modules/data/package.json', import.meta.url))
  const { Pool } = /** @type {any} */ (require)('pg')
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  try {
    if (args.command === 'list') {
      const rows = await listExternalStores(pool, args.org)
      if (rows.length === 0) {
        console.log(`${args.org}: 没有登记过的外部客户`)
        return
      }
      for (const r of rows) {
        console.log(
          `${r.enable ? '' : '[停用] '}${r.name}\t编码=${r.code}\t客户号=${r.clientFid}\t` +
          `取价面 WO 行=${r.faceRows}（最近业务日 ${r.faceLastBizday ?? '—'}）${r.faceRows === 0 ? '  ← 还没发布：跑一轮 data.publish_dims' : ''}`)
      }
      return
    }
    const reg = { org: args.org, clientFid: args.clientFid, name: args.name, code: args.code || defaultCode(args.clientFid) }
    const out = await upsertExternalStore(pool, reg)
    console.log(
      `${out.action === 'inserted' ? '已登记' : out.action === 'unchanged' ? '无变化' : '已更新'}：${reg.name}（${reg.org}）` +
      ` 编码=${out.code} 客户号=${reg.clientFid} [${out.action}]`)
    console.log('提醒：取价面要等下一轮 data.publish_dims（或手动跑一轮）才带上它的批发出库单；之后门店端即可登记、提单。')
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  } finally {
    await pool.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
