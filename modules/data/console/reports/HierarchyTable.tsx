// HierarchyTable.tsx — 层级表（P2，spec 2026-12-04-goal-dashboard-p2-hierarchy-design.md）。
//
// 自取面板（与 KpiCard / AiTextPanel 同款）：**不进** ReportView 的统一 jobs 循环。
//  · 每层 = 一次「按本层 dims 服务端分组」的多度量宽表：N 个度量 = N 条 /query（经 /query/batch，
//    按 QUERY_BATCH_MAX 分片）；授权 / 掩码 / 审计与单条 /query 同一条链，本组件零新查询路径。
//  · **按层加载**：首屏只查第 1 层；展开某层的节点才查下一层（三层 39 条查询不必一次全发）。
//  · **零算术**：每格的数逐字来自它自己那次 /query；树只是把各层行按维度值父子相接。
//  · 窄屏（<768px）：只显示 mobileMeasures 指定的列，行末「详情」打开抽屉看该层全部度量
//    （对齐 legacy 的行详情抽屉）；宽表不在手机上横向滚动（R3 约束）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Drawer, Spin, Table, Tooltip, Typography } from 'antd'
import type { TableProps } from 'antd'
import { flattenVisible, hierarchyTreeOf, missingDimsOf, type HierarchyNode } from './hierarchy'
import { QUERY_BATCH_MAX, chunkOf } from '../../domain/report-batch'
import { hierarchyLevelBodiesOf } from '../../domain/report-query'
import { batchResultOf, mergeMeasureResults, type OkResult, type PanelResult } from '../../domain/report-view-result'
import type { HierarchyTablePanel as HierarchyPanel } from '../../domain/report-spec'
import { formatValue } from '../../domain/report-format'
import { measureCellOf } from './cells'
import { useIsMobile } from '../lib/useIsMobile'
import { apiSend, messageOf } from '../lib/api'

/** 列头 tooltip：只给口径不是自明的列（规则细节进 tooltip，不常驻版面——DESIGN.md Copy Discipline）。 */
const COLUMN_HINT: Readonly<Record<string, string>> = {
  当天销售金额: '期内最新一个有数日的销售额（今天有数就是今天至今）',
  最新一日配送金额: '配送的数次日早上才到：这里显示期内最新一个有数日的配送额',
  剩余日均销售目标: '（销售目标 − 销售金额）÷ 剩余天数（至少 1 天）',
  剩余日均配送目标: '（配送目标 − 配送金额）÷ 剩余天数（至少 1 天）',
  配销比目标: '配送目标 ÷ 销售目标',
  配销比: '配送金额 ÷ 销售金额',
}

/**
 * 一层的度量查询：去重 → 按服务端单次上限分片 → 逐条映射结局 → 外连接成一张宽表结果。
 * 任一度量 denied ⇒ 整层 denied；否则任一 error ⇒ 返回该 error（与多度量宽表同语义）。
 */
async function loadLevel(panel: HierarchyPanel, li: number, args: Record<string, unknown>): Promise<PanelResult> {
  const jobs = hierarchyLevelBodiesOf(panel, li, args)
  // 同层内请求体逐字相同（同指标被两列引用）⇒ 只发一次、回包扇出（与 ReportView 的 R4 去重同一纪律）。
  const byKey = new Map<string, Record<string, unknown>>()
  for (const { body } of jobs) byKey.set(JSON.stringify(body), body)
  const keys = [...byKey.keys()]
  const outcomes = new Map<string, PanelResult>()
  await Promise.all(chunkOf(keys, QUERY_BATCH_MAX).map(async (chunk) => {
    try {
      const b = await apiSend('/query/batch', 'POST', {
        queries: chunk.map((key, i) => ({ id: String(i), ...byKey.get(key) })),
      }) as { results?: Array<Record<string, unknown>> }
      const results = b.results ?? []
      // id 是**本片内**的对位键（片与片是各自的请求，互不相干）。
      chunk.forEach((key, i) => outcomes.set(key, batchResultOf(results.find((r) => r.id === String(i)))))
    } catch (e) {
      const failed: PanelResult = { kind: 'error', text: messageOf(e) }
      chunk.forEach((key) => outcomes.set(key, failed))
    }
  }))
  return mergeMeasureResults(
    panel.levels[li]!.measures,
    jobs.map(({ body }) => outcomes.get(JSON.stringify(body)) ?? { kind: 'error', text: '查询缺失' }),
  )
}

const isBlank = (v: unknown): boolean => v === null || v === undefined || v === ''

