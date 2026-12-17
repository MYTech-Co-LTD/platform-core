// KpiCard.tsx — 报表 KPI 卡（计划 2026-10-26 Task 6）。
//
// 语义纪律（与 domain/report-spec.ts 的写入侧校验一一对应，前端不另行放宽）：
//  · **比率 = 两个可加 L1 相除**：分子/分母各自走**显式合计**查询（`args.total === true`
//    → /query 回包 `total` 字段），**不在前端对明细行求和**——明细可能被 LIMIT 截断，
//    前端求和就是错数。写入侧已保证 kpi 的指标 `totalable === true`。
//  · **历史不足显示 `-`**：无数据 / 对比期无数据 / 零分母 / 对比基数为 0，一律 `-`，
//    不显示 0、∞、空白（spec 全局约束）。
//  · 对比段（`compareRange`）由调用方算好：`prev_period` / `prev_month` 的取法在
//    domain/report-period.ts，本组件只管「当前段 vs 对比段」。
//  · `goodDirection` 只影响**颜色**，不影响数值与文案。
//  · 值与差值的格式化 / 颜色语义在 domain/report-format.ts（AI 文本事实包与模板共用同一套，
//    两处数字文案才逐字一致）；本组件只管取数与呈现。
import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Card, Descriptions, Drawer, InputNumber, Table, Typography } from 'antd'
import { apiPostBlob, apiSend, messageOf } from '../lib/api'
import type { DateRange } from '../../domain/report-period'
import {
  comparisonCovered, coverageOfQueryResult, coverageQueryBodyOf, type CoverageInfo,
} from '../../domain/report-query'
import {
  DATA_STATUS_COLOR, DATA_STATUS_LABEL, TONE_COLOR, dataStatusOf, formatDelta, formatValue, threeToneOf, toneOf,
  type DataStatus,
} from '../../domain/report-format'
import { parseTokens } from '../../domain/report-token-parse'
import type { KpiPanel, PeriodSpec } from '../../domain/report-spec'
import type { ReportReceipt } from '../../domain/report-receipt'
import { resetTotalCache, totalOf } from './kpi-totals'
import './report-presentation.css'

/**
 * KPI 值的组成（P4-1）：值 + 分子 / 分母合计 + 来源水位。老式样只用 `value`；
 * 副行、徽标、悬停卡用的都是**同一次**取数已经拿到的数，不多发请求。
 * 分子 / 分母各自走显式合计（`kpi-totals.ts`），比率在这里相除（历史行为，逐字不变）。
 */
interface KpiParts {
  value: number | null
  num: number | null
  /** 单指标卡为 undefined。 */
  den: number | null | undefined
  watermark: string | null
  materializedAt: string | null
}

async function partsOf(panel: KpiPanel, args: Record<string, unknown>): Promise<KpiParts> {
  const numFace = await totalOf(panel.metricId, args)
  const base = { watermark: numFace.watermark, materializedAt: numFace.materialized_at }
  if (numFace.total === null) return { value: null, num: null, den: undefined, ...base }
  if (panel.denominatorMetricId === undefined) return { value: numFace.total, num: numFace.total, den: undefined, ...base }
  const denFace = await totalOf(panel.denominatorMetricId, args)
  if (denFace.total === null || denFace.total === 0) return { value: null, num: numFace.total, den: denFace.total, ...base }
  return { value: numFace.total / denFace.total, num: numFace.total, den: denFace.total, ...base }
}

const NO_PARTS: KpiParts = { value: null, num: null, den: undefined, watermark: null, materializedAt: null }

/** 北京的今天（`YYYY-MM-DD`）——与数据侧的新鲜度判定同一个格式器，不各算各的钟。 */
const BEIJING_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })

/**
 * 副行（P4-1）：L2 token 文本 → 把每个 `{{metric:…}}` 换成该指标的合计。语法与解析器和 text 面板是同一份；
 * 取数走 KPI 卡既有的合计查询（同一条授权 / 脱敏 / 审计链），分子 / 分母 / 时间进度命中同一份缓存。
 * 缺数显示 `—`（不显示 0）。写侧已保证语法合法且指标都在报表内；万一解析失败，显式报出来，不吞成原文。
 */
async function subLineOf(text: string, args: Record<string, unknown>): Promise<string> {
  const parsed = parseTokens(text)
  if (!parsed.ok) return '副行引用无法解析'
  let out = text
  for (const token of parsed.tokens) {
    const value = token.kind === 'metric' ? (await totalOf(token.metricId, args)).total : null
    const shown = value === null ? '—' : formatValue(value, token.fmt ?? 'number', token.decimals)
    out = out.replaceAll(token.raw, shown)
  }
  return out
}

