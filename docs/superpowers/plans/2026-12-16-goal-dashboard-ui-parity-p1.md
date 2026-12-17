# 目标看板呈现对齐 P4-1（看着一样·一）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> 设计：`../specs/2026-12-16-goal-dashboard-ui-parity-design.md`（v2）。总账 issue #3263。
> 执行方式：本会话内逐任务（executing-plans），与此前目标看板各计划一致。

**Goal:** 目标看板在电脑宽下与 data-analysis「看着一样」——页头、KPI 卡、表头与数字格式、着色、合计行、行高、板名、顺序与并排；
新能力全部是报表语言的可选项、默认关闭，其他报表不变。

**Architecture:** 缺的呈现能力加进 `report-spec`（zod）与渲染器，目标看板模板 `goal_dashboard_p1` 只是使用者；格式化只扩
`formatValue` 一处，单元格着色只有一个纯函数，合计用各列回包里已有的 `total`（渲染层不做算术），KPI 副行用 L2 token 的语法与解析器、
取数走 KPI 卡既有的合计查询。不新增任何 HTTP 路由（不碰 manifest）。

**Tech Stack:** TypeScript、zod、React + antd Table、vitest；模板编译 `report-templates.ts`；生成器 `scripts/goal-period-report.mjs`。

## Global Constraints

- 路线图硬规则：spec 只引用 metricId / 维度名，不重声明口径、阈值、新鲜度；窗口与格式化只有一个实现；版式走模板 + 槽位。
- 新字段全部可选、默认关闭：不写它的报表，渲染结果逐字不变（现有 `SpecView.test.tsx` / `KpiCard.test.tsx` 不改断言也要全绿）。
- 渲染层不做算术：小计 / 合计 / 占比只能来自回包字段。
- 取数不旁路：不新增查询端点；新增的取数只有「时间进度」一个指标（全页共享一次）。
- 颜色只用 `DESIGN.md` 语义色：成功 `#0FA958`、警告 `#E08A00`、错误 `#E5484D`。
- 已裁（spec §8）：状态词用中文；完成率超 150% 不标红；配销比高于目标算绿；去掉时间切换条与打印；`计算过程` 进悬停卡。
- 命令：`pnpm --filter data test`、`pnpm --filter data typecheck`、`pnpm --filter @platform/web test`、`pnpm typecheck`、`pnpm test`。
- 每个任务：先写失败的测试 → 跑到红 → 最小实现 → 跑到绿 → 提交（Conventional Commits，不绕 hook）。

## 探针（Task 1–5 的前三刀）

Task 1（格式）、Task 3（schema）、Task 4 的副行、Task 5 的列显示名与按时间进度着色，是估算里最没底的三处。
做完 Task 5 在本节回填结论，估算明显偏差就停下来告诉用户再往下走。

- [ ] 探针结论（回填）：实际耗时 / 遇到的意外 / 对 P4-2…P4-5 估算的修正

---

## Task 1: 数字格式底座

**Files**
- Modify: `modules/data/domain/report-spec.ts`（`VALUE_FORMATS` 常量；`TableMeasure.format` / `KpiPanel.format` / `BulletPanel.format` / `WaterfallPanel.format` / `SparklinePanel.format` 改用它）
- Modify: `modules/data/domain/report-format.ts`（`formatValue` 加第三参 `decimals`、新格式）
- Modify: `modules/data/domain/report-token-parse.ts`（`TokenFormat` 用 `VALUE_FORMATS`；新增可选参数 `decimals`）
- Modify: `modules/data/domain/report-tokens.ts`（把 `decimals` 传给 `formatValue`）
- Test: `modules/data/domain/report-format.test.ts`、`report-token-parse.test.ts`、`report-tokens.test.ts`

- [ ] **Step 1: 写失败的测试**（`report-format.test.ts` 追加）

