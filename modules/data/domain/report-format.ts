// report-format.ts — KPI 值与差值的格式化 / 颜色语义（计划 2026-10-26 Task 2 从 KpiCard 原样抽出）。
//
// 抽出来的原因：AI 文本的事实包与模板（domain/narrative.ts）要产出**与 KPI 卡逐字一致**的
// 数字/差值文案；两处各写一份格式化，模型看到的数和卡片上的数就可能对不上。
//
// 纪律（与 domain/report-spec.ts 的写入侧校验一一对应，前端不另行放宽）：
//  · 无数据 / 零分母 / 对比基数为 0 ⇒ `-`，不显示 0、∞、空白（spec 全局约束）；
//  · 比率型对比给**百分点**（pp），避免「率的增长率」这种二级歧义；其余给相对变化率；
//  · 颜色只由 `goodDirection` 决定，不影响数值与文案；持平 / 无方向 ⇒ 中性
//    （别把「持平」染成失败）。
import type { KpiPanel, ValueFormat } from './report-spec'

/** 「万」文本（对齐 data-analysis 的 fmtWan）：绝对值 ≥1 万给 1 位小数，否则取整、不带千分位。 */
export function wanText(v: number): string {
  return Math.abs(v) >= 10_000 ? `${(v / 10_000).toFixed(1)}万` : v.toFixed(0)
}

/**
 * 值：null（无数据）⇒ `-`；比率按百分比两位小数；金额带 ¥ 与千分位两位小数。
 * P4-1：新增 `currency_wan` / `wan`（万格式）与第三参 `decimals`（覆盖小数位）；不给新参数时三种旧格式逐字不变。
 */
export function formatValue(v: number | null, format: ValueFormat, decimals?: number): string {
  if (v === null) return '-'
  if (decimals !== undefined) {
    if (format === 'percent') return `${(v * 100).toFixed(decimals)}%`
    if (format === 'currency' || format === 'currency_wan') return `¥${v.toFixed(decimals)}`
    return v.toFixed(decimals)
  }
  if (format === 'percent') return `${(v * 100).toFixed(2)}%`
  if (format === 'currency') return `¥${v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  if (format === 'currency_wan') return `¥${wanText(v)}`
  if (format === 'wan') return wanText(v)
  return v.toLocaleString('zh-CN')
}

/**
 * 对比差值：百分比型指标给**百分点**（pp，避免「率的增长率」这种二级歧义）；
 * 其余给相对变化率。对比基数为 0 ⇒ `-`（增长率无定义，不显示 ∞）。
 */
export function formatDelta(current: number, previous: number, format: ValueFormat): string {
  if (format === 'percent') {
    const d = (current - previous) * 100
    return `${d >= 0 ? '+' : ''}${d.toFixed(2)}pp`
  }
  if (previous === 0) return '-'
  const d = ((current - previous) / previous) * 100
  return `${d >= 0 ? '+' : ''}${d.toFixed(1)}%`
}

/** 颜色只由 goodDirection 决定；无方向 / 持平 ⇒ 中性（别把「持平」染成失败）。 */
export function toneOf(panel: KpiPanel, current: number, previous: number): 'success' | 'danger' | 'secondary' {
  if (panel.goodDirection === 'none' || current === previous) return 'secondary'
  const rose = current > previous
  const good = panel.goodDirection === 'up' ? rose : !rose
  return good ? 'success' : 'danger'
}

// ── 三色与数据状态（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.3 / §3.4）────────────────────────
//
// 对齐 data-analysis 的判定，但**只有一个实现**：KPI 卡、表格、层级表都调这两个纯函数，不各写一份。
// 颜色只用 DESIGN.md 的语义色；完成率超过 150% 不另标红（人裁 2026-12-16 ⑨），只按三色走。

export type TrafficTone = 'good' | 'warn' | 'bad'

/** 三色 → DESIGN.md 语义色（成功 / 警告 / 错误）。 */
export const TONE_COLOR: Readonly<Record<TrafficTone, string>> = { good: '#0FA958', warn: '#E08A00', bad: '#E5484D' }

const isFiniteNum = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v)

/**
 * ÷ 参照的三色：≥1 绿、≥0.8 琥珀、其余红。参照 = 时间进度 / 目标 / 固定阈值。
 * 值或参照缺值、参照 ≤0 ⇒ `undefined`（没有依据就不染）。
 */
export function threeToneOf(value: number | null | undefined, ref: number | null | undefined): TrafficTone | undefined {
  if (!isFiniteNum(value) || !isFiniteNum(ref) || ref <= 0) return undefined
  const ratio = value / ref
  return ratio >= 1 ? 'good' : ratio >= 0.8 ? 'warn' : 'bad'
}

export type DataStatus = 'complete' | 'partial' | 'missing' | 'not_ready'

/** 状态词用中文（人裁 2026-12-16 ④；老系统电脑端显示英文、手机端显示中文）。 */
export const DATA_STATUS_LABEL: Readonly<Record<DataStatus, string>> =
  { complete: '已完成', partial: '部分', missing: '缺失', not_ready: '未就绪' }

export const DATA_STATUS_COLOR: Readonly<Record<DataStatus, string>> =
  { complete: '#0FA958', partial: '#E08A00', missing: '#E5484D', not_ready: '#9AA0A6' }

/**
 * KPI 的数据状态（对齐 data-analysis 的 data_status）：
 *  · 分母为 0 或缺数 ⇒ 目标未就绪；
 *  · 分子没有数 ⇒ 缺失；
 *  · 水位（最新有数日）到期末 ⇒ 已完成；否则部分。
 * 水位未知（指标没声明来源）时退回按日期判：期已过且有数 ⇒ 已完成。
 * 已知近似：期中缺的中间日不算（老系统数有数天数）。
 */
export function dataStatusOf(x: {
  numerator: number | null
  /** 单指标卡传 `undefined`（没有分母这一说）。 */
  denominator: number | null | undefined
  /** 最新有数日（`YYYY-MM-DD`）；未知为 null。 */
  watermark: string | null
  periodTo: string
  today: string
}): DataStatus {
  if (x.denominator !== undefined && (x.denominator === null || x.denominator === 0)) return 'not_ready'
  if (x.numerator === null) return 'missing'
  if (x.watermark === null) return x.periodTo < x.today ? 'complete' : 'partial'
  return x.watermark >= x.periodTo ? 'complete' : 'partial'
}
