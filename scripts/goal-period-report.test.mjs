import { describe, expect, it } from 'vitest'
import { GOAL_DASHBOARD_VALUES, compileTemplate, templateById } from '../modules/data/domain/report-templates.ts'
import { ReportSpecSchema } from '../modules/data/domain/report-spec.ts'
import {
  DASHBOARD_TEMPLATE_ID,
  dashboardTitle,
  ensurePeriodReport,
  latestPriorPeriod,
  linkPeriodReport,
  metricIdsForScheme,
  periodSpec,
  reportTitle,
  resolveInstance,
  slotValuesFor,
  retitleLinkedReport,
  templateIdForScheme,
  templateValuesForScheme,
  wantPeriod,
} from './goal-period-report.mjs'

const scheme = {
  org: 'shanhaiyiguo-org',
  key: 'monthly_store_sale',
  label: '门店月度销售目标',
  actuals: { sale: 'lemeng:retail:sales', outbound: 'lemeng:branch:transfer_money' },
}

describe('目标期报表指标推导（F1.2）', () => {
  it('源段取 actuals 首条指标前缀；rate/pace 按 scheme key 约定拼', () => {
    const m = metricIdsForScheme(scheme)
    expect(m.source).toBe('lemeng')
    expect(m.rate('sale')).toBe('lemeng:goal:monthly_store_sale_sale_rate')
    expect(m.pace('outbound')).toBe('lemeng:goal:monthly_store_sale_outbound_pace')
  })

  it('模板槽位：sale 优先；有 outbound 才填 outbound_rate（没有就省略可选列）', () => {
    expect(templateValuesForScheme(scheme)).toMatchObject({
      achievement: 'lemeng:goal:monthly_store_sale_sale_rate',
      progress: 'lemeng:goal:monthly_store_sale_sale_pace',
      sale_rate: 'lemeng:goal:monthly_store_sale_sale_rate',
      outbound_rate: 'lemeng:goal:monthly_store_sale_outbound_rate',
      pace: 'lemeng:goal:monthly_store_sale_sale_pace',
      rhythm: 'lemeng:goal:monthly_store_sale_sale_rate',
    })
    const onlySale = templateValuesForScheme({ ...scheme, actuals: { sale: 'lemeng:retail:sales' } })
    expect(onlySale).not.toHaveProperty('outbound_rate')
  })

  it('多账套方案选 ALL 模板，单账套沿用原模板', () => {
    expect(templateIdForScheme({ dimensions: ['branch_num'] })).toBe('goal_achievement')
    expect(templateIdForScheme({ dimensions: ['system_book', 'branch_num'] })).toBe('goal_achievement_all')
  })

  it('期 → ReportSpec.period；标题按期区分', () => {
    expect(periodSpec('2026-12')).toEqual({ mode: 'month', month: '2026-12' })
    expect(reportTitle(scheme, '2026-12')).toBe('目标达成 · 门店月度销售目标 · 2026-12')
  })

  it('模板 + 槽位 + period 组装出的 spec 过 ReportSpec schema', () => {
    const template = templateById('goal_achievement')
    if (template === undefined) throw new Error('goal_achievement template missing')
    const c = compileTemplate(template, templateValuesForScheme(scheme))
    expect(c.ok).toBe(true)
    if (c.ok) {
      const spec = { ...c.spec, period: periodSpec('2026-12') }
      const parsed = ReportSpecSchema.safeParse(spec)
      expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(true)
    }
  })

  it('P1b 看板：标题 = <月>月<方案名>（P4-1 对齐 data-analysis）、模板固定、槽位用 GOAL_DASHBOARD_VALUES', () => {
    // 按老系统：<月>月经营指标（不读方案 label；2026-12-17 人裁）
    expect(dashboardTitle('2026-12')).toBe('12月经营指标')
    expect(dashboardTitle('2026-11')).toBe('11月经营指标')
    expect(resolveInstance(scheme, '2026-12', DASHBOARD_TEMPLATE_ID)).toEqual({
      templateId: 'goal_dashboard_p1',
      title: '12月经营指标',
    })
    expect(slotValuesFor(DASHBOARD_TEMPLATE_ID, scheme)).toBe(GOAL_DASHBOARD_VALUES)
    expect(resolveInstance(scheme, '2026-12', undefined).templateId).toBe('goal_achievement')
  })

  it('P1b 看板 spec 过 ReportSpec schema（6 KPI + 品牌 + 战区树 + 供应链树）', () => {
    const template = templateById(DASHBOARD_TEMPLATE_ID)
    if (template === undefined) throw new Error('goal_dashboard_p1 template missing')
    const c = compileTemplate(template, slotValuesFor(DASHBOARD_TEMPLATE_ID, scheme))
    expect(c.ok).toBe(true)
    if (c.ok) {
      const spec = { ...c.spec, period: periodSpec('2026-12') }
      const parsed = ReportSpecSchema.safeParse(spec)
      expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(true)
      expect(spec.panels).toHaveLength(13)
    }
  })
})

