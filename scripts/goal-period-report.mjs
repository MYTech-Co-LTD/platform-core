#!/usr/bin/env node
// goal-period-report.mjs — 目标期报表实例生成（F1.2，D13）。
//
// 语义：目标方案（goals.goal_scheme，已发布）× 目标期（goals.goal_period）→
// 用同一张 `goal_achievement` 模板生成该期的一张报表实例（period=YYYY-MM）。
// **不按周期复制模板/指标**；新期只是新实例。
//
// 用法（容器内，有 DATABASE_URL）：
//   pnpm exec tsx scripts/goal-period-report.mjs            # 默认 dry-run：只打印计划，不写库
//   pnpm exec tsx scripts/goal-period-report.mjs --apply    # 真写（create-only + 发布）
//   pnpm exec tsx scripts/goal-period-report.mjs --apply --republish   # 已发布实例也按当前模板再发一版
//   ... --apply --template goal_dashboard_p1   # P1b 新看板（目标看板 · <period>；调度任务用这条）
//
// 退出码：0 = 成功（含已存在跳过）；1 = 有报表发布失败；2 = 缺依赖/参数/异常。
//
// 设计边界：
//   · 报表写路径走平台自己的 `upsertReport` / `publishVersion`（不直插 data.reports）；
//   · 指标 id 按方案的 actuals 源段 + 约定 `<源>:goal:<scheme>_<metricKey>_{rate,pace}` 推导；
//     推导不出/指标不存在 ⇒ 发布 lint 会拒，脚本报 publish-failed（不静默）；
//   · 同一 (org, 标题) create-only：已发布跳过，已有未发布则就地发布（幂等）。
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { GOAL_DASHBOARD_VALUES, compileTemplate, templateById } from '../modules/data/domain/report-templates.ts'
import { getReport, upsertReport } from '../modules/data/domain/report-store.ts'
import { publishVersion } from '../modules/data/domain/report-version.ts'
import { loadAdoptedSources } from './tenant-sources.ts'
import { copyAssetAccess } from '../modules/data/domain/asset-auth.ts'

export const TEMPLATE_ID = 'goal_achievement'
export const ALL_TEMPLATE_ID = 'goal_achievement_all'
/**
 * P1b 新看板模板（目标看板 · <period>）。指标是方案无关的固定 id，
 * 因此期实例只按期区分，不再按 scheme 拼 rate/pace。
 */
export const DASHBOARD_TEMPLATE_ID = 'goal_dashboard_p1'

/**
 * 多账套方案用 ALL 模板（门店表带 system_book），单账套沿用原模板。
 * @param {{ dimensions?: string[] }} scheme
 */
export function templateIdForScheme(scheme) {
  return Array.isArray(scheme.dimensions) && scheme.dimensions.includes('system_book')
    ? ALL_TEMPLATE_ID
    : TEMPLATE_ID
}
export const PUBLISHER = 'goal-period-report'

/**
 * 方案 → 指标 id 约定。
 * @param {{ key: string, actuals: Record<string, string> }} scheme
 */
export function metricIdsForScheme(scheme) {
  const keys = Object.keys(scheme.actuals ?? {})
  if (keys.length === 0) throw new Error(`${scheme.key}: actuals 为空`)
  const first = scheme.actuals[keys[0]]
  const source = String(first).split(':')[0]
  if (!source) throw new Error(`${scheme.key}: actuals 指标 id 取不到源段`)
  /** @param {string} metricKey */
  const rate = (metricKey) => `${source}:goal:${scheme.key}_${metricKey}_rate`
  /** @param {string} metricKey */
  const pace = (metricKey) => `${source}:goal:${scheme.key}_${metricKey}_pace`
  return { keys, source, rate, pace }
}

/**
 * 模板槽位 → 指标 id。sale 优先；没有 sale 时用第一个 metricKey。
 * @param {{ key: string, actuals: Record<string, string> }} scheme
 * @returns {Record<string, string>}
 */
export function templateValuesForScheme(scheme) {
  const { keys, rate, pace } = metricIdsForScheme(scheme)
  const primary = keys.includes('sale') ? 'sale' : keys[0]
  /** @type {Record<string, string>} */
  const values = {
    achievement: rate(primary),
    progress: pace(primary),
    sale_rate: rate(primary),
    pace: pace(primary),
    rhythm: rate(primary),
  }
  if (keys.includes('outbound')) values.outbound_rate = rate('outbound')
  return values
}