```ts
describe('万格式与小数位（P4-1）', () => {
  it('currency_wan：≥1 万给 1 位小数加「万」，<1 万取整、不千分位（老系统 fmtWan 原样）', () => {
    expect(formatValue(7_933_000, 'currency_wan')).toBe('¥793.3万')
    expect(formatValue(8558, 'currency_wan')).toBe('¥8558')
    expect(formatValue(0, 'currency_wan')).toBe('¥0')
    expect(formatValue(-92, 'currency_wan')).toBe('¥-92')
    expect(formatValue(-15_000, 'currency_wan')).toBe('¥-1.5万')
  })
  it('wan：不带 ¥（KPI 副行用）', () => {
    expect(formatValue(2_382_000, 'wan')).toBe('238.2万')
    expect(formatValue(2115, 'wan')).toBe('2115')
  })
  it('decimals 覆盖默认小数位；不给时逐字不变', () => {
    expect(formatValue(0.274, 'percent', 1)).toBe('27.4%')
    expect(formatValue(0.62, 'percent', 0)).toBe('62%')
    expect(formatValue(0.274, 'percent')).toBe('27.40%')
    expect(formatValue(1234.5, 'currency')).toBe('¥1,234.50')
    expect(formatValue(null, 'percent', 1)).toBe('-')
  })
})
```

- [ ] **Step 2: 跑到红**：`pnpm --filter data test -- report-format`（类型错误 / 断言失败）
- [ ] **Step 3: 最小实现**

```ts
// report-spec.ts
export const VALUE_FORMATS = ['currency', 'number', 'percent', 'currency_wan', 'wan'] as const
export type ValueFormat = (typeof VALUE_FORMATS)[number]

// report-format.ts
/** 「万」文本（老系统 fmtWan 原样）：绝对值 ≥1 万给 1 位小数，否则取整、不带千分位。 */
export function wanText(v: number): string {
  return Math.abs(v) >= 10_000 ? `${(v / 10_000).toFixed(1)}万` : v.toFixed(0)
}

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
```

```ts
// report-token-parse.ts：fmt 取值扩到 VALUE_FORMATS；metric / delta 多一个可选参数 decimals（整数 0–4）
const Decimals = z.string().regex(/^[0-4]$/)
// allow = kind === 'metric' ? ['window', 'fmt', 'decimals'] : ['vs', 'fmt', 'decimals']
```

`TableMeasure` / `KpiPanel` 各加 `decimals: z.number().int().min(0).max(4).optional()`。

- [ ] **Step 4: 跑到绿**：`pnpm --filter data test`、`pnpm --filter data typecheck`
- [ ] **Step 5: 提交** `feat(data): 报表数字格式加「万」与小数位（P4-1 Task 1）`

## Task 2: 着色与状态判定（纯函数）

**Files**
- Modify: `modules/data/domain/report-format.ts`
- Test: `modules/data/domain/report-format.test.ts`

- [ ] **Step 1: 写失败的测试**

```ts
describe('三色与数据状态（P4-1）', () => {
  it('三色：值 ÷ 参照 ≥1 绿、≥0.8 琥珀、其余红；参照缺值或 ≤0 不着色', () => {
    expect(threeToneOf(0.52, 0.516)).toBe('good')
    expect(threeToneOf(0.415, 0.516)).toBe('warn')
    expect(threeToneOf(0.364, 0.516)).toBe('bad')
    expect(threeToneOf(0.3, null)).toBeUndefined()
    expect(threeToneOf(null, 0.5)).toBeUndefined()
    expect(threeToneOf(0.3, 0)).toBeUndefined()
  })
  it('数据状态：分母为 0 或缺 ⇒ 未就绪；无数据 ⇒ 缺失；水位到期末 ⇒ 已完成；否则部分', () => {
    const base = { numerator: 100, denominator: 200, watermark: '2026-12-16', periodTo: '2026-12-31', today: '2026-12-16' }
    expect(dataStatusOf(base)).toBe('partial')
    expect(dataStatusOf({ ...base, watermark: '2026-12-31' })).toBe('complete')
    expect(dataStatusOf({ ...base, numerator: null })).toBe('missing')
    expect(dataStatusOf({ ...base, denominator: 0 })).toBe('not_ready')
    expect(dataStatusOf({ ...base, watermark: null, periodTo: '2026-11-30' })).toBe('complete')
  })
})
```

