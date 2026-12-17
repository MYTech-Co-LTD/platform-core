// cells.ts — 度量单元格的**唯一**呈现函数（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.4）。
//
// 表格（ReportView 的 table 分支）与层级表（HierarchyTable）都调它，不各写一份：
//  · 文字：`formatValue`（全仓唯一的格式化实现），小数位由度量声明；
//  · 颜色：`threeToneOf`（全仓唯一的三色判定），只染状态量；没有依据（参照缺值 / 没声明）就不染；
//  · 缺值：`emptyText`（报表级声明，缺省 `-`）。
// 纯函数、零 IO、不做算术：每一格的数都逐字来自它自己那次 /query 的回包。
import { TONE_COLOR, formatValue, threeToneOf, type TrafficTone } from '../../domain/report-format'
import type { MeasureTone } from '../../domain/report-spec'
import type { ValueFormat } from '../../domain/value-formats'

/** 度量列的呈现面（spec 的 `TableMeasure` 的子集；调用方直接把 spec 里的度量传进来）。 */
export interface MeasureLike {
  metricId: string
  label?: string
  format?: ValueFormat
  decimals?: number
  tone?: MeasureTone
  /** W2 条件格式：按静态目标达标绿 / 未达标红（`tone` 缺席时才生效）。 */
  colorSemantics?: 'target'
  target?: number
  /** 整列浅灰（次要列）。 */
  muted?: boolean
  /** 期已结束就显示空值文案（当天 / 剩余日均这类只对进行中的期有意义的列）。 */
  hideAfterPeriodEnd?: boolean
}

export interface CellContext {
  /** 时间进度（`tone.kind === 'pace'` 的参照）；未知为 null / undefined ⇒ 不着色。 */
  pace?: number | null
  /** 缺值文案。 */
  emptyText: string
  /** 期间已结束（期末早于今天）；缺省 false。 */
  periodEnded?: boolean
  /** 同一行的其它度量原始值（键 = 列头 label ?? metricId），供 `vs_target` 取目标。 */
  row?: Record<string, number | null>
}

export interface Cell {
  text: string
  /** DESIGN.md 语义色；没有依据时缺席。 */
  color?: string
}

const MUTED = '#9AA0A6'

const isBlank = (v: unknown): boolean => v === null || v === undefined || v === ''

const toneColorOf = (tone: TrafficTone | undefined): string | undefined =>
  tone === undefined ? undefined : TONE_COLOR[tone]

export function measureCellOf(raw: unknown, m: MeasureLike, ctx: CellContext): Cell {
  if (isBlank(raw)) return { text: ctx.emptyText }
  // 期已结束：只对进行中的期有意义的列不再显示数（老系统如此）。
  if (m.hideAfterPeriodEnd === true && ctx.periodEnded === true) return { text: ctx.emptyText }
  const num = typeof raw === 'number' ? raw : Number(raw)
  // 非数值（文本维、坏值）原样展示，不染色。
  if (!Number.isFinite(num)) return { text: String(raw) }
  // 没声明格式与小数位 ⇒ 原样字符串（旧表格逐字不变：不带千分位、不补零）。
  const text = m.format === undefined && m.decimals === undefined
    ? String(raw)
    : formatValue(num, m.format ?? 'number', m.decimals)
  let tone: TrafficTone | undefined
  switch (m.tone?.kind) {
    case 'pace': tone = threeToneOf(num, ctx.pace ?? null); break
    case 'vs_target': tone = threeToneOf(num, ctx.row?.[m.tone.targetLabel] ?? null); break
    case 'vs_floor': tone = threeToneOf(num, m.tone.floor); break
    case 'below_floor': tone = num < m.tone.floor ? 'bad' : undefined; break
    case 'negative': tone = num < 0 ? 'bad' : undefined; break
    default:
      // 没声明 tone ⇒ 保持 W2：按静态目标达标绿 / 未达标红。
      if (m.colorSemantics === 'target' && m.target !== undefined) tone = num >= m.target ? 'good' : 'bad'
  }
  const color = toneColorOf(tone) ?? (m.muted === true ? MUTED : undefined)
  return color === undefined ? { text } : { text, color }
}