/** @param {{ label: string }} scheme @param {string} period */
export function reportTitle(scheme, period) {
  return `目标达成 · ${scheme.label} · ${period}`
}

/**
 * 严格早于 `period` 的最近一期（新期看板继承「谁能看」的来源）；没有更早的期 ⇒ null。
 * @param {readonly string[]} periods
 * @param {string} period
 * @returns {string | null}
 */
export function latestPriorPeriod(periods, period) {
  let best = null
  for (const p of periods) if (p < period && (best === null || p > best)) best = p
  return best
}

/** 换装前（2026-12-16 之前）目标看板实例的标题：既有实例还叫这个名字，查找时兜底用。 @param {string} period */
export function legacyDashboardTitle(period) {
  return `目标看板 · ${period}`
}

/**
 * 目标看板实例标题：`<月>月经营指标`（对齐 data-analysis；2026-12-17 人裁：按老系统，不读方案 label——
 * 生产方案 label 是「门店月度销售目标」，读它得不到「11月经营指标」）。
 * @param {string} period
 */
export function dashboardTitle(period) {
  return `${Number(period.slice(5))}月经营指标`
}

/**
 * 期实例的模板与标题：显式 `--template goal_dashboard_p1` 走新看板；
 * 其余沿用按 scheme 推导的旧模板（回滚路径）。
 * @param {{ label: string, dimensions?: string[] }} scheme
 * @param {string} period
 * @param {string | undefined} templateId
 */
export function resolveInstance(scheme, period, templateId) {
  if (templateId === DASHBOARD_TEMPLATE_ID) {
    return { templateId: DASHBOARD_TEMPLATE_ID, title: dashboardTitle(period) }
  }
  const resolved = templateId === TEMPLATE_ID || templateId === ALL_TEMPLATE_ID
    ? templateId
    : templateIdForScheme(scheme)
  return { templateId: resolved, title: reportTitle(scheme, period) }
}

/**
 * 模板槽位取值：新看板是固定指标 id；旧模板按 scheme 推导。
 * @param {string} templateId
 * @param {{ key: string, actuals: Record<string, string> }} scheme
 */
export function slotValuesFor(templateId, scheme) {
  return templateId === DASHBOARD_TEMPLATE_ID ? GOAL_DASHBOARD_VALUES : templateValuesForScheme(scheme)
}

/**
 * 期（YYYY-MM）→ ReportSpec 的 period 参数。
 * @param {string} period
 * @returns {{ mode: 'month', month: string }}
 */
export function periodSpec(period) {
  return { mode: 'month', month: period }
}

/**
 * 按标题找既有登记行。
 * @param {any} pool @param {string} org @param {string} title
 * @returns {Promise<{id: string, published_version_id: string|null}|null>}
 */
async function findReportByTitle(pool, org, title) {
  const { rows } = await pool.query(
    'select id, published_version_id from data.reports where org = $1 and title = $2 limit 1',
    [org, title],
  )
  return rows[0] ?? null
}

/**
 * 按「目标期 → 报表」的挂接找既有实例（P4-1 起）：标题规则变过（`目标看板 · <期>` → `<月>月<方案名>`），
 * 只按标题找会把既有实例认成「不存在」而新建第二张。挂接在 goal_period.report_id（linkPeriodReport 写）。
 * @param {any} pool
 * @param {string} org
 * @param {string} schemeKey
 * @param {string} period
 */
async function findLinkedReport(pool, org, schemeKey, period) {
  const { rows } = await pool.query(
    `select r.id, r.published_version_id
       from goals.goal_period p
       join data.reports r on r.id = p.report_id
      where p.org = $1 and p.scheme_key = $2 and p.period = $3 and p.report_id is not null
      limit 1`,
    [org, schemeKey, period],
  )
  return rows[0] ?? null
}

/**
 * 把挂接的既有实例按 id 改到新标题（P4-1：标题规则变过，实例 id 不变）。
 * 唯一约束是 (org, title)：新标题被**别的**报表占着 ⇒ 返回 `title_taken`，由调用方报错、不新建第二张。
 * 已经是这个标题 ⇒ 不动。
 * @param {any} pool @param {string} org @param {string} id @param {string} title
 * @returns {Promise<'ok' | 'title_taken'>}
 */
export async function retitleLinkedReport(pool, org, id, title) {
  const hit = await pool.query('select id from data.reports where org = $1 and title = $2 limit 1', [org, title])
  const row = hit.rows[0]
  if (row !== undefined) return row.id === id ? 'ok' : 'title_taken'
  await pool.query('update data.reports set title = $3 where org = $1 and id = $2', [org, id, title])
  return 'ok'
}