- [ ] **Step 2: 跑到红**
- [ ] **Step 3: 最小实现**

```ts
export type TrafficTone = 'good' | 'warn' | 'bad'
export const TONE_COLOR: Readonly<Record<TrafficTone, string>> = { good: '#0FA958', warn: '#E08A00', bad: '#E5484D' }

export function threeToneOf(value: number | null | undefined, ref: number | null | undefined): TrafficTone | undefined {
  if (!isFiniteNum(value) || !isFiniteNum(ref) || ref <= 0) return undefined
  const ratio = value / ref
  return ratio >= 1 ? 'good' : ratio >= 0.8 ? 'warn' : 'bad'
}

export type DataStatus = 'complete' | 'partial' | 'missing' | 'not_ready'
export const DATA_STATUS_LABEL: Readonly<Record<DataStatus, string>> =
  { complete: '已完成', partial: '部分', missing: '缺失', not_ready: '未就绪' }
export const DATA_STATUS_COLOR: Readonly<Record<DataStatus, string>> =
  { complete: '#0FA958', partial: '#E08A00', missing: '#E5484D', not_ready: '#9AA0A6' }

export function dataStatusOf(x: {
  numerator: number | null
  denominator: number | null | undefined   // 单指标卡传 undefined
  watermark: string | null
  periodTo: string
  today: string
}): DataStatus {
  if (x.denominator !== undefined && (x.denominator === null || x.denominator === 0)) return 'not_ready'
  if (x.numerator === null) return 'missing'
  if (x.watermark === null) return x.periodTo < x.today ? 'complete' : 'partial'
  return x.watermark >= x.periodTo ? 'complete' : 'partial'
}
```

- [ ] **Step 4: 跑到绿**
- [ ] **Step 5: 提交** `feat(data): 报表三色判定与 KPI 数据状态（P4-1 Task 2）`

## Task 3: 报表语言扩展（schema）

**Files**
- Modify: `modules/data/domain/report-spec.ts`（`ToneSchema`、`TableMeasure` / `KpiPanel` / `TablePanel` / `HierarchyTablePanel` 新字段、`ReportSpecSchema.presentation`、`superRefine` 新规则）
- Modify: `modules/data/domain/report-plan.ts`（KPI `tone.paceMetricId` 算进「报表内已声明指标」，供副行 token 引用）
- Modify: `modules/data/domain/report-query.ts`（`summary: 'total'` ⇒ 每条度量查询自动带 `total: true`）
- Modify: `modules/data/domain/report-scope.ts`（发布校验：`tone.paceMetricId` / `vs_target.targetLabel` 引用得到才放行）
- Modify: `modules/data/domain/report-view-result.ts`（合并结果带结构化 `totals`）
- Test: `report-spec.test.ts`、`report-query.test.ts`、`report-view-result.test.ts`、`report-scope.test.ts`

新增字段（全部可选）：

```ts
const ToneSchema = z.discriminatedUnion('kind', [
  /** ÷ 时间进度（另一个指标）三色。 */
  z.object({ kind: z.literal('pace'), paceMetricId: z.string().min(1).max(128) }).strict(),
  /** ÷ 同表另一列（按列头 label 找）三色，如配销比 ÷ 配销比目标。 */
  z.object({ kind: z.literal('vs_target'), targetLabel: z.string().min(1).max(60) }).strict(),
  /** ÷ 固定阈值三色，如毛利率 ÷ 12%。阈值是内联声明（与 bullet 的 target 同一先例）。 */
  z.object({ kind: z.literal('vs_floor'), floor: z.number().finite() }).strict(),
  /** 低于阈值标红，其余不着色。 */
  z.object({ kind: z.literal('below_floor'), floor: z.number().finite() }).strict(),
  /** 负数标红。 */
  z.object({ kind: z.literal('negative') }).strict(),
])
// TableMeasure += decimals、tone、muted（整列浅灰）
// KpiPanel += decimals、tone、badge、subLine、hover、receipt: 'link' | 'hover'
// TablePanel += columnLabels、hide、summary: 'total'、footerRow: { column, equals }
// HierarchyTablePanel += labelColumn
// ReportSpec += presentation: { header?, periodBar?, print?, density?: 'compact', emptyText? }
```

