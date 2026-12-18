// ProcessDialog.test.tsx — 三路提交体 / 服务端金额预览 / 409 分支（2026-11-26 重写，#2884）。
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@platform/sdk/web', () => ({ platformFetch: vi.fn() }))
import { platformFetch } from '@platform/sdk/web'
import { ProcessDialog } from './ProcessDialog'
import { __resetAttachmentCacheForTests } from './lib/attachment-cache'

const m = vi.mocked(platformFetch)
const sends: Array<{ url: string; body: Record<string, unknown> }> = []
const quotes: Array<Record<string, unknown>> = []

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const detail = {
  id: 7,
  code: 'AS-00000007',
  status: 'pending',
  product_name: '苹果',
  store_name: '一号店',
  damage_quantity: 2,
  basic_quantity: 15,
  basic_unit_price_minor: 450,
  settlement_price_minor: 450,
  damage_amount_minor: 900,
  related_order: '',
  arrival_at: null,
  attachments: [],
}

const rules = {
  items: [
    { id: 1, name: '全额', refundRatio: 0, remark: null, createdAt: '' },
    { id: 2, name: '一成', refundRatio: 0.1, remark: null, createdAt: '' },
  ],
  total: 2,
  page: 1,
  size: 100,
}

const DICT = {
  dictionaries: {
    submission_quality: [
      { code: 'normal', label: '正常提交', enabled: true },
      { code: 'false_claim', label: '虚假报损', enabled: true },
      { code: 'late', label: '逾期提报', enabled: true },
    ],
    loss_category: [{ code: 'lc1', label: '运输损耗', enabled: true }],
  },
  defs: {},
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  sends.length = 0
  quotes.length = 0
  fetchMock = vi.fn(async () => new Response(new Blob(['x'], { type: 'image/jpeg' }), { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(() => 'blob:test'), configurable: true })
  Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true })
  __resetAttachmentCacheForTests()
  m.mockReset()
  m.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.includes('/quote')) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      quotes.push(body)
      const fixed = body.amountType === 'fixed'
      return json({
        status: 'completed',
        amountType: body.amountType,
        amountMinor: fixed ? body.amountMinor : 225,
        refundRatio: fixed ? null : body.refundRatio,
        damageAmountMinor: 900,
      })
    }
    if (url.includes('/process')) {
      sends.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return json({ ok: true, id: 7, status: 'completed', amountType: 'ratio', amountMinor: 225 })
    }
    if (url.includes('/tickets/7')) return json(detail)
    if (url.includes('/dictionaries')) return json(DICT)
    if (url.includes('/rules')) return json(rules)
    return json({ error: 'NOT_FOUND' }, 404)
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  __resetAttachmentCacheForTests()
})

function open(onConflict = vi.fn()) {
  render(
    <ProcessDialog
      ticketId={7}
      open
      onClose={() => {}}
      onDone={() => {}}
      onConflict={onConflict}
    />,
  )
  return onConflict
}

/** 按标签选比例：antd Select 用 mousedown 打开（实测有效的驱动方式）。
 *  2026-11-28：弹窗里多了「售后提报规范性」下拉 ⇒ combobox 不止一个，按 DOM 顺序取第一个（比例）。 */
async function pickRatio(label: string): Promise<void> {
  const boxes = await screen.findAllByRole('combobox')
  fireEvent.mouseDown(boxes[0]!)
  fireEvent.click(await screen.findByText(label))
}

/** 售后提报规范性（必选）：倒数第二个 combobox（其后还有「损耗类别」）。 */
async function pickQuality(label = '正常提交'): Promise<void> {
  const boxes = await screen.findAllByRole('combobox')
  fireEvent.mouseDown(boxes[boxes.length - 2]!)
  fireEvent.click(await screen.findByText(label))
}

function fillOpinion(text = '外观破损'): void {
  fireEvent.change(screen.getByLabelText('售后意见'), { target: { value: text } })
}

