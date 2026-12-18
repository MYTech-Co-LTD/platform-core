// orders/index.tsx — 管理端「订单」页（#3317）：采集到的结算单（取价面）列表 + 详情抽屉。
//
// 数据源 = `GET /settlement-orders`（按单聚合，服务端筛选/分页）/ `GET /settlement-orders/:orderNo`
// （摘要 + 批次商品明细行）。与移动端选单页看的是同一张取价面 `data.dim_settlement_order_line`。
//
// 交互：筛选草稿（q / 类型 / 门店 / 日期）→ 点「查询」才应用并把页码归 1；重置回默认近 30 天。
// 默认近 30 天：全史 24 万单，不加日期过滤的首屏聚合会慢；日期可清空查全史（提示写在日期框下）。
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Button, DatePicker, Descriptions, Drawer, Input, Select, Space, Spin, Table, Typography } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import dayjs, { type Dayjs } from 'dayjs'
import type {
  Paged, SettlementOrderDetail, SettlementOrderLine, SettlementOrderSummary,
} from '../../api-types'
import { apiGet, messageOf } from '../lib/api'
import { formatMinor } from '../lib/format'
import { ListCard } from '../lib/ui'
import { storeOptionLabel, useAllStores } from '../employees/StorePicker'

const SOURCE_LABEL: Record<string, string> = { transfer: '调出单', wholesale: '批发单' }
const SOURCE_OPTIONS = [
  { value: '', label: '全部类型' },
  { value: 'transfer', label: '调出单' },
  { value: 'wholesale', label: '批发单' },
]

/** 默认日期范围：近 30 天（含今天）。`from/to` 都为空 = 查全史。 */
function defaultRange(): [Dayjs, Dayjs] {
  return [dayjs().subtract(29, 'day'), dayjs()]
}
const fmtDay = (d: Dayjs | null | undefined): string => (d ? d.format('YYYY-MM-DD') : '')

interface AppliedQuery {
  q: string
  source: string
  storeCode: string
  from: string
  to: string
}

const DEFAULT_QUERY: AppliedQuery = (() => {
  const [from, to] = defaultRange()
  return { q: '', source: '', storeCode: '', from: fmtDay(from), to: fmtDay(to) }
})()

function listUrl(applied: AppliedQuery, page: number, size: number): string {
  const p = new URLSearchParams()
  if (applied.q !== '') p.set('q', applied.q)
  if (applied.source !== '') p.set('source', applied.source)
  if (applied.storeCode !== '') p.set('storeCode', applied.storeCode)
  if (applied.from !== '') p.set('from', applied.from)
  if (applied.to !== '') p.set('to', applied.to)
  p.set('page', String(page))
  p.set('size', String(size))
  return `/settlement-orders?${p.toString()}`
}

