// DetailDialog.test.tsx — 工单详情弹窗「出库时间」展示（#3307）。
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@platform/sdk/web', () => ({ platformFetch: vi.fn() }))
import { platformFetch } from '@platform/sdk/web'
import { DetailDialog } from './DetailDialog'

const m = vi.mocked(platformFetch)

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
  related_order: 'MO3120992612160053',
  remark: '发霉',
  opinion: '',
  arrival_at: null,
  attachments: [],
}

beforeEach(() => {
  m.mockReset()
  m.mockImplementation(async (url: string) => {
    if (url.includes('/tickets/7')) return json(detail)
    if (url.includes('/dictionaries')) return json({ dictionaries: {}, defs: {} })
    return json({ error: 'NOT_FOUND' }, 404)
  })
})
afterEach(() => cleanup())

describe('DetailDialog', () => {
  it('展示出库时间（settlement_out_time）与关联订单、报损原因（#3307）', async () => {
    m.mockImplementation(async (url: string) => {
      if (url.includes('/tickets/7')) return json({ ...detail, settlement_out_time: '2026-12-16 16:48:26' })
      if (url.includes('/dictionaries')) return json({ dictionaries: {}, defs: {} })
      return json({ error: 'NOT_FOUND' }, 404)
    })
    render(<DetailDialog ticketId={7} open onClose={() => {}} onPreview={() => {}} />)
    await screen.findByText('工单 AS-00000007')
    expect(screen.getByText('出库时间').nextElementSibling?.textContent).toBe('2026-12-16 16:48:26')
    expect(screen.getByText('MO3120992612160053')).toBeInTheDocument()
    expect(screen.getByText('发霉')).toBeInTheDocument()
  })

  it('出库时间缺失时显示「—」', async () => {
    render(<DetailDialog ticketId={7} open onClose={() => {}} onPreview={() => {}} />)
    await screen.findByText('工单 AS-00000007')
    expect(screen.getByText('出库时间').nextElementSibling?.textContent).toBe('—')
  })
})
