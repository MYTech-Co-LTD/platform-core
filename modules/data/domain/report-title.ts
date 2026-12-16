// report-title.ts — 板名占位与页头的日期文案（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.2）。
//
// 纯函数、零 IO。占位是**闭集**（路线图 §5：扩展自由度 = 增加原语）：只认 `{title}` 与 `{range}` 两种精确写法，
// 别的花括号原样不动——不做成模板引擎。
import type { DateRange } from './report-period'

export interface TitleContext {
  /** 报表标题。 */
  reportTitle: string
  /** 当前统计期间；没有期间为 null（`{range}` 替换成空）。 */
  range: DateRange | null
}

const monthDay = (iso: string): string => {
  const [, m, d] = iso.split('-')
  return `${Number(m)}月${Number(d)}日`
}

/** `{range}` 的写法：`12月1日-12月31日`（对齐 data-analysis 的 fmtRangeTitle）。 */
export function rangeTextOf(range: DateRange): string {
  return `${monthDay(range.from)}-${monthDay(range.to)}`
}

/** 板名里的占位换成实际文案；没有占位的标题原样返回（同一个字符串，不触发任何重渲染）。 */
export function resolvePanelTitle(title: string, ctx: TitleContext): string {
  if (!title.includes('{title}') && !title.includes('{range}')) return title
  return title.replaceAll('{title}', ctx.reportTitle).replaceAll('{range}', ctx.range === null ? '' : rangeTextOf(ctx.range))
}

/** 北京的今天（`YYYY-MM-DD`）——与数据侧新鲜度判定同一个格式器，不各算各的钟。 */
export function beijingToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

export type PeriodBadge = 'active' | 'closed'

export const PERIOD_BADGE_LABEL: Readonly<Record<PeriodBadge, string>> = { active: '进行中', closed: '已结束' }

/**
 * 期间徽标（纯日期，不读目标期状态）：期末早于今天 ⇒ 已结束；否则进行中。没有期间 ⇒ null（不给徽标）。
 * 与 data-analysis 一致——它的目标在期末次日凌晨由定时任务关闭，等价于按日期判。
 */
export function periodBadgeOf(range: DateRange | null, today: string): PeriodBadge | null {
  if (range === null) return null
  return range.to < today ? 'closed' : 'active'
}
