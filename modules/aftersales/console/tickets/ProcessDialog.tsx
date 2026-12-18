// ProcessDialog.tsx — 处理弹窗（2026-11-26 / #2884 重写）。
//
// ★ 金额仍**只来自服务端**：比例/固定金额变化后调 `POST /tickets/:id/quote`（300ms 防抖），
//   前端**不写任何乘法公式**。预览失败只提示，提交仍由服务端重算——服务端是唯一真相。
// ★ 新增两件必填事实：`opinion`（售后意见，≤500 字）与 `watermarkAt`（水印日期）。
//   处理不再写 `remark`（那是店员填的报损原因）。
import { useEffect, useMemo, useState } from 'react'
import {
  Alert, DatePicker, Descriptions, Input, InputNumber, Modal, Radio, Select, Space, Spin, Typography,
} from 'antd'
import dayjs, { type Dayjs } from 'dayjs'
import type {
  DictItem, DictionariesResponse, Paged, ProcessBody, ProcessResult, QuoteBody, QuoteResult, RuleItem,
  SubmissionQuality, TicketAttachment, TicketDetail,
} from '../../api-types'
import { ApiError, apiGet, apiSend, messageOf } from '../lib/api'
import { formatMinor } from '../lib/format'
import { AttachmentStrip } from './AttachmentStrip'
import { preloadImageAttachments } from './lib/attachment-cache'
import { STATUS_LABEL } from './lib/labels'

/** 提报时间展示到分（2026-12-02）：工单 created_at，只读。 */
const fmtMinute = (v: string | null | undefined): string => (v ? dayjs(v).format('YYYY-MM-DD HH:mm') : '—')

/** 规则表可能是多页（`size` 上限 100）——按 total 翻完，别只读第一页就断定「没有比例」。 */
async function fetchAllRules(): Promise<RuleItem[]> {
  const out: RuleItem[] = []
  for (let page = 1; page <= 20; page++) {
    const body = await apiGet<Paged<RuleItem>>(`/rules?page=${page}&size=100`)
    out.push(...body.items)
    if (out.length >= body.total || body.items.length === 0) break
  }
  return out
}

const ratioText = (r: number): string =>
  r === 0 ? '全额赔付（0%）' : `${(r * 100).toFixed(2).replace(/\.?0+$/, '')}%`

