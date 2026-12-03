import { describe, expect, it } from 'vitest'
import { isPeriodKey, parseSchemeInput, validateReferences } from './goal-scheme'
import type { GoalSchemeInput, ReferenceFacts } from './goal-scheme'

const valid = {
  key: 'monthly_store_sale',
  label: '门店月度销售目标',
  periodKind: 'month',
  dimensions: ['branch_num'],
  targetSource: { formDef: 'goal-monthly-store', valueFields: { sale: 'target_sale', outbound: 'target_outbound' } },
  actuals: { sale: 'lemeng:retail:sales', outbound: 'lemeng:branch:transfer_money' },
}

const parseOk = (): GoalSchemeInput => {
  const p = parseSchemeInput(valid)
  if (!p.ok) throw new Error('fixture should parse')
  return p.value
}

const facts = (over: Partial<ReferenceFacts> = {}): ReferenceFacts => ({
  form: { publishedVersion: 1, fields: ['target_sale', 'target_outbound'], analyticsEnabled: true },
  metrics: {
    sale: { grain: ['system_book', 'bizday', 'branch_num'], requiredScope: 'data:query' },
    outbound: { grain: ['system_book', 'bizday', 'branch_num'], requiredScope: null },
  },
  ...over,
})

const allow = () => true

describe('parseSchemeInput（结构校验）', () => {
  it('合法输入原样归一（periodKind 固定 month）', () => {
    const v = parseOk()
    expect(v.key).toBe('monthly_store_sale')
    expect(v.periodKind).toBe('month')
    expect(v.targetSource.valueFields).toEqual({ sale: 'target_sale', outbound: 'target_outbound' })
  })

  it('key 非 snake_case ⇒ SCHEME_KEY_INVALID', () => {
    const p = parseSchemeInput({ ...valid, key: 'Monthly-Store' })
    expect(p.ok).toBe(false)
    if (!p.ok) expect(p.issues.map((i) => i.code)).toContain('SCHEME_KEY_INVALID')
  })

  it('valueFields 与 actuals 的 metricKey 不一致 ⇒ VALUE_FIELDS_MISMATCH', () => {
    const p = parseSchemeInput({ ...valid, actuals: { sale: 'lemeng:retail:sales' } })
    expect(p.ok).toBe(false)
    if (!p.ok) expect(p.issues.map((i) => i.code)).toContain('VALUE_FIELDS_MISMATCH')
  })

  it('维度为空 ⇒ DIMENSIONS_REQUIRED', () => {
    const p = parseSchemeInput({ ...valid, dimensions: [] })
    expect(p.ok).toBe(false)
    if (!p.ok) expect(p.issues.map((i) => i.code)).toContain('DIMENSIONS_REQUIRED')
  })
})

describe('validateReferences（发布前引用校验）', () => {
  it('全部就绪 ⇒ 无 issue', () => {
    expect(validateReferences(parseOk(), facts(), allow)).toEqual([])
  })

  it('表单不存在 ⇒ TARGET_FORM_NOT_FOUND', () => {
    const issues = validateReferences(parseOk(), facts({ form: null }), allow)
    expect(issues.map((i) => i.code)).toContain('TARGET_FORM_NOT_FOUND')
  })

  it('表单未开分析面 ⇒ TARGET_FORM_NOT_ANALYTICS', () => {
    const issues = validateReferences(parseOk(), facts({ form: { publishedVersion: 1, fields: ['target_sale', 'target_outbound'], analyticsEnabled: false } }), allow)
    expect(issues.map((i) => i.code)).toContain('TARGET_FORM_NOT_ANALYTICS')
  })

  it('目标字段不在契约内 ⇒ TARGET_FIELD_NOT_DECLARED', () => {
    const issues = validateReferences(parseOk(), facts({ form: { publishedVersion: 1, fields: ['target_sale'], analyticsEnabled: true } }), allow)
    expect(issues.map((i) => i.code)).toContain('TARGET_FIELD_NOT_DECLARED')
  })

  it('指标不存在 ⇒ ACTUAL_METRIC_NOT_FOUND', () => {
    const issues = validateReferences(parseOk(), facts({ metrics: { sale: null, outbound: null } }), allow)
    expect(issues.filter((i) => i.code === 'ACTUAL_METRIC_NOT_FOUND')).toHaveLength(2)
  })

  it('指标要求的 scope 未持有 ⇒ ACTUAL_METRIC_FORBIDDEN', () => {
    const issues = validateReferences(parseOk(), facts(), () => false)
    expect(issues.map((i) => i.code)).toContain('ACTUAL_METRIC_FORBIDDEN')
  })

  it('维度不在指标 grain 内 ⇒ DIMENSION_NOT_IN_GRAIN', () => {
    const issues = validateReferences(parseOk(), facts({
      metrics: {
        sale: { grain: ['system_book', 'bizday'], requiredScope: null },
        outbound: { grain: ['system_book', 'bizday'], requiredScope: null },
      },
    }), allow)
    expect(issues.filter((i) => i.code === 'DIMENSION_NOT_IN_GRAIN')).toHaveLength(2)
  })
})

describe('isPeriodKey', () => {
  it('只接受 YYYY-MM', () => {
    expect(isPeriodKey('2026-12')).toBe(true)
    expect(isPeriodKey('2026-13')).toBe(false)
    expect(isPeriodKey('2026-1')).toBe(false)
    expect(isPeriodKey('')).toBe(false)
  })
})
