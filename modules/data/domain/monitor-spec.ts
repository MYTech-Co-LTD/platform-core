// monitor-spec.ts — 业务监控的闭集与纯函数（Wave 7 V1，spec §4/§5/§6）。
//
// 这里的每一种「可配置」都是**闭集**：target_kind / verdict / operator / channel_policy
// 都是枚举，永不接受表达式或任意 SQL。新增取值 = 改 spec + 改这里 + 改库侧 check，三处同改。
//
// 时间口径：业务日一律 **Asia/Shanghai 的日历日**（`YYYY-MM-DD`），与 query-service 的
// freshnessStatusOf / window 同一套钟点（+08:00 恒定，无夏令时）。
export type MonitorTargetKind = 'metric' | 'report_panel'
export type MonitorVerdict = 'missing' | 'stale' | 'threshold'
export type MonitorState = 'ok' | 'firing' | 'unknown'
export type MonitorChannelPolicy = 'in_app' | 'wecom' | 'webhook'
export type MonitorOperator = 'gt' | 'gte' | 'lt' | 'lte' | 'eq'
export const MONITOR_OPERATORS: readonly MonitorOperator[] = ['gt', 'gte', 'lt', 'lte', 'eq']

/** 收件人闭集（spec §9）：部门或人，ref 由创建期校验、投递期复判。 */
export interface MonitorRecipient {
  kind: 'dept' | 'user'
  ref: string
}

export interface NewMonitorInput {
  org: string
  name: string
  targetKind: MonitorTargetKind
  metricId?: string | null
  reportId?: string | null
  panelIndex?: number | null
  /**
   * 报表面板的**列**：多度量面板（商品 TOP / 类别出库等）没有单一 metricId，
   * 用这一列指定要监控哪个度量。null = 面板自带 metricId（单指标面板）。
   */
  measureMetricId?: string | null
  /**
   * 逐组判定的分组维度（粒度里的列名，如 branch_num / region_l1 / category）。
   * 只在 threshold 下有效；null = 整面板合计一个阈值。
   */
  groupBy?: string | null
  filters?: Record<string, unknown>
  verdict: MonitorVerdict
  /** 仅 threshold：比较算子（闭集）。 */
  operator?: MonitorOperator | null
  /** 仅 threshold：阈值（有限数）。 */
  threshold?: number | null
  windowDays?: number
  /** 连续 N 次越界才跃迁（1 = 第一次就触发，V1 行为）。 */
  minBreachEvals?: number
  cadenceSecs: number
  cooldownSecs?: number
  recipients: MonitorRecipient[]
  channelPolicy?: MonitorChannelPolicy
  createdBy: string
}

export type MonitorValidationError =
  | 'MONITOR_NAME_REQUIRED'
  | 'MONITOR_TARGET_INVALID'
  | 'MONITOR_VERDICT_UNSUPPORTED'
  | 'MONITOR_WINDOW_INVALID'
  | 'MONITOR_CADENCE_TOO_SHORT'
  | 'MONITOR_RECIPIENTS_INVALID'
  | 'MONITOR_GROUP_UNSUPPORTED'

export type ValidationResult =
  | { ok: true; value: NewMonitorInput & { windowDays: number; cooldownSecs: number; channelPolicy: MonitorChannelPolicy; filters: Record<string, unknown>; measureMetricId: string | null; groupBy: string | null } }
  | { ok: false; code: MonitorValidationError; message: string }

export const MONITOR_MIN_CADENCE_SECS = 300
export const MONITOR_QUOTA_PER_ORG = 20
export const MONITOR_FAIL_LIMIT = 5

/**
 * 建行校验（spec §4 闭集 + §5 列约束）。**V1 只支持 missing / stale**——
 * `threshold` 直接拒绝，不「先建着以后再求值」（建了却永不求值 = 静默失约）。
 */