`superRefine` 新规则（错误码写进测试）：

| 规则 | 错误码 |
|---|---|
| KPI `subLine` 必须能被 `parseTokens` 解析，且每个 `{{metric:…}}` 引用的指标在报表内已声明 | `KPI_SUBLINE_TOKEN_INVALID` / `KPI_SUBLINE_METRIC_NOT_IN_REPORT` |
| `tone.kind === 'vs_target'` 时 `targetLabel` 必须是同面板另一度量的列头 | `TONE_TARGET_LABEL_NOT_FOUND` |
| `footerRow.column` 必须是面板的分组维 | `FOOTER_ROW_COLUMN_NOT_DIM` |
| （实施订正）`presentation.header.subtitle` 含 `range` 但报表没有 `period` | 不放进 schema：模板编译时还没有期（期由生成器按实例后挂），改由语义 lint 给 `HEADER_RANGE_WITHOUT_PERIOD`（warn，不拦发布） |

- [ ] **Step 1: 写失败的测试**：每条规则一个用例（合法通过、非法报对应错误码）；旧 spec 不带新字段照常通过。
- [ ] **Step 2: 跑到红**
- [ ] **Step 3: 最小实现**（zod + refine + `report-query.ts` 的 `if (p.summary === 'total') mBody.total = true` + `mergeMeasureResults` 返回 `totals: Record<string, number | string | null>`）
- [ ] **Step 4: 跑到绿**：`pnpm --filter data test`、`pnpm --filter data typecheck`
- [ ] **Step 5: 提交** `feat(data): 报表语言加呈现字段（P4-1 Task 3）`

## Task 4: KPI 卡

**Files**
- Create: `modules/data/console/reports/kpi-totals.ts`（把 `KpiCard.tsx` 里的 `totalOf` / `totalCache` / `resetCoverageCache` 挪出来共用；`totalOf` 回包多带回 `watermark`、`materialized_at`）
- Modify: `modules/data/console/reports/KpiCard.tsx`
- Modify: `modules/data/console/reports/ReportView.tsx`（把 `reportId` 传给需要悬停卡的 KPI；见 Task 6）
- Test: `KpiCard.test.tsx`

渲染（声明了 `badge` / `subLine` / `tone` / `hover` 任一才进入这套；否则逐字不变）：

```tsx
const legacy = panel.badge !== undefined || panel.subLine !== undefined || panel.tone !== undefined || panel.hover === true
<Card
  size="small" title={panel.title} className={panel.hover === true ? 'data-report-kpi-hover' : undefined}
  extra={panel.badge === true ? <DataStatusChip status={status} /> : undefined}
>
  <Typography.Title level={3} style={{ margin: 0, color: valueColor }} data-testid="kpi-value">
    {current === undefined ? '…' : current === null ? '—' : formatValue(current, panel.format, panel.decimals)}
  </Typography.Title>
  {panel.subLine !== undefined && <div data-testid="kpi-subline">{subLine ?? '…'}</div>}
  {panel.hover === true && (
    <div className="data-report-kpi-hovercard" data-testid="kpi-hover">
      总目标 {den === null ? '—' : formatValue(den, 'currency_wan')}<br />
      总完成 {num === null ? '—' : formatValue(num, 'currency_wan')}<br />
      完成率 {current === null ? '—' : formatValue(current, 'percent', 1)}
      {panel.receipt === 'hover' && receiptCtx !== undefined && <Button type="link" …>计算过程</Button>}
    </div>
  )}
</Card>
```