/**
 * 指标的数据覆盖（issue #1078）：最早有数日 + 水位。走 `/query` 的明细形态
 * （`orderBy bizday asc` + `limit 1`），同一授权/掩码/审计通道；探测失败 ⇒ null。
 *
 * 缓存（#1093）：一张报表 8 张 KPI 会复用同一批指标（销售额/订单数各被多张卡使用），
 * 每卡各探一次会把首屏请求翻倍。60s TTL + in-flight 去重；**失败不缓存**（下次重试）。
 */
const COVERAGE_TTL_MS = 60_000
const coverageCache = new Map<string, { at: number; value: Promise<CoverageInfo | null> }>()

/** 测试钩子：清空覆盖探测 / 合计缓存（用例之间 mock 结果不同）。 */
export function resetCoverageCache(): void {
  coverageCache.clear()
  resetTotalCache()
}

async function coverageOf(metricId: string, args: Record<string, unknown>): Promise<CoverageInfo | null> {
  const body = coverageQueryBodyOf(metricId, args)
  const key = JSON.stringify(body)
  const hit = coverageCache.get(key)
  if (hit !== undefined && Date.now() - hit.at < COVERAGE_TTL_MS) return hit.value
  const value = (async (): Promise<CoverageInfo | null> => {
    try {
      return coverageOfQueryResult(await apiSend('/query', 'POST', body))
    } catch {
      // 探测失败与「覆盖未知」同呈现：不出对比（宁可不出，不出假数）。
      return null
    }
  })().then((v) => {
    if (v === null) coverageCache.delete(key)
    return v
  })
  coverageCache.set(key, { at: Date.now(), value })
  return value
}

/** 计算凭证的调用上下文（R1）：缺省 = 这张卡不提供「计算过程」。 */
export interface ReceiptCtx {
  reportId: string
  panelIndex: number
  period: PeriodSpec | null
  branchNum?: string
  version?: number
  preview?: 'draft'
}

