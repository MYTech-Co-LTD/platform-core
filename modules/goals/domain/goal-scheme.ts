// goal-scheme.ts — 目标方案/期的纯校验核（F0.1，D13）。
//
// 只做判定，不碰 DB/HTTP：路由层拿到 ValidationIssue 后翻成状态码。
// 引用存在性来自宿主注入的 GoalReferencePort（goals 不直读 forms/data 的表，B1）；
// 这里只吃已解析好的 ReferenceFacts，便于单测直接构造。

export interface GoalSchemeInput {
  key: string
  label: string
  periodKind: 'month'
  dimensions: string[]
  targetSource: { formDef: string; valueFields: Record<string, string> }
  actuals: Record<string, string>
  ownerDept: string | null
}

export interface GoalSchemeRow extends GoalSchemeInput {
  org: string
  version: number
  status: 'draft' | 'published' | 'retired'
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface GoalPeriodRow {
  org: string
  schemeKey: string
  period: string
  roundId: string | null
  state: 'open' | 'closed'
  closedAt: string | null
  createdAt: string
}

export interface ReferenceFacts {
  form: { publishedVersion: number; fields: string[]; analyticsEnabled: boolean } | null
  metrics: Record<string, { grain: string[]; requiredScope: string | null } | null>
}

export interface ValidationIssue {
  code: string
  detail?: string
}

const KEY_RE = /^[a-z][a-z0-9_]{1,63}$/
const DIM_RE = /^[a-z][a-z0-9_]{0,63}$/
const METRIC_ID_RE = /^[A-Za-z][A-Za-z0-9:_-]{0,127}$/
const ASSET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const PERIOD_RE = /^[0-9]{4}-(0[1-9]|1[0-2])$/

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** 严格解析创建/更新入参；不做「猜字段」——缺键/坏形状一律拒。 */
export function parseSchemeInput(raw: unknown): { ok: true; value: GoalSchemeInput } | { ok: false; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = []
  const r = isRecord(raw) ? raw : {}

  const key = typeof r.key === 'string' ? r.key.trim() : ''
  if (!KEY_RE.test(key)) issues.push({ code: 'SCHEME_KEY_INVALID', detail: 'key 必须是小写字母开头的 snake_case（2–64）' })

  const label = typeof r.label === 'string' ? r.label.trim() : ''
  if (label === '' || label.length > 120) issues.push({ code: 'SCHEME_LABEL_REQUIRED', detail: 'label 必填且 ≤120 字' })

  const periodKind = r.periodKind ?? 'month'
  if (periodKind !== 'month') issues.push({ code: 'PERIOD_KIND_INVALID', detail: 'v1 只支持 month' })

  const dimensions: string[] = []
  if (Array.isArray(r.dimensions)) {
    for (const d of r.dimensions) {
      if (typeof d !== 'string' || !DIM_RE.test(d)) { issues.push({ code: 'DIMENSION_INVALID', detail: String(d) }); continue }
      if (!dimensions.includes(d)) dimensions.push(d)
    }
  }
  if (dimensions.length === 0) issues.push({ code: 'DIMENSIONS_REQUIRED', detail: '至少一个维度' })
  if (dimensions.length > 4) issues.push({ code: 'DIMENSIONS_REQUIRED', detail: 'v1 维度 ≤4' })

  const ts = isRecord(r.targetSource) ? r.targetSource : {}
  const formDef = typeof ts.formDef === 'string' ? ts.formDef.trim() : ''
  if (!ASSET_ID_RE.test(formDef)) issues.push({ code: 'TARGET_FORM_REQUIRED', detail: 'targetSource.formDef 必填' })
  const valueFieldsRaw = isRecord(ts.valueFields) ? ts.valueFields : {}
  const valueFields: Record<string, string> = {}
  for (const [k, v] of Object.entries(valueFieldsRaw)) {
    if (typeof v !== 'string' || v.trim() === '') { issues.push({ code: 'VALUE_FIELDS_REQUIRED', detail: k }); continue }
    valueFields[k] = v.trim()
  }

  const actualsRaw = isRecord(r.actuals) ? r.actuals : {}
  const actuals: Record<string, string> = {}
  for (const [k, v] of Object.entries(actualsRaw)) {
    if (typeof v !== 'string' || !METRIC_ID_RE.test(v)) { issues.push({ code: 'ACTUAL_METRIC_REQUIRED', detail: k }); continue }
    actuals[k] = v
  }

  const vk = Object.keys(valueFields).sort()
  const ak = Object.keys(actuals).sort()
  if (vk.length === 0) issues.push({ code: 'VALUE_FIELDS_REQUIRED', detail: '至少一个目标字段' })
  if (vk.length !== ak.length || vk.some((k, i) => k !== ak[i])) {
    issues.push({ code: 'VALUE_FIELDS_MISMATCH', detail: 'valueFields 与 actuals 的 metricKey 必须一一对应' })
  }

  const ownerDept = r.ownerDept === undefined || r.ownerDept === null
    ? null
    : (typeof r.ownerDept === 'string' && r.ownerDept.trim() !== '' ? r.ownerDept.trim() : '')
  if (ownerDept === '') issues.push({ code: 'OWNER_DEPT_INVALID', detail: 'ownerDept 必须是非空字符串或 null' })

  if (issues.length > 0) return { ok: false, issues }
  return { ok: true, value: { key, label, periodKind: 'month', dimensions, targetSource: { formDef, valueFields }, actuals, ownerDept } }
}

/**
 * 发布前的引用校验：表单已发布且开分析面、字段在契约内；指标可见、维度在 grain 内。
 * `hasScope` 由路由层从 identity 传（端口不持身份）。
 */
export function validateReferences(
  value: GoalSchemeInput,
  facts: ReferenceFacts,
  hasScope: (code: string) => boolean,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []

  if (facts.form === null) {
    issues.push({ code: 'TARGET_FORM_NOT_FOUND', detail: value.targetSource.formDef })
  } else {
    if (!facts.form.analyticsEnabled) {
      issues.push({ code: 'TARGET_FORM_NOT_ANALYTICS', detail: value.targetSource.formDef })
    }
    for (const field of Object.values(value.targetSource.valueFields)) {
      if (!facts.form.fields.includes(field)) {
        issues.push({ code: 'TARGET_FIELD_NOT_DECLARED', detail: field })
      }
    }
  }

  for (const [metricKey, metricId] of Object.entries(value.actuals)) {
    const m = facts.metrics[metricKey]
    if (m === null || m === undefined) {
      issues.push({ code: 'ACTUAL_METRIC_NOT_FOUND', detail: metricId })
      continue
    }
    if (m.requiredScope !== null && !hasScope(m.requiredScope)) {
      issues.push({ code: 'ACTUAL_METRIC_FORBIDDEN', detail: `${metricId} 需要 ${m.requiredScope}` })
    }
    for (const dim of value.dimensions) {
      if (!m.grain.includes(dim)) {
        issues.push({ code: 'DIMENSION_NOT_IN_GRAIN', detail: `${metricId} 的 grain 不含 ${dim}` })
      }
    }
  }

  return issues
}

export function isPeriodKey(v: unknown): v is string {
  return typeof v === 'string' && PERIOD_RE.test(v)
}