export function HierarchyTable({
  panel, args, onSettled, paces, emptyText = '-', compact = false, periodEnded = false,
}: {
  panel: HierarchyPanel
  /** 与页面查询同源的 args（ReportView 用 panelArgsOf 装配好传入）。 */
  args: Record<string, unknown>
  /** 首层落定（成功或失败）后调一次——「打印全部」的就绪判据。 */
  onSettled?: () => void
  /** 时间进度（P4-1）：指标 id → 值；由页面统一取一次，层级表自己不为它发请求。 */
  paces?: Record<string, number | null>
  /** 缺值文案（P4-1）。 */
  emptyText?: string
  /** 紧凑密度（P4-1）：缩进 24px、内容区最高 448px（表头吸顶）。 */
  compact?: boolean
  /** 期间已结束（期末早于今天）：声明了 `hideAfterPeriodEnd` 的列显示空值文案。 */
  periodEnded?: boolean
}) {
  const isMobile = useIsMobile()
  const [states, setStates] = useState<Record<number, PanelResult | undefined>>({})
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [detail, setDetail] = useState<HierarchyNode | null>(null)
  const inFlight = useRef(new Set<number>())
  const argsKey = JSON.stringify(args)

  const load = useCallback(async (li: number): Promise<void> => {
    if (inFlight.current.has(li)) return
    inFlight.current.add(li)
    try {
      const result = await loadLevel(panel, li, JSON.parse(argsKey) as Record<string, unknown>)
      setStates((prev) => ({ ...prev, [li]: result }))
    } finally {
      inFlight.current.delete(li)
    }
  }, [panel, argsKey])

  // 首屏只查第 1 层；args（期间/筛选）变了 ⇒ 整棵树重置重查。
  useEffect(() => {
    setStates({})
    setExpanded(new Set())
    setDetail(null)
    void load(0)
  }, [load])

  const settledRef = useRef(onSettled)
  settledRef.current = onSettled
  const firstState = states[0]
  useEffect(() => { if (firstState !== undefined) settledRef.current?.() }, [firstState])

  const toggle = (node: HierarchyNode): void => {
    const nextLi = node.depth + 1
    if (nextLi < panel.levels.length && states[nextLi] === undefined) void load(nextLi)
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(node.key)) next.delete(node.key)
      else next.add(node.key)
      return next
    })
  }

  const loadedKey = JSON.stringify(panel.levels.map((_, li) => (states[li]?.kind === 'ok' ? li : -1)))
  const tree = useMemo(
    () => hierarchyTreeOf(panel, panel.levels.map((_, li) => (states[li]?.kind === 'ok' ? states[li] as OkResult : null))),
    // states 每次渲染是新对象 ⇒ 依赖用「哪些层已 ok」的值签名（args 变化会先把 states 清空 ⇒ 签名必变）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [panel, loadedKey],
  )
  const rows = useMemo(() => flattenVisible(tree, expanded), [tree, expanded])

  if (firstState === undefined) return <Spin size="small" />
  if (firstState.kind === 'denied') return <Alert type="warning" showIcon message="这条口径当前不可用" />
  if (firstState.kind === 'error') return <Alert type="error" showIcon message={firstState.text} />

  // 已 ok 的层缺声明维度 ⇒ 无从拼树（显式点名，不把 undefined 拼进路径）。
  const gapIdx = panel.levels.findIndex((lv, li) => states[li]?.kind === 'ok' && missingDimsOf(lv, states[li] as OkResult).length > 0)
  if (gapIdx >= 0) {
    return <Alert type="error" showIcon message={`返回结果缺少维度列：${missingDimsOf(panel.levels[gapIdx]!, states[gapIdx] as OkResult).join('、')}`} />
  }
  // 下层失败 / 被拒不塌上层：表照常，上方一行人话；下一层不可用 ⇒ 节点不再给展开入口。
  const brokenBelow = panel.levels.findIndex((_, li) => li > 0 && states[li] !== undefined && states[li]?.kind !== 'ok')
  const nextUnavailable = (depth: number): boolean => {
    const s = states[depth + 1]
    return s !== undefined && s.kind !== 'ok'
  }
  const notice = brokenBelow < 0 ? null : states[brokenBelow]?.kind === 'denied'
    ? <Alert type="warning" showIcon message="下一层的口径当前不可用" style={{ marginBottom: 8 }} />
    : <Alert type="error" showIcon message={`下一层数据加载失败：${(states[brokenBelow] as { text: string }).text}`} style={{ marginBottom: 8 }} />

  const first = panel.levels[0]!
  const shown = first.measures
    .map((m, mi) => ({ m, mi }))
    .filter(({ mi }) => !isMobile || first.mobileMeasures?.includes(mi) === true)

  const columns: TableProps<HierarchyNode>['columns'] = [
    {
      title: panel.labelColumn ?? '战区 / 小区 / 门店', key: '__label', fixed: 'left',
      render: (_: unknown, node) => {
        const canDrill = node.depth + 1 < panel.levels.length && !nextUnavailable(node.depth)
        const isOpen = expanded.has(node.key)
        return (
          <div style={{ paddingLeft: node.depth * (compact ? 24 : 20), display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
            {canDrill ? (
              <Button type="text" size="small" aria-label={isOpen ? '收起' : '展开'} aria-expanded={isOpen} onClick={() => toggle(node)}>
                {isOpen ? '▾' : '▸'}
              </Button>
            ) : <span style={{ display: 'inline-block', width: 24 }} />}
            {node.tag !== '' && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>{node.tag} / </Typography.Text>
            )}
            <span style={{ fontWeight: node.depth === 0 ? 600 : 400 }}>{node.label}</span>
          </div>
        )
      },
    },
    ...shown.map(({ m, mi }) => ({
      title: COLUMN_HINT[m.label ?? ''] === undefined
        ? (m.label ?? m.metricId)
        : <Tooltip title={COLUMN_HINT[m.label ?? '']}><span>{m.label}</span></Tooltip>,
      key: `m${mi}`, align: 'right' as const,
      render: (_: unknown, node: HierarchyNode) => {
        const raw = node.values[mi]
        // 各层列形状一致（写侧已校验）⇒ 格式与着色取**该层自己的**度量声明。
        // 单元格呈现只有一个实现（cells.ts，与普通表格共用）；时间进度由页面统一取。
        const own = panel.levels[node.depth]!.measures[mi]!
        const cell = measureCellOf(raw, own, {
          emptyText,
          periodEnded,
          ...(own.tone?.kind === 'pace' ? { pace: paces?.[own.tone.paceMetricId] ?? null } : {}),
          ...(own.tone?.kind === 'vs_target'
            ? { row: Object.fromEntries(panel.levels[node.depth]!.measures.map((m, xi) => {
                const v = node.values[xi]
                const n = typeof v === 'number' ? v : Number(v)
                return [m.label ?? m.metricId, isBlank(v) || !Number.isFinite(n) ? null : n]
              })) }
            : {}),
        })
        return cell.color === undefined ? cell.text : <span style={{ color: cell.color }}>{cell.text}</span>
      },
    })),
    ...(isMobile ? [{
      title: '', key: '__detail', width: 44,
      render: (_: unknown, node: HierarchyNode) => (
        <Button type="text" size="small" aria-label="详情" onClick={() => setDetail(node)}>▸</Button>
      ),
    }] : []),
  ]

  return (
    <>
      {notice}
      <div data-testid="hierarchy-table" style={{ overflowX: 'auto' }}>
        <Table<HierarchyNode>
          size="small" rowKey="key" pagination={false}
          // 行上的 `children` 只是我们拼树用的；不指开的话 antd 会把它当树形数据，
          // 在每行前面再给一个自带的「+」展开钮（与我们自己的 ▸ 重复，且点开是另一套展开）。
          childrenColumnName="__not_tree_children__"
          scroll={compact ? { x: 'max-content', y: 448 } : { x: 'max-content' }}
          locale={{ emptyText: '这一期还没有目标数据' }}
          dataSource={rows} columns={columns}
        />
      </div>
      {tree.orphans.length > 0 && (
        <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          另有 {tree.orphans.length} 行未归入上级
        </Typography.Text>
      )}
      {firstState.truncated && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>结果超过单次查询上限，已截断</Typography.Text>
      )}
      <Drawer
        open={detail !== null} placement="bottom" height="70vh"
        title={detail === null ? '' : `${detail.tag === '' ? '' : `${detail.tag} / `}${detail.label}`}
        onClose={() => setDetail(null)}
      >
        {detail !== null && (
          <Table
            size="small" pagination={false} showHeader={false} rowKey="k"
            dataSource={panel.levels[detail.depth]!.measures.map((m, mi) => ({
              k: m.label ?? m.metricId,
              v: isBlank(detail.values[mi]) ? emptyText : formatValue(Number(detail.values[mi]), m.format ?? 'number', m.decimals),
            }))}
            columns={[{ dataIndex: 'k' }, { dataIndex: 'v', align: 'right' as const }]}
          />
        )}
      </Drawer>
    </>
  )
}