export function ProcessDialog(props: {
  ticketId: number
  open: boolean
  onClose: () => void
  onDone: (result: ProcessResult) => void
  onConflict?: () => void
  onPreview?: (attachments: TicketAttachment[], index: number) => void
}) {
  const [detail, setDetail] = useState<TicketDetail | null>(null)
  const [rules, setRules] = useState<RuleItem[]>([])
  /** 字典（2026-12-10）：提报规范性 / 损耗类别都从这里取，硬编码枚举已退役。 */
  const [dicts, setDicts] = useState<Record<string, DictItem[]>>({})
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [amountType, setAmountType] = useState<'ratio' | 'fixed' | 'reject'>('ratio')
  const [ratio, setRatio] = useState<number | null>(null)
  const [yuan, setYuan] = useState<number | null>(null)
  const [opinion, setOpinion] = useState('')
  // 售后提报规范性（2026-11-28）：必选；门店侧不可见（只存管理端字段）。
  const [quality, setQuality] = useState<SubmissionQuality | null>(null)
  /** 损耗类别（2026-12-10）：选填；门店侧不可见。 */
  const [loss, setLoss] = useState<string | null>(null)
  const [watermark, setWatermark] = useState<Dayjs | null>(dayjs())
  const [quote, setQuote] = useState<QuoteResult | null>(null)
  const [quoteError, setQuoteError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /** 本次打开是否已用详情回填过（二次编辑时不能把已有处理结果清空）。 */
  const [initializedFor, setInitializedFor] = useState<number | null>(null)

  useEffect(() => {
    if (!props.open) return
    setAmountType('ratio')
    setRatio(null)
    setYuan(null)
    setOpinion('')
    setQuality(null)
    setLoss(null)
    setWatermark(dayjs())
    setQuote(null)
    setQuoteError(null)
    setError(null)
    setInitializedFor(null)
  }, [props.open, props.ticketId])

  useEffect(() => {
    if (!props.open) return
    let alive = true
    setLoading(true)
    setLoadError(null)
    Promise.all([
      apiGet<TicketDetail>(`/tickets/${props.ticketId}`),
      fetchAllRules(),
      apiGet<DictionariesResponse>('/dictionaries'),
    ])
      .then(([d, r, dict]) => {
        if (!alive) return
        setDetail(d)
        setRules(r)
        setDicts(dict.dictionaries)
      })
      .catch((e: unknown) => {
        if (alive) setLoadError(messageOf(e))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => { alive = false }
  }, [props.open, props.ticketId])

  // 二次编辑（2026-12-03）：详情到了以后，用**已有处理结果**回填表单；
  // 只在本次打开、且尚未回填过时执行一次（避免覆盖用户正在改的内容）。
  useEffect(() => {
    if (!props.open || !detail || detail.id !== props.ticketId) return
    if (initializedFor === detail.id) return
    // api-types 的 AmountType 只写了 ratio|fixed，但工单落库还有 reject ⇒ 这里按实际三态判。
    const at = detail.amount_type as 'ratio' | 'fixed' | 'reject' | null
    setAmountType(at === 'fixed' ? 'fixed' : at === 'reject' ? 'reject' : 'ratio')
    setRatio(detail.refund_ratio ?? null)
    setYuan(at === 'fixed' ? (detail.amount_minor ?? 0) / 100 : null)
    setOpinion(detail.opinion ?? '')
    setQuality((detail.submissionQuality as SubmissionQuality | '') || null)
    setLoss(detail.loss_category_code || null)
    setWatermark(detail.watermark_at ? dayjs(detail.watermark_at) : dayjs())
    setInitializedFor(detail.id)
  }, [props.open, detail, props.ticketId, initializedFor])

  // 打开处理弹窗即后台预缓存**图片**附件（并发 4，单张失败跳过）。
  // 预览弹窗打开时直接命中这个缓存；关闭/重开处理弹窗也不再重复下载。
  // 视频不预拉字节——预览弹窗用预签名 URL 流式播放。
  useEffect(() => {
    if (!props.open || !detail || detail.id !== props.ticketId) return
    void preloadImageAttachments(detail.attachments)
  }, [props.open, detail, props.ticketId])

  const ratios = useMemo(
    () => [...new Set(rules.map((r) => r.refundRatio).filter((v): v is number => v !== null))]
      .sort((a, b) => a - b),
    [rules],
  )

  // 预览：只走服务端。reject 恒 0，不必打网络。
  useEffect(() => {
    if (!props.open) return
    setQuoteError(null)
    if (amountType === 'reject') {
      setQuote({ status: 'cancelled', amountType: 'reject', amountMinor: 0, refundRatio: null })
      return
    }
    if (amountType === 'ratio' && ratio === null) { setQuote(null); return }
    if (amountType === 'fixed' && yuan === null) { setQuote(null); return }

    const body: QuoteBody = amountType === 'ratio'
      ? { amountType: 'ratio', refundRatio: ratio as number }
      : { amountType: 'fixed', amountMinor: Math.round((yuan as number) * 100) }
    let alive = true
    const timer = setTimeout(() => {
      apiSend<QuoteResult>(`/tickets/${props.ticketId}/quote`, 'POST', body)
        .then((q) => { if (alive) setQuote(q) })
        .catch((e: unknown) => {
          if (!alive) return
          setQuote(null)
          setQuoteError(messageOf(e))
        })
    }, 300)
    return () => { alive = false; clearTimeout(timer) }
  }, [props.open, props.ticketId, amountType, ratio, yuan])

  const opinionOk = opinion.trim().length > 0 && opinion.length <= 500
  const ratioOk = amountType !== 'ratio' || (ratio !== null && ratios.length > 0)
  const fixedOk = amountType !== 'fixed' || yuan !== null
  // 字典选项：只列启用项；已停用的当前值以「（已停用）」保留展示，但提交会被服务端拒绝。
  const qualityAll = dicts.submission_quality ?? []
  const qualityEnabled = qualityAll.filter((x) => x.enabled)
  const qualityOptions = [
    ...qualityEnabled.map((x) => ({ value: x.code, label: x.label })),
    ...(quality && !qualityEnabled.some((x) => x.code === quality)
      ? [{ value: quality, label: `${qualityAll.find((x) => x.code === quality)?.label ?? quality}（已停用）`, disabled: true }]
      : []),
  ]
  const qualityOk = quality !== null && qualityEnabled.some((x) => x.code === quality)
  const lossOptions = (dicts.loss_category ?? []).filter((x) => x.enabled).map((x) => ({ value: x.code, label: x.label }))
  const canSubmit = !busy && !loading && opinionOk && qualityOk && watermark !== null && ratioOk && fixedOk

  const submit = async (): Promise<void> => {
    if (!canSubmit) return
    const watermarkAt = (watermark as Dayjs).format('YYYY-MM-DD')
    const body: ProcessBody = amountType === 'ratio'
      ? { amountType: 'ratio', refundRatio: ratio as number, opinion: opinion.trim(), watermarkAt, submissionQuality: quality as SubmissionQuality, lossCategory: loss ?? undefined }
      : amountType === 'fixed'
        ? { amountType: 'fixed', amountMinor: Math.round((yuan as number) * 100), opinion: opinion.trim(), watermarkAt, submissionQuality: quality as SubmissionQuality, lossCategory: loss ?? undefined }
        : { amountType: 'reject', opinion: opinion.trim(), watermarkAt, submissionQuality: quality as SubmissionQuality, lossCategory: loss ?? undefined }
    setBusy(true)
    setError(null)
    try {
      const result = await apiSend<ProcessResult>(`/tickets/${props.ticketId}/process`, 'POST', body)
      props.onDone(result)
      props.onClose()
    } catch (e: unknown) {
      if (e instanceof ApiError && e.code === 'ALREADY_PROCESSED') {
        // 刷新列表，但**不关弹窗**：用户要看见「已被他人处理」这句，而不是弹窗凭空消失。
        props.onConflict?.()
        setError(messageOf(e))
        return
      }
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  const maxYuan = detail ? detail.damage_amount_minor / 100 : undefined
  const images = detail?.attachments ?? []

  return (
    <Modal
      title={detail
        ? `${detail.status === 'pending' ? '处理工单' : '编辑处理'} ${detail.code}`
        : `处理工单 #${props.ticketId}`}
      open={props.open}
      width={720}
      onCancel={props.onClose}
      onOk={() => void submit()}
      okText="提交"
      cancelText="取消"
      okButtonProps={{ disabled: !canSubmit }}
      confirmLoading={busy}
      destroyOnHidden
    >
      {loading ? <Spin /> : null}
      {loadError ? <Alert type="error" showIcon title={loadError} style={{ marginBottom: 12 }} /> : null}

      {detail ? (
        <Space orientation="vertical" size={12} style={{ width: '100%' }}>
          <Descriptions
            size="small"
            column={2}
            bordered
            items={[
              { key: 'status', label: '状态', children: STATUS_LABEL[detail.status] },
              { key: 'store', label: '门店', children: detail.store_name },
              { key: 'product', label: '商品', children: detail.product_name },
              { key: 'qty', label: '报损数量', children: detail.damage_quantity },
              // 结算行冻结事实（2026-12-02）：只读，批次号可能聚合多个（如「L1、L2」）
              { key: 'lot', label: '批次号', children: detail.settlement_lot_no || '—' },
              { key: 'shipped', label: '发货数量', children: detail.basic_quantity },
              { key: 'unit', label: '单位', children: detail.settlement_unit || '—' },
              { key: 'price', label: '单价', children: formatMinor(detail.settlement_price_minor ?? detail.basic_unit_price_minor) },
              { key: 'damage', label: '报损金额', children: formatMinor(detail.damage_amount_minor) },
              { key: 'order', label: '关联订单', children: detail.related_order || '—' },
              { key: 'arrival', label: '到货时间', children: detail.arrival_at ? detail.arrival_at.replace('T', ' ').slice(0, 16) : '—' },
              // 出库时间（#3307）：服务端按冻结自然键关联取价面带出的源单审核时间；null ⇒ 「—」。
              { key: 'out', label: '出库时间', children: detail.settlement_out_time || '—' },
            ]}
          />

          {/* 报损原因（#3307）：门店提单时填的 `remark`（只读）。与「售后意见」是两回事——
              后者是处理人填的。保留换行；空值占位「—」。放在基本信息表下方、附件上方。 */}
          <div>
            <Typography.Text type="secondary">报损原因</Typography.Text>
            <div style={{ marginTop: 2, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {detail.remark || '—'}
            </div>
          </div>

          {images.length > 0 ? (
            // 2026-12-02：改为缩略图/原视频（图片复用打开弹窗时已预缓存的字节，不额外下载；
            // 视频只用预签名 URL + metadata）。点击仍打开原图/原视频预览。
            <div>
              <Typography.Text>附件</Typography.Text>
              <div style={{ marginTop: 6 }}>
                <AttachmentStrip items={images} onOpen={(i) => props.onPreview?.(images, i)} />
              </div>
            </div>
          ) : null}

          <Radio.Group
            value={amountType}
            onChange={(e) => setAmountType(e.target.value as 'ratio' | 'fixed' | 'reject')}
            options={[
              { label: '按比例', value: 'ratio' },
              { label: '固定金额', value: 'fixed' },
              { label: '驳回', value: 'reject' },
            ]}
            optionType="button"
          />

          {amountType === 'ratio' ? (
            ratios.length === 0
              ? <Alert type="warning" showIcon title="规则表为空，请先在规则页添加规则" />
              : (
                <Select
                  aria-label="售后比例"
                  style={{ width: 240 }}
                  placeholder="选择比例"
                  value={ratio}
                  onChange={setRatio}
                  options={ratios.map((r) => ({ value: r, label: ratioText(r) }))}
                />
              )
          ) : null}

          {amountType === 'fixed' ? (
            <InputNumber
              aria-label="固定金额"
              style={{ width: 200 }}
              min={0}
              max={maxYuan}
              precision={2}
              prefix="¥"
              placeholder="赔付金额"
              value={yuan}
              onChange={(v) => setYuan(typeof v === 'number' ? v : null)}
            />
          ) : null}

          <Space orientation="vertical" size={4}>
            <Typography.Text type="secondary">预计赔付</Typography.Text>
            <Typography.Text strong style={{ fontSize: 18 }}>
              {quoteError ? '—' : quote ? formatMinor(quote.amountMinor) : '—'}
            </Typography.Text>
            {quoteError ? <Alert type="warning" showIcon title={quoteError} /> : null}
          </Space>

          <div>
            <Space size={24} align="start" wrap>
              <div>
                <Typography.Text>售后提报规范性</Typography.Text>
                <div>
                  <Select
                    aria-label="售后提报规范性"
                    style={{ width: 240 }}
                    placeholder="请选择"
                    value={quality}
                    onChange={setQuality}
                    options={qualityOptions}
                  />
                </div>
              </div>
              <div>
                <Typography.Text>损耗类别</Typography.Text>
                <div>
                  <Select
                    aria-label="损耗类别"
                    style={{ width: 240 }}
                    placeholder="选填"
                    allowClear
                    value={loss}
                    onChange={(v?: string) => setLoss(v ?? null)}
                    options={lossOptions}
                    notFoundContent="请先在「售后设置 → 字典」添加损耗类别"
                  />
                </div>
              </div>
            </Space>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              仅内部可见，门店侧不会看到。
            </Typography.Text>
          </div>

          <Space size={24} align="start">
            <div>
              <Typography.Text type="secondary">提报时间</Typography.Text>
              <div>{fmtMinute(detail.created_at)}</div>
            </div>
            <div>
              <Typography.Text>水印时间</Typography.Text>
              <div><DatePicker value={watermark} onChange={setWatermark} style={{ width: 200 }} /></div>
            </div>
          </Space>

          <div>
            {/* 2026-12-03：计数从 TextArea 内部挪到标签行。antd 的 showCount 绝对定位在
                右下角，会压在边框与缩放手柄上（实测）；标签右对齐更干净。 */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <Typography.Text>售后意见</Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {opinion.length} / 500
              </Typography.Text>
            </div>
            <Input.TextArea
              aria-label="售后意见"
              value={opinion}
              onChange={(e) => setOpinion(e.target.value)}
              maxLength={500}
              rows={3}
              placeholder="必填，最多 500 字"
            />
          </div>

          {error ? <Alert type="error" showIcon title={error} /> : null}
        </Space>
      ) : null}
    </Modal>
  )
}