export function KpiCard({
  panel, args, compareRange, yoyRange = null, receiptCtx, onSettled, onFreshness, periodEnd,
}: {
  panel: KpiPanel
  args: Record<string, unknown>
  compareRange: DateRange | null
  /** 去年同期区间（同比）；null = 不展示同比。 */
  yoyRange?: DateRange | null
  /** 计算凭证（口径/窗口/范围/按日组成 + 明细导出）；缺省不显示入口。 */
  receiptCtx?: ReceiptCtx
  /**
   * 本次取数**收敛**（成功/失败）时回调一次。只给「准备打印」用：打印全部页面时必须等
   * KPI 落定，否则纸上印的是 `…`。
   */
  onSettled?: () => void
  /**
   * 来源水位与物化时间变化时回调（P4-1）：报表页头的「数据更新 / 最近查询」用。数来自主取数已拿到的回包，
   * 不多发请求。
   */
  onFreshness?: (face: { watermark: string | null; materialized_at: string | null }) => void
  /**
   * 期间的全跨度期末（P4-1）：数据状态「已完成」的判据是水位到期末。不给时退回查询窗口的期末
   * （当月即今天 ⇒ 只要今天有数就判完成，与老系统不符）。
   */
  periodEnd?: string
}) {
  // undefined = 还没回来（渲染 …）；null = 已知没有数（渲染 -）。两者不可混：缺点面要可辨。
  const [current, setCurrent] = useState<number | null | undefined>(undefined)
  const [previous, setPrevious] = useState<number | null | undefined>(undefined)
  const [yoy, setYoy] = useState<number | null | undefined>(undefined)
  // `-` 的原因（#1085）：覆盖不足 / 覆盖未知 / 对比期无数据，别让用户以为坏了。
  const [compareNote, setCompareNote] = useState<string | null>(null)
  const [yoyNote, setYoyNote] = useState<string | null>(null)
  // 计算凭证：只在点击时取数（多数观看不会打开，不为它增加首屏查询）。
  const [receiptOpen, setReceiptOpen] = useState(false)
  const [receiptBusy, setReceiptBusy] = useState(false)
  const [receipt, setReceipt] = useState<ReportReceipt | null>(null)
  const [receiptErr, setReceiptErr] = useState<string | null>(null)
  const [exportBusy, setExportBusy] = useState(false)
  const [detailNote, setDetailNote] = useState<string | null>(null)
  /** 用户手工算的数（R1 差异分解）：只在点「对一下」时随请求发给服务端。 */
  const [userValue, setUserValue] = useState<number | null>(null)
  // 呈现对齐 data-analysis（P4-1）：徽标 / 副行 / 着色 / 悬停卡。只有声明了的卡才取这些、才渲染。
  const [parts, setParts] = useState<KpiParts>(NO_PARTS)
  const [subLine, setSubLine] = useState<string | undefined>(undefined)
  // undefined = 还没回来；null = 已知没有数。
  const [pace, setPace] = useState<number | null | undefined>(undefined)

  const receiptBody = (withUser?: number | null, format?: 'csv' | 'xlsx') => ({
    panelIndex: receiptCtx!.panelIndex,
    period: receiptCtx!.period,
    ...(receiptCtx!.branchNum === undefined ? {} : { branchNum: receiptCtx!.branchNum }),
    ...(receiptCtx!.version === undefined ? {} : { version: receiptCtx!.version }),
    ...(receiptCtx!.preview === undefined ? {} : { preview: receiptCtx!.preview }),
    ...(withUser === undefined || withUser === null ? {} : { userValue: withUser }),
    ...(format === undefined ? {} : { format }),
  })

  const openReceipt = async (withUser?: number | null): Promise<void> => {
    if (receiptCtx === undefined) return
    setReceiptOpen(true)
    setReceiptBusy(true)
    setReceiptErr(null)
    try {
      setReceipt(await apiSend(`/reports/${receiptCtx.reportId}/receipt`, 'POST', receiptBody(withUser)) as ReportReceipt)
    } catch (e) {
      setReceiptErr(messageOf(e))
    } finally {
      setReceiptBusy(false)
    }
  }

  const downloadDetail = async (format: 'csv' | 'xlsx' = 'csv'): Promise<void> => {
    if (receiptCtx === undefined) return
    setExportBusy(true)
    setDetailNote(null)
    try {
      const { blob, filename, headers } = await apiPostBlob(
        `/reports/${receiptCtx.reportId}/receipt/detail`, receiptBody(undefined, format),
      )
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename ?? (format === 'xlsx' ? 'detail.xlsx' : 'detail.csv')
      a.click()
      URL.revokeObjectURL(url)
      if (headers.get('x-truncated') === 'true') {
        setDetailNote(
          `明细超过导出上限，仅导出前 ${headers.get('x-row-count') ?? '?'} 行；请缩小时间窗再导`,
        )
      }
    } catch (e) {
      setReceiptErr(messageOf(e))
    } finally {
      setExportBusy(false)
    }
  }

  const downloadReceipt = async (format: 'csv' | 'xlsx' = 'csv'): Promise<void> => {
    if (receiptCtx === undefined) return
    setExportBusy(true)
    try {
      const { blob, filename } = await apiPostBlob(
        `/reports/${receiptCtx.reportId}/receipt/export`, receiptBody(undefined, format),
      )
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename ?? (format === 'xlsx' ? 'receipt.xlsx' : 'receipt.csv')
      a.click()
      URL.revokeObjectURL(url)
    } catch (e) {
      setReceiptErr(messageOf(e))
    } finally {
      setExportBusy(false)
    }
  }

  // 回调身份每次渲染都可能变：放 ref 里，effect 依赖不受它影响。
  const settledRef = useRef(onSettled)
  settledRef.current = onSettled

  useEffect(() => {
    let alive = true
    setCurrent(undefined)
    setPrevious(undefined)
    setYoy(undefined)
    setCompareNote(null)
    setYoyNote(null)
    /** 取一个对比区间的值；整段落在覆盖内才返回数（否则 note 说明原因）。 */
    async function baselineOf(range: DateRange, label: string): Promise<{ value: number | null; note: string | null }> {
      const [cov, denCov] = await Promise.all([
        coverageOf(panel.metricId, args),
        panel.denominatorMetricId === undefined
          ? Promise.resolve<CoverageInfo | null>(null)
          : coverageOf(panel.denominatorMetricId, args),
      ])
      const numCovered = comparisonCovered(range, cov)
      const denCovered = panel.denominatorMetricId === undefined || comparisonCovered(range, denCov)
      if (!numCovered || !denCovered) {
        const unknown = cov === null || (panel.denominatorMetricId !== undefined && denCov === null)
        const from = !numCovered ? cov?.from : denCov?.from
        return {
          value: null,
          note: unknown
            ? `对比期数据覆盖未知，暂不展示${label}`
            : from === undefined
              ? `对比期数据覆盖不足，暂不展示${label}`
              : `对比期数据覆盖不足（数据自 ${from} 起）`,
        }
      }
      const value = (await partsOf(panel, { ...args, bizday: range })).value
      return { value, note: value === null ? '对比期无数据或基数无定义' : null }
    }
    async function load() {
      try {
        const cur = await partsOf(panel, args)
        if (!alive) return
        setCurrent(cur.value)
        setParts(cur)
        if (compareRange !== null) {
          const prev = await baselineOf(compareRange, '环比')
          if (!alive) return
          setPrevious(prev.value)
          setCompareNote(prev.note)
        }
        if (yoyRange !== null) {
          const y = await baselineOf(yoyRange, '同比')
          if (!alive) return
          setYoy(y.value)
          setYoyNote(y.note)
        }
      } catch {
        // denied / 上游错误与「没有数」同呈现（-）：KPI 卡不承担错误详情，
        // 面板级的错误面由同报表的 line/table 面板承担。
        if (alive) {
          setCurrent(null)
          setParts(NO_PARTS)
          if (compareRange !== null) setPrevious(null)
          if (yoyRange !== null) setYoy(null)
        }
      } finally {
        // 收敛信号（打印准备用）：成功/失败都算；卸载导致的替换不算（新 effect 会重报）。
        if (alive) settledRef.current?.()
      }
    }
    void load()
    return () => { alive = false }
    // args/compareRange 是每次渲染的新对象：按内容（JSON）比对，避免父级重渲染触发重查。
    // panel 的身份字段参与依赖；format/goodDirection 只影响呈现，不触发取数。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel.metricId, panel.denominatorMetricId, JSON.stringify(args), JSON.stringify(compareRange), JSON.stringify(yoyRange)])

  const onFreshnessRef = useRef(onFreshness)
  onFreshnessRef.current = onFreshness
  useEffect(() => {
    onFreshnessRef.current?.({ watermark: parts.watermark, materialized_at: parts.materializedAt })
  }, [parts.watermark, parts.materializedAt])

  // 副行与时间进度：点开才需要的两处小取数，各自一次；args 变了跟着重来。合计有 30s 缓存，与上面的主取数共用。
  const argsKey = JSON.stringify(args)
  useEffect(() => {
    if (panel.subLine === undefined) return
    let alive = true
    setSubLine(undefined)
    void subLineOf(panel.subLine, JSON.parse(argsKey) as Record<string, unknown>).then((t) => { if (alive) setSubLine(t) })
    return () => { alive = false }
  }, [panel.subLine, argsKey])
  useEffect(() => {
    if (panel.tone?.kind !== 'pace') return
    let alive = true
    setPace(undefined)
    void totalOf(panel.tone.paceMetricId, JSON.parse(argsKey) as Record<string, unknown>)
      .then((f) => { if (alive) setPace(f.total) })
      .catch(() => { if (alive) setPace(null) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel.tone?.kind === 'pace' ? panel.tone.paceMetricId : '', argsKey])

  const deltaOf = (v: number | null | undefined): string =>
    current === undefined || current === null || v === undefined || v === null
      ? '-'
      : formatDelta(current, v, panel.format)
  const toneOfValue = (v: number | null | undefined): 'secondary' | 'success' | 'danger' =>
    current === undefined || current === null || v === undefined || v === null
      ? 'secondary'
      : toneOf(panel, current, v)

  // 老式样的开关（P4-1）：声明了徽标 / 副行 / 着色 / 悬停卡任一才进入；否则逐字走原样。
  const presented = panel.badge === true || panel.subLine !== undefined || panel.tone !== undefined || panel.hover === true
  const numTone = panel.tone?.kind === 'pace'
    ? threeToneOf(current, pace)
    : panel.tone?.kind === 'vs_floor' ? threeToneOf(current, panel.tone.floor) : undefined
  const valueColor = numTone === undefined ? undefined : TONE_COLOR[numTone]
  const status: DataStatus | undefined = panel.badge === true && parts !== undefined
    ? dataStatusOf({
        numerator: parts.num,
        denominator: parts.den,
        watermark: parts.watermark,
        periodTo: periodEnd
          ?? (typeof (args.bizday as { to?: unknown } | undefined)?.to === 'string' ? (args.bizday as { to: string }).to : BEIJING_DAY.format(new Date())),
        today: BEIJING_DAY.format(new Date()),
      })
    : undefined
  const receiptOnFace = (panel.receipt ?? 'link') === 'link'
  // 「计算过程」进了悬停卡（`receipt: 'hover'`，且本卡走老式样）：入口不占卡面。
  const receiptInHover = presented && !receiptOnFace
  // 悬停卡 = 声明了三行明细（`hover`），或只是给「计算过程」当容器（比率卡，老系统没有悬停内容）。
  const hoverCard = presented && (panel.hover === true || receiptInHover)

  return (
    <Card
      size="small" title={panel.title}
      className={hoverCard ? 'data-report-kpi-hoverable' : undefined}
      extra={status === undefined ? undefined : (
        <span
          data-testid="kpi-badge" className="data-report-kpi-badge"
          style={{ color: DATA_STATUS_COLOR[status], background: `${DATA_STATUS_COLOR[status]}14` }}
        >
          {DATA_STATUS_LABEL[status]}
        </span>
      )}
    >
      <div style={{ position: 'relative' }}>
      <Typography.Title
        level={3} data-testid="kpi-value"
        style={{ margin: 0, ...(valueColor === undefined ? {} : { color: valueColor }) }}
      >
        {current === undefined
          ? '…'
          : current === null
            ? (presented ? '—' : formatValue(current, panel.format, panel.decimals))
            : formatValue(current, panel.format, panel.decimals)}
      </Typography.Title>
      {compareRange !== null && (
        <div>
          <Typography.Text
            data-testid="kpi-delta"
            type={toneOfValue(previous)}
            style={{ fontSize: 12 }}
            title={compareNote ?? undefined}
          >
            环比 {previous === undefined ? '…' : deltaOf(previous)}
          </Typography.Text>
        </div>
      )}
      {yoyRange !== null && (
        <div>
          <Typography.Text
            data-testid="kpi-yoy"
            type={toneOfValue(yoy)}
            style={{ fontSize: 12 }}
            title={yoyNote ?? undefined}
          >
            同比 {yoy === undefined ? '…' : deltaOf(yoy)}
          </Typography.Text>
        </div>
      )}
      {panel.subLine !== undefined && (
        <div className="data-report-kpi-subline" data-testid="kpi-subline">{subLine ?? '…'}</div>
      )}
      {hoverCard && (
        <div className="data-report-kpi-hovercard" data-testid="kpi-hover">
          {panel.hover === true && (
            <>
              <div>总目标 {parts.den === undefined || parts.den === null ? '—' : formatValue(parts.den, 'currency_wan')}</div>
              <div>总完成 {parts.num === null ? '—' : formatValue(parts.num, 'currency_wan')}</div>
              <div>完成率 {current === undefined || current === null ? '—' : formatValue(current, 'percent', 1)}</div>
            </>
          )}
          {receiptCtx !== undefined && receiptInHover && (
            <Button
              type="link" size="small" data-testid="kpi-receipt"
              style={{ padding: 0, height: 'auto', fontSize: 12 }}
              onClick={() => void openReceipt()}
            >
              计算过程
            </Button>
          )}
        </div>
      )}
      </div>
      {/* 触屏没有悬停：悬停卡出不来，「计算过程」在卡面给一个兜底入口（只在 hover:none 的设备显示）。 */}
      {receiptCtx !== undefined && receiptInHover && (
        <Button
          type="link" size="small" data-testid="kpi-receipt-touch" className="data-report-kpi-receipt-touch"
          onClick={() => void openReceipt()}
        >
          计算过程
        </Button>
      )}
      {receiptCtx !== undefined && (
        <>
          {receiptOnFace && (
            <div style={{ marginTop: 6 }}>
              <Button
                type="link" size="small" data-testid="kpi-receipt"
                style={{ padding: 0, height: 'auto', fontSize: 12 }}
                onClick={() => void openReceipt()}
              >
                计算过程
              </Button>
            </div>
          )}
          <Drawer
            title={`计算过程 · ${panel.title}`}
            width={420}
            open={receiptOpen}
            onClose={() => setReceiptOpen(false)}
            destroyOnClose
          >
            {receiptErr !== null ? (
              <Alert type="error" showIcon message={receiptErr} />
            ) : receiptBusy ? (
              <Typography.Text type="secondary">正在核对…</Typography.Text>
            ) : receipt === null ? null : (
              <>
                <Descriptions
                  column={1} size="small" bordered
                  items={[
                    { key: 'metric', label: '指标', children: `${receipt.metric.title}（${receipt.metric.id}）` },
                    { key: 'definition', label: '口径', children: receipt.metric.definition ?? '未声明口径原文' },
                    ...(receipt.metric.unit === null ? [] : [{ key: 'unit', label: '单位', children: receipt.metric.unit }]),
                    {
                      key: 'window', label: '窗口',
                      children: `${receipt.window.from} ~ ${receipt.window.to}（${receipt.window.mode === 'day' ? '单日' : '区间'}）`,
                    },
                    {
                      key: 'scope', label: '范围',
                      children: [
                        receipt.scope.branchNum === null ? null : `门店 ${receipt.scope.branchNum}`,
                        Object.keys(receipt.scope.args).length === 0 ? null : JSON.stringify(receipt.scope.args),
                      ].filter((x) => x !== null).join(' · ') || '租户范围（无额外过滤）',
                    },
                    {
                      key: 'asof', label: '数据截至',
                      children: receipt.dataAsOf ?? receipt.watermark ?? '未知',
                    },
                    { key: 'value', label: '值', children: receipt.value },
                  ]}
                />
                {receipt.consistent === true ? (
                  <Alert
                    style={{ marginTop: 12 }} type="success" showIcon
                    message={`按日合计 ${receipt.seriesSum} 与合计值一致`}
                  />
                ) : receipt.consistent === false ? (
                  <Alert
                    style={{ marginTop: 12 }} type="error" showIcon
                    message="按日合计与合计值不一致，请勿据此复算"
                  />
                ) : (
                  <Alert
                    style={{ marginTop: 12 }} type="warning" showIcon
                    message="该指标不提供按日合计校验（不可加或未声明 bizday 粒度）"
                  />
                )}
                {receipt.series !== null && (
                  <Table
                    style={{ marginTop: 12 }}
                    size="small" rowKey="day" pagination={false}
                    scroll={{ y: 240 }}
                    columns={[
                      { title: '营业日', dataIndex: 'day' },
                      { title: '值', dataIndex: 'formatted', align: 'right' as const },
                    ]}
                    dataSource={receipt.series}
                  />
                )}
                <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
                  <InputNumber
                    style={{ flex: 1 }} placeholder="我算的是…（可选）"
                    value={userValue}
                    onChange={(v) => setUserValue(typeof v === 'number' ? v : null)}
                  />
                  <Button loading={receiptBusy} onClick={() => void openReceipt(userValue)}>
                    对一下
                  </Button>
                </div>
                {receipt.delta !== null && (
                  <div style={{ marginTop: 10 }}>
                    <Typography.Text strong>
                      你算的 {receipt.delta.userValue}，差额 {receipt.delta.difference}
                    </Typography.Text>
                    {receipt.delta.candidates.length > 0 ? (
                      <ul style={{ margin: '6px 0 0 16px', padding: 0, fontSize: 12 }}>
                        {receipt.delta.candidates.map((c, i) => (
                          <li key={i}>
                            {c.label}：{c.amount}
                            {c.detail === '' ? null : `（${c.detail}）`}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <Typography.Paragraph type="warning" style={{ fontSize: 12, marginTop: 6 }}>
                        {receipt.delta.note}
                      </Typography.Paragraph>
                    )}
                  </div>
                )}
                <div style={{ marginTop: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Button
                    disabled={receipt.series === null} loading={exportBusy}
                    onClick={() => void downloadReceipt('csv')}
                  >
                    下载按日 CSV
                  </Button>
                  <Button
                    disabled={receipt.series === null} loading={exportBusy}
                    onClick={() => void downloadReceipt('xlsx')}
                  >
                    下载按日 Excel
                  </Button>
                  <Button loading={exportBusy} onClick={() => void downloadDetail('csv')}>
                    下载明细行 CSV
                  </Button>
                  <Button loading={exportBusy} onClick={() => void downloadDetail('xlsx')}>
                    下载明细 Excel
                  </Button>
                </div>
                {detailNote === null ? null : (
                  <Alert style={{ marginTop: 8 }} type="warning" showIcon message={detailNote} />
                )}
                {receipt.notes.length > 0 && (
                  <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12 }}>
                    {receipt.notes.join('；')}
                  </Typography.Paragraph>
                )}
              </>
            )}
          </Drawer>
        </>
      )}
    </Card>
  )
}

export default KpiCard
