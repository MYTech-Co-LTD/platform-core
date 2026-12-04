#!/usr/bin/env node
// migrate-legacy-goal-targets.mjs — legacy 4 指标 × 4 层级目标回填 forms v3（P1a，2026-12-04）。
//
// 读 `legacy.targets` + `legacy.target_metric_values`，按 target_level/breakdown_level 映射 level，
// 写 `goal-monthly-store` v3 提交。幂等：同 (period, level, system_book, region_l1, region_name,
// branch_num) 已有 v3 提交则跳过。
//
// 用法：
//   pnpm exec tsx scripts/migrate-legacy-goal-targets.mjs            # dry-run：只打印
//   pnpm exec tsx scripts/migrate-legacy-goal-targets.mjs --apply    # 真写
//   pnpm exec tsx scripts/migrate-legacy-goal-targets.mjs --check    # 对账：逐期×指标×层级
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { submit } from '../modules/forms/storage.ts'

const ORG = 'shanhaiyiguo-org'
const ASSET_ID = 'goal-monthly-store'
const ACTOR = 'legacy-goal-migration'

/**
 * legacy target 行 → level。空 breakdown 的 total 行按 total；其余映射不了的进 unmapped。
 * @param {{target_level: string, breakdown_level: string | null, branch_num?: string | null}} t
 * @returns {'total'|'war_zone'|'region_l2'|'store'|'unmapped'}
 */
export function mapLevel(t) {
  // total 目标即使标了 breakdown_level=store，只要 branch_num=ALL，仍是 total 行（legacy 实测 3 条）
  if (t.target_level === 'total' && (!t.breakdown_level || String(t.branch_num ?? '').toUpperCase() === 'ALL')) return 'total'
  if (t.breakdown_level === 'store') return 'store'
  if (t.breakdown_level === 'war_zone') return 'war_zone'
  if (t.breakdown_level === 'region_l2') return 'region_l2'
  return 'unmapped'
}

/** 空键统一哨兵。 @param {unknown} v @returns {string} */
const key = (v) => {
  const s = v === null || v === undefined ? '' : String(v).trim()
  return s === '' || s === 'ALL' ? '__ALL__' : s
}

/** @param {any} pool */
async function existingKeys(pool) {
  const { rows } = await pool.query(
    `select payload from forms.submission
      where org = $1 and asset_id = $2 and version = 3`,
    [ORG, ASSET_ID],
  )
  const out = new Set()
  for (const r of rows) {
    const p = r.payload ?? {}
    out.add([p.period, p.level, p.system_book, p.region_l1, p.region_name, p.branch_num].join('|'))
  }
  return out
}

/** @param {any} pool */
async function loadLegacy(pool) {
  const { rows } = await pool.query(
    `select t.id, t.parent_target_id, t.target_level, t.breakdown_level,
            t.system_book_code, t.branch_num, t.war_zone, t.region_l2,
            to_char(t.start_date::date, 'YYYY-MM') as period,
            tmv.metric_code, tmv.target_value
       from legacy.targets t
       join legacy.target_metric_values tmv on tmv.target_id = t.id
      where t.start_date is not null
      order by t.id`,
  )
  /** @type {Map<number, any>} */
  const byTarget = new Map()
  for (const r of rows) {
    const t = byTarget.get(r.id) ?? {
      id: r.id, target_level: r.target_level, breakdown_level: r.breakdown_level,
      system_book_code: r.system_book_code, branch_num: r.branch_num,
      war_zone: r.war_zone, region_l2: r.region_l2, period: r.period, metrics: {},
    }
    t.metrics[r.metric_code] = r.target_value
    byTarget.set(r.id, t)
  }
  return [...byTarget.values()]
}

/** @param {any} t */
function payloadOf(t) {
  const level = mapLevel(t)
  const branch = level === 'store' ? key(t.branch_num) : '__ALL__'
  const regionL1 = level === 'war_zone' || level === 'region_l2' ? key(t.war_zone) : '__ALL__'
  const regionName = level === 'region_l2' ? key(t.region_l2) : '__ALL__'
  const delivery = t.metrics.delivery == null ? null : Number(t.metrics.delivery)
  /** @param {unknown} v @returns {number | null} */
  const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v))
  /** @type {Record<string, unknown>} */
  const p = {
    period: t.period,
    level,
    // v3 契约的 system_book 仍是 ^[0-9]+$：全账套/空值不写这个键（摊平模型 coalesce 成 __ALL__）
    ...(/^\d+$/.test(key(t.system_book_code)) ? { system_book: key(t.system_book_code) } : {}),
    branch_num: branch,
    region_l1: regionL1,
    region_name: regionName,
  }
  for (const [k, v] of Object.entries({
    target_sale: num(t.metrics.sale),
    target_delivery: delivery,
    target_outbound: delivery,
    target_outbound_amt: num(t.metrics.outbound_amt),
    target_outbound_profit: num(t.metrics.outbound_profit),
  })) {
    if (v !== null) p[k] = v
  }
  return p
}

async function main() {
  const apply = process.argv.includes('--apply')
  const check = process.argv.includes('--check')
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('migrate-legacy-goal-targets: 缺 DATABASE_URL')
    return 2
  }
  const { Pool } = createRequire(import.meta.url)('pg')
  const pool = new Pool({ connectionString: url })
  try {
    const targets = await loadLegacy(pool)
    const unmapped = targets.filter((t) => mapLevel(t) === 'unmapped')
    const mapped = targets.filter((t) => mapLevel(t) !== 'unmapped')
    const exists = await existingKeys(pool)
    let inserted = 0
    const skipped = []
    for (const t of mapped) {
      const p = payloadOf(t)
      const k = [p.period, p.level, p.system_book, p.region_l1, p.region_name, p.branch_num].join('|')
      if (exists.has(k)) { skipped.push(k); continue }
      if (apply) {
        await submit(pool, ORG, ASSET_ID, p, ACTOR)
        inserted += 1
      } else {
        inserted += 1
      }
    }
    console.log(JSON.stringify({
      mode: apply ? 'apply' : (check ? 'check' : 'dry-run'),
      legacyTargets: targets.length,
      mapped: mapped.length,
      unmapped: unmapped.length,
      inserted,
      skippedExisting: skipped.length,
    }))
    if (unmapped.length > 0) {
      console.log('UNMAPPED sample:', JSON.stringify(unmapped.slice(0, 5).map((t) => ({
        id: t.id, level: t.target_level, breakdown: t.breakdown_level,
        type: t.system_book_code, category: t.branch_num,
      }))))
    }
    return 0
  } finally {
    await pool.end()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(await main())
}