export default function OrdersPage() {
  const { stores } = useAllStores()

  // 筛选草稿（点「查询」才应用）
  const [qDraft, setQDraft] = useState('')
  const [sourceDraft, setSourceDraft] = useState('')
  const [storeDraft, setStoreDraft] = useState<string | undefined>(undefined)
  const [rangeDraft, setRangeDraft] = useState<[Dayjs, Dayjs] | null>(() => defaultRange())

  const [applied, setApplied] = useState<AppliedQuery>(DEFAULT_QUERY)
  const [page, setPage] = useState(1)
  const [size, setSize] = useState(20)

  const [items, setItems] = useState<SettlementOrderSummary[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [detailFor, setDetailFor] = useState<string | null>(null)
  const [detail, setDetail] = useState<SettlementOrderDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const body = await apiGet<Paged<SettlementOrderSummary>>(listUrl(applied, page, size))
      setItems(body.items)
      setTotal(body.total)
    } catch (e: unknown) {
      setItems([])
      setTotal(0)
      setError(messageOf(e))
    } finally {
      setLoading(false)
    }
  }, [applied, page, size])

  useEffect(() => { void load() }, [load])

  // 详情抽屉：打开时按单号取摘要 + 明细行
  useEffect(() => {
    if (detailFor === null) return
    let alive = true
    setDetail(null)
    setDetailError(null)
    setDetailLoading(true)
    apiGet<SettlementOrderDetail>(`/settlement-orders/${encodeURIComponent(detailFor)}`)
      .then((d) => { if (alive) setDetail(d) })
      .catch((e: unknown) => { if (alive) setDetailError(messageOf(e)) })
      .finally(() => { if (alive) setDetailLoading(false) })
    return () => { alive = false }
  }, [detailFor])

  const submit = (): void => {
    setApplied({
      q: qDraft.trim(),
      source: sourceDraft,
      storeCode: storeDraft ?? '',
      from: fmtDay(rangeDraft?.[0]),
      to: fmtDay(rangeDraft?.[1]),
    })
    setPage(1)
  }

  const reset = (): void => {
    setQDraft('')
    setSourceDraft('')
    setStoreDraft(undefined)
    const [from, to] = defaultRange()
    setRangeDraft([from, to])
    setApplied(DEFAULT_QUERY)
    setPage(1)
  }

  const hasFilter = useMemo(
    () => applied.q !== '' || applied.source !== '' || applied.storeCode !== ''
      || applied.from !== DEFAULT_QUERY.from || applied.to !== DEFAULT_QUERY.to,
    [applied],
  )
  const emptyText = hasFilter
    ? '没有匹配的结算单，请调整筛选条件。'
    : '还没有结算单数据。数据面发布后会出现在这里。'

  const columns: ColumnsType<SettlementOrderSummary> = [
    {
      title: '单号', dataIndex: 'orderNo', width: 190,
      render: (v: string) => (
        <Typography.Link onClick={() => setDetailFor(v)}>{v}</Typography.Link>
      ),
    },
    {
      title: '类型', dataIndex: 'source', width: 90,
      render: (v: string) => SOURCE_LABEL[v] ?? v,
    },
    {
      title: '门店', dataIndex: 'storeName', width: 220,
      render: (_: unknown, r) => (
        <span>
          {r.storeName}
          <Typography.Text type="secondary" style={{ marginLeft: 6, fontSize: 12 }}>{r.storeCode}</Typography.Text>
        </span>
      ),
    },
    { title: '业务日期', dataIndex: 'bizday', width: 110 },
    {
      title: '出库时间', dataIndex: 'outTime', width: 160,
      render: (v: string | null) => v ?? '—',
    },
    { title: '明细行数', dataIndex: 'lineCount', width: 90, align: 'right' },
    {
      title: '数量合计', dataIndex: 'quantity', width: 100, align: 'right',
      render: (v: number | null) => (v === null ? '—' : v),
    },
    {
      title: '金额合计', dataIndex: 'amountMinor', width: 120, align: 'right',
      render: (v: number | null) => formatMinor(v),
    },
  ]

  const lineColumns: ColumnsType<SettlementOrderLine> = [
    { title: '商品编码', dataIndex: 'itemCode', width: 100 },
    { title: '商品名称', dataIndex: 'itemName', render: (v: string | null) => v ?? '—' },
    { title: '批次号', dataIndex: 'lotNo', width: 150, render: (v: string) => v || '—' },
    { title: '单位', dataIndex: 'unitName', width: 70, render: (v: string | null) => v ?? '—' },
    {
      title: '数量', dataIndex: 'quantity', width: 80, align: 'right',
      render: (v: number | null) => (v === null ? '—' : v),
    },
    {
      title: '单价', dataIndex: 'priceMinor', width: 90, align: 'right',
      render: (v: number) => formatMinor(v),
    },
    {
      title: '金额', dataIndex: 'amountMinor', width: 100, align: 'right',
      render: (v: number | null) => formatMinor(v),
    },
    {
      title: '行键', dataIndex: 'lineKey', width: 110,
      render: (v: string) => <Typography.Text type="secondary">{v}</Typography.Text>,
    },
  ]

  return (
    <ListCard>
      <Space wrap style={{ marginBottom: 12 }}>
        <Input
          placeholder="单号 / 商品名称或编码"
          value={qDraft}
          onChange={(e) => setQDraft(e.target.value)}
          onPressEnter={submit}
          allowClear
          style={{ width: 240 }}
        />
        <Select
          aria-label="类型"
          value={sourceDraft}
          onChange={(v: string) => setSourceDraft(v)}
          options={SOURCE_OPTIONS}
          style={{ width: 120 }}
        />
        <Select
          aria-label="门店"
          placeholder="全部门店"
          value={storeDraft}
          onChange={(v?: string) => setStoreDraft(v)}
          options={stores.map((s) => ({ value: s.code, label: storeOptionLabel(s) }))}
          showSearch
          optionFilterProp="label"
          allowClear
          style={{ width: 260 }}
        />
        <DatePicker.RangePicker
          value={rangeDraft}
          onChange={(v) => setRangeDraft(v as [Dayjs, Dayjs] | null)}
          placeholder={['开始日期', '结束日期']}
          allowClear
        />
        <Button type="primary" onClick={submit}>查询</Button>
        <Button onClick={reset}>重置</Button>
      </Space>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
        业务日期默认近 30 天；清空日期可查看全部历史。
      </Typography.Paragraph>

      {error ? <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} /> : null}
      <Typography.Text type="secondary">共 {total} 单</Typography.Text>
      <Table<SettlementOrderSummary>
        rowKey="orderNo"
        size="small"
        dataSource={items}
        loading={loading}
        locale={{ emptyText }}
        pagination={{
          current: page,
          pageSize: size,
          total,
          showSizeChanger: true,
          pageSizeOptions: [20, 50, 100],
          onChange: (p, s) => { setPage(p); setSize(s) },
        }}
        columns={columns}
      />

      <Drawer
        open={detailFor !== null}
        title={detailFor ? `订单 ${detailFor}` : '订单'}
        width={760}
        onClose={() => setDetailFor(null)}
        destroyOnHidden
      >
        {detailLoading ? <Spin /> : null}
        {detailError ? <Alert type="error" showIcon title={detailError} /> : null}
        {detail ? (
          <Space orientation="vertical" size={12} style={{ width: '100%' }}>
            <Descriptions
              size="small"
              column={2}
              bordered
              items={[
                { key: 'orderNo', label: '单号', children: detail.orderNo },
                { key: 'source', label: '类型', children: SOURCE_LABEL[detail.source] ?? detail.source },
                { key: 'store', label: '门店', children: `${detail.storeName}（${detail.storeCode}）` },
                { key: 'bizday', label: '业务日期', children: detail.bizday },
                { key: 'create', label: '制单时间', children: detail.createTime ?? '—' },
                { key: 'out', label: '出库时间', children: detail.outTime ?? '—' },
                { key: 'lines', label: '明细行数', children: detail.lineCount },
                { key: 'qty', label: '数量合计', children: detail.quantity ?? '—' },
                { key: 'amount', label: '金额合计', children: formatMinor(detail.amountMinor) },
              ]}
            />
            <Table<SettlementOrderLine>
              rowKey={(r) => `${r.itemCode}|${r.lotNo}|${r.lineKey}`}
              size="small"
              pagination={false}
              dataSource={detail.lines}
              locale={{ emptyText: '该订单没有明细行' }}
              columns={lineColumns}
            />
          </Space>
        ) : null}
      </Drawer>
    </ListCard>
  )
}