- 副行：`parseTokens(panel.subLine)` → 每个 metric token 走 `totalOf(token.metricId, args)` → `formatValue(total, token.fmt, token.decimals)`，缺数给 `—`。
  分子 / 分母与副行引用同一指标时命中同一份缓存 ⇒ 不多发请求。
- 着色：`tone.pace` ⇒ `threeToneOf(current, pace)`；`tone.vs_floor` ⇒ `threeToneOf(current, floor)`；取时间进度只发一次（`totalOf`，六张卡共享）。
- 徽标：`dataStatusOf({ numerator, denominator, watermark, periodTo: args.bizday.to, today })`；中文 + 语义色。
- 请求预算：六张卡首屏发出的不同请求体 = 分子 4 + 分母 4 + 时间进度 1。

- [ ] **Step 1: 写失败的测试**（`KpiCard.test.tsx` 追加；mock `apiSend`）
  1. 副行把两个 token 换成格式化后的合计；缺数显示 `—`。
  2. `badge` 显示「部分」，`denominator = 0` 显示「未就绪」。
  3. `tone: pace` 且 0.364 / 0.516 ⇒ 值的颜色是 `#E5484D`。
  4. `hover` 悬停卡有三行；`receipt: 'hover'` 时「计算过程」在悬停卡里、卡面没有。
  5. 不带新字段的旧 KPI：快照与改动前一致（现有用例不改）。
- [ ] **Step 2: 跑到红**
- [ ] **Step 3: 最小实现**
- [ ] **Step 4: 跑到绿**：`pnpm --filter data test -- KpiCard`
- [ ] **Step 5: 提交** `feat(data): KPI 卡加徽标、副行、着色与悬停卡（P4-1 Task 4）`

## Task 5: 表格与层级表

**Files**
- Create: `modules/data/console/reports/cells.ts`（单元格唯一的呈现函数）
- Create: `modules/data/console/reports/report-density.css`
- Modify: `modules/data/console/reports/ReportView.tsx`（table 分支：`hide` / `columnLabels` / 空值文案 / 着色 / 合计行 / 表尾行 / 紧凑密度）
- Modify: `modules/data/console/reports/HierarchyTable.tsx`（首列标题、缩进 24、着色、紧凑密度、内容区最高 448px 表头吸顶）
- Test: `SpecView.test.tsx`（table）、`HierarchyTable.test.tsx`、`cells.test.ts`

```ts
// cells.ts
export interface MeasureLike {
  label?: string; metricId: string
  format?: ValueFormat; decimals?: number; tone?: z.infer<typeof ToneSchema>
  colorSemantics?: 'target'; target?: number; muted?: boolean
}
export interface CellContext { pace: number | null; emptyText: string; row?: Record<string, number | null> }
export function measureCellOf(raw: unknown, m: MeasureLike, ctx: CellContext): { text: string; color?: string }
```

- 值缺 ⇒ `ctx.emptyText`；否则 `formatValue(num, m.format ?? 'number', m.decimals)`。
- 着色：`pace` / `vs_target` / `vs_floor` 走 `threeToneOf`；`below_floor` 低于阈值红；`negative` 负数红；
  没声明 `tone` 时保持 W2 的 `colorSemantics: 'target'`（≥ 目标绿 / 否则红）；`muted` 浅灰 `#9AA0A6`。
- `hide`：这些列不渲染；`columnLabels`：列显示名（键 = 回包列名或度量列头）。
- `summary: 'total'`：末行「合计」—— 第一列写「合计」，各度量列显示回包 `total`（按列格式化；缺 ⇒ `emptyText`），维度列留空。
- `footerRow`：把 `column = equals` 的那一行（如类别的「合计」）从数据行挪到表尾，样式同合计行。
- 时间进度：`ReportView` 收集所有 `tone.kind === 'pace'` 的指标，各取一次 `totalOf`，经 props 传给表格与层级表。
- 紧凑密度：`presentation.density === 'compact'` ⇒ 外层加类 `data-report-compact`；CSS 把表格行高降到 33px、字号 12，数字等宽。