describe('ProcessDialog', () => {
  it('ratio：提交体带 refundRatio / opinion / watermarkAt（不再带 remark）', async () => {
    open()
    await pickRatio('10%')
    fillOpinion()
    await pickQuality('虚假报损')
    fireEvent.click(screen.getByRole('button', { name: /提\s*交/ }))
    await waitFor(() => expect(sends.length).toBe(1))
    expect(sends[0]!.url).toBe('/api/modules/aftersales/tickets/7/process')
    expect(sends[0]!.body).toMatchObject({
      amountType: 'ratio', refundRatio: 0.1, opinion: '外观破损', submissionQuality: 'false_claim',
    })
    expect(sends[0]!.body.watermarkAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(sends[0]!.body).not.toHaveProperty('remark')
  })

  it('★ 金额只来自服务端：选比例后出现预览值，前端不写公式', async () => {
    open()
    expect(screen.queryByText('¥2.25')).toBeNull()
    await pickRatio('10%')
    await waitFor(() => expect(screen.getByText('¥2.25')).toBeInTheDocument())
    expect(quotes.at(-1)).toEqual({ amountType: 'ratio', refundRatio: 0.1 })
  })

  it('附件显示缩略图（复用打开弹窗时的预缓存，不额外下载）', async () => {
    m.mockImplementation(async (url: string) => {
      if (url.includes('/tickets/7')) {
        return json({
          ...detail,
          attachments: [{ id: 9, objectKey: 'k', contentType: 'image/jpeg', sizeBytes: 10, url: 'https://x/1.jpg' }],
        })
      }
      if (url.includes('/dictionaries')) return json(DICT)
    if (url.includes('/rules')) return json(rules)
      if (url.includes('/quote')) return json({ amountMinor: 0, damageAmountMinor: 900 })
      return json({ error: 'NOT_FOUND' }, 404)
    })
    open()
    await screen.findByText('处理工单 AS-00000007')
    // 标题是缩略图的契约（点击打开原图预览）
    expect(screen.getByTitle('图片 1')).toBeInTheDocument()
    await waitFor(() => expect(document.querySelector('img')).not.toBeNull())
    // 缩略图命中打开弹窗时的预缓存：只下载一次
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
  })

  it('展示冻结的批次号 / 发货数量 / 单位，以及只读提报时间（精确到分）', async () => {
    m.mockImplementation(async (url: string) => {
      if (url.includes('/tickets/7')) {
        return json({
          ...detail,
          settlement_lot_no: 'LOT-1、LOT-2',
          settlement_unit: '箱',
          created_at: '2026-12-02T03:04:05Z',
        })
      }
      if (url.includes('/dictionaries')) return json(DICT)
    if (url.includes('/rules')) return json(rules)
      if (url.includes('/quote')) return json({ amountMinor: 0, damageAmountMinor: 900 })
      return json({ error: 'NOT_FOUND' }, 404)
    })
    open()
    await screen.findByText('处理工单 AS-00000007')
    expect(screen.getByText('LOT-1、LOT-2')).toBeInTheDocument()
    expect(screen.getByText('箱')).toBeInTheDocument()
    expect(screen.getByText('15')).toBeInTheDocument() // basic_quantity
    expect(screen.getByText('提报时间')).toBeInTheDocument()
    expect(screen.getByText(/2026-12-02 \d{2}:04/)).toBeInTheDocument()
  })

  it('二次编辑：用已有处理结果回填，标题为「编辑处理」', async () => {
    m.mockImplementation(async (url: string, init?: RequestInit) => {
      // 顺序要紧：`/tickets/7/process` 也包含 `/tickets/7`，process/quote 必须先判。
      if (url.includes('/process')) {
        sends.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> })
        return json({ ok: true, id: 7, status: 'completed', amountType: 'ratio', amountMinor: 225 })
      }
      if (url.includes('/quote')) {
        return json({ status: 'completed', amountType: 'ratio', amountMinor: 225, refundRatio: 0.1, damageAmountMinor: 900 })
      }
      if (url.includes('/dictionaries')) return json(DICT)
    if (url.includes('/rules')) return json(rules)
      if (url.includes('/tickets/7')) {
        return json({
          ...detail,
          status: 'completed', amount_type: 'ratio', refund_ratio: 0.1, amount_minor: 225,
          opinion: '原意见', watermark_at: '2026-12-01', submissionQuality: 'late',
          processed_at: '2026-12-01T10:00:00Z',
        })
      }
      return json({ error: 'NOT_FOUND' }, 404)
    })
    open()
    await screen.findByText('编辑处理 AS-00000007')
    await waitFor(() => expect(screen.getByLabelText('售后意见')).toHaveValue('原意见'))
    expect(screen.getByText('3 / 500')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /提\s*交/ })).not.toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /提\s*交/ }))
    await waitFor(() => expect(sends.length).toBe(1))
    expect(sends[0]!.body).toMatchObject({
      amountType: 'ratio', refundRatio: 0.1, opinion: '原意见',
      submissionQuality: 'late', watermarkAt: '2026-12-01',
    })
  })

  it('关闭再打开处理弹窗：图片走缓存，不重复下载', async () => {
    m.mockImplementation(async (url: string) => {
      if (url.includes('/tickets/7')) {
        return json({
          ...detail,
          attachments: [
            { id: 9, objectKey: 'k9', contentType: 'image/jpeg', sizeBytes: 10, url: 'https://x/9.jpg' },
            { id: 10, objectKey: 'k10', contentType: 'image/jpeg', sizeBytes: 10, url: 'https://x/10.jpg' },
          ],
        })
      }
      if (url.includes('/dictionaries')) return json(DICT)
    if (url.includes('/rules')) return json(rules)
      if (url.includes('/quote')) return json({ amountMinor: 0, damageAmountMinor: 900 })
      return json({ error: 'NOT_FOUND' }, 404)
    })
    const { rerender } = render(
      <ProcessDialog ticketId={7} open onClose={() => {}} onDone={() => {}} />,
    )
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))

    rerender(<ProcessDialog ticketId={7} open={false} onClose={() => {}} onDone={() => {}} />)
    rerender(<ProcessDialog ticketId={7} open onClose={() => {}} onDone={() => {}} />)
    await waitFor(() => expect(screen.getByText('处理工单 AS-00000007')).toBeInTheDocument())
    // 缓存命中，没有第二次下载
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('fixed：操作员填元，提交换算成整数分', async () => {
    open()
    await screen.findByText('处理工单 AS-00000007')
    fireEvent.click(screen.getByText('固定金额'))
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '8.34' } })
    fillOpinion()
    await pickQuality()
    fireEvent.click(screen.getByRole('button', { name: /提\s*交/ }))
    await waitFor(() => expect(sends.length).toBe(1))
    expect(sends[0]!.body).toMatchObject({ amountType: 'fixed', amountMinor: 834, opinion: '外观破损' })
  })

  it('reject：带 amountType + 必填事实', async () => {
    open()
    await screen.findByText('处理工单 AS-00000007')
    fireEvent.click(screen.getByText('驳回'))
    fillOpinion()
    await pickQuality()
    fireEvent.click(screen.getByRole('button', { name: /提\s*交/ }))
    await waitFor(() => expect(sends.length).toBe(1))
    expect(sends[0]!.body).toMatchObject({
      amountType: 'reject', opinion: '外观破损', submissionQuality: 'normal',
    })
  })

  it('意见为空 ⇒ 提交按钮禁用（必填）', async () => {
    open()
    await screen.findByText('处理工单 AS-00000007')
    fireEvent.click(screen.getByText('驳回'))
    expect(screen.getByRole('button', { name: /提\s*交/ })).toBeDisabled()
  })

  it('409 ALREADY_PROCESSED → 明确提示「已被他人处理」并刷新', async () => {
    m.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/process')) return json({ error: 'ALREADY_PROCESSED' }, 409)
      if (url.includes('/tickets/7')) return json(detail)
      if (url.includes('/dictionaries')) return json(DICT)
    if (url.includes('/rules')) return json(rules)
      return json({ amountMinor: 0, damageAmountMinor: 900 }, 200)
    })
    const onConflict = open()
    await screen.findByText('处理工单 AS-00000007')
    fireEvent.click(screen.getByText('驳回'))
    fillOpinion()
    await pickQuality()
    fireEvent.click(screen.getByRole('button', { name: /提\s*交/ }))
    await waitFor(() => expect(screen.getByText(/已被他人处理/)).toBeInTheDocument())
    expect(onConflict).toHaveBeenCalled()
  })

  it('展示门店填的报损原因与出库时间（#3307）', async () => {
    m.mockImplementation(async (url: string) => {
      if (url.includes('/tickets/7')) {
        return json({ ...detail, remark: '发霉', settlement_out_time: '2026-12-16 16:48:26' })
      }
      if (url.includes('/dictionaries')) return json(DICT)
      if (url.includes('/rules')) return json(rules)
      return json({ amountMinor: 0, damageAmountMinor: 900 })
    })
    open()
    await screen.findByText('处理工单 AS-00000007')
    // 报损原因 = 门店填的 remark（不是管理端售后意见）
    expect(screen.getByText('报损原因')).toBeInTheDocument()
    expect(screen.getByText('发霉')).toBeInTheDocument()
    // 出库时间 = 服务端关联取价面带出的 settlement_out_time
    expect(screen.getByText('出库时间')).toBeInTheDocument()
    expect(screen.getByText('2026-12-16 16:48:26')).toBeInTheDocument()
  })

  it('出库时间 / 报损原因缺失时显示「—」占位（不留空白格）', async () => {
    open()
    await screen.findByText('处理工单 AS-00000007')
    expect(screen.getByText('出库时间').closest('th')?.nextElementSibling?.textContent).toBe('—')
    expect(screen.getByText('报损原因').nextElementSibling?.textContent).toBe('—')
  })
})