/**
 * `--period <YYYY-MM>`：只处理指名的期（先重发已封版的期验收新样子、再发当月）；不给就全处理。
 * @param {string | undefined} wanted
 * @param {string} period
 */
export function wantPeriod(wanted, period) {
  return wanted === undefined || wanted === period
}

/**
 * 把报表实例 id 写回目标期（控制面字段；报表本体仍在 data）。
 * 幂等：同一期重复跑写同一个 id。
 * @param {any} pool
 * @param {string} org
 * @param {string} schemeKey
 * @param {string} period
 * @param {string} reportId
 */
export async function linkPeriodReport(pool, org, schemeKey, period, reportId) {
  await pool.query(
    `update goals.goal_period set report_id = $4
      where org = $1 and scheme_key = $2 and period = $3`,
    [org, schemeKey, period, reportId],
  )
}

/**
 * 幂等生成一张期报表。
 * @param {any} pool
 * @param {{org: string, key: string, label: string, dimensions?: string[], actuals: Record<string, string>}} scheme
 * @param {string} period
 * @param {{apply: boolean, sources: ReadonlySet<string>|null, republish?: boolean, templateId?: string}} opts
 *   `republish`：已发布的实例也按当前模板重写 spec 并再发布一版（模板/语义升级用；缺省不动已发布）。
 *   `templateId`：缺省按 scheme 推导旧模板；`goal_dashboard_p1` 走目标看板（标题 = `<月>月<方案名>`、槽位固定）。
 * @returns {Promise<{title: string, status: string, id?: string, detail?: string}>}
 */
export async function ensurePeriodReport(pool, scheme, period, { apply, sources, republish = false, templateId }) {
  const instance = resolveInstance(scheme, period, templateId)
  const title = instance.title
  // 目标看板：先按挂接找，再按新标题、旧标题兜底；其余模板照旧只按标题找。
  const existing = instance.templateId === DASHBOARD_TEMPLATE_ID
    ? (await findLinkedReport(pool, scheme.org, scheme.key, period))
      ?? (await findReportByTitle(pool, scheme.org, title))
      ?? (await findReportByTitle(pool, scheme.org, legacyDashboardTitle(period)))
    : await findReportByTitle(pool, scheme.org, title)
  if (existing?.published_version_id != null && !republish) {
    if (apply) await linkPeriodReport(pool, scheme.org, scheme.key, period, existing.id)
    return { title, status: 'skipped-exists-published', id: existing.id }
  }

  const template = templateById(instance.templateId)
  if (template === undefined) return { title, status: 'publish-failed:TEMPLATE_NOT_FOUND' }
  const compiled = compileTemplate(template, slotValuesFor(instance.templateId, scheme))
  if (!compiled.ok) return { title, status: `publish-failed:${compiled.reason}`, detail: JSON.stringify(compiled.keys ?? []) }
  const spec = { ...compiled.spec, period: periodSpec(period) }

  if (!apply) return { title, status: existing ? 'dry-run-publish-existing' : 'dry-run-create', id: existing?.id }

  /** @type {import('../modules/data/domain/report-store.ts').UpsertReportInput} */
  const input = {
    title,
    metabaseId: 0,
    embedParams: {},
    requiredScope: null,
    renderer: 'platform',
    spec,
  }
  let id = existing?.id ?? null
  /** 本轮是否**新建**了登记行——只有新建的实例才继承「谁能看」（既有实例的授权是人管过的，不覆盖）。 */
  const createdNew = id === null
  if (id === null) {
    id = await upsertReport(pool, scheme.org, input, 'create-only')
    if (id === null) return { title, status: 'skipped-exists-published' }
  } else {
    // 已有但未发布 / 显式 republish：用当前模板重写 spec（否则旧草稿里过期的面板形状会一直
    // 发布失败 / 已发布实例永远停在旧模板），再发布。
    // ⚠️ upsertReport 的冲突键是 (org, title)：标题规则变了（`目标看板 · <期>` → `<月>月<方案名>`）时
    // 直接 upsert 会**按新标题新建一行**而不是更新既有实例（2026-12-16 实跑踩到：多出一张未发布草稿）。
    // 所以先把挂接的实例按 id 改到新标题，再 upsert（此时按标题命中的就是它）。
    const retitled = await retitleLinkedReport(pool, scheme.org, existing.id, title)
    if (retitled === 'title_taken') return { title, status: 'publish-failed:TITLE_TAKEN', id: existing.id }
    const upsertedId = await upsertReport(pool, scheme.org, input, 'upsert')
    if (upsertedId !== existing.id) return { title, status: 'publish-failed:UPSERT_ID_MISMATCH', id: existing.id }
  }
  const row = await getReport(pool, scheme.org, id)
  if (row === null) return { title, status: 'publish-failed:NOT_FOUND', id }
  const out = await publishVersion(
    pool, scheme.org, id, row.version, PUBLISHER,
    `目标期报表自动生成（${period}）`, sources ?? new Set(),
  )
  if (!out.ok) {
    return { title, status: `publish-failed:${out.reason}`, id, ...('detail' in out ? { detail: out.detail } : {}) }
  }
  await linkPeriodReport(pool, scheme.org, scheme.key, period, id)
  // 新建的看板实例继承「谁能看」（2026-12-05 业务裁决：毛利面板指定成员可见）：
  // 来源 = 本租户里**最近一期**已挂看板的期；没有任何更早的期（首个实例）⇒ 保持创建时的可见面，
  // 并在结果里显式标出 `access:first-instance`（由管理员收口一次，之后各期自动继承）。
  let access = 'kept'
  if (createdNew && instance.templateId === DASHBOARD_TEMPLATE_ID) {
    const prior = await pool.query(
      `select p.report_id, p.period from goals.goal_period p
        where p.org = $1 and p.report_id is not null and p.period < $2
        order by p.period desc limit 1`,
      [scheme.org, period],
    )
    const source = prior.rows[0]
    if (source === undefined) {
      access = 'first-instance'
    } else {
      const src = await getReport(pool, scheme.org, String(source.report_id))
      if (src !== null) {
        const copied = await copyAssetAccess(
          pool, scheme.org, { id: src.id, visibility: src.visibility }, id, PUBLISHER,
        )
        access = `inherited:${copied.visibility}:${String(source.period)}`
      }
    }
  }
  return { title, status: 'published', id, ...(access === 'kept' ? {} : { access }) }
}