export function validateNewMonitor(input: NewMonitorInput): ValidationResult {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (name === '') return { ok: false, code: 'MONITOR_NAME_REQUIRED', message: '监控名不能为空' }

  if (input.targetKind === 'metric') {
    if (typeof input.metricId !== 'string' || input.metricId.trim() === '') {
      return { ok: false, code: 'MONITOR_TARGET_INVALID', message: '指标监控必须给 metricId' }
    }
  } else if (input.targetKind === 'report_panel') {
    if (typeof input.reportId !== 'string' || input.reportId.trim() === '') {
      return { ok: false, code: 'MONITOR_TARGET_INVALID', message: '报表面板监控必须给 reportId' }
    }
    if (!Number.isInteger(input.panelIndex) || (input.panelIndex ?? -1) < 0) {
      return { ok: false, code: 'MONITOR_TARGET_INVALID', message: '报表面板监控必须给非负 panelIndex' }
    }
  } else {
    return { ok: false, code: 'MONITOR_TARGET_INVALID', message: 'target_kind 只允许 metric | report_panel' }
  }

  if (input.verdict !== 'missing' && input.verdict !== 'stale' && input.verdict !== 'threshold') {
    return { ok: false, code: 'MONITOR_VERDICT_UNSUPPORTED', message: 'verdict 只允许 missing | stale | threshold' }
  }
  // threshold 的两列是闭集与有限数：不猜默认算子、不允许 NaN/Infinity（否则比较恒假 = 静默永不触发）。
  if (input.verdict === 'threshold') {
    if (input.operator === undefined || input.operator === null
      || !MONITOR_OPERATORS.includes(input.operator)) {
      return { ok: false, code: 'MONITOR_VERDICT_UNSUPPORTED', message: 'threshold 必须给 operator（gt|gte|lt|lte|eq）' }
    }
    if (typeof input.threshold !== 'number' || !Number.isFinite(input.threshold)) {
      return { ok: false, code: 'MONITOR_VERDICT_UNSUPPORTED', message: 'threshold 必须给有限数值阈值' }
    }
  }

  // 字段（多度量面板的列）：只对报表面板有意义；给了就必须是非空字符串。
  if (input.measureMetricId !== undefined && input.measureMetricId !== null) {
    if (typeof input.measureMetricId !== 'string' || input.measureMetricId.trim() === '') {
      return { ok: false, code: 'MONITOR_TARGET_INVALID', message: 'measureMetricId 必须是非空字符串' }
    }
    if (input.targetKind !== 'report_panel') {
      return { ok: false, code: 'MONITOR_TARGET_INVALID', message: 'measureMetricId 只用于报表面板' }
    }
  }

  // 分组逐组判定：只对 threshold 有意义（missing/stale 是「有没有 / 新不新」，分不分组都一样）。
  const groupBy = input.groupBy ?? null
  if (groupBy !== null) {
    if (typeof groupBy !== 'string' || !/^[a-z_][a-z0-9_]{0,63}$/.test(groupBy)) {
      return { ok: false, code: 'MONITOR_GROUP_UNSUPPORTED', message: 'groupBy 必须是粒度列名（小写字母/数字/下划线）' }
    }
    if (input.verdict !== 'threshold') {
      return { ok: false, code: 'MONITOR_GROUP_UNSUPPORTED', message: '只有阈值监控可以按维度分组' }
    }
  }

  const windowDays = input.windowDays ?? 1
  if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > 30) {
    return { ok: false, code: 'MONITOR_WINDOW_INVALID', message: '窗口天数必须在 1–30' }
  }

  if (!Number.isInteger(input.cadenceSecs) || input.cadenceSecs < MONITOR_MIN_CADENCE_SECS) {
    return { ok: false, code: 'MONITOR_CADENCE_TOO_SHORT', message: `求值周期不得小于 ${MONITOR_MIN_CADENCE_SECS} 秒` }
  }

  const minBreach = input.minBreachEvals ?? 1
  if (!Number.isInteger(minBreach) || minBreach < 1 || minBreach > 10) {
    return { ok: false, code: 'MONITOR_WINDOW_INVALID', message: 'min_breach_evals 必须在 1–10' }
  }

  const recipients = Array.isArray(input.recipients) ? input.recipients : []
  if (recipients.length === 0) {
    return { ok: false, code: 'MONITOR_RECIPIENTS_INVALID', message: '至少一个收件人' }
  }
  for (const r of recipients) {
    if ((r?.kind !== 'dept' && r?.kind !== 'user') || typeof r?.ref !== 'string' || r.ref.trim() === '') {
      return { ok: false, code: 'MONITOR_RECIPIENTS_INVALID', message: '收件人必须是 {kind: dept|user, ref}' }
    }
  }

  return {
    ok: true,
    value: {
      ...input,
      name,
      // 非 threshold 的两列一律归 null（missing/stale 带上比较算子没有意义）。
      operator: input.verdict === 'threshold' ? (input.operator ?? null) : null,
      threshold: input.verdict === 'threshold' ? (input.threshold ?? null) : null,
      windowDays,
      minBreachEvals: minBreach,
      cooldownSecs: input.cooldownSecs ?? 3600,
      channelPolicy: input.channelPolicy ?? 'in_app',
      filters: input.filters ?? {},
      measureMetricId: input.measureMetricId === undefined ? null : input.measureMetricId,
      groupBy,
    },
  }
}

const BIZ_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
})

/** Asia/Shanghai 的今天（`YYYY-MM-DD`）。与 query-service 的注入法一致：可显式传 now 测。 */
export function todayOf(now: Date): string {
  return BIZ_DATE_FMT.format(now)
}

/** `YYYY-MM-DD` 加减天数（UTC 毫秒运算；日期字符串本身是日历日，不受时区影响）。 */
export function addDays(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + delta)
  return d.toISOString().slice(0, 10)
}

/**
 * 求值窗口（闭区间）：`end = 今天`，`start = 今天 - (windowDays-1)`。
 * windowDays=1 ⇒ 只看今天；windowDays=7 ⇒ 近 7 个日历日。
 */
export function windowOf(m: { windowDays: number }, now: Date): { start: string; end: string } {
  const end = todayOf(now)
  return { start: addDays(end, -(Math.max(1, m.windowDays) - 1)), end }
}

/**
 * `stale` 的判定线（spec §6 逐字）：水位**早于** `today - window_days` 才算过期。
 * windowDays=1 ⇒ 水位为今天或昨天都算新鲜（允许一天迟滞）。
 */
export function staleThresholdOf(today: string, windowDays: number): string {
  return addDays(today, -Math.max(1, windowDays))
}

/** 一次求值的结论（状态机与台账共用的闭集）。 */
export type MonitorOutcome =
  | { verdict: 'ok'; value?: number | null; watermarkRef: string | null; groups?: MonitorGroupBreach[] }
  | { verdict: 'missing' | 'stale' | 'threshold'; value: number | null; watermarkRef: string | null; groups?: MonitorGroupBreach[] }
  | { verdict: 'unknown'; error: string; watermarkRef: string | null; groups?: MonitorGroupBreach[] }

/** 逐组判定越界的组：组名 + 值（值只进台账，**不进通知**）。 */
export interface MonitorGroupBreach {
  group: string
  value: number
}
