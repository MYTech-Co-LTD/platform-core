// report-lint.ts — 报表语义 lint（R2 第一块）：**静态**检查报表结构是否自洽。
//
// 为什么需要：schema 只能保证「字段合法」，保证不了「这份报表说得通」。四类真实问题：
//   · 面板在 period 之外又硬写 bizday ⇒ 被报表期间**静默覆盖**，读者看到的窗口与声明不符；
//   · 有 ai_text 却没有任何数据面板 ⇒ 叙事没有事实可讲，只能空转；
//   · 同一页两个同名 KPI 指向不同指标 ⇒ 读者无法分辨；
//   · 非时间面板声明了对比 ⇒ 对比无定义。
//
// 边界：这里只做**结构判据**，不查数据、不查权限（覆盖不足要真机查库，属运行期，另案）。
// 判据全部来自 spec 自身，因此可同时用于「写入草稿」「发布前」与「agent 自检」。
import type { ReportSpec } from './report-spec'

export type LintLevel = 'error' | 'warn'

export interface LintIssue {
  level: LintLevel
  code: string
  message: string
  /** 相关面板下标（0 基）；与整份报表有关时缺席。 */
  panelIndexes?: number[]
}

type Panel = ReportSpec['panels'][number]
type DataPanel = Exclude<Panel, { chart: 'text' } | { chart: 'ai_text' }>

const isDataPanel = (p: Panel): p is DataPanel => p.chart !== 'text' && p.chart !== 'ai_text'
const hasMetric = (p: Panel): p is Extract<Panel, { metricId: string }> =>
  p.chart !== 'text' && p.chart !== 'ai_text'

/** 一条报表的语义 lint。返回空数组 = 无问题。 */
export function lintReportSpec(spec: ReportSpec): LintIssue[] {
  const issues: LintIssue[] = []
  const hasPeriod = spec.period !== undefined
  const dataPanels: Array<{ panel: DataPanel; index: number }> = []
  spec.panels.forEach((panel, index) => {
    if (isDataPanel(panel)) dataPanels.push({ panel, index })
  })

  // ① 面板自带 bizday 会被报表期间覆盖：声明了一个窗口却算出另一个 → 静默错数。
  if (hasPeriod) {
    const overridden = dataPanels
      .filter(({ panel }) => panel.timeScoped !== false && panel.args.bizday !== undefined)
      .map(({ index }) => index)
    if (overridden.length > 0) {
      issues.push({
        level: 'error',
        code: 'PANEL_BIZDAY_OVERRIDDEN',
        message: '面板自带 bizday 会被报表期间覆盖；请删掉面板的 bizday 或去掉报表 period',
        panelIndexes: overridden,
      })
    }
  }

  // ①b 副标题声明了日期范围，报表却没有期间 ⇒ 日期范围那一段会是空的（P4-1）。
  // 只 warn 不拦：模板编译时还没有 period（期由生成器按实例后挂，见 scripts/goal-period-report.mjs），
  // schema 层拦会误伤「模板 → 编译（无期）→ 实例挂期 → 发布」这条正常路径。
  if (!hasPeriod && spec.presentation?.header?.subtitle?.includes('range') === true) {
    issues.push({
      level: 'warn',
      code: 'HEADER_RANGE_WITHOUT_PERIOD',
      message: '副标题声明了日期范围，但报表没有 period；日期范围那一段会是空的',
    })
  }

  // ② ai_text 必须至少有一个数据面板：没有事实，叙事只能空转。
  const aiPanels = spec.panels
    .map((panel, index) => ({ panel, index }))
    .filter(({ panel }) => panel.chart === 'ai_text')
  if (aiPanels.length > 0 && dataPanels.length === 0) {
    issues.push({
      level: 'error',
      code: 'AI_WITHOUT_DATA',
      message: 'AI 文本面板需要至少一个数据面板提供事实',
      panelIndexes: aiPanels.map(({ index }) => index),
    })
  }

  // ③ 同名 KPI 指向不同指标 ⇒ 读者无法分辨「哪个才是营业额」。
  const kpiByTitle = new Map<string, { metricId: string; indexes: number[] }>()
  spec.panels.forEach((panel, index) => {
    if (panel.chart !== 'kpi') return
    const title = panel.title.trim()
    const cur = kpiByTitle.get(title)
    if (cur === undefined) kpiByTitle.set(title, { metricId: panel.metricId, indexes: [index] })
    else cur.indexes.push(index)
  })
  for (const [title, entry] of kpiByTitle) {
    const metricIds = new Set(
      entry.indexes.map((i) => {
        const p = spec.panels[i]!
        return p.chart === 'kpi' ? p.metricId : ''
      }),
    )
    if (metricIds.size > 1) {
      issues.push({
        level: 'warn',
        code: 'DUPLICATE_KPI_TITLE',
        message: `同名 KPI「${title}」指向 ${metricIds.size} 个不同指标，读者无法分辨`,
        panelIndexes: entry.indexes,
      })
    }
  }

  // ④ 非时间面板声明对比：对比没有定义。
  const compareOnStatic = dataPanels
    .filter(({ panel }) => panel.timeScoped === false && 'compare' in panel && panel.compare !== 'none')
    .map(({ index }) => index)
  if (compareOnStatic.length > 0) {
    issues.push({
      level: 'error',
      code: 'COMPARE_ON_NON_TIME_SCOPED',
      message: '声明为 timeScoped=false 的面板不能做期间对比',
      panelIndexes: compareOnStatic,
    })
  }

  // ⑥ 共享筛选（V4）：声明了却没有任何面板带同名 args ⇒ 运行期会被授权层判 unknown_param
  const filters = spec.filters ?? []
  if (filters.length > 0) {
    const declaredKeys = new Set<string>()
    for (const { panel } of dataPanels) {
      for (const k of Object.keys(panel.args ?? {})) declaredKeys.add(k)
    }
    const unbound = filters.filter((f) => !declaredKeys.has(f.key))
    if (unbound.length > 0) {
      issues.push({
        level: 'warn',
        code: 'FILTER_KEY_UNBOUND',
        message: `筛选 ${unbound.map((f) => f.key).join('、')} 未被任何面板声明；请确认指标参数支持它，否则查询会被拒`,
      })
    }
    const override = filters.filter((f) => declaredKeys.has(f.key))
    if (override.length > 0) {
      issues.push({
        level: 'warn',
        code: 'FILTER_KEY_OVERRIDES_PANEL',
        message: `筛选 ${override.map((f) => f.key).join('、')} 与面板 args 同名：运行期筛选值会覆盖面板默认值`,
      })
    }
  }

  // ⑤ 没有声明期间却有按时间取数的面板：前端会兜底成「昨天」，与作者意图可能不符。
  if (!hasPeriod && dataPanels.some(({ panel }) => panel.timeScoped !== false)) {
    issues.push({
      level: 'warn',
      code: 'MISSING_PERIOD',
      message: '报表未声明 period，观看时按「昨天」兜底；建议显式声明默认期间',
    })
  }

  return issues
}

/** 发布/写入的收口判据：有 error 即拒；warn 放行但回传。 */
export function lintBlocksPublish(issues: readonly LintIssue[]): boolean {
  return issues.some((i) => i.level === 'error')
}