- [ ] **Step 1: 写失败的测试**
  - `cells.test.ts`：五种 tone、`muted`、W2 兼容、缺值文案。
  - `SpecView.test.tsx`：`hide` 后表头不含 `system_book`；`columnLabels` 把 `brand_name` 显示成「品牌」；`summary: 'total'` 末行「合计 ¥870.6万」；`footerRow` 把合计行挪到表尾。
  - `HierarchyTable.test.tsx`：`labelColumn` 改首列标题；`tone: pace` 下 0.3 / 0.5 的格子是红色。
- [ ] **Step 2: 跑到红**
- [ ] **Step 3: 最小实现**
- [ ] **Step 4: 跑到绿**：`pnpm --filter data test`
- [ ] **Step 5: 提交** `feat(data): 表格加列显示名、隐藏列、着色、合计行与紧凑密度（P4-1 Task 5）`
- [ ] **Step 6: 回填「探针」节**

## Task 6: 页头、板名与挂监控位置

**Files**
- Modify: `modules/data/domain/query-service.ts`（新鲜度面多回一个 `materialized_at`，取自已有的 `matAt`，格式 `YYYY-MM-DD HH:mm`）
- Modify: `modules/data/console/reports/ReportView.tsx`（页头、`presentation.periodBar / print`、标题占位、挂监控收进「⋯」）
- Create: `modules/data/domain/report-title.ts`（`resolvePanelTitle(title, { reportTitle, range })`；占位闭集 `{title}`、`{range}`）
- Test: `query-service` 相关测试、`report-title.test.ts`、`SpecView.test.tsx` / `standalone` 测试

- 页头（仅独立页 `/r/:id`，且声明了 `presentation.header`）：`← {back.label}`、标题、徽标「进行中 / 已结束」（按期初末期与今天比，纯日期，不读目标期状态）、
  副标题 `{from} ~ {to} · 数据更新 {min(materialized_at)} · 最近查询 {max(materialized_at)}`；时间取自 KPI 分子回包，取不到的那一段不写。
- `periodBar: false` ⇒ 不渲染 `当前视图…`、时间切换条、月份框；`print: false` ⇒ 不渲染「打印」。
- 板名占位：`{title}` = 报表标题；`{range}` = `12月1日-12月31日`。
- 挂监控：`presentation.periodBar === false` 时面板头不再放「挂监控」，统一收进页头「⋯」菜单（逐板块列一项，打开原有的 `MonitorModal`）。

- [ ] **Step 1: 写失败的测试**
- [ ] **Step 2: 跑到红**
- [ ] **Step 3: 最小实现**
- [ ] **Step 4: 跑到绿**：`pnpm --filter data test`、`pnpm --filter data typecheck`
- [ ] **Step 5: 提交** `feat(data): 报表页头徽标与副标题、板名占位、挂监控收进页头（P4-1 Task 6）`

## Task 7: 目标看板模板换装与生成器

**Files**
- Modify: `modules/data/domain/report-templates.ts`（`TemplateSlot` / `TemplateMeasure` / `ReportTemplate` 加对应字段并透传；`goalDashboardSlots()` 换装）
- Modify: `scripts/goal-period-report.mjs`（标题规则；既有实例先按 `goal_period.report_id` 找）
- Test: `report-templates.test.ts`、`scripts/goal-period-report.test.mjs`

模板目标形态（对照设计 §4）：

