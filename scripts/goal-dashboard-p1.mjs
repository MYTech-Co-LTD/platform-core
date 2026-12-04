#!/usr/bin/env node
// goal-dashboard-p1.mjs — 目标看板 P1（6 KPI + 品牌 + 战区门店）按期间生成报表实例。
//
// 与 goal-period-report.mjs 同一套写路径（upsertReport/publishVersion）；指标 id 固定为
// `lemeng:goal:monthly_store_breakdown_{total,store}_*`，由模板槽位提供（GOAL_DASHBOARD_VALUES）。
//
// 用法（容器内，有 DATABASE_URL）：
//   pnpm exec tsx scripts/goal-dashboard-p1.mjs            # dry-run
//   pnpm exec tsx scripts/goal-dashboard-p1.mjs --apply    # 真写 + 发布
//   pnpm exec tsx scripts/goal-dashboard-p1.mjs --apply --republish  # 已发布也重发
//
// 退出码：0 成功；1 发布失败；2 缺依赖/异常。
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { GOAL_DASHBOARD_VALUES, compileTemplate, templateById } from '../modules/data/domain/report-templates.ts'
import { getReport, upsertReport } from '../modules/data/domain/report-store.ts'
import { publishVersion } from '../modules/data/domain/report-version.ts'
import { loadAdoptedSources } from './tenant-sources.ts'

export const TEMPLATE_ID = 'goal_dashboard_p1'
export const PUBLISHER = 'goal-dashboard-p1'

/** @param {string} period */
export function dashboardTitle(period) {
  return `目标看板 · ${period}`
}

/** @param {string} period @returns {{mode: 'month', month: string}} */
export function periodSpec(period) {
  return { mode: 'month', month: period }
}

/** @param {any} pool @param {string} org @param {string} title */
async function findReportByTitle(pool, org, title) {
  const { rows } = await pool.query(
    'select id, published_version_id from data.reports where org = $1 and title = $2 limit 1',
    [org, title],
  )
  return rows[0] ?? null
}

/**
 * @param {any} pool @param {string} org @param {string} period
 * @param {{apply: boolean, sources: ReadonlySet<string>|null, republish?: boolean}} opts
 * @returns {Promise<{title: string, status: string, id?: string, detail?: string}>}
 */
export async function ensureDashboardReport(pool, org, period, { apply, sources, republish = false }) {
  const title = dashboardTitle(period)
  const existing = await findReportByTitle(pool, org, title)
  if (existing?.published_version_id != null && !republish) {
    return { title, status: 'skipped-exists-published', id: existing.id }
  }

  const template = templateById(TEMPLATE_ID)
  if (template === undefined) return { title, status: 'publish-failed:TEMPLATE_NOT_FOUND' }
  const compiled = compileTemplate(template, GOAL_DASHBOARD_VALUES)
  if (!compiled.ok) return { title, status: `publish-failed:${compiled.reason}`, detail: JSON.stringify(compiled.keys ?? []) }
  const spec = { ...compiled.spec, period: periodSpec(period) }

  if (!apply) return { title, status: existing ? 'dry-run-publish-existing' : 'dry-run-create', id: existing?.id }

  /** @type {import('../modules/data/domain/report-store.ts').UpsertReportInput} */
  const input = { title, metabaseId: 0, embedParams: {}, requiredScope: null, renderer: 'platform', spec }
  let id = existing?.id ?? null
  if (id === null) {
    id = await upsertReport(pool, org, input, 'create-only')
    if (id === null) return { title, status: 'skipped-exists-published' }
  } else {
    await upsertReport(pool, org, input, 'upsert')
  }
  const row = await getReport(pool, org, id)
  if (row === null) return { title, status: 'publish-failed:NOT_FOUND', id }
  const out = await publishVersion(
    pool, org, id, row.version, PUBLISHER,
    `目标看板 P1 自动生成（${period}）`, sources ?? new Set(),
  )
  return { title, status: out.ok ? 'published' : `publish-failed:${out.reason}`, id, ...(out.ok ? {} : { detail: 'detail' in out ? out.detail : undefined }) }
}

async function main() {
  const apply = process.argv.includes('--apply')
  const republish = process.argv.includes('--republish')
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('goal-dashboard-p1: 缺 DATABASE_URL')
    return 2
  }
  const { Pool } = createRequire(import.meta.url)('pg')
  const pool = new Pool({ connectionString: url })
  let rc = 0
  try {
    const orgs = (await pool.query(
      `select distinct org from goals.goal_period order by org`,
    )).rows
    for (const { org } of orgs) {
      const periods = (await pool.query(
        `select distinct period from goals.goal_period where org = $1 order by period`,
        [org],
      )).rows
      const sources = apply ? await loadAdoptedSources(pool, org) : null
      for (const { period } of periods) {
        const r = await ensureDashboardReport(pool, org, period, { apply, republish, sources })
        console.log(JSON.stringify(r))
        if (String(r.status).startsWith('publish-failed')) rc = 1
      }
    }
  } catch (e) {
    console.error(`goal-dashboard-p1: ${e instanceof Error ? e.message : String(e)}`)
    rc = 2
  } finally {
    await pool.end().catch(() => {})
  }
  console.log(`GOAL_DASHBOARD_P1_DONE mode=${apply ? 'apply' : 'dry-run'} republish=${republish} rc=${rc}`)
  return rc
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(await main())
}