describe('看板实例的查找（P4-1：标题规则变了，既有实例不能断链）', () => {
  const dashScheme = { ...scheme, label: '经营指标' }

  it('★ 先按 goal_period.report_id 找；找到就沿用它（标题换了也是同一张报表）', async () => {
    /** @type {Array<{sql: string, params: unknown[]}>} */
    const calls = []
    const pool = {
      query: async (/** @type {string} */ sql, /** @type {unknown[]} */ params) => {
        calls.push({ sql, params })
        if (sql.includes('join data.reports')) return { rows: [{ id: 'rep-9', published_version_id: 'v3' }] }
        return { rowCount: 1, rows: [] }
      },
    }
    const r = await ensurePeriodReport(pool, dashScheme, '2026-12', {
      apply: true, templateId: DASHBOARD_TEMPLATE_ID, sources: new Set(),
    })
    expect(r).toEqual({ title: '12月经营指标', status: 'skipped-exists-published', id: 'rep-9' })
    expect(calls[0]?.sql).toContain('join data.reports')
    expect(calls[0]?.params).toEqual(['shanhaiyiguo-org', 'monthly_store_sale', '2026-12'])
    // 没有按标题再查一遍（旧实例的标题还是「目标看板 · 2026-12」，按新标题查会误建第二张）
    expect(calls.some((c) => c.sql.includes('select id, published_version_id'))).toBe(false)
  })

  it('★ 没挂接 report_id 时兜底：先按新标题、再按旧标题「目标看板 · <期>」找，都没有才新建', async () => {
    /** @type {Array<{sql: string, params: unknown[]}>} */
    const calls = []
    const pool = {
      query: async (/** @type {string} */ sql, /** @type {unknown[]} */ params) => {
        calls.push({ sql, params })
        return { rows: [] }
      },
    }
    const r = await ensurePeriodReport(pool, dashScheme, '2026-12', {
      apply: false, templateId: DASHBOARD_TEMPLATE_ID, sources: new Set(),
    })
    expect(r).toEqual({ title: '12月经营指标', status: 'dry-run-create', id: undefined })
    const titles = calls.filter((c) => c.sql.includes('select id, published_version_id')).map((c) => c.params[1])
    expect(titles).toEqual(['12月经营指标', '目标看板 · 2026-12'])
  })

  it('★ 挂接实例改名：新标题空闲 ⇒ 按 id 改到新标题；已被别的报表占着 ⇒ title_taken（不新建第二张、不改名）', async () => {
    /** @type {Array<{sql: string, params: unknown[]}>} */
    const calls = []
    const poolFree = { query: async (/** @type {string} */ sql, /** @type {unknown[]} */ params) => { calls.push({ sql, params }); return { rows: [] } } }
    expect(await retitleLinkedReport(poolFree, 'acme', 'rep-1', '11月经营指标')).toBe('ok')
    expect(calls.map((c) => c.sql.trim().slice(0, 6))).toEqual(['select', 'update'])
    expect(calls[1]?.params).toEqual(['acme', 'rep-1', '11月经营指标'])

    const poolTaken = { query: async () => ({ rows: [{ id: 'rep-other' }] }) }
    expect(await retitleLinkedReport(poolTaken, 'acme', 'rep-1', '11月经营指标')).toBe('title_taken')

    const poolSame = { query: async () => ({ rows: [{ id: 'rep-1' }] }) }
    expect(await retitleLinkedReport(poolSame, 'acme', 'rep-1', '11月经营指标')).toBe('ok')
  })

  it('--period 只处理指名的期；不给就全处理', () => {
    expect(wantPeriod(undefined, '2026-11')).toBe(true)
    expect(wantPeriod('2026-11', '2026-11')).toBe(true)
    expect(wantPeriod('2026-11', '2026-12')).toBe(false)
  })
})

describe('report_id 回写', () => {
  it('linkPeriodReport 按 (org, scheme_key, period) 更新 report_id', async () => {
    /** @type {Array<{sql: string, params: unknown[]}>} */
    const calls = []
    const pool = {
      query: async (/** @type {string} */ sql, /** @type {unknown[]} */ params) => {
        calls.push({ sql, params })
        return { rowCount: 1, rows: [] }
      },
    }
    await linkPeriodReport(pool, 'acme', 'monthly_store_sale', '2026-12', 'rep-1')
    expect(calls).toHaveLength(1)
    expect(calls[0].sql).toContain('update goals.goal_period set report_id')
    expect(calls[0].params).toEqual(['acme', 'monthly_store_sale', '2026-12', 'rep-1'])
  })

  it('已发布跳过路径也回填（旧期第一次跑就补上）', async () => {
    /** @type {Array<{sql: string, params: unknown[]}>} */
    const calls = []
    const pool = {
      query: async (/** @type {string} */ sql, /** @type {unknown[]} */ params) => {
        if (sql.includes('select id, published_version_id')) {
          return { rows: [{ id: 'rep-1', published_version_id: 'v1' }] }
        }
        calls.push({ sql, params })
        return { rowCount: 1, rows: [] }
      },
    }
    const r = await ensurePeriodReport(
      pool,
      { org: 'acme', key: 'monthly_store_sale', label: '门店月度销售目标', actuals: { sale: 'lemeng:retail:sales' } },
      '2026-12',
      { apply: true, sources: new Set() },
    )
    expect(r.status).toBe('skipped-exists-published')
    expect(calls.some((c) => c.sql.includes('set report_id') && c.params[3] === 'rep-1')).toBe(true)
  })
})

describe('新期看板继承「谁能看」（D8，2026-12-05 业务裁决：毛利面板指定成员可见）', () => {
  it('★ 取严格早于本期的最近一期；没有更早的期 ⇒ null（首期不继承）', () => {
    expect(latestPriorPeriod(['2026-10', '2026-11', '2026-12'], '2026-12')).toBe('2026-11')
    expect(latestPriorPeriod(['2026-11', '2026-12'], '2026-12')).toBe('2026-11')
    expect(latestPriorPeriod(['2026-12'], '2026-12')).toBeNull()
    expect(latestPriorPeriod([], '2026-12')).toBeNull()
    expect(latestPriorPeriod(['2026-11', '2026-12'], '2026-10')).toBeNull()
  })
})