| 板块 | 要点 |
|---|---|
| 全页 | `presentation: { header: { badge: 'period', subtitle: ['range','data_updated','last_collected'], back: { label: '目标', href: '/console/goals' } }, periodBar: false, print: false, density: 'compact', emptyText: '—' }` |
| KPI ×6 | 标题：门店零售金额完成率 / 门店配送金额完成率 / 供应链出库目标完成率 / 供应链出库毛利完成率 / 总配销比 / 毛利率；分子 / 分母指标；`format: 'percent', decimals: 1`；`badge`、`subLine`、`hover`、`receipt: 'hover'`；四张达成率 `tone: pace`，毛利率 `tone: { kind: 'vs_floor', floor: 0.12 }` |
| 品牌×指标 | `title: '{title}·品牌×指标'`；`hide: ['system_book']`；`columnLabels: { brand_name: '品牌' }`；7 列中文；金额 `currency_wan`；完成率 `tone: pace`；配销比 `decimals: 0`；配送毛利、配送毛利率（`tone: { kind: 'vs_floor', floor: 0.12 }`）；`slice.total: true` + `summary: 'total'` |
| 门店零售/配送 | `title: '{title}·门店零售/配送数据报表'`；`labelColumn: '大区名称'`；列头与设计 §4 一致；去掉出库毛利列 |
| 类别出库 | `title: '{title}·供应链出库·品类汇总'`；`columnLabels: { category: '类别' }`；`footerRow: { column: 'category', equals: '合计' }`；去掉时间进度列 |
| 顺序与并排 | KPI → 品牌 → 门店 → 商品销售 TOP → 商品出库 TOP → 类别 → 供应链（span 12）+ 外部批发（span 12） |

标题规则（2026-12-17 人裁订正）：`dashboardTitle(period)` = `<月>月经营指标`（按老系统，不读方案 label）。

- [ ] **Step 1: 写失败的测试**（更新被钉住的断言：面板数、顺序、标题、列头、格式；生成器标题与实例查找）
- [ ] **Step 2: 跑到红**
- [ ] **Step 3: 最小实现**
- [ ] **Step 4: 跑到绿**：`pnpm --filter data test`、`pnpm test:guard`、`pnpm typecheck`
- [ ] **Step 5: 提交** `feat(goals): 目标看板模板按 data-analysis 换装（P4-1 Task 7）`

## Task 8: 设计正典与台账

**Files**
- Modify: `DESIGN.md`（Decisions Log 加 6 行，对应设计 §6）
- Modify: `docs/superpowers/plans/2026-11-13-report-platform-roadmap.md`（§11 P4 行：PR / 证据 / 偏离；N5 回填）
- Modify: `docs/architecture.md`（仅当其中列有报表语言不变量时，加一行指向设计 §3）

- [ ] **Step 1: 写** DESIGN.md 决策记录（表格行高、状态量着色、KPI 徽标样式、万格式、语义色沿用、界面不写教程保持）
- [ ] **Step 2: 提交** `docs(design): 登记目标看板对齐 data-analysis 的 6 条设计偏离（P4-1 Task 8）`

## Task 9: 验收与上线

- [ ] **Step 1: 全量**：`pnpm typecheck`、`pnpm test`（本机 `DATABASE_URL` 指向本地 compose pg）
- [ ] **Step 2: PR**：标题 `feat(goals): 目标看板呈现对齐 data-analysis（一）——页头、KPI 卡、表格、模板换装`，body 写 `Closes #3263`，等 `mergeStateStatus=CLEAN`
- [ ] **Step 3: 合并后立即重开 #3263**（总账未完），并 rerun discipline / gates
- [ ] **Step 4: 确认部署成功**（进容器核对新代码），此时线上无可见变化（模板未重发）
- [ ] **Step 5: 先重发 2026-11**：`scripts/goal-period-report.mjs --apply --republish --template goal_dashboard_p1 --period 2026-11`（按脚本实际参数），核对该期数字与重发前逐格一致
- [ ] **Step 6: 并排截图**（电脑 1702 / 手机 390）：平台 2026-11 vs 老系统 11 月看板，按设计 §1.1 逐行勾；记录加载耗时
- [ ] **Step 7: 用户认可后重发当月**，再截一次；回填路线图 N5、总账 issue 勾 P4-1、记忆