/**
 * 取 `--flag value` 的值；缺省 undefined。
 * @param {string} flag
 */
function argValue(flag) {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
}

async function main() {
  const apply = process.argv.includes('--apply')
  const republish = process.argv.includes('--republish')
  const templateId = argValue('--template')
  const period = argValue('--period')
  if (period !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    console.error(`goal-period-report: --period 要是 YYYY-MM，收到 ${period}`)
    return 2
  }
  if (templateId !== undefined && ![TEMPLATE_ID, ALL_TEMPLATE_ID, DASHBOARD_TEMPLATE_ID].includes(templateId)) {
    console.error(`goal-period-report: 未知模板 ${templateId}`)
    return 2
  }
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('goal-period-report: 缺 DATABASE_URL')
    return 2
  }
  const { Pool } = createRequire(import.meta.url)('pg')
  const pool = new Pool({ connectionString: url })
  let rc = 0
  try {
    const schemes = (await pool.query(
      `select distinct on (org, key) org, key, version, label, dimensions, actuals
         from goals.goal_scheme
        where status = 'published'
        order by org, key, version desc`,
    )).rows
    const periods = (await pool.query(
      `select org, scheme_key, period from goals.goal_period
        where state in ('open','closed') order by org, scheme_key, period`,
    )).rows
    const sourcesByOrg = new Map()
    for (const scheme of schemes) {
      const rows = /** @type {Array<{org: string, scheme_key: string, period: string}>} */ (periods)
        .filter((p) => p.org === scheme.org && p.scheme_key === scheme.key)
      if (rows.length === 0) continue
      if (apply && !sourcesByOrg.has(scheme.org)) {
        sourcesByOrg.set(scheme.org, await loadAdoptedSources(pool, scheme.org))
      }
      for (const p of rows) {
        if (!wantPeriod(period, p.period)) continue
        const r = await ensurePeriodReport(pool, scheme, p.period, {
          apply, republish, templateId, sources: sourcesByOrg.get(scheme.org) ?? null,
        })
        console.log(JSON.stringify(r))
        if (String(r.status).startsWith('publish-failed')) rc = 1
      }
    }
  } catch (e) {
    console.error(`goal-period-report: ${e instanceof Error ? e.message : String(e)}`)
    rc = 2
  } finally {
    await pool.end().catch(() => {})
  }
  console.log(`GOAL_PERIOD_REPORT_DONE mode=${apply ? 'apply' : 'dry-run'} republish=${republish} rc=${rc}`)
  return rc
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(await main())
}
